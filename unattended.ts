import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { factoriesDir, type Factory, loadFactory } from "./definitions.ts";
import { hashOf, isRunLive, type Outcome, reapRuns, runFactory, type RunDeps } from "./runner.ts";
import { withStore } from "./store.ts";

export const dataDirOf = (agentDir: string) => factoriesDir(agentDir);

/**
 * Why a factory may not run unattended now, or nothing when it may: its definition opts in with unattended: true, a
 * person enabled it, and the definition is byte for byte the one they enabled (any edit needs enabling again), and no
 * run of it is in progress.
 */
export function unattendedRefusal(dataDir: string, factory: Factory, source: string): string | undefined {
  if (!factory.unattended) return `factory ${factory.name} does not opt in to unattended runs (unattended: true)`;
  return withStore(dataDir, (db) => {
    const enabled = db.prepare("SELECT hash FROM enabled WHERE factory = ?").get(factory.name) as { hash: string } | undefined;
    if (!enabled) return `factory ${factory.name} is not enabled for unattended runs (/factory enable ${factory.name})`;
    if (enabled.hash !== hashOf(source)) return `factory ${factory.name} changed since it was enabled; review it and enable it again`;
    const running = db.prepare("SELECT id FROM runs WHERE factory = ? AND status = 'running'").get(factory.name) as { id: string } | undefined;
    if (running) return `factory ${factory.name} is already running (${running.id})`;
    return undefined;
  });
}

/** The unattended state list shows: manual only, not enabled, changed since enabled, or enabled. */
export function unattendedState(dataDir: string, factory: Factory, source: string) {
  if (!factory.unattended) return "manual only";
  const enabled = withStore(dataDir, (db) => db.prepare("SELECT hash FROM enabled WHERE factory = ?").get(factory.name) as { hash: string } | undefined);
  return !enabled ? "unattended: not enabled" : enabled.hash === hashOf(source) ? "unattended: enabled" : "unattended: changed since enabled";
}
/** The command a scheduler runs for one unattended run of `name`. */
export const runCommand = (name: string) => `${process.execPath} ${fileURLToPath(new URL("./run.ts", import.meta.url))} ${name}`;

/** Runs a factory with no person present, as a scheduler would: refused unless unattendedRefusal allows it. */
export async function runUnattended(agentDir: string, name: string, deps: Omit<RunDeps, "dataDir">, signal?: AbortSignal): Promise<Outcome> {
  const dataDir = dataDirOf(agentDir);
  reapRuns(dataDir, deps.workRoot ?? tmpdir(), isRunLive);
  const { factory, source } = await loadFactory(factoriesDir(agentDir), name);
  const refusal = unattendedRefusal(dataDir, factory, source);
  if (refusal) throw new Error(refusal);
  return await runFactory({ ...deps, dataDir }, factory, source, "unattended", signal);
}

/** The model runtime of a headless run: Pi's own credentials and models.json under the agent dir, no catalog refresh. */
export async function headlessRuntime(agentDir: string) {
  return await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json"), refreshOnCreate: false });
}
