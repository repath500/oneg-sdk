# Blood harness engine

The first-party agent loop, offline H1 slice. It replays a list of committed facts and prints the one thing the host must do next. It never calls a model, runs a tool or touches a file.

- `engine.blood`: the pure reducer. `Engine.new(max)`, `e.apply(fact)`, `e.next()`.
- `wire.blood`: JSON in and out.
- `main.blood`: the stdin/stdout program.

## Build and test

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
