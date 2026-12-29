import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { runFactory } from "./runner.ts";
import { vm, setup, factoryOf, row, B } from "./factory.test-util.ts";

/**
 * A fake gh on PATH that logs each call and answers from files: no open pull request unless pr-open holds a URL; the
 * repository's labels are those in the file labels (pi-factory without it), listed up to --limit, to which created ones are added, and creating
 * one of them again, in any case, fails; issue and pull request URLs in the repository o/r. A bare local repository stands
 * in for GitHub's remote.
 */
async function fakeGh(root: string) {
  const bin = join(root, "bin"), log = join(root, "gh.log"), remote = join(root, "remote.git");
  await mkdir(bin);
  execFileSync("git", ["init", "-q", "--bare", remote]);
  const body = (file: string) => "for a in \"$@\"; do [ \"$prev\" = --body-file ] && cp \"$a\" \"" + join(root, file) + "\"; prev=\"$a\"; done";
  await writeFile(join(bin, "gh"), ["#!/bin/sh", "printf '%s\\n' \"$*\" >> \"" + log + "\"", "case \"$1 $2\" in",
    "  \"pr list\") cat \"" + join(root, "pr-open") + "\" 2>/dev/null; true ;;", "  \"label list\") head -n \"$6\" \"" + join(root, "labels") + "\" 2>/dev/null || echo pi-factory ;;",
    "  \"label create\") if grep -qixF -- \"$3\" \"" + join(root, "labels") + "\" 2>/dev/null; then echo \"label with name \\\"$3\\\" already exists; use \\`--force\\` to update its color and description\" >&2; exit 1; fi",
    "    [ ! -f \"" + join(root, "labels") + "\" ] || printf '%s\\n' \"$3\" >> \"" + join(root, "labels") + "\" ;;",
    "  \"issue create\") " + body("issue-body") + "; echo https://github.com/o/r/issues/7 ;;",
    "  \"pr create\") " + body("pr-body") + "; echo https://github.com/o/r/pull/8 ;;",
    "  \"auth git-credential\") ;;", "  *) echo \"unexpected gh $*\" >&2; exit 9 ;;", "esac", ""].join("\n"), { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = bin + ":" + path;
  const calls = async () => (await readFile(log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean);
  return { remote, calls, restore: () => { process.env.PATH = path; } };
}

const refs = (remote: string) => execFileSync("git", ["--git-dir", remote, "for-each-ref", "--format=%(refname)"], { encoding: "utf8" }).trim().split("\n").filter(Boolean);

test("a turn that ends aborted without the run stopping it fails the run and publishes nothing", vm, async () => {
  const s = await setup();
  const gh = await fakeGh(s.root);
  try {
    s.faux.setResponses([fauxAssistantMessage([fauxToolCall("write", { path: "b.txt", content: "two\n" })], { stopReason: "toolUse" }), fauxAssistantMessage("Half a", { stopReason: "aborted", errorMessage: "Request was aborted" })]);
    const outcome = await runFactory({ ...s.deps, remoteOf: () => gh.remote }, factoryOf(s.repo, "\nchecks: [{ name: c, command: 'true' }]\npublish: { repo: o/r }", "propose"), "S", "manual");
    assert.deepEqual([outcome.status, outcome.error, outcome.publication], ["error", "Request was aborted", { state: "skipped", detail: "the run ended error" }]);
    assert.deepEqual([await gh.calls(), refs(gh.remote)], [[], []]);
  } finally { gh.restore(); await rm(s.root, { recursive: true, force: true }); }
});

test("a run that ends on an answer cut for length fails and publishes nothing", vm, async () => {
  const s = await setup();
  const gh = await fakeGh(s.root);
  try {
    s.faux.setResponses([fauxAssistantMessage([fauxToolCall("write", { path: "b.txt", content: "two\n" })], { stopReason: "toolUse" }), fauxAssistantMessage("Half a", { stopReason: "length" })]);
    const outcome = await runFactory({ ...s.deps, remoteOf: () => gh.remote }, factoryOf(s.repo, "\nchecks: [{ name: c, command: 'true' }]\npublish: { repo: o/r }", "propose"), "S", "manual");
    assert.deepEqual([outcome.status, outcome.error, outcome.publication], ["error", "the model's answer was cut because it was too long", { state: "skipped", detail: "the run ended error" }]);
    assert.deepEqual([await gh.calls(), refs(gh.remote)], [[], []]);
  } finally { gh.restore(); await rm(s.root, { recursive: true, force: true }); }
});

test("the patch applies whatever the user's git diff settings are", vm, async () => {
  const s = await setup(), config = join(s.root, "gitconfig"), before = process.env.GIT_CONFIG_GLOBAL;
  try {
    await writeFile(join(s.root, "pretty.sh"), "#!/bin/sh\necho pretty\n", { mode: 0o755 });
    await writeFile(config, "[diff]\n\texternal = " + join(s.root, "pretty.sh") + "\n\tnoprefix = true\n\tcontext = 0\n[color]\n\tdiff = always\n");
    await writeFile(join(s.repo, "a.txt"), "1\n2\n3\n4\n5\n"); s.git("commit", "-qam", "lines");
    process.env.GIT_CONFIG_GLOBAL = config;
    s.faux.setResponses([fauxAssistantMessage([fauxToolCall("write", { path: "a.txt", content: "1\n2\nthree\n4\n5\n" })], { stopReason: "toolUse" }), fauxAssistantMessage("Changed.")]);
    const outcome = await runFactory(s.deps, factoryOf(s.repo, "\nchecks: [{ name: ok, command: 'true' }]", "propose"), "S", "manual");
    assert.equal(outcome.status, "done", outcome.error);
    execFileSync("git", ["apply", "-"], { cwd: s.repo, input: row(s.data, outcome.id).patch });
    assert.equal(await readFile(join(s.repo, "a.txt"), "utf8"), "1\n2\nthree\n4\n5\n");
  } finally {
    if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = before;
    await rm(s.root, { recursive: true, force: true });
  }
});

test("what the final checks write is not in the patch, and does not fail a verify run", vm, async () => {
  const s = await setup();
  try {
    const checks = "\nchecks: [{ name: t, command: echo x > junit.xml }]";
    s.faux.setResponses([fauxAssistantMessage([fauxToolCall("write", { path: "b.txt", content: "two\n" })], { stopReason: "toolUse" }), fauxAssistantMessage("Added b.txt."), fauxAssistantMessage("Looked.")]);
    const proposed = await runFactory(s.deps, factoryOf(s.repo, checks, "propose"), "S", "manual");
    assert.match(row(s.data, proposed.id).patch, /b\/b\.txt/);
    assert.doesNotMatch(row(s.data, proposed.id).patch, /junit/);
    const verified = await runFactory(s.deps, factoryOf(s.repo, checks, "verify"), "S", "manual");
    assert.deepEqual([verified.status, verified.diffStat], ["done", "no changes"], verified.error);
    s.faux.setResponses([fauxAssistantMessage([fauxToolCall("run_check", { name: "t" })], { stopReason: "toolUse" }), fauxAssistantMessage("Looked.")]);
    const left = await runFactory(s.deps, factoryOf(s.repo, checks, "verify"), "S", "manual");
    assert.equal(left.status, "error", "a file run_check left during the session is still a change");
    assert.match(left.error!, /mode verify changed files .*; the change was discarded/);
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

test("the final checks see the change unstaged, as run_check does, and only the agent's change is published", vm, async () => {
  const s = await setup();
  const gh = await fakeGh(s.root);
  try {
    const run = async (command: string, content: string) => {
      let seen = "";
      s.faux.setResponses([
        fauxAssistantMessage([fauxToolCall("write", { path: "a.txt", content }), fauxToolCall("write", { path: "b.txt", content: "new\n" })], { stopReason: "toolUse" }),
        fauxAssistantMessage([fauxToolCall("run_check", { name: "t" })], { stopReason: "toolUse" }),
        (context: any) => { seen = JSON.stringify(context.messages.at(-1).content); return fauxAssistantMessage("Changed a.txt."); },
      ]);
      const outcome = await runFactory({ ...s.deps, remoteOf: () => gh.remote }, factoryOf(s.repo, "\nchecks: [{ name: t, command: " + JSON.stringify(command) + " }]\npublish: { repo: o/r }", "propose"), "S", "manual");
      return { outcome, code: Number(/t exited (\d+)/.exec(seen)?.[1]) };
    };
    const bad = await run("git diff --check", "one   \n");
    assert.notEqual(bad.code, 0);
    assert.deepEqual([bad.outcome.checks[0]!.code, bad.outcome.publication], [bad.code, { state: "skipped", detail: "checks failed: t" }]);
    assert.deepEqual(await gh.calls(), []);
    // HOME outlives the VMs, so the check writes only when it runs again, after the agent.
    const good = await run("test \"$(git diff --name-only)\" = a.txt && test \"$(git status --porcelain b.txt)\" = '?? b.txt' && if test -e $HOME/ran; then echo junk > junk.txt; echo more >> a.txt; else touch $HOME/ran; fi", "two\n");
    assert.deepEqual([good.code, good.outcome.checks[0]!.code, good.outcome.publication!.state], [0, 0, "published"], JSON.stringify(good.outcome));
    const pushed = (...args: string[]) => execFileSync("git", ["--git-dir", gh.remote, ...args], { encoding: "utf8" });
    assert.equal(pushed("diff", "--name-only", "factory/" + good.outcome.id + "^", "factory/" + good.outcome.id), "a.txt\nb.txt\n");
    assert.equal(pushed("show", "factory/" + good.outcome.id + ":a.txt"), "two\n");
  } finally { gh.restore(); await rm(s.root, { recursive: true, force: true }); }
});

test("publish: failed checks or no change publish nothing; an open pull request of the factory skips; otherwise the host opens an issue, then a pull request that fixes it", vm, async () => {
  const s = await setup();
  const gh = await fakeGh(s.root);
  const deps = { ...s.deps, remoteOf: () => gh.remote };
  const write = (path = "src/guard/b.txt") => fauxAssistantMessage([fauxToolCall("write", { path, content: "two\n" })], { stopReason: "toolUse" });
  const propose = (check: string) => factoryOf(s.repo, "\nchecks: [{ name: c, command: " + JSON.stringify(check) + " }]\npublish: { repo: o/r, sensitivePaths: [src/guard] }", "propose");
  try {
    s.faux.setResponses([write(), fauxAssistantMessage("report")]);
    const failed = await runFactory(deps, propose("false"), "S", "manual");
    assert.deepEqual([failed.status, failed.publication], ["done", { state: "skipped", detail: "checks failed: c" }]);
    s.faux.setResponses([fauxAssistantMessage("nothing worth changing")]);
    const none = await runFactory(deps, propose("true"), "S", "manual");
    assert.deepEqual(none.publication, { state: "skipped", detail: "no change to publish" });
    assert.deepEqual(await gh.calls(), [], "gh is not called when there is nothing to publish");

    await writeFile(join(s.root, "pr-open"), "https://github.com/o/r/pull/3\n");
    s.faux.setResponses([write(), fauxAssistantMessage("report")]);
    const pending = await runFactory(deps, propose("true"), "S", "manual");
    assert.deepEqual(pending.publication, { state: "pending review", detail: "an open pull request of this factory awaits review: https://github.com/o/r/pull/3" });
    assert.deepEqual(await gh.calls(), ["pr list --repo o/r --state open --label pi-factory:f --json url --jq .[].url"]);
    assert.match(row(s.data, pending.id).publish, /^pending review: /);
    await rm(join(s.root, "pr-open"));

    s.faux.setResponses([write(), fauxAssistantMessage("Signal: x. Hypothesis: y.")]);
    const done = await runFactory(deps, { ...propose("true"), inputs: [{ name: "tools", argv: ["/bin/echo", "calls 3"] }] }, "S", "manual");
    assert.deepEqual(done.publication, { state: "published", detail: "issue https://github.com/o/r/issues/7, pull request https://github.com/o/r/pull/8", issueUrl: "https://github.com/o/r/issues/7", prUrl: "https://github.com/o/r/pull/8" });
    const calls = (await gh.calls()).slice(1);
    assert.deepEqual(calls.map((call) => call.split(" --")[0]), ["pr list", "label list", "label create pi-factory:f", "label create security-sensitive", "issue create", "pr create"], "the issue is created before the pull request");
    assert.match(calls.at(-1)!, /--base main --head factory\/f-\S+ .*--label pi-factory --label pi-factory:f --label security-sensitive/);
    const pr = await readFile(join(s.root, "pr-body"), "utf8"), issue = await readFile(join(s.root, "issue-body"), "utf8");
    assert.ok(pr.startsWith("Fixes #7\n"), pr);
    assert.ok(pr.includes("- pass " + B + "c" + B) && pr.includes("1 file changed"), pr);
    assert.ok(issue.includes("Input " + B + "tools" + B + ":\n" + B.repeat(3) + "\ncalls 3\n\n" + B.repeat(3)), issue);
    assert.ok(issue.includes("## Report (untrusted model output)\n\n" + B.repeat(3) + "\nSignal: x. Hypothesis: y.\n" + B.repeat(3)), issue);
    assert.deepEqual(refs(gh.remote), ["refs/heads/factory/" + done.id], "only the run's branch is pushed, never the base");
    assert.equal(execFileSync("git", ["--git-dir", gh.remote, "rev-parse", "factory/" + done.id + "^"], { encoding: "utf8" }).trim(), s.git("rev-parse", "HEAD"), "the change is one commit on the resolved commit");
    const stored = row(s.data, done.id);
    assert.deepEqual([stored.issue_url, stored.pr_url], ["https://github.com/o/r/issues/7", "https://github.com/o/r/pull/8"]);
    assert.equal(s.git("status", "--porcelain"), "", "the repository is untouched");

    // A check whose node --test run skipped tests: the pull request lists them and is labelled needs-local-tests.
    const skipping = "printf '%s\\n' 'import { test } from \"node:test\";' 'test(\"boots a VM\", { skip: \"inside the guest\" }, () => {});' 'test(\"runs\", () => {});' > $TMPDIR/s.test.mjs && node --test $TMPDIR/s.test.mjs";
    s.faux.setResponses([write(), fauxAssistantMessage("r")]);
    const partial = await runFactory(deps, propose(skipping), "S", "manual");
    assert.equal(partial.publication!.state, "published", partial.publication!.detail);
    assert.deepEqual([partial.checks[0]!.skipped, partial.checks[0]!.skippedTests], [1, ["boots a VM (inside the guest)"]]);
    assert.match((await gh.calls()).at(-1)!, /--label security-sensitive --label needs-local-tests/);
    assert.ok((await gh.calls()).some((call) => call.startsWith("label create needs-local-tests")));
    const skippedPr = await readFile(join(s.root, "pr-body"), "utf8");
    assert.ok(skippedPr.includes("- pass " + B + "c" + B + ", 1 skipped"), skippedPr);
    assert.ok(skippedPr.includes("## Skipped in the sandbox (needs-local-tests)") && skippedPr.includes(B + "c" + B + ": 1 skipped\n" + B.repeat(3) + "\nboots a VM (inside the guest)\n" + B.repeat(3)), skippedPr);
    assert.doesNotMatch(pr, /needs-local-tests/, "a run whose checks skipped nothing has neither the section nor the label");
    assert.doesNotMatch(calls.at(-1)!, /needs-local-tests/);

    s.faux.setResponses([write(".github/workflows/x.yml"), fauxAssistantMessage("ci")]);
    const ci = await runFactory(deps, propose("true"), "S", "manual");
    assert.equal(ci.publication!.state, "skipped");
    assert.match(ci.publication!.detail, /\.github\/workflows\/x\.yml/);
    assert.equal(refs(gh.remote).length, 2, "a workflow change is never pushed");

    s.faux.setResponses([write(), fauxAssistantMessage("r")]);
    const broken = await runFactory({ ...deps, remoteOf: () => join(s.root, "no-such-remote.git") }, propose("true"), "S", "manual");
    assert.equal(broken.status, "done");
    assert.equal(broken.publication!.state, "failed");
    assert.match(broken.publication!.detail, /git push exited/);
    assert.equal(broken.publication!.issueUrl, undefined, "no issue is opened when the branch could not be pushed");
  } finally { gh.restore(); await rm(s.root, { recursive: true, force: true }); }
});

test("publish finds its labels among 1000 in the repository", vm, async () => {
  const s = await setup();
  const gh = await fakeGh(s.root);
  try {
    const others = Array.from({ length: 998 }, (_, i) => ("area: " + i + " ").padEnd(50, "x"));
    await writeFile(join(s.root, "labels"), ["pi-factory", "pi-factory:f", ...others, ""].join("\n"));
    s.faux.setResponses([fauxAssistantMessage([fauxToolCall("write", { path: "b.txt", content: "two\n" })], { stopReason: "toolUse" }), fauxAssistantMessage("report")]);
    const outcome = await runFactory({ ...s.deps, remoteOf: () => gh.remote }, factoryOf(s.repo, "\nchecks: [{ name: c, command: 'true' }]\npublish: { repo: o/r }", "propose"), "S", "manual");
    assert.equal(outcome.publication!.state, "published", outcome.publication!.detail);
    assert.deepEqual((await gh.calls()).filter((call) => call.startsWith("label create")), []);
  } finally { gh.restore(); await rm(s.root, { recursive: true, force: true }); }
});

test("publish accepts a label the list did not reach, past its 1000", vm, async () => {
  const s = await setup();
  const gh = await fakeGh(s.root);
  try {
    const others = Array.from({ length: 1000 }, (_, i) => "area: " + i);
    await writeFile(join(s.root, "labels"), [...others, "pi-factory", "pi-factory:f", ""].join("\n"));
    s.faux.setResponses([fauxAssistantMessage([fauxToolCall("write", { path: "b.txt", content: "two\n" })], { stopReason: "toolUse" }), fauxAssistantMessage("report")]);
    const outcome = await runFactory({ ...s.deps, remoteOf: () => gh.remote }, factoryOf(s.repo, "\nchecks: [{ name: c, command: 'true' }]\npublish: { repo: o/r }", "propose"), "S", "manual");
    assert.equal(outcome.publication!.state, "published", outcome.publication!.detail);
  } finally { gh.restore(); await rm(s.root, { recursive: true, force: true }); }
});

test("publish matches label names without regard to case, as GitHub does", vm, async () => {
  const s = await setup();
  const gh = await fakeGh(s.root);
  try {
    await writeFile(join(s.root, "labels"), "PI-Factory\npi-factory:F\nSecurity-Sensitive\n");
    s.faux.setResponses([fauxAssistantMessage([fauxToolCall("write", { path: "src/guard/b.txt", content: "two\n" })], { stopReason: "toolUse" }), fauxAssistantMessage("report")]);
    const outcome = await runFactory({ ...s.deps, remoteOf: () => gh.remote }, factoryOf(s.repo, "\nchecks: [{ name: c, command: 'true' }]\npublish: { repo: o/r, sensitivePaths: [src/guard], labels: [Team, team] }", "propose"), "S", "manual");
    assert.equal(outcome.publication!.state, "published", outcome.publication!.detail);
    assert.deepEqual((await gh.calls()).filter((call) => call.startsWith("label create")).map((call) => call.split(" --")[0]), ["label create Team"]);
  } finally { gh.restore(); await rm(s.root, { recursive: true, force: true }); }
});
