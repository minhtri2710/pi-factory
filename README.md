# pi-factory

pi-factory runs a job you describe once, again and again, on a fresh copy of your project: a review, a report, a small fix. Each job has a spending limit, and your own files are not changed.

![The question before a run: the model, the copy of the project it works on, the tools it gets and the budget](docs/images/approve.png)

## What you can do with it

- **Save a job as a file.** A *factory* is a `FACTORY.md`: a few settings and your instructions.
- **Limit what it may do.** `observe` reads only. `verify` also runs the checks you list. `propose` also edits the copy and keeps the change as a patch for you to apply.
- **Cap the cost.** Set the most a run may spend.
- **Run it unattended**, from a scheduler you set up, after you allow it.
- **Offer changes on GitHub.** A change that passes every check can become an issue and a pull request. It is never merged for you.

## Install

You need Pi 1.11 or newer, Node 22.18 or newer, and a model you are signed in to.

```sh
pi install https://github.com/minhtri2710/pi-factory
```

Then turn on Pi's code mode, which the model uses to reach the factory tools (the `/factory` command works without it). Code mode lets the model call tools from short scripts, and it is off by default. Add this to `~/.pi/agent/settings.json`, or add `"+codemode"` to the list if you already have one:

```json
{ "defaultTools": ["+codemode"] }
```

Restart Pi.

## Your first factory

Create `~/.pi/agent/factories/todo-report/FACTORY.md`, with your own project folder and model:

```markdown
---
description: List the TODO comments and say which look urgent
repo: /Users/sam/recipe-box
mode: observe
model: anthropic/claude-opus-5-5
limits:
  maxCostUsd: 0.5
---
Find every TODO comment. Say which three you would fix first, and why.
```

The project must be a git repository with a commit. In Pi, type `/factory run todo-report` and choose **Yes**.

## Commands

| Type | What it does |
| --- | --- |
| `/factory` | List your factories |
| `/factory show <name>` | Read one definition |
| `/factory validate <name>` | Check a definition without running it |
| `/factory run <name>` | Run it now |
| `/factory runs <name>`, `/factory run-info <id>` | History and results |
| `/factory enable <name>`, `disable <name>` | Allow or stop unattended runs |
| `/factory cancel <id>` | Stop a run |

## Good to know

- **A run spends model quota.** One request can go slightly over the limit.
- **Checks run in a small virtual machine**, which needs a Mac with Apple silicon, or 64-bit Intel or AMD Linux with KVM. Where it cannot start, `verify` and `propose` runs are refused.
- **Nothing is scheduled for you.** For unattended runs, first run `npm install --legacy-peer-deps` in `~/.pi/agent/git/github.com/minhtri2710/pi-factory`; without it the scheduler command fails.

Every setting, publishing, unattended runs and isolation are in the [reference](docs/reference.md).
