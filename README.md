# pi-factory

Global Pi factories: FACTORY.md definitions run by hand or unattended in an isolated clone, with a fail-closed capability set.

## Sandbox

Checks (the `run_check` tool and the checks after a run) run under macOS `sandbox-exec` (sandbox.ts). They can read system locations, Node's install and the clone. They can write only the clone (not its `.git`) and a per-run scratch directory, which holds HOME and TMPDIR. They get no network unless the check sets `network: true`, and only PATH, locale, TZ and USER/LOGNAME from the environment. On any other platform, or without `/usr/bin/sandbox-exec`, a factory with checks is refused before it runs. `/opt` and `/Library` stay readable (Homebrew and system frameworks need them). `sandbox-exec` is deprecated by Apple but still ships with macOS.

## Budget

limits.maxCostUsd is enforced before each model request, not only after it (budget.ts):

- The request's input is estimated (Pi's estimate: the last reported token count plus 3.5 characters per token for what follows), raised by 25%, and priced at the model's highest catalog input rate (input, cache read or cache write, over every price tier).
- When that leaves less than 256 output tokens in the remaining budget, the request is not sent and the run stops with status `budget`.
- Otherwise the request's output tokens, thinking included, are capped to what the rest of the budget buys at the highest output rate. A thinking budget is shrunk to half the cap, and under a 2048-token cap the request runs without thinking.

Overshoot that remains, and its bound:

- Input counted higher than the estimate plus 25% (dense text, images, a provider tokenizer far from 3.5 characters per token): the excess input tokens times the input rate.
- 1-hour cache writes, billed at twice the input price: at most one extra input price for those tokens.
- A provider-reported billed cost (OpenRouter) above the catalog price: the difference.
- Providers that enforce a minimum output cap (OpenAI Responses: 16 tokens) stay under the 256-token floor.

So one request can overshoot by about its own input share beyond the estimate. For a model without a catalog price (`allowUnpriced`), nothing is capped.

## Shared code

The command runner, sandbox, confined tools, budget cap and model runtime bridge come from `@minhtri2710/pi-durable-shared` (`command`, `sandbox`, `workspace-tools`, `budget`, `isolated-session`). Pi's local package installer does not install npm dependencies, so run `npm install --legacy-peer-deps` here first.
