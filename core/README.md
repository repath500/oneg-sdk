# Blood plan resolver

The [pure resolver](resolver.blood) checks a proposed harness, sandbox, model, provider and call limit. The [JSON interface](codec.blood) is for the local host. The [client](../client/) uses the full nested run spec. The host checks that spec independently before admitting a task.

From the repository root, build with Blood 0.0.25 and try the offline combination.

```sh
make -C cloud-agent build
echo '{"harness":"blood","sandbox":"memory","model":"scripted","provider":"fixture","maxCalls":8}' | cloud-agent/bin/resolve
```

The program reads one UTF-8 JSON object up to 65,536 bytes from stdin. All five fields are required. IDs are case sensitive. The integer call limit must be between 1 and 24 for the offline `LOCAL` row, and between 1 and 200 for every other row. A verdict on stdout exits successfully even for a rejected request. Check `ready` before using the result. A missing verdict or failed process stops admission.

| Verdict | Meaning |
| --- | --- |
| `ready: true`, row `LOCAL` | Eligible for the scripted fixture |
| `DESIGN_ONLY_CANDIDATE` | A row in the [planned matrix](../../docs/cloud-agent-sdk/README.md#3-product-sequence-and-launch-matrix) without a live adapter |
| `OFFLINE_AXIS_MISMATCH` | Offline choices mixed with incompatible options |
| `TUPLE_UNLISTED` | A cloud combination outside the matrix |

Other errors identify invalid JSON, fields, IDs or call budgets. Alternatives describe explicit changes. No fallback is applied. The [tests](resolver_tests.blood) sweep 108 combinations of the original IDs and check the providers, sandboxes and harness added since. Run them with `make -C cloud-agent check`.

The separate `nativeCandidate` flag marks an eligible N1–N28 combination with valid limits. It grants no launch authority. The [cloud host](../host/cloud.mjs) separately requires an exact operator registration and a valid plan digest.
