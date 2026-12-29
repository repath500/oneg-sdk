# External coding agents

`createExternalHarness` runs one coding task through a real agent CLI in a guest that your host supplies. OpenCode uses [Agent Client Protocol v1](https://agentclientprotocol.com/protocol/v1/overview) through `opencode acp`. Codex uses the [app-server](https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md) thread and turn protocol through `codex app-server`. The module has no dependencies and never starts a process itself.

```js
import { createExternalHarness } from './external/index.mjs'

const harness = createExternalHarness({ id: 'opencode', connect })
const { files, usage, model } = await harness.run({
  runId, task, model: 'model-name', provider: { id: 'openrouter', upstream: 'azure' },
  files: { 'src/units.json': '{"hour":60}' }, writable: ['src/units.json'], signal, maxCalls: 8
})
```

`files` holds every input path with its final text. `usage` and `model` come from the broker receipt. Validate the files and run your own verification before accepting them. [index.d.mts](index.d.mts) has the exact types, options and error codes.

Three options loosen or tighten a run. All are off by default.

| Option | Effect |
| --- | --- |
| `shell: 'enabled'` | The agent may run commands. The guest still has no network. |
| `allowCreateDelete: true` | New and deleted text files are accepted. Files outside `writable` stay read-only. A path missing from the result was deleted. |
| `verifyModelMatch: true` | The run fails with `model_mismatch` unless the provider reports the requested model. A dated snapshot of it, or the name without its vendor prefix, counts as a match. |

The worker in [`host/`](../host/worker.mjs) accepts edits to existing files only, so leave `allowCreateDelete` off there.

## Ready-made `connect`

`createSandboxConnector` runs the CLI in a fresh Vercel or E2B sandbox.

```js
import { createExternalHarness, createSandboxConnector } from './external/index.mjs'

const connect = createSandboxConnector({
  sandbox: { id: 'vercel', credentials: { token, teamId, projectId } },
  harness: 'opencode', provider: 'openrouter', upstream: 'azure', apiKey, model: 'model-name'
})
const harness = createExternalHarness({ id: 'opencode', connect })
```

- **Provider key.** It stays in your process. A small bridge in the guest serves the model endpoint on loopback and passes each request over the command's own stdio. The host checks the run token, model and tools, counts the call, adds the key and calls the provider. No public relay URL is needed.
- **Network.** The guest can reach only `registry.npmjs.org` while npm installs the pinned CLI version. Access is then removed and tested before any source arrives. Set `sandbox.binary` to a CLI in your own image to skip the install and never open the network.
- **Providers.** OpenCode needs Chat Completions and Codex needs Responses. `openai-direct`, `openrouter` and `vercel-gateway` offer both. `openai-responses` works with Codex. `{ id: 'openai-compatible', baseUrl }` must offer the one your CLI uses. Claude Code uses Anthropic Messages. Aider, Goose and custom Chat Completions clients can use any compatible preset, including keyless Ollama and LM Studio on the host.
- **Usage.** A call that ends without a token count makes the whole receipt unavailable. A 4xx counts as a call with no tokens.
- **Matching options.** `shell` and `allowCreateDelete` must be the same on the connector and the harness, or the run stops with `policy_unavailable`.
- **Time.** The install counts toward `wallMs`, which defaults to two minutes.
- **Other sandboxes.** Pass an object with `create()` as `sandbox`. `GuestSandbox` in [index.d.mts](index.d.mts) is the contract.

The guest image needs Node.js 18 or later and, without `binary`, npm. With a shell, the agent can read its run token and spend calls directly, but only within `maxCalls`.

## One-shot CLIs

Install a trusted CLI in the sandbox image and specify its absolute path. The bridge starts the binary after the host checks the session policy and reads back the workspace. It passes arguments directly, closes stdin after the prompt and discards stderr. A zero exit, accepted stdout, a valid receipt and confirmed teardown are all required.

| ID | Adapter | Guest requirements |
| --- | --- | --- |
| `claude-code` | `claudeCode` | `claude` with `dontAsk` and stream JSON support. Reads and edits are allowed. Bash requires explicit shell access. Use `provider: 'anthropic'`. |
| `critique-code` | `critiqueCode` | [CritiqueCode](https://github.com/repath500/critique-code) (`@critiquedotsh/harness`, `critique-code` binary) running its controller-owned author, forced review, and verified repair loop in plain JSON mode (`chat --new --json`). Routes inference through the host relay via `CRITIQUE_INFERENCE_BASE_URL` / `OPENROUTER_BASE_URL` / `OPENAI_BASE_URL`. Set `shell: 'enabled'` on both sides. |
| `aider` | `aider` | Aider with Git, auto-commits, lint and shell suggestions disabled. Omit project `.env` and `.aider.*` configuration. |
| `goose` | `goose` | Goose with the developer extension. Its shell and file tools ship together, so set `shell: 'enabled'` on both sides. |
| `amp` | `amp` | Amp execute mode requires shell access and your own `connect` with an Amp-compatible broker. The built-in relay cannot pin models or account for calls on Amp's proprietary service and rejects this route. |

```js
import { createExternalHarness, createSandboxConnector } from './external/index.mjs'

const model = 'qwen2.5-coder:32b'
const connect = createSandboxConnector({
  sandbox: { id: 'e2b', credentials, template, binary: '/opt/bin/aider' },
  harness: 'aider', provider: 'ollama', model
})
const agent = createExternalHarness({ id: 'aider', connect })
await agent.run({ runId, task, files, writable, maxCalls: 8, provider: 'ollama', model })
```

Aider and Goose use plain text and must produce nonempty output. Claude Code and Amp must end with a successful JSON result. stdout is limited to 1 MiB per line and 16 MiB total by default. The final snapshot enforces file rules. Verify edits independently. Tests cover scripted processes and session doubles. Validate the installed CLI version in your image before production use.

### Bring your own CLI

`createCustomHarness` returns an adapter. Pass it as both `harness` on the connector and `id` on the harness. Use the ID `custom` for the SDK's custom route. The callbacks are trusted host code. Build the environment from the provided run token and guest URL, and keep secrets and host environment variables out of the invocation.

```js
import { createCustomHarness, createExternalHarness, createSandboxConnector } from './external/index.mjs'

const cli = createCustomHarness({
  id: 'custom',
  buildInvocation({ prompt, model, baseUrl, token }) {
    return {
      command: 'my-agent', args: ['--model', model, '--no-shell'], stdin: prompt,
      env: { OPENAI_BASE_URL: baseUrl, OPENAI_API_KEY: token }
    }
  },
  parseOutput(stdout) { return JSON.parse(stdout).status === 'done' }
})
const connect = createSandboxConnector({ sandbox: { ...sandbox, binary: '/opt/bin/my-agent' },
  harness: cli, provider: 'groq', apiKey, model })
const harness = createExternalHarness({ id: cli, connect })
```

The sandbox connector always launches the pinned `sandbox.binary`. A custom session may use `command` to select an approved binary. Reject unsupported policy combinations in your builder. Return false or throw from `parseOutput` to reject a run. Output cannot override the model, usage or workspace.

## What `connect` must supply

Read this if you write your own.

`connect({ id, runId, model, provider, writable, maxCalls, signal })` is trusted host code. It resolves after the guest, the agent process and the model relay are ready. If it rejects, it must clean up its own partial allocation.

| Field | Contract |
| --- | --- |
| `id`, `policy` | The session ID and the guarantees already in force. Every `SessionPolicy` field must match the request exactly. |
| `transport` | Agent stdout as `output`, RPC stdin as `write` (or CLI launch as described below), and `stop()`, which resolves only once the whole process tree is dead. |
| `workspace` | An empty canonical `cwd`, `write(files)` and `snapshot()`. The snapshot lists every entry, with `null` for links, directories without files and other non-text entries. |
| `receipt()` | The broker's final ledger, read after `stop()`. Revoke the run credential and settle in-flight calls first. |
| `close()` | Destroys the guest and returns `{ cleanup: 'confirmed' }` only when that is known. |

For one-shot CLIs supply `transport.relay = { baseUrl, token }` and `transport.launch({ command, args, env, stdin })`. Start in the isolated workspace with a clean environment, feed stdin, close it, end the stdout iterable and resolve with the exit code. For Amp, supply the root URL of your restricted Amp service and a run-scoped Amp credential. Enforce the requested model and call budget in that service.

The adapter can check these claims for consistency but cannot prove them. The relay has to enforce these rules:

- Accept only the run token, the pinned model and one endpoint: `POST /v1/chat/completions` for Chat Completions clients, `POST /v1/responses` for Codex or `POST /v1/messages` for Claude Code.
- Count a call before forwarding it. Refuse calls over `maxCalls` with HTTP 403 and add them to `deniedCalls`.
- Pin the upstream, cap output tokens and concurrency, and reject hosted tools. `run()` has no output token setting.
- Add the provider key outside the guest. The guest holds only the short-lived run token.

`guestConfig({ id, model, writable, baseUrl, home, cwd })` returns the command, arguments, environment and config files used in the smoke check. Write its `files`, merge its `env` and set `MODEL_RELAY_TOKEN` to the run token. Start from an empty environment. Keep `home` outside both `cwd` and the temporary directory.

## Order of a run

1. Check the policy. Nothing is sent to the guest if any field is missing or different.
2. Write the files, read them back, then start the protocol and check the selected model. Codex must also echo the working directory, approval policy, sandbox and an empty instruction list.
3. Send one prompt. On cancellation or timeout, send `session/cancel` or `turn/interrupt` first.
4. Stop the agent, read the receipt, read the workspace, then close the session.

Every failure throws `ExternalHarnessError` with a `code`, a `cleanup` status and, when the receipt is valid, `usage`. Bill from `error.usage` on failures. Treat missing usage as unknown, not zero. A new or missing file, an edited read-only file, a refused call or unconfirmed cleanup is always a failure.

## Limitations

- Text files only. One turn per session, with no resume, streaming progress, MCP servers or follow-up questions.
- Without `shell`, the agent cannot run tests. Verification always stays with the host.
- Codex has no file reading tool once its shell is off, so all file contents go into its prompt. OpenCode reads files itself.
- Codex models must be in its catalog. Unlisted models lose the patch tool, so the run fails with `unsupported`. Set `model_catalog_json` in the guest for other models.
- Newer Codex models use code mode, a V8 isolate that calls the patch tool. It is not a shell, but the guest must allow it to run.
- OpenCode's prompt result counts only its last model call, which is why agent usage is never returned.
- Codex cannot limit edits to individual files, so read-only violations are caught in the final snapshot.
- Codex keeps its own `workspace-write` sandbox. If the guest kernel cannot support it, the run fails. Do not switch it off to get past that.
- `createSandboxConnector` has not run in a live Vercel or E2B sandbox. Its tests use mock SDKs with real local processes. Both published CLIs have also made an edit through it on macOS with scripted model replies. The Linux process search in `stop()` has not been run.
- The connector delivers each model reply whole, after the provider finishes it.

## Checks

Run these from `cloud-agent/`.

```sh
node --test external/*.test.mjs
```

The smoke check drives published binaries with a scripted loopback relay. It covers a real edit, a refused second call and cancellation. No account, key or paid call is involved. The CLI itself does run on your machine as your user, with a temporary home and no isolation, so this is not a template for `connect`. Unpack the binaries in a scratch directory without installing them. For Apple silicon:

```sh
dir=$(mktemp -d) && mkdir "$dir/opencode" "$dir/codex"
npm pack --silent --pack-destination "$dir" opencode-darwin-arm64@1.19.6 @openai/codex@0.180.0-darwin-arm64
tar xzf "$dir"/opencode-darwin-arm64-1.19.6.tgz -C "$dir/opencode"
tar xzf "$dir"/openai-codex-0.180.0-darwin-arm64.tgz -C "$dir/codex"
node external/smoke.mjs opencode "$dir/opencode/package/bin/opencode"
node external/smoke.mjs codex "$dir/codex/package/vendor/aarch64-apple-darwin/bin/codex"
```

Set `SMOKE_MODEL=gpt-5.6-sol` to make the edit through Codex code mode, and `SMOKE_DEBUG=1` to see agent stderr. These two versions are the only ones tested, on macOS arm64. Rerun the check before changing either pin, and in the actual guest image.
