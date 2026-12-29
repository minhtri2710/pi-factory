import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, calculateCost, createAssistantMessageEventStream, createProvider, fauxProvider, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { parseFactory } from "./definitions.ts";
import { withStore } from "./store.ts";

/** Boots a Gondolin microVM, which cannot nest: skipped only inside the sandbox's guest, marked by the variable only it sets. */
export const vm = { skip: process.env.PI_SANDBOX_GUEST === "1" && "boots a Gondolin microVM, which cannot nest inside the sandbox guest; runs on the host" };
export const front = (fields: string, prompt = "Look at the repo and report.") => "---\n" + fields + "\n---\n" + prompt + "\n";

/**
 * A faux model priced at cost dollars per response; a "metered" one ($100 per million tokens) that bills the estimated
 * input and its whole output cap, the most a request may cost, and records each cap; a repository with one commit; a data dir.
 */
export async function setup(cost = 0.01) {
  const faux = fauxProvider({ provider: "faux", models: [{ id: "m", cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }, { id: "free" }, { id: "metered", cost: { input: 100, output: 100, cacheRead: 100, cacheWrite: 100 } }, { id: "cached", cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } }] });
  const caps: number[] = [];
  const priced = (model: any, context: any, options: any, message: AssistantMessage): AssistantMessage => {
    if (model.id === "cached") {
      const usage = { input: 10, output: 20, cacheRead: 1000, cacheWrite: 400, totalTokens: 1430, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
      calculateCost(model, usage);
      return { ...message, usage };
    }
    if (model.id !== "metered") return { ...message, usage: { ...message.usage, cost: { ...message.usage.cost, total: cost } } };
    caps.push(options.maxTokens);
    const usage = { input: estimateContextTokens(context).tokens, output: options.maxTokens, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    calculateCost(model, usage);
    return { ...message, usage };
  };
  const streamSimple: typeof faux.provider.streamSimple = (model, context, options) => {
    const inner = faux.provider.streamSimple(model, context, options), outer = createAssistantMessageEventStream();
    void (async () => { for await (const event of inner) outer.push(event.type === "done" ? { ...event, message: priced(model, context, options, event.message) } : event.type === "error" ? { ...event, error: priced(model, context, options, event.error) } : event); })();
    return outer;
  };
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
  runtime.registerNativeProvider(createProvider({ id: "faux", auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } }, models: faux.models, api: { stream: streamSimple, streamSimple } }));
  const root = await mkdtemp(join(tmpdir(), "fx-run-"));
  const repo = join(root, "repo"), data = join(root, "data"), work = join(root, "work"), secret = join(root, "secret.txt");
  await mkdir(repo); await mkdir(work);
  await writeFile(secret, "SECRET");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q");
  await writeFile(join(repo, "a.txt"), "one\n");
  git("add", "."); git("commit", "-qm", "init");
  const reported: number[] = [], usages: any[] = [];
  return { faux, caps, usages, runtime, root, repo, data, work, secret, git, reported, deps: { dataDir: data, runtime, workRoot: work, pollMs: 20, report: (_p: string, _m: string, usage: any) => { reported.push(usage.cost.total); usages.push(usage); } } };
}

export const factoryOf = (repo: string, fields = "", mode = "observe") => parseFactory("f", front("description: d\nrepo: " + repo + "\nmode: " + mode + "\nmodel: faux/m\nlimits: { maxCostUsd: 1, maxTurns: 5 }" + fields));
export const row = (data: string, id: string) => withStore(data, (db) => ({ ...(db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as object) })) as any;
export const B = String.fromCharCode(96);
