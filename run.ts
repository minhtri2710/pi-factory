#!/usr/bin/env node
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { headlessRuntime, runUnattended } from "./unattended.ts";

/**
 * pi-factory-run <factory>: one unattended run, for a scheduler a person sets up (nothing here installs one). Exits 0
 * when the run is done, 1 when it ended otherwise, 2 when it was refused or could not start. SIGINT and SIGTERM cancel it.
 */
const [name, ...rest] = process.argv.slice(2);
if (!name || rest.length) { console.error("Usage: pi-factory-run <factory>"); process.exit(2); }
const controller = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => controller.abort());
try {
  const agentDir = getAgentDir();
  const outcome = await runUnattended(agentDir, name, { runtime: await headlessRuntime(agentDir), onProgress: (line) => console.error(line) }, controller.signal);
  console.log(`${outcome.id} ${outcome.status} $${outcome.costUsd.toFixed(4)}${outcome.error ? ` · ${outcome.error}` : ""}`);
  process.exit(outcome.status === "done" ? 0 : 1);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}
