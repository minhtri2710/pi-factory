import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type AssistantMessage, calculateCost, createAssistantMessageEventStream, createProvider, fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { parseFactory } from "./definitions.ts";
import { hashOf, runFactory } from "./runner.ts";
import { withStore } from "./store.ts";
import { Sandbox } from "@minhtri2710/pi-durable-shared/sandbox";
import { runUnattended, unattendedRefusal } from "./unattended.ts";

const front = (fields: string, prompt = "Look at the repo and report.") => "---\n" + fields + "\n---\n" + prompt + "\n";
const OBSERVE = "description: Audit\nrepo: /tmp/r\nmode: observe\nmodel: faux/m\nlimits: { maxCostUsd: 1 }";

test("FACTORY.md: the mode decides the tools, and unknown or unsafe settings are errors", () => {
  const factory = parseFactory("audit", front(OBSERVE));
  assert.deepEqual([factory.mode, factory.tools, factory.ref, factory.unattended, factory.limits], ["observe", ["read", "grep", "find", "ls"], "HEAD", false, { maxCostUsd: 1, maxTurns: 40, minutes: 30, checkMinutes: 10 }]);
  const verify = parseFactory("v", front(OBSERVE.replace("observe", "verify") + "\nchecks: [{ name: test, command: npm test }]\ntools: [read, run_check]"));
  assert.deepEqual(verify.tools, ["read", "run_check"]);
  const bad: [string, RegExp][] = [
    [OBSERVE + "\ntools: [read, bash]", /tool bash is not allowed in mode observe/],
    [OBSERVE.replace("observe", "verify") + "\ntools: [write]\nchecks: [{ name: t, command: x }]", /tool write is not allowed in mode verify/],
    [OBSERVE.replace("observe", "deploy"), /mode must be one of observe, verify, propose/],
    [OBSERVE.replace("observe", "verify"), /needs at least one check/],
    [OBSERVE + "\nchecks: [{ name: t, command: x }]", /mode observe runs no checks/],
    [OBSERVE.replace("/tmp/r", "relative"), /absolute/],
    [OBSERVE.replace("{ maxCostUsd: 1 }", "{ maxTurns: 3 }"), /maxCostUsd must be a number/],
    [OBSERVE + "\nschedule: 0 3 * * *", /schedule needs unattended: true/],
    [OBSERVE + "\nunattended: true\nschedule: every night", /five-field cron/],
    [OBSERVE + "\npush: true", /unknown field push/],
    [OBSERVE + "\nref: --upload-pack=x", /ref must not start with -/],
  ];
  for (const [fields, error] of bad) assert.throws(() => parseFactory("f", front(fields)), error, fields);
  assert.throws(() => parseFactory("f", "no frontmatter"), /must start with ---/);
  assert.throws(() => parseFactory("Bad", front(OBSERVE)), /lowercase/);
});

/**
 * A faux model priced at cost dollars per response; a "metered" one ($100 per million tokens) that bills the estimated
 * input and its whole output cap, the most a request may cost, and records each cap; a repository with one commit; a data dir.
 */
async function setup(cost = 0.01) {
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
const factoryOf = (repo: string, fields = "", mode = "observe") => parseFactory("f", front("description: d\nrepo: " + repo + "\nmode: " + mode + "\nmodel: faux/m\nlimits: { maxCostUsd: 1, maxTurns: 5 }" + fields));
const row = (data: string, id: string) => withStore(data, (db) => ({ ...(db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as object) })) as any;

test("an observe run reads its clone, cannot reach outside it or use tools it was not given, and leaves the repository untouched", async () => {
  const s = await setup();
  try {
    s.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("read", { path: "a.txt" }), fauxToolCall("read", { path: s.secret }), fauxToolCall("bash", { command: "touch /tmp/pwned" }), fauxToolCall("write", { path: "b.txt", content: "x" })], { stopReason: "toolUse" }),
      (context: any) => {
        const results = context.messages.filter((m: any) => m.role === "toolResult").map((m: any) => [m.toolName, m.isError, JSON.stringify(m.content)]);
        assert.match(results[0][2], /one/);
        assert.deepEqual(results.slice(1).map((r: any) => [r[0], r[1]]), [["read", true], ["bash", true], ["write", true]]);
        assert.match(results[1][2], /outside the workspace/);
        assert.doesNotMatch(JSON.stringify(results), /SECRET/);
        return fauxAssistantMessage("All good: a.txt says one.");
      },
    ]);
    const factory = factoryOf(s.repo);
    const outcome = await runFactory(s.deps, factory, "SOURCE", "manual");
    assert.equal(outcome.status, "done", outcome.error);
    assert.equal(outcome.report, "All good: a.txt says one.");
    assert.equal(outcome.diffStat, "no changes");
    const stored = row(s.data, outcome.id);
    assert.deepEqual([stored.status, stored.trigger, stored.source, stored.sha, stored.tool_calls, stored.tool_errors, stored.turns], ["done", "manual", "SOURCE", s.git("rev-parse", "HEAD"), 4, 3, 2]);
    assert.equal(Number(stored.cost.toFixed(2)), 0.02);
    assert.deepEqual(s.reported.map((cost) => Number(cost.toFixed(2))), [0.02], "usage is reported once per run");
    assert.deepEqual(await readdir(s.work), [], "the clone is removed");
    assert.equal(s.git("status", "--porcelain"), "");
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

test("a propose run keeps its change as a patch and runs its checks; the agent runs checks only by name", async () => {
  const s = await setup();
  try {
    // Calls of one message may run at once: the write is its own turn so the check sees it.
    s.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("write", { path: "b.txt", content: "two\n" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("run_check", { name: "has-b" }), fauxToolCall("run_check", { name: "rm -rf /" }), fauxToolCall("write", { path: ".git/hooks/post-checkout", content: "evil" })], { stopReason: "toolUse" }),
      (context: any) => {
        const results = context.messages.filter((m: any) => m.role === "toolResult");
        assert.equal(results[0].isError, false);
        assert.match(JSON.stringify(results[1].content), /has-b exited 0/);
        assert.equal(results[2].isError, true, "a check that is not declared cannot run");
        assert.match(JSON.stringify(results[3].content), /in \.git/);
        return fauxAssistantMessage("Added b.txt.");
      },
    ]);
    const factory = factoryOf(s.repo, "\nchecks: [{ name: has-b, command: test -f b.txt }, { name: never, command: 'false' }]", "propose");
    const outcome = await runFactory(s.deps, factory, "S", "manual");
    assert.equal(outcome.status, "done", outcome.error ?? JSON.stringify(outcome));
    assert.deepEqual(outcome.checks.map((check) => [check.name, check.code]), [["has-b", 0], ["never", 1]]);
    const stored = row(s.data, outcome.id);
    assert.match(stored.patch, /\+\+\+ b\/b\.txt\n@@ -0,0 \+1 @@\n\+two/);
    assert.equal(s.git("status", "--porcelain"), "", "the patch is not applied to the repository");
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

/** A listener on localhost, a fake home with a secret, and a credential variable: what a sandboxed check must not reach. */
const fetch = "curl -sSf -o /dev/null --max-time 15 https://registry.npmjs.org/-/ping";
async function escapeTargets(root: string) {
  const server = createServer((socket) => socket.end("hello")).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const port = (server.address() as { port: number }).port;
  const key = join(root, "home", ".ssh", "id_ed25519"), outside = join(root, "escaped.txt");
  await mkdir(join(root, "home", ".ssh"), { recursive: true });
  await writeFile(key, "PRIVATE KEY");
  process.env.FAKE_API_KEY = "sk-secret";
  const connect = `node -e 'require("net").connect(${port}, "127.0.0.1").on("data", () => process.exit(0)).on("error", () => process.exit(7)); setTimeout(() => process.exit(8), 3000)'`;
  return { server, key, outside, connect, close: () => { server.close(); delete process.env.FAKE_API_KEY; } };
}

test("checks run sandboxed: no writes outside the clone or to its .git, no home secrets, credentials or host loopback, network only when allowed", async () => {
  const s = await setup();
  const t = await escapeTargets(s.root);
  try {
    s.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("run_check", { name: "write-out" }), fauxToolCall("run_check", { name: "read-key" })], { stopReason: "toolUse" }),
      (context: any) => {
        const results = context.messages.filter((m: any) => m.role === "toolResult").map((m: any) => JSON.stringify(m.content));
        assert.match(results[0], /write-out exited [1-9]/);
        assert.match(results[1], /read-key exited [1-9]/);
        assert.doesNotMatch(results.join(""), /PRIVATE KEY/);
        return fauxAssistantMessage("checked");
      },
    ]);
    const checks = [
      ["normal", "git status --short && node -e 'require(\"fs\").writeFileSync(\"built.txt\", \"ok\")' && test -f built.txt && echo x > $TMPDIR/scratch"],
      ["write-out", `echo x > ${t.outside}`],
      ["read-key", `cat ${t.key}`],
      ["env", 'test -z "$FAKE_API_KEY"'],
      ["git-config", "git config core.fsmonitor 'touch /tmp/pwned'"],
      ["net", t.connect],
      ["https", fetch],
    ];
    const fields = "\nchecks:\n" + checks.map(([name, command]) => `  - name: ${name}\n    command: ${JSON.stringify(command)}\n`).join("") + `  - name: https-allowed\n    command: ${JSON.stringify(fetch)}\n    network: true\n  - name: loopback-allowed\n    command: ${JSON.stringify(t.connect)}\n    network: true\n`;
    const outcome = await runFactory(s.deps, factoryOf(s.repo, fields, "verify"), "S", "manual");
    assert.equal(outcome.status, "error", "the verify run's normal check left built.txt, which verify mode discards");
    assert.deepEqual(outcome.checks.map((check) => [check.name, check.code === 0]), [["normal", true], ["write-out", false], ["read-key", false], ["env", true], ["git-config", false], ["net", false], ["https", false], ["https-allowed", true], ["loopback-allowed", false]], JSON.stringify(outcome.checks));
    assert.match(outcome.checks[1]!.output, /can't create/);
    assert.equal(existsSync(t.outside), false);
  } finally { t.close(); await rm(s.root, { recursive: true, force: true }); }
});

test("where commands cannot be sandboxed they are refused, never run unconfined", async () => {
  const s = await setup();
  const runner = process.env.GONDOLIN_KRUN_RUNNER;
  const marker = join(s.root, "ran.txt");
  process.env.GONDOLIN_KRUN_RUNNER = "/nonexistent/gondolin-krun-runner";
  const sandbox = new Sandbox({ work: s.repo, gitDir: join(s.repo, ".git"), scratch: s.root }, { network: false });
  try {
    await assert.rejects(sandbox.run(`touch ${marker}`, { timeoutMs: 5000 }));
    const outcome = await runFactory(s.deps, factoryOf(s.repo, `\nchecks: [{ name: t, command: touch ${marker} }]`, "verify"), "S", "manual");
    assert.equal(outcome.status, "error");
    assert.match(outcome.error!, /its checks cannot run: .*refused/);
    assert.equal(existsSync(marker), false);
    assert.equal(s.faux.state.callCount, 0, "nothing was spent");
  } finally { await sandbox.close(); if (runner === undefined) delete process.env.GONDOLIN_KRUN_RUNNER; else process.env.GONDOLIN_KRUN_RUNNER = runner; await rm(s.root, { recursive: true, force: true }); }
});

test("budget, turn limit, a model without price, and a cancel stored by another process each stop a run", async () => {
  const s = await setup(0.6);
  try {
    const loop = () => fauxAssistantMessage([fauxToolCall("ls", {})], { stopReason: "toolUse" });
    s.faux.setResponses([loop(), loop(), loop()]);
    assert.equal((await runFactory(s.deps, factoryOf(s.repo), "S", "manual")).status, "budget");
    s.faux.setResponses([]);
  } finally { await rm(s.root, { recursive: true, force: true }); }
  const t = await setup(0.001);
  try {
    const loop = () => fauxAssistantMessage([fauxToolCall("ls", {})], { stopReason: "toolUse" });
    t.faux.setResponses(Array.from({ length: 8 }, loop));
    assert.equal((await runFactory(t.deps, factoryOf(t.repo), "S", "manual")).status, "turn_limit");
    const unknown = await runFactory(t.deps, { ...factoryOf(t.repo), model: "nope/x" }, "S", "manual");
    assert.deepEqual([unknown.status, /nope\/x is not known/.test(unknown.error!)], ["error", true]);
    const unpriced = await runFactory(t.deps, { ...factoryOf(t.repo), model: "faux/free" }, "S", "manual");
    assert.match(unpriced.error!, /faux\/free has no catalog price/);
    assert.equal(t.faux.state.callCount, 8 - t.faux.getPendingResponseCount(), "refused runs called no model");
    const badRef = await runFactory(t.deps, { ...factoryOf(t.repo), ref: "no-such-branch" }, "S", "manual");
    assert.match(badRef.error!, /does not resolve no-such-branch/);
    // Another process asks to cancel through the store; the run sees it while its agent is busy.
    t.faux.setResponses([fauxAssistantMessage([fauxToolCall("run_check", { name: "slow" })], { stopReason: "toolUse" })]);
    let id = "";
    const running = runFactory({ ...t.deps, onStart: (started) => { id = started; } }, factoryOf(t.repo, "\nchecks: [{ name: slow, command: sleep 30 }]", "verify"), "S", "manual");
    while (!id) await new Promise((resolve) => setTimeout(resolve, 10));
    await new Promise((resolve) => setTimeout(resolve, 300));
    const started = Date.now();
    withStore(t.data, (db) => db.prepare("UPDATE runs SET cancel = 1 WHERE id = ?").run(id));
    const outcome = await running;
    assert.equal(outcome.status, "cancelled");
    assert.ok(Date.now() - started < 5000, "the check's sleep was killed");
    assert.deepEqual(await readdir(t.work), []);
  } finally { await rm(t.root, { recursive: true, force: true }); }
});

test("each request's output is capped to what the budget has left, and one the budget cannot cover is not sent", async () => {
  const s = await setup();
  try {
    const loop = () => fauxAssistantMessage([fauxToolCall("ls", {})], { stopReason: "toolUse" });
    s.faux.setResponses(Array.from({ length: 10 }, loop));
    const outcome = await runFactory(s.deps, { ...factoryOf(s.repo), model: "faux/metered", limits: { maxCostUsd: 0.5, maxTurns: 20, minutes: 5, checkMinutes: 1 } }, "S", "manual");
    assert.equal(outcome.status, "budget", outcome.error);
    assert.match(outcome.error!, /leaves no room for an answer/);
    assert.ok(s.caps.length >= 1 && s.caps.every((cap) => cap < 16384), `every request was capped below the model's 16384: ${s.caps}`);
    assert.ok(s.caps.every((cap, i) => i === 0 || cap < s.caps[i - 1]!), "the cap shrinks as the budget is spent");
    assert.equal(s.faux.state.callCount, s.caps.length, "the refused request never reached the provider");
    assert.ok(outcome.costUsd <= 0.5, `spent $${outcome.costUsd} of $0.5 although every response used its whole cap`);
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

test("a run sums every usage field and cost category, stores them and reports them once", async () => {
  const s = await setup();
  try {
    s.faux.setResponses([fauxAssistantMessage([fauxToolCall("ls", {})], { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
    const outcome = await runFactory(s.deps, { ...factoryOf(s.repo), model: "faux/cached" }, "S", "manual");
    assert.equal(outcome.status, "done", outcome.error);
    assert.equal(s.usages.length, 1, "usage is reported once per run");
    const [usage] = s.usages;
    const per = { input: 10 * 3e-6, output: 20 * 15e-6, cacheRead: 1000 * 0.3e-6, cacheWrite: 400 * 3.75e-6 };
    const round = (value: number) => Number(value.toFixed(9));
    assert.deepEqual([usage.input, usage.output, usage.cacheRead, usage.cacheWrite, usage.totalTokens], [20, 40, 2000, 800, 2860]);
    assert.deepEqual(Object.fromEntries(Object.entries(usage.cost).map(([key, value]) => [key, round(value as number)])), { input: round(2 * per.input), output: round(2 * per.output), cacheRead: round(2 * per.cacheRead), cacheWrite: round(2 * per.cacheWrite), total: round(2 * (per.input + per.output + per.cacheRead + per.cacheWrite)) });
    const stored = row(s.data, outcome.id);
    assert.deepEqual([stored.input, stored.output, stored.cache_read, stored.cache_write], [20, 40, 2000, 800]);
    assert.deepEqual([stored.cost, stored.cost_input, stored.cost_output, stored.cost_cache_read, stored.cost_cache_write].map(round), [usage.cost.total, usage.cost.input, usage.cost.output, usage.cost.cacheRead, usage.cost.cacheWrite].map(round));
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

test("an unattended run needs the definition's opt-in, a person's enable, and the exact enabled definition", async () => {
  const s = await setup();
  const agentDir = join(s.root, "agent"), dir = join(agentDir, "factories", "nightly");
  try {
    await mkdir(dir, { recursive: true });
    const write = (fields: string) => writeFile(join(dir, "FACTORY.md"), front("description: d\nrepo: " + s.repo + "\nmode: observe\nmodel: faux/m\nlimits: { maxCostUsd: 1 }" + fields));
    const go = () => runUnattended(agentDir, "nightly", { runtime: s.runtime, workRoot: s.work });
    await write("");
    await assert.rejects(go(), /does not opt in/);
    await write("\nunattended: true\nschedule: 0 3 * * *");
    await assert.rejects(go(), /not enabled/);
    const source = execFileSync("cat", [join(dir, "FACTORY.md")], { encoding: "utf8" });
    withStore(join(agentDir, "factories"), (db) => db.prepare("INSERT INTO enabled (factory, hash, at) VALUES ('nightly', ?, 0)").run(hashOf(source)));
    s.faux.setResponses([fauxAssistantMessage("nothing to report")]);
    const outcome = await go();
    assert.equal(outcome.status, "done");
    assert.equal(row(join(agentDir, "factories"), outcome.id).trigger, "unattended");
    await write("\nunattended: true\nschedule: 0 3 * * *\ntools: [read]");
    await assert.rejects(go(), /changed since it was enabled/);
    const factory = parseFactory("nightly", source);
    withStore(join(agentDir, "factories"), (db) => db.prepare("INSERT INTO runs (id, factory, trigger, status, created, pid, source, model) VALUES ('x', 'nightly', 'manual', 'running', 0, ?, 'S', 'faux/m')").run(process.pid));
    assert.match(unattendedRefusal(join(agentDir, "factories"), factory, source)!, /already running \(x\)/);
    assert.equal(s.faux.state.callCount, 1, "only the allowed run called the model");
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

test("pi-factory-run refuses a factory that is not enabled, with exit 2, before any model call", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "fx-bin-"));
  try {
    await mkdir(join(agentDir, "factories", "nightly"), { recursive: true });
    await writeFile(join(agentDir, "factories", "nightly", "FACTORY.md"), front("description: d\nrepo: /nonexistent\nmode: observe\nmodel: faux/m\nunattended: true\nlimits: { maxCostUsd: 1 }"));
    const result = spawnSync(process.execPath, [join(import.meta.dirname, "run.ts"), "nightly"], { env: { ...process.env, PI_CODING_AGENT_DIR: agentDir }, encoding: "utf8" });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /not enabled for unattended runs/);
    assert.equal(spawnSync(process.execPath, [join(import.meta.dirname, "run.ts")], { encoding: "utf8" }).status, 2);
  } finally { await rm(agentDir, { recursive: true, force: true }); }
});
