# AgentRed in Blood

The SDK lives in [agents](agents). Its workspace and the Stdio-only host program share one pure reducer. Both workspaces pin Blood 0.0.25. Building the host program requires no external package fetch.

## Run a scripted agent

From this directory, with Blood 0.0.25 on PATH, run the following commands. The first fetch downloads the locked first-party packages. On Apple Silicon use macOS 15+ with current Apple tools. On an older system, set `BLOOD_CC` to an LLVM 20 clang executable for SDK builds and tests. LLVM 20.1.8 was tested on macOS 14.6.

```sh
cd agents
blood pkg fetch
blood check && blood lint && blood test
blood build harness.agents.main --release -o /tmp/agentred-demo
/tmp/agentred-demo
```

[The example](agents/checks/quickstart.blood) prints `Hello` without network calls.

```blood
namespace harness.agents
pub fn main() needs { std.sys.Stdio } {
    let a = Agent { name: "writer", model: "demo", instructions: "Be brief." }
    let runner = Runner { agents: [move a] }
    let reply = ModelReply { provider: "local", model: "demo", text: "Hello" }
    provide { Journal.Memory, Control.Live, std.sys.Clock.Fixed, Sandbox.Disabled,
              Toolbox.None, std.tasks.Tasks.Deterministic, Model.Script([move reply]) } {
        let out = runner.run("hello", "Greet me")
        std.sys.Stdio.eprintln(out.text)
    }
}
```

For a typed tool and actor mailbox, build `harness.agents.example.main` from the same directory. [The example](agents/checks/extension.blood) derives the schema from a Blood struct, decodes the arguments with `arguments<T>`, and provides a `Toolbox` layer.

### Running and resuming

- Supply a `Model` layer for completion and pricing, a `Sandbox` layer for file and command access, and `std.tasks.PoolTasks` for concurrent execution. The caller owns the sandbox lifetime and the delta channel passed to `Runner.stream`. Stream consumers should treat deltas as provisional until output guards pass.
- Enable tools explicitly with `Agent.tools`. Calls in a batch return results in order. Adjacent reads may run concurrently. Writes, exact edits and commands run serially. Only mark custom handlers read-only when they have no side effects. Enforce file and command permissions in the sandbox layer.
- Register handoff and child agent names in `handoffs` and `children`. Both share the original limits and may only use a subset of the current agent’s tools. Guardrails can deny a phrase or bound byte length. Structural schema checks support primitive types, arrays with items, and objects with properties, required fields and boolean additionalProperties. Other validation keywords fail closed.
- Set `Limits.usd_micros` for a hard quote requirement. Unpriced requests are refused. A cancelled or uncertain request keeps its reservation. Token admission reserves the configured maximum input and output for a turn. Providers must respect those bounds. A reported overrun stops further calls.
- Use `Journal.SQLite(path.clone())` with `Control.Live`, filesystem and clock services for cross-process control. Reuse the session ID and same runner configuration to resume. An active lease blocks takeover. A missing model or tool receipt yields `.Ambiguous` and needs reconciliation. Keep the database private. Events include full prompts, tool data and opaque provider state.
- `Control.list()` reads status, `Control.events(id, after)` reads events after a cursor, and `Control.send(id, command)` queues `.Steer` or `.Stop`. `Supervisor.run` bounds active jobs and retries storage interruptions. Cancel the enclosing scope to stop active work and skip queued jobs. Handlers must cooperate with cancellation. The watchdog cancels the scope after 20 seconds without a confirmed renewal, leaving 10 seconds before lease expiry.

### Offline process checks

Build `harness.agents.checks.main` and `harness.agents.stress.main` inside the SDK workspace. Use a fresh database for each check. For takeover, run the first binary with `DB owner`, wait for `ready`, invoke it with `DB stop`, kill the owner and run `DB recover` after two seconds. For concurrency, start the second binary with `DB workers` and invoke it with `DB control` from another process. The expected result is 19 completions including one steered run, one requested cancellation and zero unexpected cancellations.

## Command line

Build the `agentred` program from the `agents` directory:

```sh
blood build harness.agents.cli.main --release -o agentred
agentred doctor
agentred run "Fix the failing test" --provider anthropic/claude-opus-5-6 --sandbox docker --workspace . --budget 0.50
```

Repeat `--provider` to give it several, tried in order; `--strategy` also accepts `cheapest`, `fastest` and `round-robin`. Keys come from the environment. `--budget` needs a price for every provider, set with `input_micros_per_m` and `output_micros_per_m` in the `--config` file.

From another terminal, `ps`, `logs <id> --follow`, `steer <id> "<text>"` and `stop <id>` manage a run through its SQLite journal.

An isolated sandbox gets a copy of the workspace. The run prints a patch, and `--apply` writes it back.

- Git's ignore rules apply. Credential files such as `.env` and `.pem`, symlinks, binary files and files over 1 MiB are never copied. The limit is 4,096 files and 16 MiB.
- `--apply` writes nothing if any affected file changed on your side during the run.
- File permission changes made in the sandbox are not reported.
- `--sandbox local` works directly in the folder and is not isolated.

A run that used tools in an isolated sandbox cannot be resumed, because that sandbox is gone. A process killed during a model call leaves the run `Ambiguous`: the provider may have billed the call, so it is not repeated.

Docker, Boat, Daytona and Fly sandboxes and all 16 providers are tested against recorded or scripted responses, not the live services.

## The next-step protocol

The offline engine replays a list of committed facts and prints the one thing the host must do next. It never calls a model, runs a tool or touches a file.

- `agents/reducer/engine.blood`: the pure reducer. `Engine.new(max)`, `e.apply(fact)`, `e.next()`.
- `wire.blood`: JSON in and out.
- `main.blood`: the stdin/stdout program.

### Build and test the host program

Needs Blood 0.0.25. Run from this directory:

```sh
BLOOD=../../node_modules/.blood-toolchain/blood
$BLOOD test && $BLOOD check && $BLOOD lint
mkdir -p bin && $BLOOD build harness.main --release -o bin/harness
echo '{"maxCalls":24,"facts":[]}' | bin/harness
```

## Input

`{"maxCalls":24,"facts":[...]}`. Every fact has exactly the four strings `kind`, `callId`, `name` and `args`. Unknown or missing fields are refused.

| `kind` | Meaning | Rules |
| --- | --- | --- |
| `call` | A completed model response with one tool call | New `callId`, known tool, `args` is JSON text for an object |
| `next_call` | Another call from the same model response | Follows the `result` of the call before it. Same rules as `call`, but uses no budget. At most 32 calls per response |
| `model_error` | A completed response the host could not use, reason in `args` | No open call. Empty `callId` and `name` |
| `steer` | Guidance from the host in `args`, such as the hint of a fork | No open call. Empty `callId` and `name`. Uses no budget and resets the loop checks below |
| `result` | The committed result, in `args` | Same `callId` and `name` as the open call. Any text |
| `done` | The model says it is finished, summary in `args` | No open call. Empty `callId` and `name` |
| `cancel` | Stop now | Allowed while a call is open. Other fields are ignored |

Tools: `read`, `read_many`, `list`, `search`, `glob`, `apply_patch`, `write_file`, `delete_file`, `move_file`, `run_recipe`, `exec`.

## Output

One JSON line. `kind` is `model`, `tool`, `finish` or `stop`, with `callId`, `name`, `args` and `reason` always present. `tool` echoes `args` unchanged. `finish` carries the summary in `args`.

Extra fields: `code` (stop cause), `unresolvedCallId` (a call with no accepted result when the turn stopped), `modelCalls`, `protocol`.

Stop codes: `cancelled`, `budget_exhausted`, `repeated_call`, `invalid_input`, `malformed_history`, `unknown_tool`, `invalid_arguments`, `limit_exceeded`.

The program exits 0 whenever it prints a command, including a `stop`. Any other exit, or no output, is a crash: do not dispatch anything.

## Behavior to know

- `maxCalls` counts model responses, so each `call`, `model_error` and `done` uses one. A `next_call` does not. The last one may still be a tool call: its result is accepted, then the turn stops. The maximum is 1000. Zero stops at once.
- The first stop is final. Later facts do not change it.
- A call that already gave the same result twice stops the third time. A new `apply_patch`, `write_file`, `delete_file` or `move_file` resets this check, unless its result starts with `{"error":`.
- Three `model_error` facts in a row stop with `repeated_call`. A usable `call` resets the count.
- Five refused edits stop with `repeated_call`, even if their `args` differ or other tools ran between them. Only an accepted edit resets the count.
- Limits: 64 MiB of stdin, 1 MiB of call `args` or summary, 4 MiB per result, 256 bytes per `callId`, 64 keys and 32 levels in `args`.

## What the host must do

- Commit each fact before replaying, and never dispatch the same `tool` command twice. Replaying an open call returns `tool` again, so check for an existing receipt first.
- For a response with several calls, commit the first as `call`, run it and commit its `result`, then commit each remaining one as `next_call`. The engine does not know about calls that are still waiting. It answers `model`, or a budget stop, until the next one is committed.
- Start the result of every refused tool call with `{"error":`, with no space before the key. The loop checks depend on it.
- Validate each tool's own fields, paths, digests and permissions. The engine only checks that `args` is a well-formed object.
- Reconcile `unresolvedCallId` after a stop. That call may have taken effect.
- Treat `finish` as a request to verify. It is not proof of success.
