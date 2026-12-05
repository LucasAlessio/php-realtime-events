# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A Socket.IO server that bridges a PHP backend webhook to a React frontend:
PHP receives notifications from a third-party partner, forwards them to
this server, and the server delivers them to the right browser sessions —
so the frontend can update parts of the page without a full reload.

Designed to scale in notification _types_, not traffic: the PHP module
grows continuously and new notification types keep appearing. Adding one
should mean creating a schema file and registering it — no changes to the
server, auth, or routing.

## Commands

```bash
pnpm install                          # install all workspace deps

pnpm dev                              # run the server (tsx watch), http://localhost:4000
pnpm dev:playground                   # run the demo React app, http://localhost:5173
pnpm emit --type order.updated --orderId 123   # simulate the PHP webhook (HMAC-signs and POSTs /internal/emit)

pnpm build                            # build server + playground
pnpm typecheck                        # `tsc --noEmit` in every workspace package
pnpm lint                             # eslint . --max-warnings=0 (flat config, typescript-eslint, @stylistic)
pnpm lint:fix                         # eslint . --fix — the formatter, now that ESLint owns style too

pnpm test                             # vitest run, whole repo
pnpm test:watch                       # vitest watch mode
pnpm vitest run path/to/file.test.ts  # run a single test file
pnpm vitest run -t "test name"        # run tests matching a name

pnpm docs:generate                    # regenerate docs/api (OpenAPI/AsyncAPI/JSON Schema/.d.ts) from the event registry
pnpm docs:check                       # fail if docs/api is stale relative to the registry; also vendors
                                       # docs/api/vendor (Scalar/AsyncAPI, gitignored) as a side effect

pnpm verify                           # lint + typecheck + docs:check + test, in that order — docs:check
                                       # runs before test because it populates docs/api/vendor
```

ESLint is the single owner of both linting and formatting —
`eslint.config.js` applies `@stylistic/eslint-plugin` (via
`stylistic.configs.customize(...)`, tuned to match the style this repo
already commits: tabs, double quotes, semicolons, trailing commas, arrow
functions without parens) for JS/TS/TSX, `eslint-plugin-jsonc` for JSON,
`@eslint/markdown` for Markdown, and `@html-eslint` for the one HTML file in
the playground. There is no Prettier in this repo — don't reintroduce it or
`eslint-config-prettier`; if a formatting rule needs to change, it's a
`@stylistic/*` (or `jsonc/*`/`@html-eslint/*`) rule option in
`eslint.config.js`. Two things ESLint's stylistic rules genuinely can't do
that Prettier did: reflow long lines (there's a `@stylistic/max-len` at 120
that flags but doesn't fix) and format Markdown prose — `@eslint/markdown`
only lints (headings, broken links, tables), so `.md` files rely on
`.editorconfig` for basics. `.github/workflows/ci.yml` runs `pnpm verify`'s
steps individually on push/PR.

### Environment

`.env` at the repo root holds local dev secrets (already populated,
gitignored); `.env.example` documents every variable. Both the server
(`apps/server/src/main.ts`) and the playground (`vite.config.ts`,
`scripts/emit.ts`) load this **root** `.env` explicitly via `dotenv`,
regardless of which package's directory they run from — mind the relative
path depth (`../../.env`, `../../../.env`) if you move files. `INGEST_HMAC_SECRET`
and `JWT_SECRET` are required (min 16 chars/bytes, validated by Zod in
`apps/server/src/config.ts`); everything else has a sane default.
`JWT_SECRET` is shared with PHP as base64 and PHP signs with the *decoded*
bytes, not the base64 string itself — `config.ts`'s `decodeJwtSecret()`
mirrors that by default (`JWT_SECRET_ENCODING=base64`); set it to `utf8` for
a plain-text secret. The playground's `vite.config.ts` duplicates the same
decoding logic since it signs dev tokens standing in for PHP.

## Architecture

Ports & Adapters. The domain layer doesn't know HTTP or Socket.IO exist.

```
[PHP webhook] --HTTP+HMAC--> POST /internal/emit ┐
																									├─> dispatchEvent (domain)
																									│     resolve audience → rooms
																									▼
																					 EventPublisher (port)
																									│
																		 SocketIoPublisher (adapter)
																									│
																					[React browsers]
```

### Workspace layout

- **`apps/server`** — the Socket.IO server, organized so `core/` never
  imports from `http/` or `realtime/`:
    - `contracts/` — the extension point of the whole system (moved here
      from a former `packages/contracts` workspace package — see "Why no
      `packages/`" below). An `EventRegistry` (`registry.ts`) maps a `type`
      string to a Zod payload schema; `defineEvent()` + `.register()` in
      `events/index.ts` is the only place a new notification type needs to
      be wired in. `parseEnvelope()` validates an incoming envelope against
      the registry and returns a typed `ok`/`error` result (`unknown_type`
      / `invalid_payload` / `invalid_envelope`). `registry.all()` exposes
      every registered `EventDefinition` — the read used by
      `scripts/generate-api-docs.mts` to build `docs/api/`.
    - `core/dispatch-event.ts` — the single use case: takes a validated
      envelope, resolves target rooms, publishes via the `EventPublisher`
      port, strips `audience` before it reaches the client.
    - `core/resolve-rooms.ts` — audience → room-name translation. Rooms are
      always tenant-scoped (`tenant:{id}`, `tenant:{id}:user:{id}`,
      `tenant:{id}:{entityType}:{entityId}`). **Important precedence rule**:
      `userIds` and `entity` are additive and narrow the audience; the
      tenant-wide broadcast room is only used as a fallback when _neither_
      is present. (This was a real bug caught by the integration test —
      don't reintroduce a version where `entity` alone also broadcasts to
      the whole tenant.)
    - `http/ingest-route.ts` — `POST /internal/emit` handler. Reads the raw
      body _before_ JSON-parsing (HMAC in `http/hmac.ts` signs raw bytes,
      not the reserialized object). Batch validation is all-or-nothing: one
      bad event in `{ events: [...] }` rejects the whole batch with `422`
      and per-index errors.
    - `http/docs-route.ts` — serves `docs/api` (generated, see below) under
      `GET /docs`. An extensionless path resolves to the matching `.html`
      page (`/docs` → `index.html`, `/docs/http` → `http.html`,
      `/docs/events` → `events.html`); anything with an explicit extension
      is served as-is. Path-normalizes and refuses anything that resolves
      outside `docsDir` before reading.
    - `realtime/auth.ts` — `io.use()` middleware validating the JWT
      (HS256, claims `sub` → `userId`, `tenantId`) and attaching
      `{ tenantId, userId }` to `socket.data`. Distinguishes `TOKEN_EXPIRED`
      from `TOKEN_INVALID` in the error's `data.code`.
    - `realtime/gateway.ts` — wires auth + subscription handlers, joins
      tenant/user rooms on connect, and is the only place that constructs
      the `SocketIoPublisher` (`io.to(rooms).emit(...)`). Also where the
      Redis adapter gets attached if `REDIS_URL` is set.
    - `realtime/subscriptions.ts` — `realtime:subscribe`/`realtime:unsubscribe`
      handlers for entity rooms. Room names are always server-constructed
      with the token's `tenantId` prefix — the client picks the entity, never
      the tenant, so cross-tenant subscription isn't reachable even in
      principle.
    - `main.ts` — composition root. Note the `publisherBox` pattern: the
      HTTP server needs an `EventPublisher` at construction time, but the
      real publisher only exists after the Socket.IO gateway is created
      _from_ that same HTTP server. A mutable box breaks the circularity.
      Also resolves `docs/api`'s absolute path (`DOCS_DIR`) the same way it
      resolves the root `.env` — relative to `import.meta.url`, so it works
      whether running `src/main.ts` via `tsx` or the compiled `dist/main.js`.
    - `logger.ts` — a tiny interface wrapping `console.*` as one-line JSON.
      Deliberately not pino/winston (per project decision) — swapping the
      implementation means editing this one file.
    - `scripts/generate-api-docs.mts` — reads `contracts/`'s `registry`
      (the same object the ingestion route validates against — no second
      source of truth) and writes `docs/api/`: an OpenAPI 3.1 doc for the
      HTTP routes, an AsyncAPI 3 doc for the Socket.IO surface, one JSON
      Schema per event, a dependency-free `realtime-events.ts` a front
      copies into its own project, and three HTML pages built from a shared
      `renderPage()` shell — `index.html` (overview, links to the other
      two), `http.html` (Scalar over `openapi.json`), and `events.html`
      (registered event list + the AsyncAPI viewer over `asyncapi.yaml`).
      `--check` compares against what's on disk instead of writing, for
      `pnpm docs:check` / CI. It also always runs `vendorAssets()`, copying
      the already-built browser bundles that
      `@scalar/api-reference`/`@asyncapi/web-component` publish (devDeps)
      from `node_modules` into `docs/api/vendor/`, so `/docs/http` and
      `/docs/events`'s UI (Scalar + AsyncAPI viewer) doesn't depend on a
      CDN. `docs/api/vendor/` is gitignored — it's rebuilt from
      `node_modules` every run, never committed — which is why `docs:check`
      (which runs `vendorAssets()` too) has to happen before `pnpm test` in
      `pnpm verify`/CI, not after.

- **`apps/playground`** — not a package other code depends on; a
  throwaway-safe way to manually verify the pipeline. `vite.config.ts`
  registers a dev-only middleware at `/api/realtime/token` that mints a
  JWT locally (stand-in for the PHP endpoint). `scripts/emit.ts` is a CLI
  that HMAC-signs and POSTs an envelope like the PHP webhook would.
  `src/realtime/` is the reference implementation of the React consumption
  side (moved here from a former `packages/client-react` workspace
  package): `RealtimeProvider` owns the socket lifecycle; `getToken` is
  re-invoked on every (re)connection attempt, so it must never be a fixed
  cached token. A single `socket.on("realtime:event")` feeds an internal
  `EventDispatcher` (`dispatcher.ts`) that fans out by `type` to whatever
  `useRealtimeEvent(type, handler)` calls are mounted — this is why
  there's one Socket.IO listener total, not one per notification type.
  `useEntitySubscription` re-subscribes whenever `status` transitions back
  to `"connected"`, because Socket.IO rooms don't survive a reconnect.
  `src/realtime/generated/realtime-events.ts` is a committed copy of
  `docs/api/realtime-events.ts` — the playground imports it exactly like an
  external front would, instead of reaching into the server; `pnpm
  docs:check` fails if the two diverge.

### Why no `packages/`

The repo used to have `packages/contracts` and `packages/client-react` as
separate workspace packages, imported as `@realtime-events/contracts` /
`@realtime-events/client-react`. That stopped making sense once it was
clear the project is never published to any registry: both were
`private: true`, ESM-only, `dist`-only, and `client-react` depended on
`contracts` via `workspace:*` — none of which resolves outside this pnpm
workspace. Worse, the PHP side (the other real consumer of the contract)
could never have imported a TypeScript+Zod package anyway, so the contract
was already duplicated in prose. `contracts` moved into `apps/server/src/`
(its only runtime consumer); `client-react` moved into
`apps/playground/src/realtime/` as a reference implementation; and
`docs/api/` (generated from the registry, see above) replaced the package
boundary as the thing other fronts actually consume — a `pnpm dlx
build-your-own-package` grade problem became a `pnpm docs:generate` one.

### Adding a new notification type

Preferred path: `/new-event` (`.claude/skills/new-event/`) interviews you
for the payload fields and audience rules, then generates the event file,
registry patch, a unit test, a sample envelope, a PHP doc, regenerates
`docs/api/`, and proves delivery against the real server. See that skill's
`SKILL.md` for details.

Manual steps, if you're not using the skill:

1. `apps/server/src/contracts/events/<name>.ts`: a Zod payload schema +
   `defineEvent({ type, v, payload })`.
2. Register it in `apps/server/src/contracts/events/index.ts` via
   `.register(...)`.
3. `pnpm docs:generate` — regenerates `docs/api/` from the registry;
   `pnpm docs:check` (part of `pnpm verify`/CI) fails if you skip this.

Nothing else changes — the ingest route validates against the registry
automatically (unknown type → `422`), and the frontend consumes it via
`useRealtimeEvent("your.type", handler)`.

### Testing conventions

- Unit tests live next to the file they test (`*.test.ts`).
- `apps/server/tests/integration.test.ts` boots the _real_ HTTP+Socket.IO
  server on an ephemeral port and drives it with a real `socket.io-client`
  — this is the test that actually proves the pipeline wiring, not just
  isolated units. Prefer extending it over adding another layer of mocks
  when changing cross-cutting behavior (auth, room routing, HMAC).
- `exactOptionalPropertyTypes` is on in `tsconfig.base.json`: don't assign
  `undefined` to an optional field directly (`{ redisUrl: maybeUndefined }`
  fails to typecheck) — spread it in conditionally instead
  (`...(x !== undefined ? { redisUrl: x } : {})`), as done in
  `apps/server/src/main.ts` and `http/ingest-route.ts`.

### Docker

The `Dockerfile` deliberately avoids `pnpm deploy` — the `--legacy` mode
symlinks to absolute host paths that don't survive a `COPY --from=build`
between stages, and the "injected" mode's config didn't take effect in
testing. Instead it builds with devDependencies (including `pnpm
docs:generate`, so `docs/api` ships in the image), then in a fresh stage
deletes `node_modules` everywhere and reinstalls `--prod`, then copies the
resulting tree preserving relative structure. `apps/server` has no
workspace-internal dependency since `contracts` moved into its own `src/`
(see "Why no `packages/`" above), so this is mostly about keeping the
`node_modules` reinstall cheap, not about surviving relative symlinks
across packages the way it used to.
