# pi-factory reference

For people who already use pi-factory and want the details. New here? Start with the [README](../README.md).

## Words used here

- **Factory**: a job saved in `<agent dir>/factories/<name>/FACTORY.md`.
- **Check**: a command the harness runs and records, such as `npm test`.
- **Host**: your own computer, outside the virtual machine.
- **microVM**: that small virtual machine.
- **Agent dir**: Pi's settings folder, normally `~/.pi/agent`.

## FACTORY.md

Settings between `---` lines, then the instructions. An unknown or out-of-range setting is an error.

| Setting | Meaning |
| --- | --- |
| `description` | Required |
| `repo` | Absolute path of the repository, required |
| `ref` | Branch or commit, default `HEAD` |
| `mode` | `observe`, `verify` or `propose`, required |
| `model` | `provider/model` with a known price, required |
| `thinking` | Default `medium` |
| `tools` | A subset of the mode's tools |
| `checks` | `{ name, command, network? }`; required for `verify` and `propose` |
| `limits` | `maxCostUsd` (required), `maxTurns` (40), `minutes` (30), `checkMinutes` (10), `setupMinutes` (20) |
| `inputs`, `setup`, `publish` | See below |
| `unattended`, `schedule` | `schedule` is a five-field cron line, only a note: nothing installs it |

An example of the last three:

```yaml
inputs:            # host programs run before the model; argv, no shell, absolute program path
  - name: tools
    argv: [/usr/bin/env, node, /path/to/pi-evals/tools-report.ts, --period, 7d, --tools, "a,b"]
setup: [npm install --legacy-peer-deps]   # in a microVM over the clone, with public HTTP(S), before the agent
publish:           # mode propose only
  repo: owner/name
  base: main                     # default main; never a factory/ branch
  labels: []                     # extra labels
  sensitivePaths: [src/guard]    # a change touching these gets the security-sensitive label
```

## Running and cancelling

`/factory run` returns once you approve it. The run goes on in the background, its progress in the status line, and you are told when it ends. `/factory runs <name>` shows its id, and `/factory cancel <id>` stops it.

A `/reload` keeps a run going: its usage and result go to the reloaded session. If the reload turned pi-factory off, the run is cancelled after about a minute, unless it ends or you turn pi-factory on again with another `/reload` before that. Quitting Pi, or going to another session, cancels it: Pi waits up to 5 seconds for it to stop its virtual machine and remove its temporary files. A run that needs longer is shown as `interrupted` later, when its copy of the project is removed; the virtual machine's disk may stay in the system temp folder.

## Inputs

`inputs` run on this host, in your environment and not sandboxed, one by one in the system temp directory, each within `limits.checkMinutes` and at most 64 KB of stdout; a non-zero exit stops the run before the model is called. Their output is appended to the prompt in fences no line of it can close, under a heading that marks it as untrusted data, and kept with the run.

The agent still has no shell or network: only the harness runs inputs, and only those the definition declares. With `publish` the output also goes into the public issue, so declare only programs whose output is fit for it (pi-evals-tools prints numbers and names only).

## Setup

`setup` runs in its own networked microVM over the clone at the resolved commit, the way pi-evals' bench runs a task's setup. `limits.setupMinutes` (default 20, at most 60) bounds one attempt: the whole command list.

A failed attempt (non-zero exit, timeout or VM error) closes its microVM, removes the files the repository ignores (what setup installed) and the scratch HOME, and runs the whole list again in a fresh microVM, at most 3 attempts, so a run's setup takes at most 3 × `setupMinutes`. A cancel stops setup at once without another attempt.

When every attempt fails the run stops before the model with each attempt's exit, timeout and output tail; the run records how many attempts it made (`factory_read` view `run`). Afterwards the clone must be clean apart from ignored files (node_modules), or the run stops, so the patch holds only the agent's change.

The checks then run offline over what setup installed. A `.git` that setup left inside the clone (a dependency cloned from git, a submodule) is removed before the agent starts, and its files stay (see Sandbox). When a check then fails, the run's error names those folders; its status is unchanged.

## What the patch holds

The patch is every change in the run's clone when the agent finishes, except files the repository ignores. The checks that run after the agent come later, so what they write (reports, coverage, snapshots) is not in it. They see the change as uncommitted and unstaged, as the agent's `run_check` does, so `git diff` in a check shows it (new files are untracked).

A check the agent runs itself with `run_check` works in the same clone: a file it leaves there is part of the change, and in `verify` mode it fails the run as a changed file. Put such files in the project's `.gitignore`.

## Publishing

A model turn that ends with an error no later turn follows, cut because the answer was too long, or aborted without the run having stopped it (budget, turn limit, timeout or cancel), ends the run `error`. Pi does not run the tool calls of a cut turn and asks the model again; when a complete turn follows, the cut one does not fail the run.

`publish`: after a run that ended `done` with a change and every check passing (not timed out), this host, never the agent, offers it with the authenticated `gh` CLI. If a pull request labelled `pi-factory:<name>` is open, nothing is published and the run records "pending review".

Otherwise the host ensures the labels (`pi-factory`, `pi-factory:<name>`, `security-sensitive` when the change touches a sensitive path, plus `labels`; names are compared without regard to case, and one gh says already exists is used as it is), commits the change on the resolved commit in the run's clone, pushes only branch `factory/<run id>` to `https://github.com/<repo>.git` with gh's credentials, opens an issue (the inputs as signal, the model's report marked untrusted, run id, cost), then a pull request into `base` whose body starts `Fixes #<issue>` with the checks, diffstat and cost. A check whose output is node --test's (spec or TAP reporter), pytest's, vitest's, jest's or go test's is read for skipped tests while it runs: when any check skipped tests, the pull request lists each skipped test, at most 100 per check, with its reason if the output gives one, under "Skipped in the sandbox" and both get the label `needs-local-tests`.

The guest runs as root and cannot boot a nested microVM, so tests of permission refusals and tests that boot Gondolin skip there (see pi-durable-shared's sandbox); run them on a host before merging. Lines longer than 1000 characters are not read, so a skip reported on one is neither counted nor listed. The count comes from the check's own output, which the patch can change, so review changes to test scripts as such.

It never pushes to the base and never merges. A change under `.github/` is never pushed (a pushed branch runs its workflows with the repository's secrets before review).

Any `gh` or `git` failure stops publishing there; the run keeps its patch and records why, with whatever URLs exist. `factory_read` view `run` shows inputs, the publish state, and the issue and pull request URLs.

## Unattended runs

Set `unattended: true`, then `/factory enable <name>` and approve. This allows that exact file only; after any edit, enable it again.

Pi prints the command for your scheduler. It uses the Pi you have installed; if Pi is in an unusual place, put the folder of the `pi` command on the scheduler's `PATH`.

## Sandbox

Checks (the `run_check` tool and the checks after a run) run in Gondolin microVMs (small virtual machines) that see only the run's clone (writable, its git metadata read-only) and a per-run scratch directory holding HOME (TMPDIR is the VM's own tmpfs), none of your home, environment or the host's loopback. A check gets public HTTP(S) only when it sets `network: true`, in a VM of its own; the others share an offline VM. Before host git reads the clone after setup, the agent or the checks, every `.git` inside it is removed, so a repository made there cannot have the host run its configuration; its files count as ordinary files, and a submodule entry stays the commit's.

Gondolin needs a Mac with Apple silicon, or 64-bit Intel or AMD Linux with KVM. It builds a guest image with git into `~/.cache/pi-durable-shared/gondolin` on first use, fetched from the Alpine mirror. Where a VM cannot start, a factory with checks is refused before it runs; one without checks needs no VM.

## Budget

limits.maxCostUsd is enforced before each model request, not only after it:

- The request's input is estimated (Pi's estimate: the last reported token count plus 3.5 characters per token for what follows), raised by 25%, and priced at the model's highest catalog input rate (input, cache read, cache write, or twice the input price for a 1-hour cache write, over every price tier).
- When that leaves less than 256 output tokens in the remaining budget, the request is not sent and the run stops with status `budget`.
- Otherwise the request's output tokens, thinking included, are capped to what the rest of the budget buys at the highest output rate. A thinking budget is shrunk to half the cap, and under a 2048-token cap the request runs without thinking.

Overshoot that remains, and its bound:

- Input counted higher than the estimate plus 25% (dense text, images, a provider tokenizer far from 3.5 characters per token): the excess input tokens times the input rate.
- A provider-reported billed cost (OpenRouter) above the catalog price: the difference.
- Providers that enforce a minimum output cap (OpenAI Responses: 16 tokens) stay under the 256-token floor.

So one request can overshoot by about its own input share beyond the estimate. A model without a catalog price is refused before the run, and so is one that would not keep to the output cap: its adapter leaves it out, or OpenAI's ChatGPT sign-in rejects it.

## Run history

The run database is recreated when its layout changes in a new version, so history can be lost on upgrade.

## Working on pi-factory

Run `npm install --legacy-peer-deps`, then `npm run typecheck` and `npm test`.
