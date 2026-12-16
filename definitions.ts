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
export const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const CRON_FIELD = /^[0-9*,/-]+$/;

/** A command the harness runs in a microVM over the clone (see sandbox.ts); `network` gives it public HTTP(S). */
export type Check = { name: string; command: string; network: boolean };
export type Factory = {
  name: string; description: string; repo: string; ref: string; mode: Mode; model: string; thinking: (typeof THINKING)[number];
  tools: string[]; checks: Check[]; prompt: string; unattended: boolean; schedule?: string;
  limits: { maxCostUsd: number; maxTurns: number; minutes: number; checkMinutes: number };
};

const FIELDS = ["description", "repo", "ref", "mode", "model", "thinking", "tools", "checks", "limits", "unattended", "schedule"];
const LIMIT_FIELDS = ["maxCostUsd", "maxTurns", "minutes", "checkMinutes"];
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
    const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(source);
    if (!match) throw new Error("FACTORY.md must start with --- YAML frontmatter ---");
    const meta = parse(match[1]!) ?? {};
    if (!isMap(meta)) throw new Error("the frontmatter must be a mapping");
    for (const key of Object.keys(meta)) if (!FIELDS.includes(key)) throw new Error(`unknown field ${key}`);
    const prompt = text(match[2], "the prompt after the frontmatter", 50_000);
    const repo = text(meta.repo, "repo", 4096);
    if (!isAbsolute(repo)) throw new Error("repo must be an absolute path");
    const ref = meta.ref === undefined ? "HEAD" : text(meta.ref, "ref", 200);
    if (ref.startsWith("-")) throw new Error("ref must not start with -");
    if (typeof meta.mode !== "string" || !(meta.mode in MODES)) throw new Error(`mode must be one of ${Object.keys(MODES).join(", ")}`);
    const mode = meta.mode as Mode;
    const model = text(meta.model, "model", 200);
    if (!/^[^/\s]+\/\S+$/.test(model)) throw new Error("model must be provider/model");
    const thinking = meta.thinking === undefined ? "medium" : meta.thinking;
    if (!THINKING.includes(thinking as any)) throw new Error(`thinking must be one of ${THINKING.join(", ")}`);
    const allowed: readonly string[] = MODES[mode];
    let tools = [...allowed];
    if (meta.tools !== undefined) {
      if (!Array.isArray(meta.tools) || !meta.tools.length) throw new Error("tools must be a non-empty list");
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
    if (mode === "observe" && checks.length) throw new Error("mode observe runs no checks; use verify");
    if (!isMap(meta.limits)) throw new Error("limits must be a mapping with at least maxCostUsd");
    for (const key of Object.keys(meta.limits)) if (!LIMIT_FIELDS.includes(key)) throw new Error(`unknown field limits.${key}`);
    const cost = meta.limits.maxCostUsd;
    if (typeof cost !== "number" || !(cost >= 0.01 && cost <= 100)) throw new Error("limits.maxCostUsd must be a number from 0.01 to 100");
    const limits = { maxCostUsd: cost, maxTurns: whole(meta.limits.maxTurns, "limits.maxTurns", 1, 200, 40), minutes: whole(meta.limits.minutes, "limits.minutes", 1, 240, 30), checkMinutes: whole(meta.limits.checkMinutes, "limits.checkMinutes", 1, 60, 10) };
    if (meta.unattended !== undefined && typeof meta.unattended !== "boolean") throw new Error("unattended must be true or false");
    const unattended = meta.unattended === true;
    let schedule: string | undefined;
    if (meta.schedule !== undefined) {
      schedule = text(meta.schedule, "schedule", 100);
      const fields = schedule.split(/\s+/);
      if (fields.length !== 5 || !fields.every((field) => CRON_FIELD.test(field))) throw new Error("schedule must be a five-field cron expression");
      if (!unattended) throw new Error("schedule needs unattended: true");
    }
    return { name, description: text(meta.description, "description", 300), repo, ref, mode, model, thinking: thinking as Factory["thinking"], tools, checks, prompt, unattended, ...(schedule ? { schedule } : {}), limits };
  } catch (error) { throw new Error(`factory ${name}: ${error instanceof Error ? error.message : String(error)}`); }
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
