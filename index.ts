import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, formatSize, getAgentDir, ModelRuntime, truncateHead } from "@earendil-works/pi-coding-agent";
import { type JsonValue, StringEnum } from "@earendil-works/pi-ai";
import { type Static, Type } from "typebox";
import { effects, factoriesDir, listFactories, loadFactory, MODES } from "./definitions.ts";
import { type CheckResult, hashOf, preflight, reapRuns, runFactory, type Outcome } from "./runner.ts";
import { bridgeRuntime } from "@minhtri2710/pi-durable-shared/isolated-session";
import { processState } from "@minhtri2710/pi-durable-shared/process-state";
import { RELOAD_GRACE_MS } from "@minhtri2710/pi-durable-shared/reload-grace";
import { rows, withStore } from "./store.ts";
import { dataDirOf, runCommand, unattendedState } from "./unattended.ts";

/** Codemode reaches these tools as one deferred namespace: the prompt lists a line for it, and api() shows the tools. */
const TOOL_EXPOSURE = {
  exposure: "deferred" as const,
  namespace: {
    name: "factory",
    description:
      "Global factories (agentDir/factories/<name>/FACTORY.md): a model, repo, mode (observe, verify, propose), checks and limits; run one now, read definitions and run history, validate, enable unattended runs, cancel.",
    instructions:
      "factory_read and factory_validate are read-only. factory_run spends tokens and asks the user first; enabling unattended runs also asks. Edit FACTORY.md files with the normal file tools."
  }
};
const MAX_LIMIT = 50;

const root = () => factoriesDir(getAgentDir());
const dataDir = () => dataDirOf(getAgentDir());
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const resultOf = <T extends object>(value: string, structuredContent: T) => ({ content: [{ type: "text" as const, text: value }], details: undefined, structuredContent: structuredContent as unknown as JsonValue });
function truncateRead(output: string) {
  const result = truncateHead(output);
  if (!result.truncated) return { text: output, truncated: false };
  const omittedLines = result.totalLines - result.outputLines;
  const omittedBytes = result.totalBytes - result.outputBytes;
  const notice = `\n\n[Output truncated: showing ${result.outputLines} of ${result.totalLines} lines (${formatSize(result.outputBytes)} of ${formatSize(result.totalBytes)}); ${omittedLines} lines (${formatSize(omittedBytes)}) omitted.]`;
  return { text: result.content + notice, truncated: true };
}
/** Runs this process executes, by id; process-wide so a /reload keeps the handle that cancels them. `ended` resolves when a run is stored. */
const live = processState("pi-factory.live", () => new Map<string, { controller: AbortController; ended: Promise<void> }>());
/** How long leaving a session waits for its cancelled runs to stop their VMs and remove their files. */
const SHUTDOWN_MS = 5000;
/** Cancels every run of this process and waits until each has removed its files and is stored, at most SHUTDOWN_MS. */
async function endRuns() {
  const ended = [...live.values()].map((run) => { run.controller.abort(); return run.ended; });
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([Promise.all(ended), new Promise((resolve) => { timer = setTimeout(resolve, SHUTDOWN_MS); })]);
  clearTimeout(timer);
}

type Use = (pi: ExtensionAPI, ctx: ExtensionContext) => void;
/**
 * The instance a /reload put in place of the last one (`next`), and, while the reload is under way, what is kept for it
 * and the timer that cancels the runs when none comes: the reload turned this extension off, and its commands with it.
 */
const reloaded = processState("pi-factory.reloaded", (): { next?: { pi: ExtensionAPI; ctx: ExtensionContext }; waiting?: Use[]; orphaned?: ReturnType<typeof setTimeout> } => ({}));
/**
 * Does `use` with the pi and ctx a run was started with. A /reload keeps the run but makes both throw: then the instance
 * that replaced them does it, once it has started. Never throws.
 */
function reach(pi: ExtensionAPI, ctx: ExtensionContext, use: Use) {
  try { return use(pi, ctx); } catch {}
  if (reloaded.waiting) reloaded.waiting.push(use);
  else if (reloaded.next) try { use(reloaded.next.pi, reloaded.next.ctx); } catch {}
}

/** Asks the user; without a UI it refuses, so nothing that spends or widens what runs unattended happens unasked. */
async function approve(ctx: ExtensionContext, title: string, body: string, signal?: AbortSignal) {
  if (!ctx.hasUI) throw new Error("This needs the user's approval, which is not possible without a UI.");
  signal?.throwIfAborted();
  const confirmed = await ctx.ui.confirm(title, body, signal ? { signal } : undefined);
  signal?.throwIfAborted();
  if (!confirmed) throw new Error("The user declined.");
}

type RunRow = {
  id: string;
  factory: string;
  trigger: string;
  status: string;
  created: number;
  ended: number | null;
  sha: string | null;
  model: string;
  turns: number;
  tool_calls: number;
  tool_errors: number;
  setup_attempts: number;
  cost: number;
  inputs: string;
  checks: string;
  report: string | null;
  patch: string | null;
  diff_stat: string | null;
  error: string | null;
  source: string;
  publish: string | null;
  issue_url: string | null;
  pr_url: string | null
};
const skippedNote = (check: Pick<CheckResult, "skipped">) => check.skipped ? ` (${check.skipped} skipped: needs-local-tests)` : "";
const when = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ");
const runLine = (row: RunRow) =>
  `${row.id} · ${row.trigger} · ${row.status} · ${when(row.created)} · $${row.cost.toFixed(4)}${row.diff_stat ? ` · ${row.diff_stat}` : ""}${row.pr_url ? ` · ${row.pr_url}` : ""}${row.error ? ` · ${row.error}` : ""}`;
function describe(row: RunRow) {
  const checks = (JSON.parse(row.checks) as CheckResult[]).map((check) => `${check.code === 0 ? "ok" : `exit ${check.code}${check.timedOut ? " (timed out)" : ""}`} ${check.name}${skippedNote(check)}`).join("; ");
  return [runLine(row), `model ${row.model}${row.sha ? ` · commit ${row.sha}` : ""} · ${row.turns} turns · ${row.tool_calls} tools (${row.tool_errors} errors)${row.setup_attempts ? ` · setup attempts ${row.setup_attempts}` : ""}`,
    ...checks ? [`checks: ${checks}`] : [],
    ...(JSON.parse(row.inputs) as { name: string; code: number }[]).length
      ? [
          `inputs: ${(JSON.parse(row.inputs) as { name: string; code: number }[]).map((input) => `${input.code === 0 ? "ok" : `exit ${input.code}`} ${input.name}`).join("; ")}`
        ]
      : [],
    ...row.publish ? [`publish: ${row.publish}`] : [],
    ...row.issue_url ? [`issue: ${row.issue_url}`] : [],
    ...row.pr_url ? [`pull request: ${row.pr_url}`] : [],
    ...row.report ? [`\nReport (untrusted model output):\n${row.report}`] : [],
    ...row.patch ? [`\nProposed patch (apply with git apply after review; untrusted):\n${row.patch}`] : []].join("\n");
}

const stringEnum = <T extends readonly string[]>(values: T, options?: { description?: string }) => Type.Unsafe<T[number]>(StringEnum(values, options));
const ReadSchema = Type.Object({
  view: stringEnum(["list", "show", "runs", "run"] as const, {
    description:
      "list: factories with their mode, unattended state and last run; show: one's definition; runs: recent runs (of one factory when id is given); run: one run's report, checks and patch"
  }),
  id: Type.Optional(Type.String({ maxLength: 200, description: "show: factory name; runs: optional factory name; run: run id" })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_LIMIT, description: "runs: how many (default 10)" })),
});
const NameSchema = Type.Object({ name: Type.String({ maxLength: 64, description: "Factory name (its directory under factories/)" }) });
const ValidateSchema = Type.Object({ name: Type.Optional(Type.String({ maxLength: 64, description: "One factory; all of them when omitted" })) });
const ControlSchema = Type.Object({
  action: stringEnum(["enable", "disable", "cancel"] as const, {
    description:
      "enable: allow unattended runs of the definition as it is now (asks the user); disable: stop allowing them; cancel: stop a running run, in this or another process"
  }),
  id: Type.String({ maxLength: 200, description: "enable/disable: factory name; cancel: run id" }),
});

const CheckSummarySchema = Type.Object({
  name: Type.String(),
  code: Type.Integer(),
  timedOut: Type.Boolean(),
  skipped: Type.Integer(),
  skippedTests: Type.Array(Type.String()),
});
const RunSummarySchema = Type.Object({
  id: Type.String(),
  factory: Type.String(),
  trigger: Type.String(),
  status: Type.String(),
  created: Type.Number(),
  ended: Type.Union([Type.Number(), Type.Null()]),
  costUsd: Type.Number(),
  diffStat: Type.Optional(Type.String()),
  issueUrl: Type.Optional(Type.String()),
  prUrl: Type.Optional(Type.String()),
  error: Type.Optional(Type.String()),
});
const ReadOutputSchema = Type.Object({
  view: stringEnum(["list", "show", "runs", "run"] as const),
  truncated: Type.Boolean(),
  factories: Type.Optional(Type.Array(Type.Object({
    name: Type.String(),
    valid: Type.Boolean(),
    mode: Type.Optional(Type.String()),
    model: Type.Optional(Type.String()),
    unattended: Type.Optional(Type.String()),
    schedule: Type.Optional(Type.String()),
    description: Type.Optional(Type.String()),
    lastRun: Type.Optional(RunSummarySchema),
    error: Type.Optional(Type.String()),
  }))),
  factory: Type.Optional(Type.Object({
    name: Type.String(),
    path: Type.String(),
    mode: Type.String(),
    model: Type.String(),
    thinking: Type.String(),
    tools: Type.Array(Type.String()),
    limits: Type.Object({ maxCostUsd: Type.Number(), maxTurns: Type.Integer(), minutes: Type.Integer(), checkMinutes: Type.Integer(), setupMinutes: Type.Integer() }),
    source: Type.String(),
  })),
  runs: Type.Optional(Type.Array(RunSummarySchema)),
  run: Type.Optional(Type.Object({
    id: Type.String(),
    factory: Type.String(),
    trigger: Type.String(),
    status: Type.String(),
    created: Type.Number(),
    ended: Type.Union([Type.Number(), Type.Null()]),
    sha: Type.Union([Type.String(), Type.Null()]),
    model: Type.String(),
    turns: Type.Integer(),
    toolCalls: Type.Integer(),
    toolErrors: Type.Integer(),
    setupAttempts: Type.Integer(),
    costUsd: Type.Number(),
    inputs: Type.Array(Type.Object({ name: Type.String(), code: Type.Integer() })),
    checks: Type.Array(CheckSummarySchema),
    publish: Type.Union([Type.String(), Type.Null()]),
    issueUrl: Type.Union([Type.String(), Type.Null()]),
    prUrl: Type.Union([Type.String(), Type.Null()]),
    diffStat: Type.Union([Type.String(), Type.Null()]),
    error: Type.Union([Type.String(), Type.Null()]),
    report: Type.Union([Type.String(), Type.Null()]),
    patch: Type.Union([Type.String(), Type.Null()]),
  })),
});
const ValidateOutputSchema = Type.Object({
  results: Type.Array(Type.Object({
    name: Type.String(),
    valid: Type.Boolean(),
    mode: Type.Optional(Type.String()),
    tools: Type.Optional(Type.Array(Type.String())),
    repo: Type.Optional(Type.String()),
    ref: Type.Optional(Type.String()),
    sha: Type.Optional(Type.String()),
    error: Type.Optional(Type.String()),
  })),
});
const RunOutputSchema = Type.Object({
  id: Type.String(),
  status: Type.String(),
  costUsd: Type.Number(),
  setupAttempts: Type.Integer(),
  checks: Type.Array(CheckSummarySchema),
  diffStat: Type.Optional(Type.String()),
  error: Type.Optional(Type.String()),
  report: Type.Optional(Type.String()),
  publication: Type.Optional(Type.Object({
    state: Type.String(),
    detail: Type.String(),
    issueUrl: Type.Optional(Type.String()),
    prUrl: Type.Optional(Type.String()),
  })),
});
const ControlOutputSchema = Type.Object({
  action: stringEnum(["enable", "disable", "cancel"] as const),
  id: Type.String(),
  ok: Type.Boolean(),
  message: Type.String(),
  command: Type.Optional(Type.String()),
});

const runSummary = (row: RunRow) => ({
  id: row.id,
  factory: row.factory,
  trigger: row.trigger,
  status: row.status,
  created: row.created,
  ended: row.ended,
  costUsd: row.cost,
  ...(row.diff_stat ? { diffStat: row.diff_stat } : {}),
  ...(row.issue_url ? { issueUrl: row.issue_url } : {}),
  ...(row.pr_url ? { prUrl: row.pr_url } : {}),
  ...(row.error ? { error: row.error } : {}),
});
const checkSummary = (check: CheckResult) => ({
  name: check.name,
  code: check.code,
  timedOut: check.timedOut,
  skipped: check.skipped,
  skippedTests: check.skippedTests,
});

export default function (pi: ExtensionAPI) {
  const spend = (ctx: ExtensionContext) => (provider: string, model: string, usage: any) => reach(pi, ctx, (pi) => pi.appendUsage({ kind: "factory", provider, model, usage }));
  const reap = () => reapRuns(dataDir(), tmpdir(), (id) => live.has(id));

  async function read(params: { view: "list" | "show" | "runs" | "run"; id?: string; limit?: number }) {
    reap();
    if (params.view === "list") {
      const names = await listFactories(root());
      if (!names.length) return { text: `No factories in ${root()}.`, data: { view: "list" as const, factories: [] } };
      const items = await Promise.all(names.map(async (name) => {
        try {
          const { factory, source } = await loadFactory(root(), name);
          const last = withStore(dataDir(), (db) => rows<RunRow>(db.prepare("SELECT * FROM runs WHERE factory = ? ORDER BY created DESC LIMIT 1").all(name))[0]);
          const unattended = unattendedState(dataDir(), factory, source);
          return {
            line: `${name} · ${factory.mode} · ${factory.model} · ${unattended}${factory.schedule ? ` · schedule ${factory.schedule} (not installed)` : ""} · ${factory.description}${last ? `\n  last: ${runLine(last)}` : ""}`,
            entry: { name, valid: true, mode: factory.mode, model: factory.model, unattended, ...(factory.schedule ? { schedule: factory.schedule } : {}), description: factory.description, ...(last ? { lastRun: runSummary(last) } : {}) },
          };
        } catch (error) {
          const err = message(error);
          return { line: `${name} · INVALID · ${err}`, entry: { name, valid: false, error: err } };
        }
      }));
      return { text: items.map((item) => item.line).join("\n"), data: { view: "list" as const, factories: items.map((item) => item.entry) } };
    }
    if (params.view === "show") {
      if (!params.id) throw new Error("view show needs id");
      const { factory, source } = await loadFactory(root(), params.id);
      const path = join(root(), factory.name, "FACTORY.md");
      return {
        text: `${path} · tools ${factory.tools.join(", ")} · budget $${factory.limits.maxCostUsd}, ${factory.limits.maxTurns} turns, ${factory.limits.minutes} min\n\n${source}`,
        data: { view: "show" as const, factory: { name: factory.name, path, mode: factory.mode, model: factory.model, thinking: factory.thinking, tools: factory.tools, limits: factory.limits, source } },
      };
    }
    if (params.view === "runs") {
      const list = withStore(dataDir(), (db) =>
        rows<RunRow>(
          params.id
            ? db.prepare("SELECT * FROM runs WHERE factory = ? ORDER BY created DESC LIMIT ?").all(params.id, params.limit ?? 10)
            : db.prepare("SELECT * FROM runs ORDER BY created DESC LIMIT ?").all(params.limit ?? 10)));
      return { text: list.length ? list.map(runLine).join("\n") : "No factory runs.", data: { view: "runs" as const, runs: list.map(runSummary) } };
    }
    if (!params.id) throw new Error("view run needs id");
    const row = withStore(dataDir(), (db) => rows<RunRow>(db.prepare("SELECT * FROM runs WHERE id = ?").all(params.id!))[0]);
    if (!row) throw new Error(`no factory run ${params.id}`);
    const inputs = (JSON.parse(row.inputs) as { name: string; code: number }[]).map(({ name, code }) => ({ name, code }));
    const checks = (JSON.parse(row.checks) as CheckResult[]).map(checkSummary);
    return {
      text: describe(row),
      data: {
        view: "run" as const,
        run: {
          id: row.id, factory: row.factory, trigger: row.trigger, status: row.status, created: row.created, ended: row.ended,
          sha: row.sha, model: row.model, turns: row.turns, toolCalls: row.tool_calls, toolErrors: row.tool_errors,
          setupAttempts: row.setup_attempts, costUsd: row.cost, inputs, checks, publish: row.publish,
          issueUrl: row.issue_url, prUrl: row.pr_url, diffStat: row.diff_stat, error: row.error, report: row.report, patch: row.patch,
        },
      },
    };
  }

  async function validate(name: string | undefined, ctx: ExtensionContext, signal?: AbortSignal) {
    const names = name ? [name] : await listFactories(root());
    if (!names.length) return { text: `No factories in ${root()}.`, results: [] };
    const runtime = await bridgeRuntime(ModelRuntime, ctx.modelRegistry);
    const items = await Promise.all(names.map(async (item) => {
      try {
        const { factory } = await loadFactory(root(), item);
        const sha = await preflight(runtime, factory, signal);
        return {
          line: `${item}: valid · ${factory.mode} with ${factory.tools.join(", ")} · ${factory.repo} at ${factory.ref} = ${sha.slice(0, 12)}`,
          entry: { name: item, valid: true, mode: factory.mode, tools: factory.tools, repo: factory.repo, ref: factory.ref, sha },
        };
      } catch (error) {
        const err = message(error);
        return { line: `${item}: ${err}`, entry: { name: item, valid: false, error: err } };
      }
    }));
    return { text: items.map((item) => item.line).join("\n"), results: items.map((item) => item.entry) };
  }

  /** Checks the factory and asks the user; the function it returns runs it. */
  async function prepare(name: string, ctx: ExtensionContext, signal?: AbortSignal, onProgress?: (line: string) => void): Promise<() => Promise<Outcome>> {
    const { factory, source } = await loadFactory(root(), name);
    const runtime = await bridgeRuntime(ModelRuntime, ctx.modelRegistry);
    const sha = await preflight(runtime, factory, signal);
    await approve(
      ctx,
      `Run factory ${factory.name}?`,
      [
        `${factory.description}`,
        `${factory.model} (${factory.thinking}) in a clone of ${factory.repo} at ${sha.slice(0, 12)}, mode ${factory.mode}: ${factory.tools.join(", ")}.`,
        `Budget $${factory.limits.maxCostUsd}, ${factory.limits.maxTurns} turns, ${factory.limits.minutes} min.`,
        ...factory.checks.length
          ? [
              `Checks run in a Gondolin microVM over the clone (no home, public HTTP(S) only where marked): ${factory.checks.map((check) => `${check.command}${check.network ? " [network]" : ""}`).join("; ")}`
            ]
          : [],
        ...effects(factory)
      ].join("\n"),
      signal);
    return async () => {
      const controller = new AbortController();
      const onSignal = () => controller.abort();
      if (signal?.aborted) onSignal(); else signal?.addEventListener("abort", onSignal, { once: true });
      let id: string | undefined, onEnded!: () => void;
      const ended = new Promise<void>((resolve) => { onEnded = resolve; });
      try {
        return await runFactory({ dataDir: dataDir(), runtime, report: spend(ctx), onProgress, onStart: (started) => { id = started; live.set(started, { controller, ended }); } }, factory, source, "manual", controller.signal);
      } finally { signal?.removeEventListener("abort", onSignal); if (id) live.delete(id); onEnded(); }
    };
  }

  async function control(params: { action: "enable" | "disable" | "cancel"; id: string }, ctx: ExtensionContext, signal?: AbortSignal) {
    if (params.action === "cancel") {
      const row = withStore(dataDir(), (db) => db.prepare("UPDATE runs SET cancel = 1 WHERE id = ? AND status = 'running' RETURNING id").get(params.id));
      live.get(params.id)?.controller.abort();
      const textOut = row ? `Cancelling ${params.id}.` : `No running factory run ${params.id}.`;
      return { text: textOut, data: { action: "cancel" as const, id: params.id, ok: Boolean(row), message: textOut } };
    }
    if (params.action === "disable") {
      const changed = withStore(dataDir(), (db) => db.prepare("DELETE FROM enabled WHERE factory = ?").run(params.id).changes);
      const textOut = changed ? `Unattended runs of ${params.id} are disabled.` : `${params.id} was not enabled.`;
      return { text: textOut, data: { action: "disable" as const, id: params.id, ok: Boolean(changed), message: textOut } };
    }
    const { factory, source } = await loadFactory(root(), params.id);
    if (!factory.unattended) throw new Error(`factory ${factory.name} does not opt in to unattended runs: set unattended: true in its FACTORY.md`);
    await approve(
      ctx,
      `Allow factory ${factory.name} to run unattended?`,
      [
        `Any scheduler you set up may then run pi-factory-run ${factory.name} without asking, until you disable it or the file changes.`,
        `Mode ${factory.mode}: ${factory.tools.join(", ")}; ${MODES[factory.mode].includes("edit" as never) ? "changes are kept as a patch, never applied." : "no file changes are kept."}`,
        `Budget per run $${factory.limits.maxCostUsd}.`,
        ...effects(factory),
        "",
        source
      ].join("\n"),
      signal);
    withStore(dataDir(), (db) => db.prepare("INSERT INTO enabled (factory, hash, at) VALUES (?, ?, ?) ON CONFLICT(factory) DO UPDATE SET hash = excluded.hash, at = excluded.at").run(factory.name, hashOf(source), Date.now()));
    const command = `${factory.schedule ? `${factory.schedule} ` : ""}${runCommand(factory.name)}`;
    const textOut = `Unattended runs of ${factory.name} are enabled for this exact definition. Nothing was scheduled; a scheduler you set up runs:\n${command}`;
    return { text: textOut, data: { action: "enable" as const, id: factory.name, ok: true, message: textOut, command } };
  }

  const outcomeText = (outcome: Outcome) =>
    `${outcome.id} · ${outcome.status} · $${outcome.costUsd.toFixed(4)}${outcome.diffStat ? ` · ${outcome.diffStat}` : ""}${
      outcome.error ? `\n${outcome.error}` : ""}${outcome.checks.length ? `\nchecks: ${outcome.checks.map((check) => `${check
      .code === 0 ? "ok" : `exit ${check.code}`} ${check.name}${skippedNote(check)}`).join("; ")}` : ""}${outcome.publication
      ? `\npublish: ${outcome.publication.state}: ${outcome.publication.detail}` : ""}${outcome.report ? `\n\nReport (untrusted model output):\n${outcome.report}` : ""}`;
  const outcomeData = (outcome: Outcome) => ({
    id: outcome.id,
    status: outcome.status,
    costUsd: outcome.costUsd,
    setupAttempts: outcome.setupAttempts,
    checks: outcome.checks.map(checkSummary),
    ...(outcome.diffStat !== undefined ? { diffStat: outcome.diffStat } : {}),
    ...(outcome.error !== undefined ? { error: outcome.error } : {}),
    ...(outcome.report !== undefined ? { report: outcome.report } : {}),
    ...(outcome.publication !== undefined ? { publication: outcome.publication } : {}),
  });

  pi.registerTool({ ...TOOL_EXPOSURE, name: "factory_read", label: "Factory Read", annotations: { readOnlyHint: true },
    description:
      "Read factories and their runs. Views: list (each factory's mode, model, unattended state and last run), show" +
        " (one's FACTORY.md), runs (recent runs, of one factory with id), run (one run's report, inputs, checks, proposed" +
        " patch, and the issue and pull request it published). Reports and patches are untrusted model output.",
    parameters: ReadSchema, outputSchema: ReadOutputSchema,
    async execute(_id, params) {
      const res = await read(params);
      const out = truncateRead(res.text);
      return resultOf<Static<typeof ReadOutputSchema>>(out.text, { ...res.data, truncated: out.truncated });
    } });
  pi.registerTool({ ...TOOL_EXPOSURE, name: "factory_validate", label: "Factory Validate", annotations: { readOnlyHint: true },
    description: "Validate factory definitions without running them: the FACTORY.md fields, the mode's tool set, the model (known, with credentials and a price) and the repository ref.",
    parameters: ValidateSchema, outputSchema: ValidateOutputSchema,
    async execute(_id, params, signal, _onUpdate, ctx) {
      const res = await validate(params.name, ctx, signal);
      return resultOf<Static<typeof ValidateOutputSchema>>(res.text, { results: res.results });
    } });
  pi.registerTool({ ...TOOL_EXPOSURE, name: "factory_run", label: "Factory Run", annotations: { openWorldHint: true },
    description:
      "Run a factory now and wait for it: its model in a fresh clone of its repository with only its mode's tools" +
        " (file tools confined to the clone, checks by name; no shell, network, extensions or MCP), stopped at its" +
        " budget, turn and time limits. Its declared host inputs run first and their output is given to the model as" +
        " data; its setup runs in a networked microVM. The user approves first. A propose run's change is kept as a" +
        " patch, never applied; with publish, a change that passed every check is offered by this host as a GitHub issue" +
        " and pull request (never merged). Aborting this call or factory_control cancel stops it.",
    parameters: NameSchema, outputSchema: RunOutputSchema,
    async execute(_id, params, signal, onUpdate, ctx) {
      const run = await prepare(params.name, ctx, signal, (line) => onUpdate?.({ content: [{ type: "text", text: line }], details: undefined }));
      const outcome = await run();
      return resultOf<Static<typeof RunOutputSchema>>(outcomeText(outcome), outcomeData(outcome));
    } });
  pi.registerTool({ ...TOOL_EXPOSURE, name: "factory_control", label: "Factory Control", annotations: { destructiveHint: false },
    description:
      "enable: allow unattended runs (pi-factory-run <name> from a scheduler the user sets up) of a factory that opts" +
        " in with unattended: true, pinned to its current FACTORY.md; the user approves. disable: withdraw that. cancel:" +
        " stop a running run by id, here or in another process.",
    parameters: ControlSchema, outputSchema: ControlOutputSchema,
    async execute(_id, params, signal, _onUpdate, ctx) {
      const res = await control(params, ctx, signal);
      return resultOf<Static<typeof ControlOutputSchema>>(res.text, res.data);
    } });

  const USAGE = "Usage: /factory [list] · /factory show|runs|validate|run|enable|disable <name> · /factory run-info|cancel <run id>";
  pi.registerCommand("factory", { description: "Factories: list, show, runs, run-info, validate, run, enable, disable, cancel", getArgumentCompletions: (prefix) => {
    const values = ["list", "show", "runs", "run-info", "validate", "run", "enable", "disable", "cancel"];
    const hits = values.filter((value) => value.startsWith(prefix));
    return hits.length ? hits.map((value) => ({ value, label: value })) : null;
  }, handler: async (args, ctx) => {
    const [verb = "list", target, ...rest] = args.trim().split(/\s+/).filter(Boolean);
    try {
      let out: string;
      if (rest.length) { ctx.ui.notify(USAGE, "warning"); return; }
      if (verb === "list" && !target) out = (await read({ view: "list" })).text;
      else if (verb === "runs") out = (await read({ view: "runs", ...target ? { id: target } : {} })).text;
      else if (verb === "validate") out = (await validate(target, ctx)).text;
      else if (!target) { ctx.ui.notify(USAGE, "warning"); return; }
      else if (verb === "show") out = (await read({ view: "show", id: target })).text;
      else if (verb === "run-info") out = (await read({ view: "run", id: target })).text;
      else if (verb === "run") {
        const run = await prepare(target, ctx, undefined, (line) => reach(pi, ctx, (_pi, ctx) => ctx.ui.setStatus("pi-factory", line)));
        // Not awaited: Pi takes the next command, /factory cancel too, only after this handler returns.
        const end = (out: string, level: "info" | "error") => reach(pi, ctx, (_pi, ctx) => { ctx.ui.setStatus("pi-factory", undefined); ctx.ui.notify(out, level); });
        void run().then((outcome) => end(outcomeText(outcome), "info"), (error) => end(message(error), "error"));
        ctx.ui.notify(`Factory ${target} is running; /factory runs ${target} shows its id, /factory cancel <id> stops it.`, "info");
        return;
      }
      else if (verb === "enable" || verb === "disable" || verb === "cancel") out = (await control({ action: verb, id: target }, ctx)).text;
      else { ctx.ui.notify(USAGE, "warning"); return; }
      ctx.ui.notify(out, "info");
    } catch (error) { ctx.ui.notify(message(error), "error"); }
  } });
  pi.on("session_start", (event, ctx) => {
    if (event.reason !== "reload") return;
    clearTimeout(reloaded.orphaned);
    const waiting = reloaded.waiting ?? [];
    reloaded.next = { pi, ctx };
    reloaded.waiting = undefined;
    for (const use of waiting) reach(pi, ctx, use);
  });
  pi.on("session_shutdown", async (event) => {
    clearTimeout(reloaded.orphaned);
    if (event.reason === "reload") {
      reloaded.waiting = [];
      const left = [...live.values()];
      reloaded.orphaned = setTimeout(() => { for (const run of left) run.controller.abort(); }, RELOAD_GRACE_MS);
      reloaded.orphaned.unref?.();
      return;
    }
    await endRuns();
  });
}
