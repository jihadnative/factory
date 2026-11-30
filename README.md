# Factory

A personal industrial operating system. Factories are portable, versioned specifications; a shared engine runs them; a phone interface shows production as it happens and collects the judgments only a person can make.

This repository holds the shared infrastructure. Native, the SMB marketing business and personal work are downstream factories defined as data, not separate applications.

## What works today (milestone 1)

You can commission research from your phone in the evening, and the factory plans it, researches it, reviews it against its own standard, ships a dossier and three questions, and leaves a complete record of every step on the ledger. The Native editorial template goes further: it interviews you, assembles only from your answers, and asks before delivering.

| Piece | State |
| --- | --- |
| Factory kernel: spec, eight-station production language, validation | Built, tested |
| Production engine (pure reducer: jobs, gates, parallel, routers, waits, ship policies) | Built, tested |
| Control plane: Durable Object per factory, World registry, live WebSocket feed | Built, smoke-tested |
| Runner: leased jobs, heartbeats, retries, Codex SDK harness, cost accounting | Built; Codex path untested without a key |
| Decision queue with ranking, defer, and once / preference / policy / principle learning | Built |
| Phone PWA: isometric floor, machines, decisions, orders, output, playback, sound | Built |
| Templates: `personal-research`, `native-editorial` | Built |

Not built yet: scheduled triggers, the conversational architect, voice, the context engine beyond inline templates, the process engineer, and the marketing template. See the roadmap at the end.

## Layout

```
apps/
  control/   Cloudflare Worker: API, FactoryObject (one per factory), WorldObject (registry + live feed)
  runner/    Linux process that claims machine jobs and runs them through an agent harness
  web/       React + Three.js PWA (the phone interface), served by the Worker as static assets
packages/
  kernel/    Factory spec, production language, engine, attention protocol, ledger-derived floor
templates/   Factory specifications (JSON)
scripts/     End-to-end smoke test
```

## How it fits together

A **factory spec** (`templates/*.json`, validated by `packages/kernel/src/spec.ts`) declares the charter, machines, production lines, policies, standards, principles and budget. Creating a factory means installing a spec, not deploying code. Revising a spec creates a new version; running work orders keep the version they started with.

A **production line** is a graph of eight station types: `machine`, `tool`, `human`, `parallel`, `gate`, `router`, `wait`, `ship`. The engine (`packages/kernel/src/engine.ts`) is a pure function from (work order, something happened) to (next state, ledger events, effects). The same code runs in the Durable Object, in tests and in replay.

Each **FactoryObject** persists its specs, work orders, job queue, decisions, artifacts, learnings and event ledger in its own SQLite, and performs the engine's effects: queue a job, open a decision, store an artifact in R2. It is the only writer of its state.

**Runners** poll `/api/runner/claim`, receive a leased job with a composed brief, execute it through a harness (Codex SDK today), stream progress notes, and report the result with usage cost. Leases expire after five minutes without a heartbeat and the job is re-queued. Concurrency and daily budget are enforced at claim time.

The **ledger** drives the interface. The floor, histogram, playback and sound are pure functions of ledger events (`packages/kernel/src/floor.ts`), so nothing moves on screen unless something moved in the system.

**Decisions** use one protocol across factories (`packages/kernel/src/attention.ts`). When you answer with a reason, you choose whether it was a one-off, a preference, a policy or a principle. Preferences and principles are appended to every future brief in that factory; nothing becomes a standing rule unless you say so.

## Run it locally

Requires Node 22 and pnpm 10.

```bash
pnpm install
```

```bash
cp apps/control/.dev.vars.example apps/control/.dev.vars
```

```bash
pnpm --filter @factory/web build
```

```bash
pnpm --filter @factory/control dev
```

Open http://localhost:8787, enter the owner token (`dev-owner`), and build a factory from the Factories tab. For hot-reloading UI work, also run `pnpm --filter @factory/web dev` and open http://localhost:5173.

Start a runner in another terminal. Without an OpenAI key, use the scripted harness, which does no real work and labels every output `[scripted]`:

```bash
CONTROL_URL=http://localhost:8787 RUNNER_TOKEN=dev-runner RUNNER_OVERRIDE=scripted SCRIPTED_DELAY_MS=8000 pnpm runner
```

With a key, drop the override and the runner uses Codex:

```bash
CONTROL_URL=http://localhost:8787 RUNNER_TOKEN=dev-runner OPENAI_API_KEY=sk-... pnpm runner
```

End-to-end check (with the control plane running):

```bash
pnpm smoke
```

## Deploy

```bash
cd apps/control && npx wrangler r2 bucket create factory-artifacts
```

```bash
cd apps/control && npx wrangler secret put OWNER_TOKEN && npx wrangler secret put RUNNER_TOKEN
```

```bash
pnpm run deploy
```

Put Cloudflare Access in front of the Worker's hostname for your own login, with a bypass (or a service token) for `/api/runner/*`. The owner token remains as a second lock.

Run the runner on any always-on Linux machine with `CONTROL_URL` pointing at the deployed Worker. Install the Codex CLI there (the SDK drives it) and set `OPENAI_API_KEY`. Cost estimates use `CODEX_PRICE_*_PER_M` environment variables; set them to your model's actual prices.

## Writing a factory

Copy a template, change it, and install it with `POST /api/factories` (`{ "spec": ... }`). `POST /api/factories/validate` returns precise errors for broken references, unknown machines, unreachable stations and missing standards, which is what the architect agent will use when it writes specs through conversation.

Station inputs are templates: `{{input.subject}}`, `{{stations.research.output}}`, `{{stations.review.output.notes}}`. Gates loop back to a revision station with the critic's notes and escalate to you after `maxAttempts`. Ship stations check the factory's `policies`: `autonomous` ships, `approval_required` asks you first, `forbidden` fails the order.

## Design decisions

- **Durable Objects plus a pure reducer, not Cloudflare Workflows, for production lines.** A work order is a token graph with gates, loops and parallel joins, and it has to be inspectable and replayable at any moment. Keeping the engine pure and persisting its steps in the factory's SQLite gives that with less machinery. Workflows remain a good fit for long external integrations later.
- **A World Durable Object instead of D1 for the registry.** It holds the factory list and fans out live events over hibernating WebSockets. D1 can join when cross-factory reporting needs SQL.
- **No proprietary agent loop.** The runner translates a harness's event stream into floor progress and its final message into station output. Adding the Claude Agent SDK or another harness means one adapter in `apps/runner/src/harness/`.
- **Learnings are explicit.** A resolved decision becomes a preference, policy or principle only when you choose that level.
- **The scripted harness exists for tests and local work only**, and its outputs say so, so the floor never shows fabricated production as real.

## Roadmap from here

1. **Weeks 3–4:** scheduled triggers (cron in the Worker), persistent foremen, context ingestion with source tracking, morning briefing.
2. **Weeks 5–6:** voice sessions for interviews and morning rounds, transcript ingestion, policy learning that can actually waive approvals within bounds.
3. **Weeks 7–8:** the conversational architect (writes and validates specs), visual line editor, machine library, factory cloning.
4. **Weeks 9–10:** SMB marketing template, SEO and ads integrations, per-client permissions and cost reporting.
5. **Weeks 11–12:** the industrial engineer running bounded experiments, richer playback and sound, native iOS.
