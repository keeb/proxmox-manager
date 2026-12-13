# Worker-Fleet Architecture

**Status:** Built (phases 1–2 and the elastic pool) · **Proposed:** 2026-07-06 · **Built:** 2026-12-10 · **Owner:** keeb

One `swamp serve` — the **orchestrator**, on the dedicated **swampctl** VM — is
the only long-lived swamp process. It owns every schedule, executes workflows,
answers the Discord bot and the laptop as clients, and dispatches placed steps to
an **elastic pool of worker VMs**. The slate crontab of `docker run … swamp`
wrappers is gone.

This document records what was built, the decisions behind it (including where
the build deviated from the July proposal), how to operate it, and what is still
open. Day-to-day commands live in [CLAUDE.md](../CLAUDE.md).

---

## 0. Terminology — two things called "fleet"

| Term | Meaning here |
|------|--------------|
| **VM fleet** (`fleet` behavior) | One `fleet` definition holding every Proxmox VM as a named resource (`fleet/<vm>`: vmid, status, ip, maxmem). Inventory. |
| **Worker fleet / pool** (swamp) | Swamp workers enrolled with one fleet token (`homelab-pool-v3`), auto-labeled `fleet=homelab-pool-v3`, bound label `pool=homelab`. Compute. |

The July thesis was that the two populations converge (every VM a worker). As
built they don't yet: the pool is dedicated worker VMs (§4 D2).

---

## 1. Before — slate as a second authority

slate carried a full copy of the repo, vault, extension catalog and a baked swamp
binary, and ran four crontab entries, each `docker rm -f <n>; docker run --rm
--name <n> discord-bot … timeout N swamp workflow run …`. Every one of those
processes was a cold, short-lived swamp opening the shared Mongo datastore and
fighting the laptop for the same locks.

| Incident class | Root cause |
|---|---|
| a hung `--rm --name` container blocked every later tick | crons were hand-rolled Docker wrappers |
| `timeout 240/600` killed the ~7-minute datastore push mid-write | a cold process re-hydrated and re-pushed every tick |
| orphaned global lock every 10 min; local runs failing ticks | many authorities, one Mongo lock |
| 12,012 runs left "running" forever | containers killed mid-run never settled their records |
| `deploy-bot` synced repo + vault + catalog + binary; `--delete` clobbered slate's catalog | slate was a durable authority |
| 200-line `fleet-report.sh` scraping `swamp data get` text (plus no-op CLI calls) | reporting bypassed the model layer |

---

## 2. As built

```
                ┌───────────────────────────────────────────────────────┐
                │  swampctl  10.0.0.163 · vmid 117 · Alpine              │
                │  swamp serve (OpenRC)  wss://10.0.0.163:9090           │
                │  TLS (private CA) · token auth · dashboard · MCP        │
                │  SCHEDULER: collect-game-metrics */10 ·                 │
                │             post-fleet-report 08:05 · weekly report    │
                │  own SSH key (trusted by every PXE VM via the overlay) │
                └──────▲───────────────▲──────────────────▲─────────────┘
          worker dials │ out (wss+h2)  │ --server          │ --server
            ┌──────────┴─────────┐  ┌──┴───────────────┐  ┌┴───────────────────┐
            │ worker pool        │  │ discord-bot      │  │ laptop             │
            │ worker-01 (118) …  │  │ (on swampctl)    │  │ --server, admin    │
            │ pool=homelab,      │  │ thin client as   │  │ token (keeb-v3)    │
            │ vm=<name>          │  │ user:discord-bot │  │                    │
            └────────────────────┘  └──────────────────┘  └────────────────────┘
                          state for everyone:
                ┌──────────────────────────────────────┐
                │ hancock 10.0.0.12 — Mongo datastore  │
                │ (db swamp, tenant keeb, namespace     │
                │  proxmox-manager) + Prometheus/Loki/  │
                │  Grafana                              │
                └──────────────────────────────────────┘
```

- **One authority.** swampctl holds the warm repo checkout, the vault, the
  extension catalog and the datastore cache. Clients (bot, laptop) run commands
  *on* it. There is no lock contention between scheduled work and humans.
- **Schedules are workflow YAML** (`trigger.schedule`). Serve never overlaps a
  workflow with itself, so the `--name`/`timeout` wrappers have no job left.
- **Workers are repo-less.** A worker VM has a swamp binary, the CA, an
  enrollment token, a server token and a stable `--cache-dir`. Vault reads and
  data writes proxy back to swampctl.
- **The bot runs beside serve on swampctl** (since 2026-12-13; the slate VM was deleted).
  It is a swamp-lib client of serve over WebSocket: no swamp binary, repo,
  datastore, vault or swamp-club credential; the container mounts only its code.

---

## 3. Components

| Piece | Where | What it is |
|---|---|---|
| `@keeb/swamp/controller` | `swamp/local-models/extensions/models/swamp_controller.ts`, definition `swamp-controller` | `installRuntime`, `installBinary`, `syncRepo`, `configureServe`, `stopServe`, `mintToken`, `mintWorkerToken`, `sshIdentity`, `authorizeKey`, `status` |
| `@keeb/swamp/worker` | `swamp_worker.ts`, definition `swamp-workers` (one per pool, a resource per VM) | `enroll` (installs the pool key), `drain`, `poolIdentity` (the pool's shared SSH key, private half vaulted) |
| `@keeb/swamp/pool` | `swamp_pool.ts`, definition `worker-pool` | `reconcile`: the autoscaler (D5) |
| `@keeb/swamp/worker-host` | `worker_host.ts`, no definition: `fanOut` lanes use `behaviorType` + `behaviorName: worker-host` | runs **on** the worker: `selfTest`, `patch` |
| `@keeb/fleet/health` | `fleet_health.ts`, definition `fleetHealth` | `probe`: in-guest health of every running VM, run from the pool |
| shared libs | `lib/swamp_host.ts`, `lib/ssh.ts` | glibc-beside-musl runtime + `ensureBinary`, and the one SSH/scp/rsync transport, shared so controller and workers can't drift |
| workflows | `swamp/workflows/` | `create-alpine-vm` (building block), `create-swamp-controller`, `bootstrap-swamp-controller`, `create-swamp-worker`, `remove-swamp-worker`, `worker-smoke`, `authorize-controller-key`, `detach-pxe-persistence`; pool: `authorize-pool-key`, `scale-worker-pool`, `upgrade-swamp-workers`, `patch-swamp-workers`, `fleet-health` |
| grants | `swamp/grants/discord-bot.yaml` | the bot's scoped principal |
| reports | `local-models/extensions/reports/fleet_report.ts` | `@keeb/fleet-report`, rendered by every metrics tick, posted daily to #clankers |
| monitoring | `@keeb/monitoring/hub syncTargets` | dynamic Prometheus `fleet.json` file_sd from each tick's `fleet.sync` |

---

## 4. Decisions

### D1 — The orchestrator is a dedicated VM, not hancock *(deviates)*
**Built:** swampctl, a stateful Alpine VM on keeb-dev-02 (8G/4c/40G), rebuilt
from nothing by `create-swamp-controller`.
**July proposal:** run serve on hancock next to Mongo.
**Why the change:** the orchestrator should be disposable compute built by the
same automation it runs, not another service on the physical box that holds the
datastore. Cost: keeb-dev-02 auto-starts nothing after power loss, so swampctl
(and worker-01) are now on the restart list.

### D2 — Workers are a dedicated elastic pool *(partially built)*
**Built:** `create-swamp-worker` makes a worker from nothing in ~70s;
`remove-swamp-worker` drains it, parks it, or destroys it behind an approval gate
that shows the vmid. One fleet enrollment token (`homelab-pool-v3` since the v3 migration, unlimited
enrollments, bound label `pool=homelab`); each worker adds `vm=<name>`.
**Not built:** baking enrollment into the gold image so every PXE VM is a worker.
Game VMs are not workers.

### D3 — Scheduled work is `trigger.schedule` *(built)*
`collect-game-metrics` (`*/10`), `post-fleet-report` (`5 8 * * *` UTC) and
`weekly-activity-report` (`5 12 * * *`) run on serve. `fleet-report` folded into
`collect-game-metrics` as a report; `mms-inventory` (its image had been missing
for months) and `setup-fleet-report` were deleted.

### D4 — Per-VM work runs on the pool *(built 2026-12-12; "on its own box" not built)*
**Built:** the pool has its own SSH identity, separate from the controller's
key: one ed25519 key per pool, minted once by `swamp-workers.poolIdentity`
with the private half in the vault, and installed by `enroll` on every worker.
Because the key belongs to the pool rather than to each worker, a new worker
needs no per-VM authorization, and rotating the key (`poolIdentity rotate=true`
→ `authorize-pool-key` → `upgrade-swamp-workers`) revokes the whole pool at once.
`authorize-pool-key` pushes the public half from the controller onto every
running VM **except swampctl** (the pool never gets root on the control plane).
With that, routine fleet work moved off the controller:
`collect-game-metrics` places its per-server collection on `pool=homelab`
(a controller-side `pool-reach` step re-authorizes running game VMs each tick,
so a server booted since the last tick is covered), and `fleet-health` probes
every running VM from a worker.
**Not built:** D2's "game VM is a worker", so game steps still SSH to their
VM instead of running on it.

### D5 — The pool scales itself *(built 2026-12-12)*
`scale-worker-pool` (every 5 min) runs `worker-pool.reconcile`, one method
that takes every lock once (no forEach of start/stop steps):
- **Supply:** members are `swamp-workers` records whose VM is still in
  `fleet` (fleet tombstones excluded). Live state comes from CEL
  `workers.connected()`: control-plane worker records are invisible to
  `data.*` and `readModelData`, so the workflow passes them in.
- **Demand:** the scaler starts a member when every connected slot is busy
  (saturation) or when fewer than `max(min, want)` members are running.
  `want` is explicit demand: a burst workflow nests
  `scale-worker-pool --input want=N` before placing work. Queue depth would be
  a better signal, but `worker.queue.list` is root-admin (`access:*`) only,
  so the scaler doesn't use it.
- **RAM guard:** each start must pass `fleetPolicy.admit`, the same rule game
  starts obey (node free RAM after the VM's maxmem must exceed a reserve). On a
  32G node, a burst worker can never starve a game server. A refused admit is
  recorded as a `hold` action.
- **Scale-down:** a member above the floor that has been idle for
  `idleMinutes` (20) with no dispatches in flight is drained, then stopped.
  Its disk and enrollment identity are kept, and it re-dials on boot.
  `lastSeenAt` only advances when a worker takes a job, so the scaler records
  its own `startedAt` to give a member it just booted a grace period.
- **Floor:** `min: 1`, so worker-01 stays up and scheduled work lands there.
  Burst members such as worker-02 (2G/2c) stay parked until needed.
Each decision is written to data `worker-pool/homelab` (spec `state`):
members, slot load, node free RAM, actions and why.

### D6 — The bot is a thin client *(built, interim form)*
The bot's `swamp` calls run on swampctl as `user:discord-bot`: read anything; run
only game workflows and `sync-fleet`; `create-*`/`delete-*`/`remove-*`/`deploy-*`
explicitly denied. The webhook/MCP form (no long-running process shelling out)
is still later.

### D7 — Drain policy lives in the scaler, not the worker *(built 2026-12-12)*
`drain` stops the OpenRC service (in-flight dispatches finish). Workers run
without `--idle-timeout`: a worker that exits on idle leaves a running VM
behind it, so the scaler decides idleness from swamp's own records (no
dispatches, no job within `idleMinutes`) and then drains **and** stops the VM.

### D11 — The pool maintains itself *(built 2026-12-12)*
`worker-host` methods run on the worker that the step is dispatched to:
- `worker-smoke`'s `every-worker` fan-out job runs a `selfTest` lane on each
  connected worker. It checks that swamp runs, that disk and memory are
  healthy, and that the pool key reaches gold-image.
- `patch-swamp-workers` is a `fanOut` with rollout `[1, 100%]` and
  `maxFailures: 0`. Each worker runs `apk upgrade` on itself, then a
  `selfTest`. With `reboot=true` it reboots 60s after its lane finishes and
  re-dials under the same identity.
- `upgrade-swamp-workers` re-enrolls every running member from the
  controller, one at a time. That covers the binary (sha-compared), tokens,
  CA and pool key. Run it after `bootstrap-swamp-controller` ships a new
  binary.

### D8 — Pin single-resource work *(principle stands)*
`fleet.sync` (one Proxmox API) and the infinity COW pipeline (one disk) must not
fan out. With placement, pin them by label rather than spreading them across the
pool.

### D9 — Datastore format 3; serve holds the writer lease *(built 2026-12-11)*
The Mongo datastore moved to swamp's v3 commit-log format. swampctl's serve
holds the writer lease; a laptop checkout is a member whose upstream is serve.
Consequences: client commands reach serve only with an explicit
`--server` (the `SWAMP_SERVE_URL` env alone runs them locally against the
upstream), the laptop can't read the vault locally (its admin token `keeb-v3`
lives in `~/.config/swamp/swampctl.token`), and the worker pool re-enrolled
with a new token, `homelab-pool-v3`.

### D10 — The VM fleet authenticates itself *(built 2026-12-12)*
`@keeb/proxmox/vm` takes the vaulted Proxmox password and logs in per method,
so the `keebDev02.auth` step that opened every workflow is gone. The node
behavior remains for node-level reads.

### Decisions the July proposal didn't anticipate
- **swamp on Alpine needs real glibc.** `gcompat` lacks `__res_init`; sgerrand's
  glibc segfaults. Debian `libc6` + `libgcc-s1` go into
  `/usr/lib/x86_64-linux-gnu` (musl never searches it) and
  `/lib64/ld-linux-x86-64.so.2` points there.
- **Disk installs must detach PXE NFS.** setup-alpine copied the overlay's NFS
  mounts (TrueNAS `pxe-data/<host>` over `/home`, `/var/lib/docker`) onto the
  disk; serve's SQLite on NFS blocked in D-state. `alpineInstaller.install
  pxePersistence=detach` (used by `create-alpine-vm`). Existing VMs are left as
  they are by decision.
- **NAS-backed VM state was evaluated and dropped.** NFS to TrueNAS measured
  56 fsync/s, 341 random IOPS, 32 MB/s writes (1Gbps link, HDD RAIDZ1) against
  local disk's 577 fsync/s, 93.7k IOPS, 1.35 GB/s.
- **TLS from a private CA** minted on swampctl (`/etc/swamp/tls`, reissued when
  SANs change). Clients trust it via `SWAMP_CA_CERT`/`DENO_CERT`; the CA is
  published in `swamp-controller/serve.caPem`.
- **Token methods go through serve** once an admin token exists (≈1s); over SSH
  on first boot a cold CLI pays a ~5-minute datastore hydration.
- **The vault is per host** (`local_encryption`). Secrets created on the laptop
  are not on swampctl — mint them through serve. `syncRepo` merges vault files
  additively and never deletes.
- **Prometheus discovery is dynamic.** Every metrics tick rewrites `fleet.json`
  with each running VM whose node-exporter answers. Building it exposed that the
  Prometheus container had never mounted its targets directory, so no node had
  been scraped at all; that is fixed in hancock's compose.

---

## 5. Operating it

Commands live in [CLAUDE.md](../CLAUDE.md) ("Run against swampctl" and
"Control plane & elastic workers"). Since the v3 datastore every client command
needs an explicit `--server` (D9).

**After a power loss:** start swampctl (117) and worker-01 (118). Serve starts on
boot; workers reconnect on boot. Burst members (worker-02, 119) need nothing:
the scaler starts them when there is demand.

---

## 6. Still open

1. **Game VMs as workers** (D2 + D4): bake the fleet token into the gold image,
   then place per-VM game steps on their own box and retire routine SSH.
2. **Queue-driven scale-up** (D5): today demand is saturation plus explicit
   `want`. Reading `swamp worker queue` needs a narrower grant than
   `access:*`; a webhook fast-path would also remove the up-to-5-minute lag.
3. **Bot via webhook/MCP** instead of a process shelling out to the CLI (D6).
4. **Act on fleet-health findings**: clock skew (no NTP on several VMs),
   VMs without node-exporter, and pending updates on non-pool VMs. Today they
   are reported, not fixed.
5. **Interrupted runs** — the Mongo datastore has no atomic control-plane store,
   so serve won't auto-continue a run cut off by a restart (`swamp workflow
   recover`).
6. **Retired data** — the `fleet-report` namespace (~185k files, 8.4GB blobs) is
   unread and awaiting a drop decision.

---

## 7. Scorecard

- ✂ slate crontab and every `docker run --name … timeout` wrapper
- ✂ `fleet-report.sh`, `post-fleet-report.sh`, `setup-fleet-report`, `zzz-cron-run`, `mms-inventory`
- ✂ the repo, vault, catalog and SSH keys on slate (≈3GB removed); `deploy-bot` ships only the bot
- ✂ lock contention between scheduled work and humans
- ✂ 12,012 orphaned run records
- ✔ every new VM appears in Prometheus, Loki and the dashboards with no registration
- ✔ the fleet report is rendered from model data and posted by a model method
- ✔ worker capacity is created and destroyed by workflow in about a minute (worker-02: 78s)
- ✔ the pool scales itself: burst members unpark on saturation, park when idle, and are RAM-admitted like game servers
- ✔ the pool has work: game metrics every 10 min, hourly in-guest fleet health, and self-patching

---

## 8. Further reading

- swamp design: `~/git/swamp/design/enablers/remote-execution.md`,
  `design/primitives/serve.md`, `design/primitives/workflows.md`
- [../CLAUDE.md](../CLAUDE.md) — commands and operational facts
