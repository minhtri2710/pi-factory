import { readdir, readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { parse } from "yaml";

/** What a factory's agent may do. Every mode works in a throwaway clone and never gets a shell, a remote or a network tool. */
export const MODES = {
  /** Read and report. */
  observe: ["read", "grep", "find", "ls"],
  /** Also run the factory's declared checks by name. */
  verify: ["read", "grep", "find", "ls", "run_check"],
  /** Also change files in the clone; the change is kept as a patch for a person to apply. */
  propose: ["read", "grep", "find", "ls", "run_check", "edit", "write"],
} as const;
export type Mode = keyof typeof MODES;
const THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const CRON_FIELD = /^[0-9*,/-]+$/;

/** A command the harness runs in a microVM over the clone (see pi-durable-shared's sandbox); `network` gives it public HTTP(S). */
export type Check = { name: string; command: string; network: boolean };
/** A program the harness runs on the host before the model, without a shell; its stdout goes into the prompt as untrusted data. */
export type Input = { name: string; argv: string[] };
/** Where a propose run's passing change is offered: an issue and a pull request on a GitHub repository, opened by the host with gh. */
export type Publish = { repo: string; base: string; labels: string[]; sensitivePaths: string[] };
export type Factory = {
  name: string; description: string; repo: string; ref: string; mode: Mode; model: string; thinking: (typeof THINKING)[number];
  tools: string[]; checks: Check[]; inputs: Input[]; setup: string[]; publish?: Publish; prompt: string; unattended: boolean; schedule?: string;
  limits: { maxCostUsd: number; maxTurns: number; minutes: number; checkMinutes: number; setupMinutes: number };
};

/**
 * Attempts setup gets, each in a fresh microVM; limits.setupMinutes bounds each attempt. Once Gondolin's guest network
 * stalls under sandboxfs writes it never recovers in that VM (npm's retries in it do not help), so one broken VM must not
 * decide the run. Remove the retry once Gondolin's network no longer stalls.
 */
export const SETUP_ATTEMPTS = 3;

const FIELDS = ["description", "repo", "ref", "mode", "model", "thinking", "tools", "checks", "inputs", "setup", "publish", "limits", "unattended", "schedule"];
const REPO = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/, BRANCH = /^[A-Za-z0-9._][A-Za-z0-9._/-]{0,199}$/, LABEL = /^[A-Za-z0-9][A-Za-z0-9 ._:/-]{0,49}$/;
const LIMIT_FIELDS = ["maxCostUsd", "maxTurns", "minutes", "checkMinutes", "setupMinutes"];
const isMap = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown, field: string, max: number) => {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error(`${field} must be a non-empty string of at most ${max} characters`);
  return value.trim();
};
const whole = (value: unknown, field: string, min: number, max: number, fallback: number) => {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) throw new Error(`${field} must be a whole number from ${min} to ${max}`);
  return value;
};

/** Parses a factory's FACTORY.md: YAML frontmatter, then the prompt. Anything unknown or out of range is an error, not a default. */
export function parseFactory(name: string, source: string): Factory {
  if (!NAME.test(name)) throw new Error(`factory ${name}: the directory name must be lowercase letters, digits and dashes`);
  try {
    const normalized = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
    const match = /^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/.exec(normalized);
    if (!match) throw new Error("FACTORY.md must start with --- YAML frontmatter ---");
    const meta = parse(match[1]!) ?? {};
    if (!isMap(meta)) throw new Error("the frontmatter must be a mapping");
    for (const key of Object.keys(meta)) if (!FIELDS.includes(key)) throw new Error(`unknown field ${key}`);
    const prompt = text(match[2], "the prompt after the frontmatter", 50_000);
    const repo = text(meta.repo, "repo", 4096);
    if (!isAbsolute(repo)) throw new Error("repo must be an absolute path");
    const ref = meta.ref === undefined ? "HEAD" : text(meta.ref, "ref", 200);
    if (ref.startsWith("-")) throw new Error("ref must not start with -");
    if (typeof meta.mode !== "string" || !Object.hasOwn(MODES, meta.mode)) throw new Error(`mode must be one of ${Object.keys(MODES).join(", ")}`);
    const mode = meta.mode as Mode;
    const model = text(meta.model, "model", 200);
    if (!/^[^/\s]+\/\S+$/.test(model)) throw new Error("model must be provider/model");
    const thinking = meta.thinking === undefined ? "medium" : meta.thinking;
    if (!THINKING.includes(thinking as any)) throw new Error(`thinking must be one of ${THINKING.join(", ")}`);
    const allowed: readonly string[] = MODES[mode];
    let tools = [...allowed];
    if (meta.tools !== undefined) {
      if (!Array.isArray(meta.tools) || !meta.tools.length || meta.tools.some((tool) => typeof tool !== "string")) throw new Error("tools must be a non-empty list of tool names");
      for (const tool of meta.tools) if (!allowed.includes(tool)) throw new Error(`tool ${tool} is not allowed in mode ${mode}; it allows ${allowed.join(", ")}`);
      tools = [...new Set(meta.tools as string[])];
    }
    if (meta.checks !== undefined && !Array.isArray(meta.checks)) throw new Error("checks must be a list of { name, command, network? }");
    const checks = ((meta.checks ?? []) as unknown[]).map((check, index) => {
      if (!isMap(check) || Object.keys(check).some((key) => !["name", "command", "network"].includes(key))) throw new Error(`checks[${index}] must be { name, command, network? }`);
      const name = text(check.name, `checks[${index}].name`, 64);
      if (!NAME.test(name)) throw new Error(`checks[${index}].name must be lowercase letters, digits and dashes`);
      if (check.network !== undefined && typeof check.network !== "boolean") throw new Error(`checks[${index}].network must be true or false`);
      return { name, command: text(check.command, `checks[${index}].command`, 2000), network: check.network === true };
    });
    if (checks.length > 20) throw new Error("at most 20 checks");
    if (new Set(checks.map((check) => check.name)).size !== checks.length) throw new Error("check names must be unique");
    if (mode !== "observe" && !checks.length) throw new Error(`mode ${mode} needs at least one check`);
    const inputs = list(meta.inputs, "inputs", 5).map((input, index) => {
      const where = `inputs[${index}]`;
      if (!isMap(input) || Object.keys(input).some((key) => !["name", "argv"].includes(key))) throw new Error(`${where} must be { name, argv }`);
      const name = text(input.name, `${where}.name`, 64);
      if (!NAME.test(name)) throw new Error(`${where}.name must be lowercase letters, digits and dashes`);
      const argv = list(input.argv, `${where}.argv`, 50).map((arg, i) => {
        if (typeof arg !== "string" || !arg || arg.length > 2000 || /[\x00-\x1f]/.test(arg)) throw new Error(`${where}.argv[${i}] must be a non-empty single-line string of at most 2000 characters`);
        return arg;
      });
      if (!argv.length || !isAbsolute(argv[0]!)) throw new Error(`${where}.argv must start with the program's absolute path (no shell, no PATH lookup)`);
      return { name, argv };
    });
    if (new Set(inputs.map((input) => input.name)).size !== inputs.length) throw new Error("input names must be unique");
    const setup = list(meta.setup, "setup", 20).map((command, index) => text(command, `setup[${index}]`, 2000));
    let publish: Publish | undefined;
    if (meta.publish !== undefined) {
      const raw = meta.publish;
      if (mode !== "propose") throw new Error("publish needs mode propose");
      if (!isMap(raw)) throw new Error("publish must be { repo, base?, labels?, sensitivePaths? }");
      for (const key of Object.keys(raw)) if (!["repo", "base", "labels", "sensitivePaths"].includes(key)) throw new Error(`unknown field publish.${key}`);
      if (typeof raw.repo !== "string" || !REPO.test(raw.repo)) throw new Error("publish.repo must be owner/name");
      if (`pi-factory:${name}`.length > 50) throw new Error("a published factory's name must be at most 39 characters (GitHub labels hold 50)");
      const base = raw.base === undefined ? "main" : raw.base;
      if (typeof base !== "string" || !BRANCH.test(base) || base.includes("..") || base.startsWith("factory/")) throw new Error("publish.base must be a branch name outside factory/");
      const labels = list(raw.labels, "publish.labels", 10).map((label, index) => {
        if (typeof label !== "string" || !LABEL.test(label)) throw new Error(`publish.labels[${index}] must be a label of at most 50 letters, digits, spaces and ._:/-`);
        return label.trimEnd();
      });
      const sensitivePaths = list(raw.sensitivePaths, "publish.sensitivePaths", 50).map((path, index) => {
        const trimmed = typeof path === "string" ? path.replace(/\/+$/, "") : "";
        // Matched against git's paths, which have no empty part: a path with one would mark nothing as sensitive.
        if (trimmed.length > 500 || trimmed.split("/").some((part) => ["", ".", ".."].includes(part)))
          throw new Error(`publish.sensitivePaths[${index}] must be a relative path inside the repository`);
        return trimmed;
      });
      publish = { repo: raw.repo, base, labels, sensitivePaths };
    }
    if (mode === "observe" && checks.length) throw new Error("mode observe runs no checks; use verify");
    if (!isMap(meta.limits)) throw new Error("limits must be a mapping with at least maxCostUsd");
    for (const key of Object.keys(meta.limits)) if (!LIMIT_FIELDS.includes(key)) throw new Error(`unknown field limits.${key}`);
    const cost = meta.limits.maxCostUsd;
    if (typeof cost !== "number" || !(cost >= 0.01 && cost <= 100)) throw new Error("limits.maxCostUsd must be a number from 0.01 to 100");
    const limits = {
      maxCostUsd: cost,
      maxTurns: whole(meta.limits.maxTurns, "limits.maxTurns", 1, 200, 40),
      minutes: whole(meta.limits.minutes, "limits.minutes", 1, 240, 30),
      checkMinutes: whole(meta.limits.checkMinutes, "limits.checkMinutes", 1, 60, 10),
      setupMinutes: whole(meta.limits.setupMinutes, "limits.setupMinutes", 1, 60, 20)
    };
    if (meta.unattended !== undefined && typeof meta.unattended !== "boolean") throw new Error("unattended must be true or false");
    const unattended = meta.unattended === true;
    let schedule: string | undefined;
    if (meta.schedule !== undefined) {
      schedule = text(meta.schedule, "schedule", 100);
      const fields = schedule.split(/\s+/);
      if (fields.length !== 5 || !fields.every((field) => CRON_FIELD.test(field))) throw new Error("schedule must be a five-field cron expression");
      if (!unattended) throw new Error("schedule needs unattended: true");
    }
    return {
      name,
      description: text(meta.description, "description", 300),
      repo,
      ref,
      mode,
      model,
      thinking: thinking as Factory["thinking"],
      tools,
      checks,
      inputs,
      setup,
      ...(publish ? { publish } : {}),
      prompt,
      unattended,
      ...(schedule ? { schedule } : {}),
      limits
    };
  } catch (error) { throw new Error(`factory ${name}: ${error instanceof Error ? error.message : String(error)}`); }
}

/** An optional list field: absent is empty; anything else must be a list of at most `max` items. */
function list(value: unknown, field: string, max: number): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${field} must be a list`);
  if (value.length > max) throw new Error(`at most ${max} ${field}`);
  return value;
}

/** What a run does beyond its model and tools, for the approval prompts: host inputs, networked setup, and publishing. */
export function effects(factory: Factory) {
  return [
    ...factory.inputs.length
      ? [
          `Before the model, runs on this host (not sandboxed, your environment), output given to the model and kept with\
 the run${factory.publish ? " and put in the public issue" : ""}: ${factory.inputs.map((input) => input.argv.join(" ")).join("; ")}`
        ]
      : [],
    ...factory.setup.length
      ? [
          `Setup in a microVM over the clone with public HTTP(S), before the agent, all commands within ${factory.limits
            .setupMinutes} min per attempt, at most ${SETUP_ATTEMPTS} attempts each in a fresh microVM (up to ${SETUP_ATTEMPTS * factory.limits.setupMinutes} min): ${factory.setup.join("; ")}`
        ]
      : [],
    ...factory.publish
      ? [
          `When the run is done with a change and every check passes, this host may open an issue and a pull request on ${
            factory.publish.repo} (branch factory/<run id> into ${factory.publish.base}) with gh; at most one open pull request per factory; it never pushes to ${factory.publish.base} or merges.`
        ]
      : [],
  ];
}

export const factoriesDir = (agentDir: string) => join(agentDir, "factories");
/** The factory directories of the library, sorted; a missing library is an empty one. */
export async function listFactories(root: string) {
  const entries = await readdir(root, { withFileTypes: true }).catch((error) => { if (error.code === "ENOENT") return []; throw error; });
  return entries.filter((entry) => entry.isDirectory() && NAME.test(entry.name)).map((entry) => entry.name).sort();
}
export async function loadFactory(root: string, name: string) {
  if (!NAME.test(name)) throw new Error(`factory name ${JSON.stringify(name)} must be lowercase letters, digits and dashes`);
  const source = await readFile(join(root, name, "FACTORY.md"), "utf8").catch((error) => { throw new Error(error.code === "ENOENT" ? `no factory ${name}: ${join(root, name, "FACTORY.md")} does not exist` : String(error)); });
  return { factory: parseFactory(name, source), source };
}
