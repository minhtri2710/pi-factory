import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import { createAgentSession, type ModelRuntime, SessionManager, SettingsManager, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { budgetedStream } from "@minhtri2710/pi-durable-shared/budget";
import { git, run } from "@minhtri2710/pi-durable-shared/command";
import { addUsage, EMPTY_LOADER, runtimeModel, zeroUsage } from "@minhtri2710/pi-durable-shared/isolated-session";
import { cloneWorkspace, Sandbox, sandboxProblem, workspaceGit } from "@minhtri2710/pi-durable-shared/sandbox";
import { confinedTool, FILE_TOOLS } from "@minhtri2710/pi-durable-shared/workspace-tools";
import type { Check, Factory } from "./definitions.ts";
import { rows, withStore } from "./store.ts";

export type RunStatus = "running" | "done" | "error" | "budget" | "turn_limit" | "timeout" | "cancelled" | "interrupted";
export type CheckResult = { name: string; code: number; timedOut: boolean; output: string };
export type Outcome = { id: string; status: RunStatus; costUsd: number; checks: CheckResult[]; report?: string; diffStat?: string; error?: string };
export type RunDeps = {
  dataDir: string;
  runtime: ModelRuntime;
  /** Where clones are made; the system temp directory by default. */
  workRoot?: string;
  report?: (provider: string, model: string, usage: Usage) => void;
  onProgress?: (line: string) => void;
  /** Called with the run's id once it is stored, before anything runs. */
  onStart?: (id: string) => void;
  /** How often a run looks for a cancel another process stored; tests shorten it. */
  pollMs?: number;
};

const MAX_REPORT = 20_000, MAX_PATCH = 1024 * 1024;
export const hashOf = (source: string) => createHash("sha256").update(source).digest("hex");
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const clip = (value: string, max: number) => value.length > max ? `${value.slice(0, max - 1)}…` : value;



/**
 * Everything a run needs, checked before anything is spent: the model is known, has credentials and a catalog price (the
 * budget is enforced on it), its checks can run in a Gondolin microVM on this host, and the repository resolves the ref to a commit.
 * Returns the commit.
 */
export async function preflight(runtime: ModelRuntime, factory: Factory, signal?: AbortSignal) {
  const problems: string[] = [];
  const model = runtimeModel(runtime, factory.model);
  if (!model) problems.push(`model ${factory.model} is not known`);
  else {
    if (!(await runtime.checkAuth(model.provider, { signal }))) problems.push(`model ${factory.model} has no credentials`);
    if (!(model.cost.input + model.cost.output > 0)) problems.push(`model ${factory.model} has no catalog price, so the budget cannot be enforced`);
  }
  const unconfined = factory.checks.length ? await sandboxProblem() : undefined;
  if (unconfined) problems.push(`its checks cannot run: ${unconfined}`);
  const resolved = await run("git", ["-C", factory.repo, "rev-parse", "--verify", "--quiet", "--end-of-options", `${factory.ref}^{commit}`], { cwd: tmpdir(), signal, timeoutMs: 30_000 }).catch((error) => ({ code: 1, output: message(error), timedOut: false }));
  const sha = resolved.output.trim();
  if (resolved.code !== 0 || !/^[0-9a-f]{40}$/.test(sha)) problems.push(`${factory.repo} does not resolve ${factory.ref} to a commit`);
  if (problems.length) throw new Error(`factory ${factory.name} cannot run:\n- ${problems.join("\n- ")}`);
  return sha;
}

/** Marks runs whose process is gone as interrupted. */
export function reapRuns(dataDir: string, live: (id: string) => boolean) {
  withStore(dataDir, (db) => {
    for (const row of rows<{ id: string; pid: number }>(db.prepare("SELECT id, pid FROM runs WHERE status = 'running'").all())) {
      let alive = row.pid === process.pid ? live(row.id) : true;
      if (row.pid !== process.pid) try { process.kill(row.pid, 0); } catch (error: any) { alive = error.code === "EPERM"; }
      if (!alive) db.prepare("UPDATE runs SET status = 'interrupted', ended = ?, error = 'the process running it ended' WHERE id = ?").run(Date.now(), row.id);
    }
  });
}

/** A run's two sandboxes over its workspace (see sandbox.ts), each booted by its first check: offline and with public HTTP(S). */
type Boxes = { offline: Sandbox; online: Sandbox };

/** Runs a declared check in the sandbox its `network` asks for: the agent may have edited what it runs. */
const runCheck = (factory: Factory, check: Check, boxes: Boxes, signal?: AbortSignal) =>
  (check.network ? boxes.online : boxes.offline).run(check.command, { signal, timeoutMs: factory.limits.checkMinutes * 60_000 });

/** The tool that runs one of the factory's declared checks by name in the workspace: the agent cannot run anything else. */
function checkTool(factory: Factory, boxes: Boxes): ToolDefinition<any, any> {
  const names = factory.checks.map((check) => check.name);
  return {
    name: "run_check", label: "Run Check",
    description: `Run one of this factory's checks in the workspace and get its exit code and the end of its output. Checks: ${factory.checks.map((check) => `${check.name} (${check.command})`).join("; ")}.`,
    parameters: Type.Object({ name: Type.Union(names.map((name) => Type.Literal(name))) }),
    async execute(_id, params: { name: string }, signal) {
      const check = factory.checks.find((item) => item.name === params.name);
      if (!check) throw new Error(`no check ${params.name}`);
      const result = await runCheck(factory, check, boxes, signal);
      return { content: [{ type: "text" as const, text: `${check.name} exited ${result.code}${result.timedOut ? " (timed out)" : ""}\n${result.output.slice(-4000)}` }], details: undefined };
    },
  };
}

/**
 * Runs a factory once: a fresh clone of its repository at the resolved commit (no remote, hooks off), an SDK session with
 * no extensions, skills or context files and exactly the factory's tools, each file tool confined to the clone and each check run in a Gondolin microVM. The
 * session's tool set is checked before the prompt; any tool beyond the factory's fails the run. The run stops at the
 * budget, turn and time limits, on `signal`, or when another process stores a cancel. Then the harness runs every
 * declared check; a propose run keeps its change as a patch. The clone is removed; the run's record holds the outcome.
 */
export async function runFactory(deps: RunDeps, factory: Factory, source: string, trigger: "manual" | "unattended", signal?: AbortSignal): Promise<Outcome> {
  const id = `${factory.name}-${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 12)}-${crypto.randomUUID().slice(0, 6)}`;
  const started = Date.now();
  withStore(deps.dataDir, (db) => db.prepare("INSERT INTO runs (id, factory, trigger, status, created, pid, source, model) VALUES (?, ?, ?, 'running', ?, ?, ?, ?)").run(id, factory.name, trigger, started, process.pid, source, factory.model));
  deps.onStart?.(id);
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  if (signal?.aborted) onSignal(); else signal?.addEventListener("abort", onSignal, { once: true });
  const poll = setInterval(() => {
    try { if (withStore(deps.dataDir, (db) => (db.prepare("SELECT cancel FROM runs WHERE id = ?").get(id) as { cancel: number } | undefined)?.cancel)) controller.abort(); } catch {}
  }, deps.pollMs ?? 1000);
  const checks: CheckResult[] = [];
  let status: RunStatus | undefined, stop: RunStatus | undefined, error: string | undefined, report: string | undefined, patch: string | undefined, diffStat: string | undefined, sha: string | undefined;
  let turns = 0, toolCalls = 0, toolErrors = 0, usage = zeroUsage();
  const workspace = await mkdtemp(join(deps.workRoot ?? tmpdir(), "pi-factory-"));
  const agentDir = await mkdtemp(join(deps.workRoot ?? tmpdir(), "pi-factory-agent-"));
  let boxes: Boxes | undefined;
  try {
    sha = await preflight(deps.runtime, factory, controller.signal);
    const model = runtimeModel(deps.runtime, factory.model)!;
    withStore(deps.dataDir, (db) => db.prepare("UPDATE runs SET sha = ? WHERE id = ?").run(sha!, id));
    deps.onProgress?.(`${id}: cloning ${factory.repo} at ${sha.slice(0, 12)}`);
    const ws = await cloneWorkspace(factory.repo, sha, workspace, controller.signal);
    const clone = ws.work;
    const made = boxes = { offline: new Sandbox(ws, { network: false }), online: new Sandbox(ws, { network: true }) };
    const custom = factory.tools.map((name) => FILE_TOOLS.includes(name) ? confinedTool(name, made.offline) : checkTool(factory, made));
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: true, maxRetries: 2 }, cacheWarming: "off" } as Parameters<typeof SettingsManager.inMemory>[0]);
    const { session } = await createAgentSession({ cwd: clone, agentDir, model, thinkingLevel: factory.thinking, modelRuntime: deps.runtime, resourceLoader: EMPTY_LOADER, tools: factory.tools, customTools: custom, sessionManager: SessionManager.inMemory(clone), settingsManager });
    try {
      const extra = session.getAllTools().map((tool) => tool.name).filter((name) => !factory.tools.includes(name));
      if (extra.length) throw new Error(`the session offers tools the factory does not allow: ${extra.join(", ")}`);
      const halt = (reason: RunStatus) => { stop ??= reason; void session.abort(); };
      session.agent.streamFunction = budgetedStream(session.agent.streamFunction, () => factory.limits.maxCostUsd - usage.cost.total, (reason) => { error ??= reason; halt("budget"); });
      const onAbort = () => halt("cancelled");
      if (controller.signal.aborted) onAbort(); else controller.signal.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => halt("timeout"), factory.limits.minutes * 60_000);
      const unsubscribe = session.subscribe((event: any) => {
        if (event.type === "message_end" && event.message.role === "assistant") {
          turns++;
          if (event.message.usage) usage = addUsage(usage, event.message.usage);
          if (event.message.stopReason === "error") error = event.message.errorMessage;
          if (usage.cost.total >= factory.limits.maxCostUsd) halt("budget");
          else if (turns >= factory.limits.maxTurns && event.message.stopReason === "toolUse") halt("turn_limit");
        } else if (event.type === "tool_execution_end") { toolCalls++; if (event.isError) toolErrors++; }
      });
      deps.onProgress?.(`${id}: running ${factory.model}`);
      try { if (!stop) await session.prompt(factory.prompt); }
      catch (cause) { if (!stop) error = message(cause); }
      finally { clearTimeout(timer); controller.signal.removeEventListener("abort", onAbort); unsubscribe(); }
      const last = [...session.messages].reverse().find((item: any) => item.role === "assistant") as any;
      report = last ? clip((last.content as any[]).filter((part) => part.type === "text").map((part) => part.text).join("\n").trim(), MAX_REPORT) || undefined : undefined;
      if (usage.totalTokens || usage.cost.total) deps.report?.(model.provider, model.id, usage);
    } finally { session.dispose(); }
    if (stop !== "cancelled") {
      for (const check of factory.checks) {
        deps.onProgress?.(`${id}: check ${check.name}`);
        const result = await runCheck(factory, check, boxes, controller.signal);
        checks.push({ name: check.name, code: result.code, timedOut: result.timedOut, output: result.output.slice(-2000) });
      }
      // Ends whatever the checks left running before host git reads the workspace.
      await Promise.all([boxes.offline.close(), boxes.online.close()]);
      await git(workspace, workspaceGit(ws, ["add", "-A"]), controller.signal);
      diffStat = (await git(workspace, workspaceGit(ws, ["diff", "--cached", "--shortstat", "HEAD"]), controller.signal)).trim() || "no changes";
      if (factory.mode === "propose" && diffStat !== "no changes") {
        const diff = await run("git", workspaceGit(ws, ["diff", "--cached", "--binary", "HEAD"]), { cwd: workspace, signal: controller.signal, timeoutMs: 120_000, maxBytes: MAX_PATCH + 1 });
        if (diff.output.length > MAX_PATCH) error ??= `the change is over ${MAX_PATCH} bytes; only its summary is kept`;
        else patch = diff.output;
      } else if (factory.mode !== "propose" && diffStat !== "no changes") error ??= `mode ${factory.mode} changed files (${diffStat}); the change was discarded`;
    }
    status = stop ?? (error ? "error" : "done");
  } catch (cause) {
    status = controller.signal.aborted ? "cancelled" : "error";
    error ??= message(cause);
  } finally {
    clearInterval(poll);
    signal?.removeEventListener("abort", onSignal);
    if (boxes) await Promise.allSettled([boxes.offline.close(), boxes.online.close()]);
    await Promise.allSettled([rm(workspace, { recursive: true, force: true }), rm(agentDir, { recursive: true, force: true })]);
  }
  withStore(deps.dataDir, (db) => db.prepare("UPDATE runs SET status = ?, ended = ?, turns = ?, tool_calls = ?, tool_errors = ?, input = ?, output = ?, cache_read = ?, cache_write = ?, cost = ?, cost_input = ?, cost_output = ?, cost_cache_read = ?, cost_cache_write = ?, checks = ?, report = ?, patch = ?, diff_stat = ?, error = ? WHERE id = ?")
    .run(status!, Date.now(), turns, toolCalls, toolErrors, usage.input, usage.output, usage.cacheRead, usage.cacheWrite, usage.cost.total, usage.cost.input, usage.cost.output, usage.cost.cacheRead, usage.cost.cacheWrite, JSON.stringify(checks), report ?? null, patch ?? null, diffStat ?? null, error ?? null, id));
  return { id, status: status!, costUsd: usage.cost.total, checks, ...(report ? { report } : {}), ...(diffStat ? { diffStat } : {}), ...(error ? { error } : {}) };
}
