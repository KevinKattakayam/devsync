# DevSync collaboration evidence

| Scope | Result |
| --- | --- |
| Implemented | TipTap/Yjs editing, principal- and room-scoped IndexedDB drafts, authenticated Hocuspocus sync, tenant-scoped PostgreSQL journaling, checkpoint replay and writer revocation. |
| Local validation | Disposable PostgreSQL/Redis and fixture Chromium exercised recovery, tenant authorization and restored state. Local results apply to their recorded revisions. |
| Codespace acceptance | One quiet and two bounded CPU-load recovery runs passed all 18 browser checks. Each audited 70 intended edits at every lifecycle stage. In total, 210/210 were acknowledged, durable, recovered and converged. |
| Benchmark | All three Chrome 159.0.8154.58 loopback repetitions completed. All 675 measured operations passed: 600 alternating edits, 60 concurrent pairs and 15 reconnects. |
| Evidence integrity | All 57 returned files matched their recorded checksums. Independent local reruns of the three audits reproduced the recorded JSON byte for byte. The Codespace reached Shutdown. |
| Historical incidents | A4 and B23 remain unresolved. |
| Hosted acceptance | **BLOCKED_EXTERNAL** for real Clerk sign-in, physical devices, live staging and hosted tenant isolation. |
| Overall release | **FAIL** under the existing release policy. |

The Codespace tested `5aec0f7d48581b00b63dffb757e2c6370faa12f3` on four cores and 16 GiB RAM. Recovery used bundled Chromium 151 with fixture identities and disposable PostgreSQL/Redis. The suite exercised concurrent input, offline IndexedDB reload, partition reconciliation, SIGKILL and journal replay, replica convergence, and pending write rejection after revocation.

| Chrome 159 loopback timing, ms | p50 | p95 | p99 |
| --- | ---: | ---: | ---: |
| Alternating input to local application | 50.2 | 102.4 | 249.6 |
| Alternating local to remote visibility | 42.3 | 70.8 | 121.5 |
| Alternating input to durable acknowledgment | 56.6 | 102.0 | 238.4 |
| Alternating input to remote visibility | 95.1 | 161.1 | 358.6 |
| Concurrent input to convergence | 152.0 | 201.3 | 232.6 |
| Reconnect to convergence | 1079.0 | 1101.9 | 1101.9 |

The benchmark recorded zero missing or duplicate markers, rejected frames or server-side closures. The local-to-remote row uses the difference between remote and local observer timestamps per alternating sample. Timings include observer overhead. The historical laptop baseline used the same browser version and workload on different hardware. [Complete quantiles](quality/codespace-validation/benchmark-results.json) · [Raw timing samples](quality/codespace-validation/benchmark-samples.csv)

**A4.** A loaded fixture reported a completed input attempt during reconnect without observed editor input or a local Yjs update. The 69 created repeated edits were acknowledged and recovered. The cause of the missing input remains unresolved.

**B23.** An earlier failure converged without a contiguous marker. The historical evidence cannot identify the edit's operation IDs or establish whether its characters survived. A separate controlled split-marker example shows how characters can survive without a contiguous marker.

## Resume and portfolio wording

- Implemented collaborative document recovery with Yjs, user-scoped IndexedDB drafts and a tenant-scoped PostgreSQL journal committed before remote acknowledgment.
- Built an operation-lifecycle auditor and verified 210 intended edits through durable recovery and replica convergence across one quiet and two bounded-load Chromium runs.
- Ran 675 measured operations across three Chrome 159 loopback repetitions. Alternating edit visibility measured 161.1 ms p95 in the dedicated Codespace.

DevSync is a collaborative workspace for documents, tasks and snippets. It combines TipTap/Yjs editing, Clerk-backed session checks, PostgreSQL tenant isolation, and separate local and server persistence signals. The recovery harness tests concurrent edits, offline reload, server restart, and revoked-editor denial with isolated fixture identities. The scoped results above support the portfolio claims. Live provider acceptance and the historical incident investigations remain open.
