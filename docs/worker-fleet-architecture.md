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
| **Worker fleet / pool** (swamp) | Swamp workers enrolled with one fleet token (`homelab-pool`), auto-labeled `fleet=homelab-pool`, bound label `pool=homelab`. Compute. |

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
            │ worker-01 (118) …  │  │ (slate, vmid 100)│  │ . swampctl.env     │
            │ pool=homelab,      │  │ thin client as   │  │ admin token        │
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
- **slate runs only the bot.** Stock Alpine crontab; no repo, datastore, vault or
  SSH keys. The bot container mounts its code and the swamp-club credential.

---

## 3. Components

| Piece | Where | What it is |
|---|---|---|
| `@keeb/swamp/controller` | `swamp/local-models/extensions/models/swamp_controller.ts`, definition `swamp-controller` | `installRuntime`, `installBinary`, `syncRepo`, `configureServe`, `mintToken`, `mintWorkerToken`, `sshIdentity`, `authorizeKey`, `status` |
| `@keeb/swamp/worker` | `swamp_worker.ts`, definition `swamp-workers` (one per pool, a resource per VM) | `enroll`, `drain` |
| shared host lib | `lib/swamp_host.ts` | glibc-beside-musl runtime + binary push, used by both, so controller and workers can't drift |
| workflows | `swamp/workflows/` | `create-alpine-vm` (building block), `create-swamp-controller`, `bootstrap-swamp-controller`, `create-swamp-worker`, `remove-swamp-worker`, `worker-smoke`, `authorize-controller-key`, `detach-pxe-persistence` |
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
that shows the vmid. One fleet enrollment token (`homelab-pool`, unlimited
enrollments, bound label `pool=homelab`); each worker adds `vm=<name>`.
**Not built:** baking enrollment into the gold image so every PXE VM is a worker.
Game VMs are not workers.

### D3 — Scheduled work is `trigger.schedule` *(built)*
`collect-game-metrics` (`*/10`), `post-fleet-report` (`5 8 * * *` UTC) and
`weekly-activity-report` (`5 12 * * *`) run on serve. `fleet-report` folded into
`collect-game-metrics` as a report; `mms-inventory` (its image had been missing
for months) and `setup-fleet-report` were deleted.

### D4 — Per-VM work is placed, not SSH'd *(not built)*
Routine per-VM steps (game metrics, game start/stop) still SSH from where the
step runs — now swampctl, using its own key, which is in the PXE overlay so new
VMs trust it. Placement works (`worker-smoke` dispatches `fleet.sync` to a pool
worker) but needs D2's "game VM is a worker" before game steps can run on their
own box.

### D5 — Scale-from-zero *(not built)*
Pool capacity is added and removed by workflow, not by demand. The next step is a
reconcile loop: watch `swamp worker queue` and boot/park pool VMs.

### D6 — The bot is a thin client *(built, interim form)*
The bot's `swamp` calls run on swampctl as `user:discord-bot`: read anything; run
only game workflows and `sync-fleet`; `create-*`/`delete-*`/`remove-*`/`deploy-*`
explicitly denied. The webhook/MCP form (no long-running process shelling out)
is still later.

### D7 — Drain grace *(open)*
`drain` stops the OpenRC service (in-flight dispatches finish). No explicit grace
or `--idle-timeout` is configured yet.

### D8 — Pin single-resource work *(principle stands)*
`fleet.sync` (one Proxmox API) and the infinity COW pipeline (one disk) must not
fan out. With placement, pin them by label rather than spreading them across the
pool.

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

| Task | Command |
|---|---|
| Point the laptop at the orchestrator | `. ~/.config/swamp/swampctl.env` |
| Ship repo edits | `swamp behavior run swamp-controller syncRepo` (workflows hot-reload) |
| Ship model/report code changes | `syncRepo`, then **locally** `swamp behavior run swamp-controller configureServe` (restarts serve) |
| New swamp binary on the controller | `swamp workflow run bootstrap-swamp-controller` |
| Rebuild the controller from nothing | `swamp workflow run create-swamp-controller`, then `mintToken` for `keeb` |
| Add / remove capacity | `swamp workflow run create-swamp-worker --input vmName=worker-NN` · `remove-swamp-worker --input vmName=… [--input destroy=true]` |
| Prove the pool | `swamp workflow run worker-smoke` · `swamp worker list` · `swamp worker verify` |
| Health | `swamp behavior run swamp-controller status` · `swamp workflow schedule list` · `swamp run history --active` |
| Give the controller SSH to a host | `swamp workflow run authorize-controller-key` (locally), then `deploy-apkovl` |
| Redeploy the bot | `swamp workflow run deploy-bot` (through serve) |

**After a power loss:** start swampctl (117) and worker-01 (118). Serve starts on
boot; workers reconnect on boot.

---

## 6. Still open

1. **Game VMs as workers** (D2 + D4): bake the fleet token into the gold image,
   then place per-VM game steps on their own box and retire routine SSH.
2. **Reconcile loop** (D5): demand from `swamp worker queue`, supply from
   `swamp worker list`, actuators `fleet.start`/`fleet.stop`; a scheduled tick
   plus webhook fast-paths.
3. **Bot via webhook/MCP** instead of a process shelling out to the CLI (D6).
4. **Drain policy** — `--idle-timeout` / grace for pool workers (D7).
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
- ✔ worker capacity is created and destroyed by workflow in about a minute

---

## 8. Further reading

- swamp design: `~/git/swamp/design/enablers/remote-execution.md`,
  `design/primitives/serve.md`, `design/primitives/workflows.md`
- [sync-fleet-dataflow.md](./sync-fleet-dataflow.md) — how the VM fleet is synced
- [../CLAUDE.md](../CLAUDE.md) — commands and operational facts
