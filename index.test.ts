import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxProvider, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { RELOAD_GRACE_MS } from "@minhtri2710/pi-durable-shared/reload-grace";
import extension from "./index.ts";
import { withStore } from "./store.ts";

/** Boots a Gondolin microVM, which cannot nest: skipped only inside the sandbox's guest, marked by the variable only it sets. */
const vm = { skip: process.env.PI_SANDBOX_GUEST === "1" && "boots a Gondolin microVM, which cannot nest inside the sandbox guest; runs on the host" };

/** The extension against a temporary agent dir holding one factory over a fresh repository, with a priced faux model. */
async function load(options: { hasUI: boolean; confirm?: boolean; fields?: string }) {
  const agentDir = await mkdtemp(join(tmpdir(), "fx-ext-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const repo = join(agentDir, "repo");
  await mkdir(repo);
  execFileSync("sh", ["-c", "git init -q && echo a > a && git add . && git -c user.email=t@t -c user.name=t -c commit.gpgsign=false -c core.hooksPath=/dev/null commit -qm init"], { cwd: repo });
  await mkdir(join(agentDir, "factories", "audit"), { recursive: true });
  await writeFile(join(agentDir, "factories", "audit", "FACTORY.md"), "---\ndescription: Audit the repo\nrepo: " + repo + "\nmode: observe\nmodel: faux/m\nlimits: { maxCostUsd: 1 }" + (options.fields ?? "") + "\n---\nReport.\n");
  await mkdir(join(agentDir, "factories", "broken"), { recursive: true });
  await writeFile(join(agentDir, "factories", "broken", "FACTORY.md"), "---\nmode: yolo\n---\nx\n");
  const faux = fauxProvider({ provider: "faux", models: [{ id: "m", cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }] });
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
  runtime.registerNativeProvider(faux.provider);
  const tools: Record<string, any> = {}, commands: Record<string, any> = {}, handlers: Record<string, any> = {}, usage: any[] = [], confirms: string[] = [], notes: string[] = [];
  const pi = { registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: (name: string, command: any) => { commands[name] = command; }, on: (event: string, handler: any) => { handlers[event] = handler; }, appendUsage: (record: any) => usage.push(record) } as any;
  extension(pi);
  const confirmOpts: unknown[] = [];
  const ctx = { hasUI: options.hasUI, cwd: agentDir, modelRegistry: new ModelRegistry(runtime), ui: { confirm: async (title: string, body: string, opts?: unknown) => { confirms.push(title + "\n" + body); confirmOpts.push(opts); return options.confirm ?? true; }, notify: (text: string) => notes.push(text), setStatus: () => {} } } as any;
  const call = async (name: string, params: object) => (await tools[name].execute("t", params, undefined, undefined, ctx)).content[0].text as string;
  return { agentDir, faux, pi, tools, commands, handlers, usage, confirms, confirmOpts, notes, ctx, call, done: () => rm(agentDir, { recursive: true, force: true }) };
}

test("four tools in the deferred factory namespace; list shows each factory and an invalid one's error; validate checks model and ref", async () => {
  const e = await load({ hasUI: true });
  try {
    assert.deepEqual(Object.keys(e.tools).sort(), ["factory_control", "factory_read", "factory_run", "factory_validate"]);
    for (const tool of Object.values(e.tools)) assert.deepEqual([tool.exposure, tool.namespace.name], ["deferred", "factory"]);
    assert.equal(e.tools.factory_read.annotations.readOnlyHint, true);
    assert.equal(e.tools.factory_validate.annotations.readOnlyHint, true);
    const list = await e.call("factory_read", { view: "list" });
    assert.match(list, /^audit · observe · faux\/m · manual only · Audit the repo$/m);
    assert.match(list, /^broken · INVALID · factory broken: unknown field mode|^broken · INVALID · factory broken: /m);
    assert.match(await e.call("factory_validate", { name: "audit" }), /^audit: valid · observe with read, grep, find, ls · .* at HEAD = [0-9a-f]{12}$/);
    assert.match(await e.call("factory_validate", {}), /broken: factory broken: /);
    assert.match(await e.call("factory_read", { view: "show", id: "audit" }), /tools read, grep, find, ls · budget \$1, 40 turns, 30 min\n\n---\ndescription: Audit the repo/);
  } finally { await e.done(); }
});

test("factory_run asks first and records the run with its usage; declined or without a UI it calls no model", async () => {
  const e = await load({ hasUI: true });
  try {
    e.faux.setResponses([fauxAssistantMessage("All fine.")]);
    const out = await e.call("factory_run", { name: "audit" });
    assert.match(out, /^audit-\S+ · done · \$0\.0+\d* · no changes\n\nReport \(untrusted model output\):\nAll fine\.$/);
    assert.match(e.confirms[0]!, /Run factory audit\?[\s\S]*faux\/m \(medium\) in a clone of .* at [0-9a-f]{12}, mode observe: read, grep, find, ls\.[\s\S]*Budget \$1/);
    assert.deepEqual(e.usage.map((record) => record.kind), ["factory"]);
    const runs = await e.call("factory_read", { view: "runs" });
    assert.match(runs, /^audit-\S+ · manual · done · /);
    assert.match(await e.call("factory_read", { view: "run", id: runs.split(" ")[0]! }), /Report \(untrusted model output\):\nAll fine\./);
    assert.match(await e.call("factory_read", { view: "list" }), /\n  last: audit-\S+ · manual · done/);
  } finally { await e.done(); }
  for (const options of [{ hasUI: true, confirm: false }, { hasUI: false }]) {
    const d = await load(options);
    try {
      await assert.rejects(d.call("factory_run", { name: "audit" }), options.hasUI ? /declined/ : /needs the user's approval/);
      assert.equal(d.faux.state.callCount, 0);
      assert.equal(await d.call("factory_read", { view: "runs" }), "No factory runs.");
    } finally { await d.done(); }
  }
});

test("enable needs the definition's opt-in and the user's approval, pins the definition, and disable withdraws it", async () => {
  const manual = await load({ hasUI: true });
  try { await assert.rejects(manual.call("factory_control", { action: "enable", id: "audit" }), /does not opt in/); } finally { await manual.done(); }
  const headless = await load({ hasUI: false, fields: "\nunattended: true" });
  try { await assert.rejects(headless.call("factory_control", { action: "enable", id: "audit" }), /needs the user's approval/); } finally { await headless.done(); }
  const e = await load({ hasUI: true, fields: "\nunattended: true\nschedule: 0 3 * * *" });
  try {
    assert.match(await e.call("factory_read", { view: "list" }), /audit · observe · faux\/m · unattended: not enabled · schedule 0 3 \* \* \* \(not installed\)/);
    const enabled = await e.call("factory_control", { action: "enable", id: "audit" });
    assert.match(enabled, /enabled for this exact definition\. Nothing was scheduled; a scheduler you set up runs:\n0 3 \* \* \* \S+node\S* \S+run\.ts audit$/);
    assert.match(e.confirms[0]!, /Allow factory audit to run unattended\?[\s\S]*Budget per run \$1\.[\s\S]*description: Audit the repo/);
    assert.match(await e.call("factory_read", { view: "list" }), /unattended: enabled/);
    await writeFile(join(e.agentDir, "factories", "audit", "FACTORY.md"), (await import("node:fs")).readFileSync(join(e.agentDir, "factories", "audit", "FACTORY.md"), "utf8").replace("Report.", "Report more."));
    assert.match(await e.call("factory_read", { view: "list" }), /unattended: changed since enabled/);
    assert.equal(await e.call("factory_control", { action: "disable", id: "audit" }), "Unattended runs of audit are disabled.");
    assert.equal(await e.call("factory_control", { action: "disable", id: "audit" }), "audit was not enabled.");
  } finally { await e.done(); }
});

test("cancel marks a running run of any process; /factory reports usage errors and results", async () => {
  const e = await load({ hasUI: true });
  try {
    withStore(join(e.agentDir, "factories"), (db) => db.prepare("INSERT INTO runs (id, factory, trigger, status, created, pid, source, model) VALUES ('r1', 'audit', 'unattended', 'running', 0, 1, 'S', 'faux/m')").run());
    assert.equal(await e.call("factory_control", { action: "cancel", id: "r1" }), "Cancelling r1.");
    assert.equal(withStore(join(e.agentDir, "factories"), (db) => (db.prepare("SELECT cancel FROM runs WHERE id = 'r1'").get() as any).cancel), 1);
    assert.equal(await e.call("factory_control", { action: "cancel", id: "nope" }), "No running factory run nope.");
    await e.commands.factory.handler("show", e.ctx);
    await e.commands.factory.handler("show nope", e.ctx);
    await e.commands.factory.handler("list", e.ctx);
    assert.match(e.notes[0]!, /^Usage: \/factory/);
    assert.match(e.notes[1]!, /no factory nope/);
    assert.match(e.notes[2]!, /^audit · observe/);
  } finally { await e.done(); }
});

/** Makes the model answer only when `release` is called or its request is aborted; `asked` resolves once it is asked. */
function waitingModel(e: Awaited<ReturnType<typeof load>>) {
  let release!: () => void, onAsked!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; }), asked = new Promise<void>((resolve) => { onAsked = resolve; });
  e.faux.setResponses([async (_context: any, options: any) => { onAsked(); options?.signal?.addEventListener("abort", release); await released; return fauxAssistantMessage("Late report."); }]);
  return { asked, release };
}
const until = async (what: () => boolean) => { while (!what()) await new Promise((resolve) => setTimeout(resolve, 20)); };
const stored = (e: Awaited<ReturnType<typeof load>>) => withStore(join(e.agentDir, "factories"), (db) => ({ ...(db.prepare("SELECT id, status, workspace_path FROM runs").get() as object) })) as { id: string; status: string; workspace_path: string | null };

test("a run a /reload outlived records its usage and result through the instance that replaced the old one", async () => {
  const e = await load({ hasUI: true });
  try {
    const model = waitingModel(e);
    await e.commands.factory.handler("run audit", e.ctx);
    await model.asked;
    await e.handlers.session_shutdown({ reason: "reload" });
    const stale = () => { throw new Error("stale"); };
    e.pi.appendUsage = stale;
    const ui = e.ctx.ui;
    Object.defineProperty(e.ctx, "ui", { get: stale });
    model.release();
    await until(() => stored(e).status !== "running");
    const usage: any[] = [], notes: string[] = [];
    extension({ ...e.pi, appendUsage: (record: any) => usage.push(record) });
    await e.handlers.session_start({ reason: "reload" }, { ui: { ...ui, notify: (text: string) => notes.push(text) } });
    await until(() => notes.length > 0);
    assert.deepEqual(usage.map((record) => record.kind), ["factory"]);
    assert.match(notes[0]!, /· done ·[\s\S]*Late report\./);
  } finally { await e.done(); }
});

test("a /reload that turned the extension off cancels its run after the grace; one that kept it does not", async (t) => {
  for (const kept of [true, false]) {
    const e = await load({ hasUI: true });
    try {
      const model = waitingModel(e);
      await e.commands.factory.handler("run audit", e.ctx);
      await model.asked;
      t.mock.timers.enable({ apis: ["setTimeout"] });
      await e.handlers.session_shutdown({ reason: "reload" });
      if (kept) await e.handlers.session_start({ reason: "reload" }, e.ctx);
      t.mock.timers.tick(RELOAD_GRACE_MS);
      t.mock.timers.reset();
      // A cancel comes first, so the answer released here does not count.
      model.release();
      await until(() => stored(e).status !== "running");
      assert.equal(stored(e).status, kept ? "done" : "cancelled");
    } finally { await e.done(); }
  }
});

test("/factory run returns once the run is approved, so /factory cancel can stop it", async () => {
  const e = await load({ hasUI: true });
  try {
    const model = waitingModel(e);
    await e.commands.factory.handler("run audit", e.ctx);
    await model.asked;
    await e.commands.factory.handler("cancel " + stored(e).id, e.ctx);
    await until(() => e.notes.length === 3);
    assert.match(e.notes[1]!, /^Cancelling audit-/);
    assert.match(e.notes[2]!, /· cancelled ·/);
  } finally { await e.done(); }
});

test("session_shutdown other than a reload cancels a run and waits until its files are gone and it is stored", async () => {
  const e = await load({ hasUI: true });
  try {
    const model = waitingModel(e);
    await e.commands.factory.handler("run audit", e.ctx);
    await model.asked;
    const workspace = stored(e).workspace_path!;
    assert.ok(existsSync(workspace));
    await e.handlers.session_shutdown({ reason: "quit" });
    assert.equal(stored(e).status, "cancelled");
    assert.equal(existsSync(workspace), false);
  } finally { await e.done(); }
});

test("the run and enable prompts name the host inputs, the networked setup and the repository a run may open an issue and pull request on; run shows what was published", vm, async () => {
  const fields = "\nunattended: true\ninputs: [{ name: tools, argv: [/bin/echo, calls 3] }]\nsetup: [npm ci]\npublish: { repo: o/r }";
  const e = await load({ hasUI: true, confirm: false, fields });
  try {
    await writeFile(join(e.agentDir, "factories", "audit", "FACTORY.md"), (await import("node:fs")).readFileSync(join(e.agentDir, "factories", "audit", "FACTORY.md"), "utf8").replace("mode: observe", "mode: propose\nchecks: [{ name: t, command: 'true' }]"));
    await assert.rejects(e.call("factory_run", { name: "audit" }), /declined/);
    await assert.rejects(e.call("factory_control", { action: "enable", id: "audit" }), /declined/);
    for (const prompt of e.confirms) {
      assert.match(prompt, /runs on this host \(not sandboxed, your environment\)[^\n]*put in the public issue: \/bin\/echo calls 3/);
      assert.match(prompt, /Setup in a microVM over the clone with public HTTP\(S\), before the agent, all commands within 20 min per attempt, at most 3 attempts each in a fresh microVM \(up to 60 min\): npm ci/);
      assert.match(prompt, /may open an issue and a pull request on o\/r \(branch factory\/<run id> into main\) with gh; at most one open pull request per factory; it never pushes to main or merges\./);
    }
    assert.equal(e.confirms.length, 2);
    assert.equal(e.faux.state.callCount, 0);
    withStore(join(e.agentDir, "factories"), (db) => db.prepare("INSERT INTO runs (id, factory, trigger, status, created, pid, source, model, inputs, publish, issue_url, pr_url) VALUES ('r1', 'audit', 'manual', 'done', 0, 1, 'S', 'faux/m', '[{\"name\":\"tools\",\"code\":0}]', 'published: issue x, pull request y', 'https://github.com/o/r/issues/7', 'https://github.com/o/r/pull/8')").run());
    assert.match(await e.call("factory_read", { view: "run", id: "r1" }), /inputs: ok tools\npublish: published: issue x, pull request y\nissue: https:\/\/github\.com\/o\/r\/issues\/7\npull request: https:\/\/github\.com\/o\/r\/pull\/8/);
    assert.match(await e.call("factory_read", { view: "runs" }), /^r1 · manual · done · .* · https:\/\/github\.com\/o\/r\/pull\/8$/);
  } finally { await e.done(); }
});

test("factory_read truncates oversized patches with a notice, tools return structuredContent matching outputSchema, and signals reach confirm and validate", async () => {
  const e = await load({ hasUI: true, fields: "\nunattended: true" });
  try {
    for (const tool of Object.values(e.tools)) assert.ok(tool.outputSchema, `${tool.name} declares outputSchema`);
    const bigPatch = Array.from({ length: 3000 }, (_, i) => `+line ${i} ${"x".repeat(40)}`).join("\n");
    withStore(join(e.agentDir, "factories"), (db) => db.prepare("INSERT INTO runs (id, factory, trigger, status, created, pid, source, model, patch) VALUES ('big', 'audit', 'manual', 'done', 0, 1, 'S', 'faux/m', ?)").run(bigPatch));
    const readRes = await e.tools.factory_read.execute("t", { view: "run", id: "big" }, undefined, undefined, e.ctx);
    assert.match(readRes.content[0].text, /\[Output truncated: showing \d+ of \d+ lines/);
    assert.ok(Buffer.byteLength(readRes.content[0].text, "utf8") < 60 * 1024);
    assert.equal(readRes.structuredContent.view, "run");
    assert.equal(readRes.structuredContent.truncated, true);
    assert.equal(readRes.structuredContent.run.id, "big");

    const valRes = await e.tools.factory_validate.execute("t", { name: "audit" }, undefined, undefined, e.ctx);
    assert.equal(valRes.structuredContent.results[0].name, "audit");
    assert.equal(valRes.structuredContent.results[0].valid, true);

    const aborted = new AbortController();
    aborted.abort(new Error("cancelled"));
    const abortedVal = await e.tools.factory_validate.execute("t", { name: "audit" }, aborted.signal, undefined, e.ctx);
    assert.equal(abortedVal.structuredContent.results[0].valid, false);

    const runController = new AbortController();
    e.faux.setResponses([fauxAssistantMessage("Ok.")]);
    const runRes = await e.tools.factory_run.execute("t", { name: "audit" }, runController.signal, undefined, e.ctx);
    assert.deepEqual(e.confirmOpts.at(-1), { signal: runController.signal }, "factory_run passes { signal } to confirm");
    assert.equal(runRes.structuredContent.status, "done");

    const ctrlController = new AbortController();
    const ctrlRes = await e.tools.factory_control.execute("t", { action: "enable", id: "audit" }, ctrlController.signal, undefined, e.ctx);
    assert.deepEqual(e.confirmOpts.at(-1), { signal: ctrlController.signal }, "control passes { signal } to confirm");
    assert.equal(ctrlRes.structuredContent.action, "enable");
    assert.equal(ctrlRes.structuredContent.ok, true);
  } finally { await e.done(); }
});
