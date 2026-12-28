import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { run } from "@minhtri2710/pi-durable-shared/command";
import { type Workspace, workspaceGit } from "@minhtri2710/pi-durable-shared/sandbox";
import type { Factory, Publish } from "./definitions.ts";

/** What a run published: `state` says why it stopped where it did; the URLs are what exists on GitHub. */
export type Publication = { state: "published" | "pending review" | "skipped" | "failed"; detail: string; issueUrl?: string; prUrl?: string };
export type PublishRun = {
  id: string;
  factory: Factory;
  publish: Publish;
  ws: Workspace;
  dir: string;
  sha: string;
  costUsd: number;
  checks: { name: string; code: number; timedOut: boolean; skipped: number; skippedTests: string[] }[];
  diffStat: string;
  report?: string;
  inputs: { name: string; output: string }[];
  remote: string;
  signal?: AbortSignal
};

const MAX_BODY = 60_000, GH_MS = 120_000;
const clip = (value: string, max: number) => value.length > max ? `${value.slice(0, max - 1)}…` : value;
/** A fence no line of `text` can close. */
export const fenced = (text: string) => { const ticks = "`".repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1))); return `${ticks}\n${text}\n${ticks}`; };
/** The https remote of a GitHub repository, pushed to with gh's credentials. */
export const githubRemote = (repo: string) => `https://github.com/${repo}.git`;

/** gh on this host; `output` is the end of what it printed, or with `maxBytes` its stdout from the start. */
async function gh(args: string[], signal?: AbortSignal, maxBytes?: number) {
  const result = await run("gh", args, { cwd: "/", signal, timeoutMs: GH_MS, ...maxBytes ? { maxBytes } : {} });
  if (result.code !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} exited ${result.code}${result.timedOut ? " (timed out)" : ""}: ${(maxBytes ? result.stderr! : result.output).trim().slice(-500)}`);
  return result.output;
}
/** git in the run's clone, never asking for a password on a terminal. */
async function gitIn(r: PublishRun, args: string[], maxBytes?: number) {
  const result = await run("git", ["-c", "core.hooksPath=/dev/null", ...workspaceGit(r.ws, args)], { cwd: r.dir, signal: r.signal, timeoutMs: GH_MS, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, ...maxBytes ? { maxBytes } : {} });
  if (result.code !== 0) throw new Error(`git ${args.find((arg) => !arg.startsWith("-") && !arg.includes("="))} exited ${result.code}: ${result.output.trim().slice(-500)}`);
  if (maxBytes && result.output.length > maxBytes) throw new Error(`git ${args[0]} printed more than ${maxBytes} bytes`);
  return result.output;
}
const urlIn = (output: string, repo: string, kind: "issues" | "pull") => {
  const found = output.match(new RegExp(`https://github\\.com/${repo.replace(/[.]/g, "\\.")}/${kind}/(\\d+)`));
  if (!found) throw new Error(`gh printed no ${kind === "issues" ? "issue" : "pull request"} URL: ${output.trim().slice(-300)}`);
  return { url: found[0], number: Number(found[1]) };
};

const LABEL_DESCRIPTIONS: Record<string, string> = { "security-sensitive": "Touches guard, sandbox or budget code", "needs-local-tests": "Tests skipped in the sandbox; run them on a host before merging" };

/**
 * The labels of a run's issue and pull request: security-sensitive when the change touches one of the factory's sensitive
 * paths, needs-local-tests when a check skipped tests (those the sandbox cannot run).
 */
export function labelsOf(factory: Factory, publish: Publish, files: string[], skipped: boolean) {
  const sensitive = files.some((file) => publish.sensitivePaths.some((path) => file === path || file.startsWith(path + "/")));
  return [...new Set(["pi-factory", `pi-factory:${factory.name}`, ...sensitive ? ["security-sensitive"] : [], ...skipped ? ["needs-local-tests"] : [], ...publish.labels])];
}

/**
 * Offers a propose run's passing change on GitHub from this host, never from the agent: when no pull request labelled
 * pi-factory:<name> is open, it ensures the labels, commits the change on the resolved commit in the run's clone, pushes it
 * to branch factory/<run id> (only that ref, never the base), opens an issue with the signal and the report, then a pull
 * request into the base that fixes it. It never merges. Any failure stops there and is returned, never thrown.
 */
export async function publishRun(r: PublishRun): Promise<Publication> {
  const { publish, factory, id, signal } = r, branch = `factory/${id}`;
  let issueUrl: string | undefined, prUrl: string | undefined;
  try {
    const open = await gh(["pr", "list", "--repo", publish.repo, "--state", "open", "--label", `pi-factory:${factory.name}`, "--json", "url", "--jq", ".[].url"], signal);
    const pending = open.match(/https:\/\/github\.com\/\S+\/pull\/\d+/)?.[0];
    if (pending) return { state: "pending review", detail: `an open pull request of this factory awaits review: ${pending}` };
    const files = (await gitIn(r, ["diff", "--cached", "--name-only", "-z", "HEAD"], 1024 * 1024)).split("\0").filter(Boolean);
    // A pushed branch runs its own workflow files with the repository's secrets before anyone reviews them.
    const ci = files.filter((file) => file.toLowerCase().startsWith(".github/"));
    if (ci.length) return { state: "skipped", detail: `the change touches ${ci.join(", ")}; changes under .github/ are never pushed, apply the patch by hand after review` };
    const skipped = r.checks.filter((check) => check.skipped > 0);
    const labels = labelsOf(factory, publish, files, skipped.length > 0);
    // GitHub label names are unique regardless of case.
    const existing = new Set((await gh(["label", "list", "--repo", publish.repo, "--limit", "1000", "--json", "name", "--jq", ".[].name"], signal, 1024 * 1024)).split("\n").map((line) => line.trim().toLowerCase()));
    for (const label of labels) {
      if (existing.has(label.toLowerCase())) continue;
      await gh(["label", "create", label, "--repo", publish.repo, "--description", LABEL_DESCRIPTIONS[label] ?? "Proposed by pi-factory"], signal)
        // The list stops at 1000, so a label past it looks missing; that it exists is all this needs.
        .catch((error: Error) => { if (!/label with name .* already exists/.test(error.message)) throw error; });
      existing.add(label.toLowerCase());
    }
    const title = clip(`pi-factory ${factory.name}: proposal from run ${id}`, 200);
    await gitIn(r, [
      "-c",
      "user.name=pi-factory",
      "-c",
      "user.email=pi-factory@users.noreply.github.com",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--quiet",
      "--no-verify",
      "-m",
      title,
      "-m",
      `Run ${id} of factory ${factory.name} on ${r.sha}.`
    ]);
    await gitIn(r, ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential", "push", "--quiet", "--no-verify", r.remote, `HEAD:refs/heads/${branch}`]);
    const checks = r.checks.map((check) => `- ${check.code === 0 && !check.timedOut ? "pass" : "FAIL"} \`${check.name}\`${check.skipped ? `, ${check.skipped} skipped` : ""}`).join("\n");
    // Test names come from the agent-edited tree, so they are fenced like other model-controlled text.
    const skippedSection = skipped.length
      ? [
          `## Skipped in the sandbox (needs-local-tests)\nThese tests did not run in the sandbox; run them on a host\
 before merging.\n\n${skipped.map((check) => `\`${check.name}\`: ${check.skipped} skipped\n${fenced(check.skippedTests.join("\n") || "(names not reported)")}`).join("\n\n")}`
        ]
      : [];
    const issueBody = clip([
      `Factory \`${factory.name}\` run \`${id}\` on ${r.sha} · model ${factory.model} · cost $${r.costUsd.toFixed(4)}`,
      "## Signal", ...r.inputs.length ? r.inputs.map((input) => `Input \`${input.name}\`:\n${fenced(clip(input.output, 20_000))}`) : ["No inputs."],
      "## Report (untrusted model output)", fenced(clip(r.report ?? "(no report)", 20_000)),
    ].join("\n\n"), MAX_BODY);
    const issueFile = join(r.dir, "issue.md"), prFile = join(r.dir, "pr.md");
    await writeFile(issueFile, issueBody);
    const labelArgs = labels.flatMap((label) => ["--label", label]);
    const issue = urlIn(await gh(["issue", "create", "--repo", publish.repo, "--title", title, "--body-file", issueFile, ...labelArgs], signal), publish.repo, "issues");
    issueUrl = issue.url;
    await writeFile(
      prFile,
      clip(
        [
          `Fixes #${issue.number}`,
          `Proposed by pi-factory \`${factory.name}\`, run \`${id}\` on ${r.sha}, cost $${r.costUsd.toFixed(4)}. Review before merging; the change and its report are model output.`,
          `## Checks\n${checks}`,
          ...skippedSection,
          `## Diffstat\n${r.diffStat}`
        ].join("\n\n"),
        MAX_BODY));
    prUrl = urlIn(await gh(["pr", "create", "--repo", publish.repo, "--base", publish.base, "--head", branch, "--title", title, "--body-file", prFile, ...labelArgs], signal), publish.repo, "pull").url;
    return { state: "published", detail: `issue ${issueUrl}, pull request ${prUrl}`, issueUrl, prUrl };
  } catch (error) {
    return { state: "failed", detail: error instanceof Error ? error.message : String(error), ...issueUrl ? { issueUrl } : {}, ...prUrl ? { prUrl } : {} };
  }
}
