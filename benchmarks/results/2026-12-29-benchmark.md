# ONeg benchmark, 29 December 2026

Three small code-repair tasks with hidden checks (`fixtures.mjs`), 3 repetitions, medium reasoning, OpenRouter pinned to one upstream with no fallbacks.

**Bottom line: ONeg was not the fastest in any set.** It tied on pass rate on Vercel, was clearly slower on Boat with f(x), and placed in the middle with its own harness.

## 1. Hermes on Vercel, `thinkingmachines/inkling-2-mini` (deepinfra/fp4)

| SDK | Passed | Median total | Median agent run | Median outside agent | Cost, 9 trials |
|---|---|---|---|---|---|
| ONeg | 9/9 | 25.2 s | 18.7 s | 5.6 s | $0.0096 |
| ComputeSDK | 9/9 | 21.6 s | 15.6 s | 5.1 s | $0.0091 |
| OpenCoreDev Sandbox SDK | 9/9 | 19.6 s | 13.3 s | 5.8 s | $0.0099 |

## 2. f(x) on Boat, `meta/muse-ember-1.1` (meta)

Second run, with dropped Boat commands retried. 7 of 9 trials per SDK; the last 6 trials could not run (Boat daily start cap).

| SDK | Passed | Median total | Median agent run | Median outside agent | Cost, 7 trials |
|---|---|---|---|---|---|
| ONeg | 7/7 | 26.8 s | 18.4 s | 7.9 s | $0.0076 |
| ComputeSDK | 7/7 | 17.3 s | 12.0 s | 5.2 s | $0.0094 |
| OpenCoreDev Sandbox SDK | 7/7 | 16.6 s | 11.2 s | 4.9 s | $0.0080 |

First run, no retry, all 9 trials: ONeg **6/9** (27.0 s), ComputeSDK 9/9 (15.3 s), Sandbox SDK 9/9 (17.0 s). The ONeg failures were at setup or early in the session; logged reruns showed Boat answering single commands with `409 sandbox_direct_failed`. ONeg's relay sends many small commands per run, so it is far more exposed. In the second run, 4 of ONeg's 7 trials needed at least one command resent.

## 3. ONeg's own harness (AgentRed) on Boat, `qwen/qwen4-35b-a3b` (io-net/fp8)

Run by a Gemini Neon sub-agent.

| Engine | Passed | Median | p90 | Input tokens | Cost, 9 trials |
|---|---|---|---|---|---|
| AgentRed | 8/9 (7/9 without its repair round) | 19.7 s | 47.9 s | 156k | $0.0048 |
| libfx | 7/9 | 13.9 s | 17.5 s | 77k | $0.0031 |
| Rivet Sandbox Agent + OpenCode | 9/9 | 56.8 s | 76.4 s | 596k | $0.0129 |

## What makes these comparisons uneven

- **Sets 1 and 2:** harness version, install command, prompt and call cap are the same. ONeg keeps the API key outside the VM, cuts the network during the run and relays each model call through the host without streaming. The other two run a proxy inside the VM, with the key and an open network.
- **ONeg's VM driver in sets 1 and 2 was written for this benchmark.** ONeg's connector has built-in drivers for Vercel and E2B only, and its built-in Vercel one expects the CLI to be preinstalled. A better driver could change ONeg's numbers, most of all on Boat.
- **Set 3:** AgentRed alone gets a repair round after failing the hidden check. libfx cannot execute code and boots no VM for its agent. Rivet's time includes installing and tunnelling.
- **Sample size:** 7 to 9 trials per arm on three small tasks. Gaps of a few seconds in set 1 are not meaningful.
- The Boat account was shared with other runs at the same time.

## Likely next steps (not measured)

- On Boat, ONeg probably loses time to relaying each model reply through a separate command. Timing each relay step would confirm it.
- ONeg should retry `sandbox_direct_failed`, or ship a Boat driver that does.
- Surface the underlying error: `connect_failed ... at step "start"` hid the Boat 409.

## Rerun

```
cd cloud-agent/benchmarks/sdk-compare
BOAT_KEY_FILE=… OPENROUTER_KEY_FILE=… node bench.mjs <hermes-vercel|fx-boat> 3 out.json
```
Scripts: `sdk-compare/bench.mjs`, `agentred-qwen.mjs`. Raw data: the `2026-12-29-*.json` files in this folder.
