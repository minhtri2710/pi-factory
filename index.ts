import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, formatSize, getAgentDir, ModelRuntime, truncateHead } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { effects, factoriesDir, listFactories, loadFactory, MODES } from "./definitions.ts";
import { type CheckResult, hashOf, preflight, reapRuns, runFactory, type Outcome } from "./runner.ts";
import { bridgeRuntime } from "@minhtri2710/pi-durable-shared/isolated-session";
import { processState } from "@minhtri2710/pi-durable-shared/process-state";
import { rows, withStore } from "./store.ts";
import { dataDirOf, runCommand, unattendedState } from "./unattended.ts";

/** Codemode reaches these tools as one deferred namespace: the prompt lists a line for it, and api() shows the tools. */
const TOOL_EXPOSURE = { exposure: "deferred" as const, namespace: { name: "factory", description: "Global factories (agentDir/factories/<name>/FACTORY.md): a model, repo, mode (observe, verify, propose), checks and limits; run one now, read definitions and run history, validate, enable unattended runs, cancel.", instructions: "factory_read and factory_validate are read-only. factory_run spends tokens and asks the user first; enabling unattended runs also asks. Edit FACTORY.md files with the normal file tools." } };
const MAX_LIMIT = 50;

const root = () => factoriesDir(getAgentDir());
const dataDir = () => dataDirOf(getAgentDir());
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const text = (value: string) => ({ content: [{ type: "text" as const, text: value }], details: undefined });
function truncateRead(output: string) {
  const result = truncateHead(output);
  if (!result.truncated) return { text: output, truncated: false };
  const omittedLines = result.totalLines - result.outputLines;
  const omittedBytes = result.totalBytes - result.outputBytes;
  const notice = `\n\n[Output truncated: showing ${result.outputLines} of ${result.totalLines} lines (${formatSize(result.outputBytes)} of ${formatSize(result.totalBytes)}); ${omittedLines} lines (${formatSize(omittedBytes)}) omitted.]`;
  return { text: result.content + notice, truncated: true };
}
/** Runs this process executes, by id; process-wide so a /reload keeps the handle that cancels them. */
const live = processState("pi-factory.live", () => new Map<string, AbortController>());

/** Asks the user; without a UI it refuses, so nothing that spends or widens what runs unattended happens unasked. */
async function approve(ctx: ExtensionContext, title: string, body: string, signal?: AbortSignal) {
  if (!ctx.hasUI) throw new Error("This needs the user's approval, which is not possible without a UI.");
  signal?.throwIfAborted();
  const confirmed = await ctx.ui.confirm(title, body, signal ? { signal } : undefined);
  signal?.throwIfAborted();
  if (!confirmed) throw new Error("The user declined.");
}

type RunRow = { id: string; factory: string; trigger: string; status: string; created: number; ended: number | null; sha: string | null; model: string; turns: number; tool_calls: number; tool_errors: number; setup_attempts: number; cost: number; inputs: string; checks: string; report: string | null; patch: string | null; diff_stat: string | null; error: string | null; source: string; publish: string | null; issue_url: string | null; pr_url: string | null };
const skippedNote = (check: Pick<CheckResult, "skipped">) => check.skipped ? ` (${check.skipped} skipped: needs-local-tests)` : "";
const when = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ");
const runLine = (row: RunRow) => `${row.id} · ${row.trigger} · ${row.status} · ${when(row.created)} · $${row.cost.toFixed(4)}${row.diff_stat ? ` · ${row.diff_stat}` : ""}${row.pr_url ? ` · ${row.pr_url}` : ""}${row.error ? ` · ${row.error}` : ""}`;
function describe(row: RunRow) {
  const checks = (JSON.parse(row.checks) as CheckResult[]).map((check) => `${check.code === 0 ? "ok" : `exit ${check.code}${check.timedOut ? " (timed out)" : ""}`} ${check.name}${skippedNote(check)}`).join("; ");
  return [runLine(row), `model ${row.model}${row.sha ? ` · commit ${row.sha}` : ""} · ${row.turns} turns · ${row.tool_calls} tools (${row.tool_errors} errors)${row.setup_attempts ? ` · setup attempts ${row.setup_attempts}` : ""}`,
    ...checks ? [`checks: ${checks}`] : [],
    ...(JSON.parse(row.inputs) as { name: string; code: number }[]).length ? [`inputs: ${(JSON.parse(row.inputs) as { name: string; code: number }[]).map((input) => `${input.code === 0 ? "ok" : `exit ${input.code}`} ${input.name}`).join("; ")}`] : [],
    ...row.publish ? [`publish: ${row.publish}`] : [],
    ...row.issue_url ? [`issue: ${row.issue_url}`] : [],
    ...row.pr_url ? [`pull request: ${row.pr_url}`] : [],
    ...row.report ? [`\nReport (untrusted model output):\n${row.report}`] : [],
    ...row.patch ? [`\nProposed patch (apply with git apply after review; untrusted):\n${row.patch}`] : []].join("\n");
}

const stringEnum = <T extends readonly string[]>(values: T, options?: { description?: string }) => Type.Unsafe<T[number]>(StringEnum(values, options));
const ReadSchema = Type.Object({
  view: stringEnum(["list", "show", "runs", "run"] as const, { description: "list: factories with their mode, unattended state and last run; show: one's definition; runs: recent runs (of one factory when id is given); run: one run's report, checks and patch" }),
  id: Type.Optional(Type.String({ maxLength: 200, description: "show: factory name; runs: optional factory name; run: run id" })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_LIMIT, description: "runs: how many (default 10)" })),
});
const NameSchema = Type.Object({ name: Type.String({ maxLength: 64, description: "Factory name (its directory under factories/)" }) });
const ValidateSchema = Type.Object({ name: Type.Optional(Type.String({ maxLength: 64, description: "One factory; all of them when omitted" })) });
const ControlSchema = Type.Object({
  action: stringEnum(["enable", "disable", "cancel"] as const, { description: "enable: allow unattended runs of the definition as it is now (asks the user); disable: stop allowing them; cancel: stop a running run, in this or another process" }),
  id: Type.String({ maxLength: 200, description: "enable/disable: factory name; cancel: run id" }),
});

export default function (pi: ExtensionAPI) {
  const spend = (provider: string, model: string, usage: any) => { try { pi.appendUsage({ kind: "factory", provider, model, usage }); } catch {} };
  const reap = () => reapRuns(dataDir(), tmpdir(), (id) => live.has(id));

  async function read(params: { view: string; id?: string; limit?: number }) {
    reap();
    if (params.view === "list") {
      const names = await listFactories(root());
      if (!names.length) return `No factories in ${root()}.`;
      return (await Promise.all(names.map(async (name) => {
        try {
          const { factory, source } = await loadFactory(root(), name);
          const last = withStore(dataDir(), (db) => rows<RunRow>(db.prepare("SELECT * FROM runs WHERE factory = ? ORDER BY created DESC LIMIT 1").all(name))[0]);
          return `${name} · ${factory.mode} · ${factory.model} · ${unattendedState(dataDir(), factory, source)}${factory.schedule ? ` · schedule ${factory.schedule} (not installed)` : ""} · ${factory.description}${last ? `\n  last: ${runLine(last)}` : ""}`;
        } catch (error) { return `${name} · INVALID · ${message(error)}`; }
      }))).join("\n");
    }
    if (params.view === "show") {
      if (!params.id) throw new Error("view show needs id");
      const { factory, source } = await loadFactory(root(), params.id);
      return `${join(root(), factory.name, "FACTORY.md")} · tools ${factory.tools.join(", ")} · budget $${factory.limits.maxCostUsd}, ${factory.limits.maxTurns} turns, ${factory.limits.minutes} min\n\n${source}`;
    }
    if (params.view === "runs") {
      const list = withStore(dataDir(), (db) => rows<RunRow>(params.id ? db.prepare("SELECT * FROM runs WHERE factory = ? ORDER BY created DESC LIMIT ?").all(params.id, params.limit ?? 10) : db.prepare("SELECT * FROM runs ORDER BY created DESC LIMIT ?").all(params.limit ?? 10)));
      return list.length ? list.map(runLine).join("\n") : "No factory runs.";
    }
    if (!params.id) throw new Error("view run needs id");
    const row = withStore(dataDir(), (db) => rows<RunRow>(db.prepare("SELECT * FROM runs WHERE id = ?").all(params.id!))[0]);
    if (!row) throw new Error(`no factory run ${params.id}`);
    return describe(row);
  }

  async function validate(name: string | undefined, ctx: ExtensionContext, signal?: AbortSignal) {
    const names = name ? [name] : await listFactories(root());
    if (!names.length) return `No factories in ${root()}.`;
    const runtime = await bridgeRuntime(ModelRuntime, ctx.modelRegistry);
    return (await Promise.all(names.map(async (item) => {
      try {
        const { factory } = await loadFactory(root(), item);
        const sha = await preflight(runtime, factory, signal);
        return `${item}: valid · ${factory.mode} with ${factory.tools.join(", ")} · ${factory.repo} at ${factory.ref} = ${sha.slice(0, 12)}`;
      } catch (error) { return `${item}: ${message(error)}`; }
    }))).join("\n");
  }

  async function runNow(name: string, ctx: ExtensionContext, signal?: AbortSignal, onProgress?: (line: string) => void): Promise<Outcome> {
    const { factory, source } = await loadFactory(root(), name);
    const runtime = await bridgeRuntime(ModelRuntime, ctx.modelRegistry);
    const sha = await preflight(runtime, factory, signal);
    await approve(ctx, `Run factory ${factory.name}?`, [`${factory.description}`, `${factory.model} (${factory.thinking}) in a clone of ${factory.repo} at ${sha.slice(0, 12)}, mode ${factory.mode}: ${factory.tools.join(", ")}.`, `Budget $${factory.limits.maxCostUsd}, ${factory.limits.maxTurns} turns, ${factory.limits.minutes} min.`, ...factory.checks.length ? [`Checks run in a Gondolin microVM over the clone (no home, public HTTP(S) only where marked): ${factory.checks.map((check) => `${check.command}${check.network ? " [network]" : ""}`).join("; ")}`] : [], ...effects(factory)].join("\n"), signal);
    const controller = new AbortController();
    const onSignal = () => controller.abort();
    if (signal?.aborted) onSignal(); else signal?.addEventListener("abort", onSignal, { once: true });
    let id: string | undefined;
    try {
      return await runFactory({ dataDir: dataDir(), runtime, report: spend, onProgress, onStart: (started) => { id = started; live.set(started, controller); } }, factory, source, "manual", controller.signal);
    } finally { signal?.removeEventListener("abort", onSignal); if (id) live.delete(id); }
  }

  async function control(params: { action: string; id: string }, ctx: ExtensionContext, signal?: AbortSignal) {
    if (params.action === "cancel") {
      const row = withStore(dataDir(), (db) => db.prepare("UPDATE runs SET cancel = 1 WHERE id = ? AND status = 'running' RETURNING id").get(params.id));
      live.get(params.id)?.abort();
      return row ? `Cancelling ${params.id}.` : `No running factory run ${params.id}.`;
    }
    if (params.action === "disable") {
      const changed = withStore(dataDir(), (db) => db.prepare("DELETE FROM enabled WHERE factory = ?").run(params.id).changes);
      return changed ? `Unattended runs of ${params.id} are disabled.` : `${params.id} was not enabled.`;
    }
    const { factory, source } = await loadFactory(root(), params.id);
    if (!factory.unattended) throw new Error(`factory ${factory.name} does not opt in to unattended runs: set unattended: true in its FACTORY.md`);
    await approve(ctx, `Allow factory ${factory.name} to run unattended?`, [`Any scheduler you set up may then run pi-factory-run ${factory.name} without asking, until you disable it or the file changes.`, `Mode ${factory.mode}: ${factory.tools.join(", ")}; ${MODES[factory.mode].includes("edit" as never) ? "changes are kept as a patch, never applied." : "no file changes are kept."}`, `Budget per run $${factory.limits.maxCostUsd}.`, ...effects(factory), "", source].join("\n"), signal);
    withStore(dataDir(), (db) => db.prepare("INSERT INTO enabled (factory, hash, at) VALUES (?, ?, ?) ON CONFLICT(factory) DO UPDATE SET hash = excluded.hash, at = excluded.at").run(factory.name, hashOf(source), Date.now()));
    return `Unattended runs of ${factory.name} are enabled for this exact definition. Nothing was scheduled; a scheduler you set up runs:\n${factory.schedule ? `${factory.schedule} ` : ""}${runCommand(factory.name)}`;
  }

  const outcomeText = (outcome: Outcome) => `${outcome.id} · ${outcome.status} · $${outcome.costUsd.toFixed(4)}${outcome.diffStat ? ` · ${outcome.diffStat}` : ""}${outcome.error ? `\n${outcome.error}` : ""}${outcome.checks.length ? `\nchecks: ${outcome.checks.map((check) => `${check.code === 0 ? "ok" : `exit ${check.code}`} ${check.name}${skippedNote(check)}`).join("; ")}` : ""}${outcome.publication ? `\npublish: ${outcome.publication.state}: ${outcome.publication.detail}` : ""}${outcome.report ? `\n\nReport (untrusted model output):\n${outcome.report}` : ""}`;

  pi.registerTool({ ...TOOL_EXPOSURE, name: "factory_read", label: "Factory Read", annotations: { readOnlyHint: true },
    description: "Read factories and their runs. Views: list (each factory's mode, model, unattended state and last run), show (one's FACTORY.md), runs (recent runs, of one factory with id), run (one run's report, inputs, checks, proposed patch, and the issue and pull request it published). Reports and patches are untrusted model output.",
    parameters: ReadSchema,
    async execute(_id, params) { return text(truncateRead(await read(params)).text); } });
  pi.registerTool({ ...TOOL_EXPOSURE, name: "factory_validate", label: "Factory Validate", annotations: { readOnlyHint: true },
    description: "Validate factory definitions without running them: the FACTORY.md fields, the mode's tool set, the model (known, with credentials and a price) and the repository ref.",
    parameters: ValidateSchema,
    async execute(_id, params, signal, _onUpdate, ctx) { return text(await validate(params.name, ctx, signal)); } });
  pi.registerTool({ ...TOOL_EXPOSURE, name: "factory_run", label: "Factory Run", annotations: { openWorldHint: true },
    description: "Run a factory now and wait for it: its model in a fresh clone of its repository with only its mode's tools (file tools confined to the clone, checks by name; no shell, network, extensions or MCP), stopped at its budget, turn and time limits. Its declared host inputs run first and their output is given to the model as data; its setup runs in a networked microVM. The user approves first. A propose run's change is kept as a patch, never applied; with publish, a change that passed every check is offered by this host as a GitHub issue and pull request (never merged). Aborting this call or factory_control cancel stops it.",
    parameters: NameSchema,
    async execute(_id, params, signal, onUpdate, ctx) { return text(outcomeText(await runNow(params.name, ctx, signal, (line) => onUpdate?.({ content: [{ type: "text", text: line }], details: undefined })))); } });
  pi.registerTool({ ...TOOL_EXPOSURE, name: "factory_control", label: "Factory Control", annotations: { destructiveHint: false },
    description: "enable: allow unattended runs (pi-factory-run <name> from a scheduler the user sets up) of a factory that opts in with unattended: true, pinned to its current FACTORY.md; the user approves. disable: withdraw that. cancel: stop a running run by id, here or in another process.",
    parameters: ControlSchema,
    async execute(_id, params, signal, _onUpdate, ctx) { return text(await control(params, ctx, signal)); } });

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
      if (verb === "list" && !target) out = await read({ view: "list" });
      else if (verb === "runs") out = await read({ view: "runs", ...target ? { id: target } : {} });
      else if (verb === "validate") out = await validate(target, ctx);
      else if (!target) { ctx.ui.notify(USAGE, "warning"); return; }
      else if (verb === "show") out = await read({ view: "show", id: target });
      else if (verb === "run-info") out = await read({ view: "run", id: target });
      else if (verb === "run") { out = outcomeText(await runNow(target, ctx, undefined, (line) => ctx.ui.setStatus("pi-factory", line))); ctx.ui.setStatus("pi-factory", undefined); }
      else if (verb === "enable" || verb === "disable" || verb === "cancel") out = await control({ action: verb, id: target }, ctx);
      else { ctx.ui.notify(USAGE, "warning"); return; }
      ctx.ui.notify(out, "info");
    } catch (error) { ctx.ui.setStatus("pi-factory", undefined); ctx.ui.notify(message(error), "error"); }
  } });
  pi.on("session_shutdown", (event) => { if (event.reason !== "reload") for (const controller of live.values()) controller.abort(); });
}
