# Blood Harness Provider Adapters

Dependency-free Node.js 22 ESM tool-calling adapters for the built-in Blood harness (`cloud-agent/harness/`).

## Public API

Import from `cloud-agent/providers/index.mjs`:

```js
import { createProvider, ProviderError, isProviderError } from "./index.mjs";

const provider = createProvider({
  id: "openai-direct", // see Wire Contract for the others
  apiKey: process.env.PROVIDER_API_KEY,
  fetch: globalThis.fetch, // optional (defaults to globalThis.fetch)
  timeoutMs: 60_000,       // optional (default 60000); for a stream, the longest silence
  upstream: undefined,     // optional host pin for "openrouter", rejected otherwise
  baseUrl: undefined,      // required API root for "openai-compatible", rejected otherwise
  cacheTtl: undefined,     // "5m" (default) or "1h", "anthropic" only
  promptCacheRetention: undefined, // "in_memory" or "24h", OpenAI only
});

const result = await provider.complete({
  model: "gpt-5-mini",
  task: "Correct the seconds in an hour without changing minutes.",
  facts: [],               // committed Blood harness facts (complete call/result pairs only)
  signal: undefined,       // optional AbortSignal
  maxOutputTokens: 4096,   // optional positive safe integer
});
// result:
// {
//   fact: { kind: "call" | "done", callId: string, name: string, args: string },
//   facts?: CallFact[],            // only when multiTool returned more than one call
//   usage: { inputTokens: number, outputTokens: number, cachedInputTokens?: number, cacheCreationInputTokens?: number, reasoningTokens?: number },
//   model: string,
//   assistantContext?: object      // store under fact.callId and pass back as turnContext
// }
```

`cachedInputTokens` and `cacheCreationInputTokens` are parts of `inputTokens`, and `reasoningTokens` of `outputTokens`. They are not additions, and appear only when the provider reports them. Totals mean the same everywhere: Anthropic cache reads and writes are added to `inputTokens`, and Gemini thinking to `outputTokens`. Anthropic bills cache writes above the normal input rate. Set `cacheWriteInputMicrosPerMillion` in the `pricing` of a run to count that.

### Optional flags for `complete()`

All are off by default, and the request is then the same as before they existed.

| Flag | Effect |
| --- | --- |
| `stream`, `onDelta` | Stream the reply. `onDelta` gets provisional text only. |
| `preserveReasoning` | Send earlier reasoning back from `turnContext`. |
| `parallelReads`, `execAllow` | Add `read_many` and `exec`. |
| `finalOnly` | Remove `run_recipe`. |
| `writeFile`, `deleteFile`, `glob` | Add `write_file({ path, text, expected? })`, `delete_file({ path, expected? })` and `glob({ pattern })`. |
| `lineReads` | Allow `startLine` and `endLine` on `read`, 1-based and inclusive. |
| `optionalPatchDigest` | Make `expected` optional on `apply_patch`. |
| `multiTool` | Allow up to 8 calls per turn, or 16 with `enhancedTools`. |
| `recoverableErrors` | Return the model's mistakes instead of throwing. |
| `remainingCalls` | Calls left, including this one. Adds a hint to finish at 2 and 1. |
| `enhancedTools` | More arguments for `read`, `list`, `search` and `apply_patch`. See the [broker](../broker/README.md). |
| `moveFile` | Add `move_file({ from, to, expected? })`. |
| `readOnly` | Remove `apply_patch` and tell the model that it cannot edit. |
| `resultSchema` | Add `submit_result`, whose arguments follow this JSON Schema. The host checks them. |
| `concisePrompt` | A shorter system prompt that leaves out what the tool definitions say. |
| `repoMap` | Text put after the task in the first message. [`buildRepoMap()`](repo-map.mjs) makes one. |
| `promptCache` | Ask the provider to cache the stable part of the request. See below. |
| `compactAbove`, `compactLarge` | Leave out old tool output. See below. |

**`promptCache`.** Tools are always sent in the same order and nothing in the prompt changes between turns, so each request starts with the previous one. With this flag the adapters also do the following.

| Provider | What is sent |
| --- | --- |
| `anthropic` | `cache_control` at the end of the history, in addition to the system prompt and tools. `cacheTtl: "1h"` keeps entries longer and costs more to write. |
| `openai-direct`, `openai-responses` | `prompt_cache_key`, a hash of the system prompt and tool names. `promptCacheRetention` is sent whenever you set it. |
| `openrouter` | `prompt_cache_key`, and `cache_control` for `anthropic/` and `google/` models. |
| Others | Nothing extra. Some cache a repeated prefix by themselves. |

See the guides from [OpenAI](https://developers.openai.com/api/docs/guides/prompt-caching/index.html) and [OpenRouter](https://openrouter.ai/docs/guides/best-practices/prompt-caching.md) for minimum sizes and prices.

**`compactAbove`.** Once the tool history passes this many bytes, output that a later edit or repeated call replaced is left out. With `compactLarge`, old results above 8 KiB are also cut to their start and end if that was not enough. The last four turns stay complete. Each trim changes the prefix, which costs one cache miss, so it must free at least a quarter of the limit, or an eighth with `compactLarge`.

The adapters only declare and validate tools. The host has to run them.

**`multiTool`.** Commit calls as `call, call, result, result` or `call, result, call, result`. The second order needs `turnContext`, which records which calls belonged together.

**`recoverableErrors`.** A model mistake returns `{ modelError: { code, message, callId?, name? }, usage, model }`, so the tokens can still be billed. Codes are `unknown_tool`, `invalid_tool_arguments`, `invalid_tool_json`, `too_many_tool_calls`, `output_truncated` and `empty_response`. One bad call rejects the whole turn. To let the model try again, append this fact:

```js
facts.push({
  kind: "model_error", callId: modelError.callId ?? "", name: modelError.name ?? "",
  args: JSON.stringify({ code: modelError.code, message: modelError.message }),
});
```

Refusals, broken responses, invalid usage and reused call IDs still throw.

Additional named exports: `ProviderError`, `isProviderError`, `HARNESS_TOOLS`, `DEFAULT_TIMEOUT_MS`, `MAX_REQUEST_BYTES`, `MAX_RESPONSE_BYTES`.

## Wire Contract

| `id` | Endpoint | Routing |
| --- | --- | --- |
| `openai-direct` | `https://api.openai.com/v1/chat/completions` | Direct; `upstream` option is rejected. |
| `vercel-gateway` | `https://ai-gateway.vercel.sh/v1/chat/completions` | Accepts a Gateway key or a short-lived project OIDC token. Gateway chooses the upstream. Sends `max_tokens`. |
| `openrouter` | `https://openrouter.ai/api/v1/chat/completions` | OpenRouter picks the host. With `upstream`, sends `provider: { only: [upstream], allow_fallbacks: false }`. |
| `openai-compatible` | `<baseUrl>/chat/completions` | For vLLM, Ollama, LiteLLM and similar. `baseUrl` must be `https://`, or `http://` on `127.0.0.1` or `localhost`. `apiKey` is optional. Sends `max_tokens`. |
| `anthropic` | `https://api.anthropic.com/v1/messages` | `x-api-key` and `anthropic-version: 2023-06-01`. Caches the tools and system prompt. `max_tokens` defaults to 16000. |
| `openai-responses` | `https://api.openai.com/v1/responses` | Sends `store: false` and `strict: false` tools. |
| `google` | `https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent` | `x-goog-api-key`. Streams from `:streamGenerateContent?alt=sse`. |

Every request is a single `POST` with redirects disabled. Chat Completions requests use `Authorization: Bearer <apiKey>`, `tool_choice: "auto"`, `parallel_tool_calls: false` unless `multiTool` is on, and `max_completion_tokens` except where noted. The last three providers translate to and from the Chat Completions shape in their own module, so one validator covers them all.

Notes on reasoning:

- **Anthropic and OpenAI Responses:** with `preserveReasoning`, thinking blocks and reasoning items go back unchanged and in order. The adapter does not set a thinking mode or effort, so the model's default applies.
- **Gemini:** thought signatures always go back, because Gemini 3 and later reject calls without them. If `turnContext` is missing, the documented placeholder is sent instead, which can lower quality.
- **Gemini parallel calls:** they cannot be switched off. Use `multiTool` or `recoverableErrors`, or a turn with two calls throws.

### Conversation & Tool Contract

- Reconstructs `messages` as `[system, user(task), ...(assistant(tool_calls), tool(tool_call_id, content))]` from committed harness `facts`.
- Rejects malformed, terminal (`done`/`cancel`), or open-call histories before calling `fetch`.
- Declares exact function tool schemas (`additionalProperties: false`):
  - These are the definitions without optional flags:
  - `read({ path })`
  - `list({})`
  - `search({ query })`
  - `apply_patch({ path, expected, before, after })` where `expected` is the 64-character lowercase SHA-256 hex digest from `read`
  - `run_recipe({ recipe: "verify" })`
- Without `multiTool`, enforces strictly one tool call per turn (`finish_reason: "tool_calls"` with `tool_calls.length === 1`) or normal non-empty assistant text (`finish_reason: "stop"` -> `{ kind: "done", callId: "", name: "", args: text }`).

## Bounds, Safety & Errors

- **Bounded payloads:** `MAX_REQUEST_BYTES` (8 MiB, checked before `fetch`) and `MAX_RESPONSE_BYTES` (2 MiB for a JSON reply) or `MAX_STREAM_BYTES` (32 MiB for a stream), checked via `Content-Length` and chunk count with reader cancellation. A stream may run for 10 minutes, or `timeoutMs` if that is longer.
- **Harness parity:** Validates `callId` (1–256 visible ASCII bytes, unique across history) and JSON object `args` (≤ 1 MiB, depth ≤ 32, ≤ 64 unique top-level keys, no duplicate top-level keys, no lone UTF-16 surrogates).
- **No redirects, no retries:** `redirect: "error"` (or `"manual"` on Workers) plus explicit 3xx/`redirected` rejection; `fetch` is called at most once per `complete()`.
- **No secret or response-text leaks:** `ProviderError` never includes `apiKey`, raw upstream error objects, `SyntaxError` snippets, or HTTP response body text.
- **Timeouts & cancellation:** Both `signal` and `timeoutMs` cover the `fetch()` call and response body streaming.
- **Error codes (`ProviderError.code`):** `INVALID_HISTORY`, `REQUEST_TOO_LARGE`, `ABORTED`, `TIMEOUT`, `REDIRECT_NOT_ALLOWED`, `NETWORK_ERROR`, `AUTH_ERROR`, `RATE_LIMITED`, `UPSTREAM_ERROR`, `HTTP_ERROR`, `RESPONSE_TOO_LARGE`, `INVALID_FINISH_REASON`, `INVALID_RESPONSE`.

## Limitations

- **Not run live:** Prompt caching, and the `anthropic`, `openai-responses`, `google` and `openai-compatible` adapters, have only been tested with mocked responses.
- **Context limit:** Reasoning for one turn is dropped if its `assistantContext` would exceed 128 KiB.
- **Compaction is opt-in here:** Pass `compactAbove`. The [worker](../host/worker.mjs) does this for routes with `compactHistory`. The decisions depend only on `facts`, so later requests repeat them.
- **No retries:** Retry and backoff policy remain the host's responsibility.

## Tests

Run offline unit tests (mocked `fetch`, zero network calls):

```sh
node --test cloud-agent/providers/*.test.mjs
```
