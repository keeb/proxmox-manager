# The Discord bot as a swamp app

Status: design, 2026-12-13. Investigated against swamp `631a5e54c` (what swampctl serves). Paths under `swamp/` below mean `~/git/swamp`.

**Short answer:** no. Don't rebuild it as an app as apps exist today. An app is a browser-sandbox construct, and its capability check runs in the dashboard, not in serve, so a headless "app" would inherit nothing that is enforced. The swamp-native shape for Discord is **slash-command interactions → a serve webhook extension → a router workflow**. There is then no bot process to host, so the "app on a worker" question goes away. The swamp-lib Phase 1 bot is the bridge until then.

## (a) What an app is

**Essential**

- **Identity: the viewer.** An app acts as the signed-in person, and its effective rights are the viewer's grants ∩ the app's capabilities (`design/surfaces/apps.md` "Why this shape"). An integration token reaches no app (apps.md "Approval").
- **Manifest (`app.yaml`).** Read capabilities, a `run:` list of workflows, and `methods:` entries that pin a behavior *type* and its method names (`packages/app-sdk/capabilities.ts:28-121`).
- **Operator approval.** A `ControlPlaneStore` record keyed by app name plus a capability key. Changing a capability or the app's origin sends it back for review (apps.md "Approval"; `src/serve/handlers/app_handlers.ts:217`).
- **Request vocabulary.** `AppRequestMap` in `packages/client/protocol.ts`: ordinary serve frames such as `data.query`, `workflow.run`, `model.method.run`, `run.attach` and `data.subscribe`.
- **Transport.** `SwampClient` on a `BridgeTransport`. A `MessagePort` carries serve frames to `AppBroker` (`packages/dashboard/src/apps/broker.ts`), which opens a socket of its own on the viewer's session.

**Where enforcement actually lives.** `AppBroker.#handleFrame` calls `decideAppRequest` (`broker.ts:309`). It also forces `literalInputs`, injects `expectedType` from the grant, strips `withDefinition`, and tags runs with `swamp.app` (`broker.ts:355-417`). Serve sees only an ordinary socket on the viewer's session. What it enforces is the payload fields the broker chose (`expectedTypeRefusal`, `src/serve/handlers/model_handlers.ts:478`) and the `app:` request-id prefix (`src/serve/handlers/shared.ts:1497`). **Serve has no app identity on a connection.** The manifest is enforced because the code that holds the socket is trusted (the dashboard realm), not because serve checks it.

**Incidental:** React, the sandboxed iframe and CSP (`packages/app-sdk/headers.ts`), launch tokens, `/app-platform/<major>/`, shadcn and d3, the bun/Vite toolchain, and the microphone and clipboard capabilities. They all exist because app code is untrusted *and runs in the viewer's browser*.

**Consequence for a headless client.** A process holding its own token is its own broker, so it could ignore any `app.yaml` it shipped. Enforcing a manifest headlessly needs serve to bind a connection to an app identity and run `decideAppRequest` server-side (feature ask 1). Until that exists, the server-side equivalents are:

| App concept | Enforced in serve today | Gap |
|---|---|---|
| capabilities / `run:` | grants for the token's principal (`grants/discord-bot.yaml`) | none |
| `methods:` names | grant `methods:` scope (`design/enablers/access-control.md` "Method scope") | none. The bot grant should use it today |
| `methods:` type pin | client-chosen `expectedType` only | no grant condition on behavior type |
| narrowing per client | integration **ceiling** (access-control.md:125-290) | a ceiling names no methods and no types, and a behavior `run` covers every method (access-control.md:234) |
| operator approval | `swamp access integration register` / grant reload | none |

## Swamp facts the options depend on

- **Workers run steps, not services.** A dispatch is one step in a child runner (remote-execution.md "Dispatch runners"). There is no service, daemon or long-lived-method primitive and no step timeout (`src/domain/workflows/step_task.ts`). A never-returning method would:
  - hold its behavior's per-model lock for its whole life (remote-execution.md:1464);
  - occupy a slot;
  - die without resume when the socket drops (60 s grace, then fail or re-dispatch, remote-execution.md:2128-2150) or when serve restarts.
- **A worker step cannot call serve.** `context.runModel()` returns `{ok:false}` on a worker. The 9 capability verbs are data, secrets and definitions only, with no `workflow.run` (remote-execution.md:1176-1192, 1332). A gateway process hosted on a worker would still need its own `SwampClient` and token. "Calling serve through the worker's own authenticated channel" does not exist.
- **Waits and streams exist, but none hosts a process.** These are `wait_for_signal` (≤1 year, `design/primitives/workflows.md:874`), `data.subscribe` / `dataSubscribeStream`, `run.attach`, schedules, and webhook triggers.
- **Webhook extensions** (`export const webhook`): `verify(body, headers, secret)`, then `transform`, then `respond` (inline, with `enqueue: false` allowed), then a queued run of one fixed workflow.
  - The run acts as `service:webhook` (`src/domain/access/service_principal.ts:37`) and is authorized when it starts (`src/serve/trigger_authorizer.ts`).
  - `--max-concurrent-webhook-runs` defaults to **1** (`src/serve/webhook.ts:769`).
  - Route files live under `webhook-routes/` and take only `@vault=` secrets.
- **Nested workflow names may be expressions** (`workflowIdOrName: ${{ inputs.w }}`, `src/domain/workflows/validation_service.ts:1603`), so one route can dispatch to many workflows.
- **swamp-lib.** `SwampClient`'s `WebSocketTransport` takes a **static** token (`packages/client/client.ts:83`). Only `SwampActionClient` accepts a rotating `TokenSource` (`action_client.ts:53`), and it offers run, resume, history, approve and signal, but not method runs or data queries.
- **Delegations** (needed for Phase 2) have preconditions:
  - swamp-club must accept the link: `409 links_require_plan` without a trial or paid plan, and `links_require_collective_client` without a collective-owned client (access-control.md:396-405);
  - no integration is registered on swampctl today (`swamp access integration list` → `[]`).

## Today's bot: exact needs

The bot is `bot/commands.ts` running on slate as `user:discord-bot` (`swamp/grants/discord-bot.yaml`):

1. **Discovery:** `behavior search` plus `behavior get` for `@keeb/minecraft/server` and `@keeb/docker-game/server` behaviors with a literal `serverName`.
2. **Data reads:** fleet rows, server status, and active fleetPolicy leases (`data.query`).
3. **Workflow runs with per-step progress:** `{start,stop,reboot,status}-minecraft`, `*-docker-game`, `sync-fleet` and `spawn-sandbox`. Progress currently comes from regexes over CLI output.
4. **Method runs:** `op`/`deop` on each MC behavior, and `fleetPolicy.hold` / `fleetPolicy.lease`.
5. **Identity:** one principal for everyone, gated by the Discord role `homie` and the `#clankers` channel. The Discord username is passed as `owner`/`by` data.

## (b) Candidate architectures

### A. Headless app on a worker (gateway)

**What it would mean:** worker-01 supervises a long-lived "app runtime" that holds the Discord gateway. It acts under an approved manifest and calls serve over the worker's control socket.

- **Identity and enforcement:** would need an `app:<name>` principal or client and a serve-side `decideAppRequest`. Neither exists.
- **Transport:** a worker has no client channel to serve, so the process brings its own token.
- **Deployment:** a never-ending step. It holds a model lock and a slot forever, and dies whenever serve restarts (`configureServe`).
- **Verdict:** today it offers nothing beyond slate's container with a token. Feature asks 1 and 2 are missing, so it can't be built swamp-natively. A worker would only be a less reliable slate.

### B. Interactions via a serve webhook, with no bot process

**Flow:**

1. Discord POSTs to `https://<public>/hooks/discord`.
2. A new webhook extension, `@keeb/discord/interactions`, runs `verify` (Ed25519 over `X-Signature-Timestamp` + body against the app public key, `@vault=`).
3. `respond` answers `PING` with `{type:1}` and `enqueue:false`. A command gets `{type:5}` (a deferred reply) with `enqueue:true`, which meets the 3 s ack.
4. The run starts the `discord-command` router workflow. Its `trigger.inputs` extract the command, options, `member.user`, `member.roles`, `channel_id` and the interaction `token`.
5. Router steps:
   - a `discordCommand.plan` method checks guild, channel and role, sanitizes args, and maps the verb to `{workflow, inputs}` against a fixed allowlist;
   - a nested `workflow` step with `${{ steps.plan… }}` runs it;
   - `discord.editOriginal` (a new method on `@keeb/discord`) posts the result.
6. Discovery becomes a `sync-discord-commands` workflow. It reads the game behaviors and PUTs the slash-command schema with server choices, and runs after `!list` or `deploy`.

- **Identity:** `service:webhook`. Grant it `run` on `workflow:discord-command` only. The router is the single policy point, because nested runs are not re-checked without `--steps-require-explicit-grant`. Discord user and role come from Discord's signed payload, which is equivalent to today's single principal plus role gate.
- **Failure modes:**
  - serve down means "interaction failed" in Discord, with no queueing on Discord's side;
  - the interaction token expires at 15 min (fall back to a bot-token channel post);
  - the token lands in run inputs (a 15-min, single-interaction credential);
  - one webhook run at a time unless `--max-concurrent-webhook-runs` is raised;
  - live step-by-step progress is replaced by "running…" then a final summary, unless the router edits between stages.
- **Supported today:** everything core. All the new parts are user-land extensions in `swamp/extensions/`: a webhook type, two methods and a route file.
- **Missing:**
  - public HTTPS ingress with a publicly trusted cert for `/hooks/discord` only (serve uses the private CA). The treehouse nginx proxy could path-filter it;
  - no per-person swamp identity (feature ask 3);
  - dropping `!` prefix commands, since `MESSAGE_CONTENT` needs the gateway.

### C. Hybrid: the swamp-lib bot now, B later, and the gateway retired

Keep the Phase 1 process on slate as a thin `SwampClient` adapter while B is built alongside it. Run both, with the bot answering `!` and serve answering `/`, then delete the bot once `/` reaches parity. If per-person identity (Phase 2) turns out to be a hard requirement before feature ask 3 lands, the process stays only for linked users.

## (c) Recommendation and phases

Go with **C, converging on B**. Every phase is reversible, and none discards Phase 1.

1. **Phase 1 (in flight): swamp-lib bot.**
   - Use `workflowRunStream` events for progress instead of regexes, `request("data.query")` for reads, and `modelMethodRun` with `literalInputs: true` and `expectedType` pinned (`@keeb/minecraft/server`, fleetPolicy's type). That copies the broker's discipline client-side.
   - Tighten `grants/discord-bot.yaml` with `methods: [op, deop]` and `[hold, lease]`. Today a behavior `run` admits every method.
2. **Phase 2 (`!link`): only if the swamp-club preconditions hold.**
   - Register the integration with a ceiling equal to the bot grant's resources. Method narrowing stays in the person's grants.
   - Implement a `SwampTransport` that pulls a fresh token from `DelegatedTokens` on each open (sockets close with 4003 when a token expires), or use `SwampActionClient` for runs.
   - Ship the integration credential through `deploy-bot` from the vault.
3. **Phase 3: interactions.**
   - Add the `@keeb/discord/interactions` webhook type, `discord.editOriginal` and `discord.registerCommands`, the `discord-command` router, `sync-discord-commands`, a `webhook-routes/discord.yaml` route file, a `service:webhook` grant, and ingress.
   - Raise `--max-concurrent-webhook-runs` to 4.
   - All of these definitions live in git and ship via `syncRepo`.
4. **Phase 4: retire the gateway.** Delete `bot/`, `deploy-bot`, the `discord-bot` token and grant, and slate's container. Check callers first (CLAUDE.md rule 6). Update CLAUDE.md's bot section.

## (d) Feature asks for swamp

1. **Headless apps: serve-enforced manifests.** Add a token client kind `app:<name>`, minted only for an approved app, under which serve runs `decideAppRequest` against the approval's capability key (pinning `expectedType` and `literalInputs` itself). Then `app.yaml` and operator approval mean something without a browser broker. Today enforcement exists only in `packages/dashboard/src/apps/broker.ts`.
2. **Long-lived worker services.** Add a dispatch kind for a supervised process. It would be restarted on exit, hold no model lock or step slot, and receive a scoped serve client over the worker's channel (`workflow.run`, `model.method.run`, `data.query` under a named principal). Today a dispatched step can neither outlive serve nor call serve (`src/worker/remote_method_context.ts`).
3. **Delegated webhook runs.** Let a webhook route name an integration. When the verified payload's external identity (platform/team/user) matches a standing delegation, start the run as that person under the delegation's ceiling, not as `service:webhook`. This gives chat interactions per-person identity with no bot process.
4. **Ceilings with methods and types.** Let ceiling behavior entries carry `methods:` and a type pin, so an integration can be as narrow as an app's `methods:` entry (access-control.md:234).
5. **`SwampClient` with a `TokenSource`.** Have `WebSocketTransport` accept a rotating token source, as `SwampActionClient` does, so delegated clients survive the hourly token expiry.
6. **A first-party Discord interactions webhook scheme** (Ed25519 plus the PING/deferred response), alongside `@swamp/telegram`.
