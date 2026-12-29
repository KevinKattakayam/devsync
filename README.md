# DevSync

DevSync is a collaborative workspace for documents, tasks, code snippets and decision records. It brings editing and the work around it into one tenant-scoped application, with local draft recovery and server-side authorization for teams working across unreliable connections.

The enterprise upgrade is under review. Its controlled test results are described below; real-provider and production acceptance remain open.

## Capabilities

- **Collaborative documents** use TipTap and Yjs for concurrent editing, with tables, task lists, code blocks and nested documents.
- **Tasks and snippets** provide workspace boards, assignments, priorities, code storage, filtering and copying. Snippets are not executed on the host.
- **Decision receipts** capture source-bound decisions and explicit owner acceptance. This feature is disabled by default.
- **Workspace access** uses Clerk identities, owner/editor/viewer roles, server-side authorization and PostgreSQL row-level security. Invitations require explicit acceptance.
- **Recovery** keeps principal- and document-scoped IndexedDB drafts and a PostgreSQL collaboration journal. The UI distinguishes locally persisted drafts from server acknowledgment.
- **Optional tools** include bounded AI features, heuristic snippet preflight, an in-app activity digest and workspace exports. Feature flags and limitations are documented in the linked design notes.

## Architecture

```mermaid
flowchart LR
  Browser[Next.js client and TipTap editor] --> Clerk[Clerk identity]
  Browser <--> IDB[(IndexedDB drafts)]
  Browser <-->|HTTPS / Socket.IO / WSS| API[Express API and Hocuspocus]
  API --> PG[(PostgreSQL and pgvector)]
  API <--> Redis[(Redis)]
  Worker[Separate background worker] <--> Redis
  Worker --> PG
```

The frontend uses Next.js, React and TypeScript. The backend uses Express, Prisma, PostgreSQL, Redis/BullMQ, Socket.IO and Hocuspocus. The worker processes background jobs independently of the API. PostgreSQL stores application data and tenant-scoped collaboration checkpoints and journal updates. Redis supports queues and realtime coordination.

Yjs merges concurrent document updates across replicas. The browser persists local updates in IndexedDB, while authenticated Hocuspocus transports updates to the server. Server acknowledgments follow durable journal commits. On reload or reconnect, the local draft and server state reconcile; journal replay restores the server state after a process restart. See the [architecture](docs/ARCHITECTURE.md), [API reference](docs/API.md) and [authorization matrix](docs/AUTHZ_MATRIX.md).

## Local setup

Install Git and Docker with Compose. The stack creates local credentials, migrates and seeds a disposable PostgreSQL database, and starts Redis, API, worker and frontend services.

```sh
git clone https://github.com/KevinKattakayam/devsync.git
cd devsync
docker compose up --build --detach --wait
```

Open <http://localhost:3000>. Without configured Clerk keys, the application displays setup guidance and protected access remains unavailable. The Compose setup does not create Clerk accounts or enable the isolated test fixture login. Read the [runbook](docs/RUNBOOK.md) before configuring Clerk identities, local credentials and database roles.

Use `docker compose down` to stop the stack while retaining volumes. Treat existing volumes and seed identities as data; do not reset them without reviewing their contents.

For development outside Compose, install a supported Node version and the dependencies with `npm --prefix backend ci` and `npm --prefix frontend ci`. Configure private environment files from [backend/.env.example](backend/.env.example) and [frontend/.env.example](frontend/.env.example), then start each application with its `dev` script. The runbook covers PostgreSQL, Redis, database roles, migrations and worker setup. Production secrets must remain in a provider secret store.

## Testing and security

Backend and frontend manifests provide `lint`, `format:check`, `typecheck`, `test` and `build` scripts. [CONTRIBUTING.md](CONTRIBUTING.md) describes the quality commands and isolated browser suites. The fixture browser login is test-only. Security controls and their boundaries are documented in [SECURITY.md](SECURITY.md) and the [authorization matrix](docs/AUTHZ_MATRIX.md).

For reviewed candidate `eba62d81e31235764aca9913523d5fe671dff7e7`, [Quality run 52456427745](https://github.com/KevinKattakayam/devsync/actions/runs/52456427745), attempt 1, passed all 27 required jobs. The unchanged release verifier accepted that exact run. These checks cover source quality, browser tests, coverage and security gates for the recorded candidate.

## Collaboration evidence and performance

At tested revision `5aec0f7d48581b00b63dffb757e2c6370faa12f3`, one quiet and two bounded-load recovery runs accounted for **210/210 intended edits** through acknowledgment, durability, recovery and convergence. A later focused recovery run accounted for **70/70 operations** at each audited lifecycle stage. These are fixture workloads using disposable services, not real-account hosted acceptance.

Three Chrome 159 loopback benchmark repetitions completed **675 measured operations**. For alternating edits, input-to-remote visibility had a **161.1 ms p95** in the controlled four-core Codespace. The measurement includes browser observation overhead and does not represent hosted production latency. The [public evidence summary](docs/PUBLICATION_EVIDENCE.md) contains metric definitions, quantiles and scope.

## Deployment status and limitations

Production release remains **FAIL** under the existing policy. Historical A4 and B23 collaboration incidents and the earlier hosted Decisions failure remain unresolved. The prior signed-cache URL exposure remains a security incident under review. Real Clerk sign-in, hosted tenant isolation, live staging and physical-device collaboration have not been accepted.

The repository includes a manual, exact-SHA release verifier and staging topology safeguards. Hosting configuration must preserve isolated credentials, PostgreSQL/Redis identity, runtime roles and authenticated HTTPS/WSS. The existing staging promotion guard remains fail-closed until its provider and runtime requirements are satisfied. See the [runbook](docs/RUNBOOK.md) and [release evidence](docs/PUBLICATION_EVIDENCE.md).

## Documentation

- [Architecture](docs/ARCHITECTURE.md), [API](docs/API.md) and [authorization](docs/AUTHZ_MATRIX.md)
- [Decision receipts](docs/features/decision-receipts.md), [snippet safety](docs/features/snippet-safety-preflight.md) and [async digest](docs/features/async-digest.md)
- [Operations runbook](docs/RUNBOOK.md), [security policy](SECURITY.md) and [contributing](CONTRIBUTING.md)

Released under the [MIT license](LICENSE).
