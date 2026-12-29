# Blood tool broker

Answers one workspace tool call from the [harness](../harness/README.md). The host sends a trusted snapshot of the workspace, and the broker returns a result, a proposed edit or a refusal. It never opens a file, runs a recipe or uses the network. The package only has the `Stdio` capability.

- `tools.blood`: the tool rules and limits, with no effects.
- `wire.blood`: JSON in and out.
- `session.blood`: the workspaces kept between requests, with no effects.
- `main.blood`: the stdin/stdout program. Its `serve()` loop owns the only state.

## Build and test

Needs Blood 0.0.25. Run from this directory:

```sh
BLOOD=../../node_modules/.blood-toolchain/blood
$BLOOD test && $BLOOD check && $BLOOD lint
mkdir -p bin && $BLOOD build --release -o bin/broker
printf '%s' '{"files":[],"name":"list","args":"{}"}' | bin/broker
```

## Input

```json
{"files":[{"path":"src/a.ts","text":"...","digest":"<sha256>","writable":true}],"name":"read","args":"{\"path\":\"src/a.ts\"}"}
```

`args` is JSON text, passed on unchanged from the harness `tool` command. Every field is required unless marked `?`. Unknown, missing or duplicate fields are refused, in the request and in `args`.

| `name` | `args` | Reply |
| --- | --- | --- |
| `list` | `{"digests"?}` | `{"files":[{"path","digest","bytes","writable"}]}`, without `digest` if `digests` is false |
| `search` | `{"query","caseInsensitive"?,"pathGlob"?}` | `{"matches":[{"path","line","column","text"}],"truncated"}` |
| `search` | the same with `"filesOnly":true` | `{"files":["path"],"truncated"}` |
| `search` | the same with `"countOnly":true` | `{"matches","files"}`, both numbers |
| `glob` | `{"pattern"}` | `{"files":[...]}`, as in `list` |
| `read` | `{"path"}` | `{"text","digest"}` |
| `read` | `{"path","startLine"?,"endLine"?,"lineNumbers"?,"hashline"?}` with at least one option | `{"text","digest","startLine","endLine","totalLines"}` |
| `apply_patch` | `{"path","expected"?,"before","after"}` | an `edit` |
| `apply_patch` | `{"path","expected"?,"startAnchor","endAnchor"?,"after"}` | an `edit` with new anchors |
| `apply_patch` | `{"path","expected"?,"edits":[...]}`, each edit in one of the two forms above | an `edit` |
| `write_file` | `{"path","text","expected"?}` | an `edit` |
| `delete_file` | `{"path","expected"?}` | a `delete` |
| `move_file` | `{"from","to","expected"?}` | a `move` |
| `run_recipe` | `{"recipe":"verify"}` | a `recipe` |

- `list`, `glob` and `search` go in path byte order, whatever order `files` is in.
- `search` is literal, on one line at a time, and case sensitive unless `caseInsensitive` is true, which covers only ASCII letters. It reports the first match on each line. `line` and `column` start at 1, and `column` counts bytes. A long line is cut around the match.
- `glob` matches the whole path. `*` and `?` stay inside one path part, and `**` as a whole part covers any number of parts. `*.ts` finds only top-level files, `**/*.ts` finds all of them. Brackets are literal.
- Line numbers in `read` start at 1 and `endLine` is included. An `endLine` past the end is lowered to the last line. `digest` always covers the whole file.
- For every edit, a non-empty `expected` must equal the file's `digest`. Without it, the edit applies to whatever the snapshot holds.
- `apply_patch` needs `before` to occur exactly once. Overlapping matches count. Both strings may span lines. `after` may be empty.
- With `edits`, every edit is located in the original file. All of them apply or none does, and they may not overlap. If `before` has no exact match, whole lines that differ only in spaces and tabs may match, as long as only one place does. A single edit does this only when the request sets `lenient`.
- `hashline` puts an anchor such as `42:a3|` before each line: the line number and an 8-bit check of its text. An edit can name lines by anchor instead of repeating them. The check catches most stale line numbers, but only `expected` proves that the file is unchanged.
- `move_file` needs a writable source, and a destination that does not exist.
- `write_file` replaces a writable file, or proposes a new one when the path is not in the snapshot. The broker cannot tell whether the route allows new files, so the host must check.

## Keeping a workspace between requests

In framed mode the program also accepts requests that start with `{"op":`. The host then sends each file once instead of with every call.

| `op` | Fields besides `workspaceId` and `generation` | Reply |
| --- | --- | --- |
| `load` | `files` | `{"kind":"loaded","files":<count>}` |
| `patch` | `base`, `files` (changed or new), `removed` (paths) | `loaded` |
| `call` | `name`, `args`, `lenient`?, `files`? | as below |
| `batch_read` | `paths` (1 to 12), `files`? | `{"kind":"batch","results":[{"path","text","digest","error"?}]}` |

- `op` must be the first field, with no space before it.
- A generation names one exact set of files. Never use the same `workspaceId` and `generation` for other contents.
- The program holds the two workspaces used last. For anything else it answers `{"kind":"cache_miss"}`, and the host sends the files again. A refused `patch` drops the workspace.
- `files` on `call` or `batch_read` loads them first.

The one-request form above still works, in both modes.

## Output

One JSON line:

| `kind` | Other fields | What the host does |
| --- | --- | --- |
| `result` | `output`, JSON text | Commit it as the tool result |
| `edit` | `path`, `text` (the complete new file), `hashline` if anchors were used | Check that the route allows this path, write the file, then commit a result |
| `delete` | `path` | Remove the file, then commit a result |
| `move` | `from`, `to` | Check that the route allows both paths, rename the file, then commit a result |
| `recipe` | none | Run its approved `verify` recipe, then commit a result |
| `reject` | `code`, `message` | Commit it as the tool result, or stop if the request itself was bad |

The program exits 0 whenever it prints a reply, including a `reject`. Treat any other exit, or no output, as a crash.

| Code | Cause |
| --- | --- |
| `invalid_input` | The request is not the exact shape above |
| `invalid_digest`, `duplicate_path` | Bad snapshot |
| `invalid_path` | Unsafe path, in the snapshot or in `args` |
| `limit_exceeded` | A limit below was passed |
| `unknown_tool`, `unknown_recipe`, `invalid_arguments` | Bad call. An empty `before`, or `before` equal to `after`, is `invalid_arguments` |
| `not_found`, `not_writable`, `digest_mismatch`, `no_match`, `ambiguous_match`, `stale_anchor`, `overlapping_edits`, `already_exists` | The call does not fit the snapshot |

A `digest_mismatch` message gives the current digest. A `no_match` message gives the digest and up to five numbered lines from the closest part of the file, so treat it as file contents.

The snapshot is checked before the tool runs, so one bad file refuses every call.

## Limits

| Limit | Value |
| --- | --- |
| stdin | 64 MiB |
| Files | 2000 |
| Path | 512 bytes |
| One file, before or after an edit | 1 MiB |
| All file text | 16 MiB |
| `args` | 1 MiB |
| `output` | 4 MiB, the harness limit for one result |
| `query`, `pattern` | 1 to 256 bytes, no newline |
| Matches | 200, or 500 paths with `filesOnly`, then `truncated` is true |
| `edits` | 32 |
| Match `text` | 512 bytes |

Sizes are UTF-8 bytes after JSON decoding, except stdin. A file made mostly of control characters can fit the file limit and still be too large to `read`, because JSON escapes them.

Paths are relative, use `/`, and have no empty, `.` or `..` part. Backslashes, colons and control characters are refused.

## What the host must do

- Compute each `digest` as SHA-256 of the file's bytes. The broker checks its form (64 lowercase hex characters), not that it matches `text`.
- Leave out files the agent must not see, such as secrets and `.git`. The broker shows everything it is given.
- Leave out files that are not UTF-8.
- Resolve symlinks and case-insensitive name clashes. Paths are compared byte for byte.
- Refuse an `edit` for a path outside the snapshot unless the route allows new files.
- Check that the file on disk still has the expected digest just before applying an `edit` or `delete`, and compute the new digest afterwards.
