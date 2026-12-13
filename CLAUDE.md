Model-driven automation of a Proxmox homelab (node keeb-dev-02): a fleet of game-server VMs driven from Discord, PXE/diskless Alpine from a gold image, and an elastic swamp worker pool, all orchestrated by `swamp serve` on the **swampctl** control plane. Swamp's own rules live in `swamp/CLAUDE.md` (swamp-managed); this file holds only what is specific to this repo.

## Run against swampctl
Everything stateful runs on **swampctl** (`wss://10.0.0.163:9090`, vmid 117). The address is `serverAddress` in `swamp/.swamp.yaml` (`syncRepo` strips it from serve's own copy); log in once with `swamp auth server-login --server wss://10.0.0.163:9090 --token <keeb-v3 token> --ca-cert ~/.config/swamp/swampctl-ca.pem`. Work from `~/git/proxmox-manager/swamp`, source `. ~/.config/swamp/swampctl.env` (the private CA, which swamp can't store, plus `SWAMP_SERVE_URL` read from `serverAddress`), and **pass `--server "$SWAMP_SERVE_URL"`** on every `workflow run`, `behavior run`, `data query`, `workflow schedule list` and `vault put`. The datastore is format 3: there `serverAddress` (like the env var) only makes serve the datastore's upstream, so a run command without `--server` runs **locally** on the laptop (it fights serve for locks, sees no workers, and evaluates crons in local time). `worker list` and `run history` reach serve without the flag. Run records with hostname `think.tank` ran locally.
- **Ship local edits:** `swamp behavior run swamp-controller syncRepo`, run **locally** (no `--server`): it rsyncs *this* checkout, the `~/git/swamp-extensions` sources at their mirrored absolute paths (so `.swamp-sources.yaml` stays valid) and `../bot` to swampctl with `--delete`, and merges the vault additively. Through serve it would rsync swampctl onto itself, a silent no-op. Workflow YAML hot-reloads. Changed definitions or extension code need `swamp behavior run swamp-controller configureServe`, also **locally**: it restarts serve (and installs pulled extensions from the lockfile), so its own final commit loses the v3 lease and it exits 75/1; that is expected. Confirm with `swamp behavior get <name> --server "$SWAMP_SERVE_URL"`. Grant edits: `swamp access reload --server "$SWAMP_SERVE_URL"`.
- **Health:** `swamp behavior run swamp-controller status` · `swamp workflow schedule list` · `swamp worker list` (LAST SEEN advances only when a worker takes a job) · `swamp run history --active`. Dashboard `https://10.0.0.163:9090/dashboard`, MCP at `/mcp`.

## Job loop
Interpret intent → compile to swamp workflows or behavior methods → measure with `swamp data query`. Swamp is the runtime and the memory of everything that ever ran; anything you want to do, do through it. Don't grep disk or read source to verify: query data.

## Rules
1. **Models over shell.** Never `curl`/`ssh`/raw-API from the CLI to read or change state. Missing capability → a method on the extension (one method, one purpose, typed in/out). SSH *inside* a model goes through `local-models/.../lib/ssh.ts`; `<vm>-ssh exec` is for ad-hoc diagnostics only.
2. **Verify the vmid before anything destructive:** `swamp data query 'behavior("fleet") && name == "<vm>"' --select '[attributes.vmid, attributes.status]' --server "$SWAMP_SERVE_URL"`. Never trust the name. `remove-swamp-worker` prints the vmid in its approval gate.
3. **CEL wires models.** `data.latest("fleet", "<vm>").attributes.?ip.orValue(null)`: records written by `setConfig`/`create` lack `ip`, so read optional fields null-safe. `vault.get("proxmox-vault", "<key>")` for secrets; never a literal secret in a definition (this repo is public). `data.findBySpec` returns each step's latest record; `data.query` returns only the newest per name.
4. **Fleet-centric.** One `fleet` definition holds every VM as a named resource and logs in to Proxmox itself (vaulted password), so workflows have no auth step. Per-host definitions (`<vm>-ssh`, `*Docker`, `*Tailscale`, per-server game behaviors) exist only because a direct `behavior run` can't feed `inputs.vmName` into globalArguments.
5. **Data accumulates**: versioned, immutable, the audit trail. Reference it; don't re-fetch.
6. **Definitions are files in git.** Behaviors live at `swamp/models/@keeb/<type>/<name>.yaml`; workflows in `swamp/workflows` and `swamp/extensions/workflows`. When something is superseded, check every caller (workflows, `bot/`, docs, grants, dashboards) before removing it.

## Workflows
Every command below takes `--server "$SWAMP_SERVE_URL"`.

**Control plane & elastic workers**
- `create-swamp-controller [--input vmName=swampctl]`: from nothing to a running control plane, `create-alpine-vm` (8G/4c/40G) → `bootstrap-swamp-controller`. Then mint the admin token once: `swamp behavior run swamp-controller mintToken --input name=<n> --input principal=user:keeb`.
- `bootstrap-swamp-controller`: glibc beside musl → swamp binary (sha-compared) → `syncRepo` → TLS (private CA in `/etc/swamp/tls`, reissued when SANs change) + `swamp serve` under OpenRC. The way to ship a new swamp binary to the controller. `swamp-controller stopServe` stops it for maintenance windows.
- `create-swamp-worker --input vmName=worker-NN [--input memory=4096 cores=4 diskSize=20 concurrency=auto]`: ~70s from nothing, `create-alpine-vm` → `swamp-workers enroll` with the `homelab-pool-v3` token. Labels `pool=homelab` (bound by the token) + `vm=<name>`; place steps with `labels: {pool: homelab}` or `{vm: <name>}`. Record an out-of-band token with `swamp-controller mintWorkerToken --input name=<token>`.
- `remove-swamp-worker --input vmName=<vm> [--input destroy=true]`: asserts it's a pool worker → drain → park (`fleet.stop`, disk and identity kept). `destroy=true` adds a manual approval showing the vmid → delete → `fleet.sync`. Approve: `swamp workflow approve remove-swamp-worker confirm-destroy --run <id> --resume`.
- `worker-smoke`: `fleet.sync` placed on a pool worker, then an assert, then a `fanOut` lane per connected worker (`worker-host selfTest`: swamp runs, disk/mem, pool key reaches gold-image).
- `scale-worker-pool` (**scheduled `*/5`**) `[--input want=N] [--input dryRun=true]`: `worker-pool.reconcile`, the autoscaler. Floor `min=1` (worker-01), `max=3`. Starts a parked member on saturation or `want`, each start gated by `fleetPolicy.admit` (RAM); drains + parks members idle ≥20m above the floor. Burst workflows nest it with `want` before placing work. Decision: `worker-pool/homelab`.
- `authorize-pool-key [--input 'vms:json=[…]']`: mint once (`swamp-workers.poolIdentity`, private half vaulted) + push the pool's SSH public key to every running fleet VM except swampctl. Placed steps SSH as the pool with it; new workers get it from `create-swamp-worker`. Rotate: `poolIdentity --input rotate=true` → this → `upgrade-swamp-workers`.
- `upgrade-swamp-workers`: re-enroll every running member from the controller, one at a time (binary sha-compared, tokens, CA, pool key). Run after `bootstrap-swamp-controller` ships a binary; restarts the worker service, so run it when the pool is idle.
- `patch-swamp-workers [--input reboot=true]`: `fanOut` canary-first (`[1, 100%]`, `maxFailures: 0`): `apk upgrade` **on** each worker, then `selfTest`.
- `fleet-health`: the controller re-authorizes the pool key, then one `fleetHealth.probe` on a pool worker SSHes every running VM in parallel (updates pending, reboot owed, crashed services, clock skew, disk/mem, node-exporter). Per VM `fleetHealth/<vm>`; roll-up + markdown table `fleetHealth/summary`.
- `authorize-controller-key [--input 'vms:json=[…]'] [--input 'extraHosts:json=["keeb@10.0.0.12"]']`: swampctl's SSH key → `authorized_keys` on every running fleet VM (or the listed ones) plus user@host extras. Run it **without** `--server` (it needs your own SSH access), then `deploy-apkovl` so new PXE VMs trust the controller.

**Fleet / VMs**
- `sync-fleet`: one `fleet/<vm>` record per VM (vmid, status, ip, maxmem).
- `start-vm | stop-vm | create-vm | delete-vm --input vmName=<vm>`: `start-vm` waits for an IP; `delete-vm` re-syncs afterwards (`fleet.delete` tombstones every fleet record).
- `create-alpine-vm --input vmName=<vm> [--input memory=4096 cores=4 diskSize=20]`: the building block, `fleet.create` → cpu=host → PXE → `alpineInstaller.install pxePersistence=detach` → disk-first → boot → `setup-monitoring`. Guarded on `create.outputs.created`: an existing VM is never reinstalled.
- `vm-lifecycle-test [--input vmName=test-lifecycle-vm]`: create/start (IP ⇒ guest agent works)/stop/delete a throwaway VM, then re-sync.
- `detach-pxe-persistence --input vmName=<vm>`: strip inherited TrueNAS NFS mounts. Existing VMs are left alone by decision (palworld's Docker data lives on that share).
- `swamp behavior run fleet <lookup|start|stop|create|delete|setConfig|setBootOrder|spiceConnect|sync>`: `setConfig --input 'config:json={"cpu":"host"}'` + a cold restart fixes kvm64 (no AVX → Deno/swamp/Claude spin at 100%).

**Game servers** (driven by the Discord bot)
- `<start|stop|reboot|status>-minecraft --input server=<behavior> --input vmName=<vm>`: `server` is the per-server behavior (`evolution-minecraft`, `allthemonsMinecraft`, `infinityMinecraft`) holding tmux session/dirs/script/log path. start = boot VM + start in tmux; stop = warn 30s + graceful stop + VM off; reboot = nested stop + start with one "rebooted" annotation.
- `<start|stop|reboot|status|update>-calamity`: Terraria (docker compose `calamity` + `calamityTerraria`).
- `swamp behavior run <minecraft-server-behavior> <status|op|deop|say|warnShutdown|drawImage|collectMetrics>`: `op`/`deop --input playerName=<p>`; `drawImage` renders a PNG as block art via a datapack (MC 26.x pack format 101).
- `minecraft-install --input vmName=<vm> --input serverPackPath=<zip>` / `minecraft-install-ftb --input vmName=<vm> --input packId=<id>`: deps → pack → JVM/EULA → `setup-monitoring gameMetrics=true`. FTB packs have no CurseForge server zip, hence the second.
- `configure-proxy --input vmName=<vm> --input portMap=<listen:backend[/proto],…>` (after a one-time `init-proxy`): publish a game server through the nginx stream proxy on the `keeb` host, targeting the VM's tailnet IP (`tailnet.collect` runs `tailscale status` on the executing host).
- **Discord bot** (`bot/`, container `discord-bot` on swampctl beside serve, #clankers only, role `homie`): `!help`, `!list` (sync-fleet + game-VM table), `!<start|stop|reboot|status|update|op|deop> <vm> [player]`, `!start <vm> force`, `!hold <vm> [hours]`, `!spawn|extend|release <name> [hours]`, `!sandboxes`, `!link`/`!unlink`. Discovers every `@keeb/minecraft/server` / `@keeb/docker-game/server` behavior with a literal `serverName`. It is a client of serve's WebSocket API through swamp's own client library (`@swamp-club/swamp-lib`, `bot/swamp.ts`): no swamp binary, no swamp-club credential, workflow progress streamed per step. Default identity `user:discord-bot` (`swamp/grants/discord-bot.yaml`: the game workflows + `sync-fleet` by name, op/deop and fleetPolicy methods, read-all, deny create/delete/remove/deploy). It is also the registered swamp integration `discord-bot` (`swamp access integration list`): a player who runs `!link` approves on swamp-club and from then on their commands run **as them**, capped by the integration ceiling (delegated tokens in `bot/state/`, needs a swamp-club plan and grants for that person). `deploy-bot` ships bot code + `.env` (vaulted Discord token, server token, integration credential) + CA to swampctl. Design and the planned move to Discord slash commands through a serve webhook: [docs/discord-bot-as-swamp-app.md](./docs/discord-bot-as-swamp-app.md).

**Elasticity & fleet policy** (`fleetPolicy`, `@keeb/proxmox-manager/fleet-policy`: pure data joins, workflows act on its decisions)
- `reap-idle`: **scheduled `3,13,…,53`** (3 min after each metrics tick). `observe` folds fleet + game metrics (servers derived from metrics records of the last 20 min, so `collect-game-metrics` `servers` is the one registry) into `fleetPolicy/ledger` (idle/down streaks, player sessions, `day-YYYY-MM-DD` usage); `idlePlan` → stop a server with 0 players for 30m (`stop-minecraft` / `stop-<terraria>` / `stop-docker-game`) or power off a game VM up with no server for 30m; posts to #clankers. `online: null` (can't ask) is never idle. `--input dryRun=true` plans only. Exempt a VM: `fleetPolicy hold --input vmName=<vm> --input hours=<n>` (bot `!hold`).
- **RAM admission (overcommit-aware)**: every `start-*` runs `keebDev02.status` → `fleetPolicy.admit`, which admits when RAM in use + the VM's *expected working set* leaves `reserveGiB` (2) free. Expected = its observed 30-day peak (`MemTotal-MemAvailable` from Prometheus, capped at maxmem), else 60% of maxmem. Oversubscription by maxmem is normal (ratio in `fleetPolicy/ledger.memory` and the hygiene report). Refusals name idle VMs to stop; `--input force=true` / `!start <vm> force` overrides. The worker-pool scaler calls the same `admit`. Don't rename it.
- `spawn-sandbox --input vmName=sbx-<name> [--input hours=4]`: admit → `create-alpine-vm` → `fleetPolicy.lease` (binds the vmid). `reap-sandboxes` (**hourly `:17`**) deletes expired `sbx-*` VMs only when the fleet vmid still equals the leased one. Extend/end: `fleetPolicy lease --input mode=extend|set --input hours=<n>` (bot `!extend` / `!release`).
- **World backups** (`worldBackups`, `@keeb/proxmox-manager/world-backup`): `stop-minecraft`, `stop-docker-game` and `stop-calamity` tar the world to `10.0.0.59:/mnt/main/pxe-data/_backups/<vm>/` (newest 7) after the server stops and before the VM powers off (`allowFailure`). What a world is lives in the definition's `worlds` map (minecraft `level-name*`, palworld `Pal/Saved`, calamity `data/tModLoader/Worlds`, factorio `saves`).
- `weekly-review` (**Sun 17:00 UTC**): `fleetPolicy.hygiene` + `digest` → `@keeb/fleet-hygiene`, `@keeb/player-digest`; `post-weekly-review` (17:10) posts both to #clankers. Findings only; nothing is deleted automatically.
- **Docker game servers** (`@keeb/docker-game/server`: `palworldServer`, `factorioServer`): `<start|stop|reboot|status>-docker-game --input server=<behavior> --input vmName=<vm>`; start/warnShutdown/stop/status/collectMetrics on the container (restart policy brings it up with the VM). Players via `query`: `palworld-rest` (`:8212`, admin password from the vault), `rcon` (factorio `:27015`, password read from the VM's `config/rconpw`) or `terraria-console` (tModLoader: `playing`/`say`/`save` typed into the container's tmux). With `composeDir` set, `update-docker-game` runs `docker compose pull && up -d`. Containers are still created outside swamp (`palworldDocker run`; factorio's by hand). Diagnostics: `<vm>Ssh exec` (`calamitySsh`, `factorioSsh`, `satisfactorySsh`, `palworldSsh`).

**Metrics, reports, dashboards**
- `collect-game-metrics`: **scheduled `*/10`**. `fleet.sync` → `hancockMonitoring syncTargets` (rewrites hancock's `fleet.json` file_sd with every running VM whose `:9100` answers) → `pool-reach` (controller pushes the pool SSH key onto running game VMs) → one `forEach` over `inputs.servers` (behavior → VM; stopped VMs guarded, `allowFailure` per server) **placed on `pool=homelab`**, so collection runs on a worker, not swampctl. Renders `@keeb/fleet-report`: `swamp report get @keeb/fleet-report --workflow collect-game-metrics --markdown`. Run records kept 7d.
- `post-fleet-report`: **scheduled `5 8 * * *` UTC**. Asserts a rendered report exists, then posts it to #clankers as the bot (`clankers`, `@keeb/discord/bot`).
- `weekly-activity-report`: **scheduled `5 12 * * *` UTC**, a trailing 7-day view of what ran across every namespace in the datastore (`swampActivity`).
- `setup-monitoring --input vmName=<vm> [--input gameMetrics=true]`: idempotent node-exporter + promtail (→ Loki, `host=<vm>`) + optional textfile collector + target refresh.
- `deploy-dashboards` / `deploy-alerts` (forEach over file lists) / `deploy-grafana` (both, nested): push `swamp/grafana/{dashboards,alerts}`.

**Modpacks (Project Infinity, copy-on-write)**: `check-infinity-update` → `deploy-infinity-modpack` (discover, download, install, then `rollback-infinity-modpack fork=true`: fork world, stop, swap `~/game`, start, annotate) → `list-infinity-modpacks`. Roll back: `rollback-infinity-modpack --input fileId=<id|preexisting>`. Layout in REFERENCE.md.

**PXE & misc**: `deploy-apkovl` (`lbu package` on gold-image, vmid 109 → `/srv/http/alpine/alpine.apkovl.tar.gz` on the PXE box; bakes authorized keys and the local apk mirror into every PXE VM) · `setup-docker --input vmName=<vm>` · `@john/tailscale` tailnet admin workflows (`acl-audit`, `device-*`, `user-*`, `security-audit`, …).

## Catalog contract (what swamp produces)
- `fleet/<vm>`: `vmid`, `vmName`, `status`, `ip`, `maxmem`, `created` (from create). The source for every IP lookup.
- `keebDev02/node`: Proxmox node auth + `status`/`storage`/`iso` reads.
- `<server>/<serverName>` (`@keeb/minecraft|terraria/server`, spec `metrics`): `serverRunning`, `online`, `max`, `players`, `timestamp`; plus a `.prom` textfile and `/var/log/game-players.log` on the VM.
- `collect-game-metrics/report-keeb-fleet-report`: markdown fleet report; `…-json` has `running`, `stopped`, memory totals, `games`, per-step `steps`.
- `hancockMonitoring/fleetTargets` (`instances` scraped, `noExporter` skipped) · `hancockMonitoring/hub` (Loki/Prometheus URLs).
- `swamp-controller/{serve,runtime,binary,repo,ssh-identity,authorized,serve-stopped}`: controller state; `serve` carries `url`, `wsUrl`, `caPem`. `swamp-controller/<token>`: server/worker tokens (secret in the vault).
- `swamp-workers/<vm>`: worker `state` (enrolled|drained), labels, version. `swamp-workers/pool-key` (spec `identity`): the pool's SSH `publicKey` + `fingerprint` (private key in the vault).
- `worker-pool/homelab` (spec `state`): each reconcile — members (vmStatus, connected, busySlots, idleMinutes), slot load, saturation, node free RAM, `actions` (start/park/hold + why).
- `fleetHealth/<vm>` / `fleetHealth/summary`: in-guest health per VM (`grade` ok|warn|crit, `findings`) and the fleet roll-up with a `markdown` table.
- `worker-host-<worker>` (spec `selftest` / `patch`): per-worker results of the fan-out lanes.
- `clankers/clankers`: last bot post (`messageId`, `channelId`).
- `infinityServerPack/{snapshot,active,installed}`, `projectInfinityModpack/project-infinity-0-1`: modpack installs and the latest CurseForge file.
- `swampActivity/{window-7d,summary-7d}`: datastore activity.
- `fleetPolicy/ledger` (per-server `idleSince`/`downSince`/`vmStatus`, per-VM `lastRunningAt`, open sessions) · `fleetPolicy/day-YYYY-MM-DD` (sessions, up/active minutes) · `fleetPolicy/idle` (last reaper plan) · `fleetPolicy/{admission,hold,lease}-<vm>` · `fleetPolicy/sandboxes` (lease plan) · `fleetPolicy/{hygiene,digest-7d}`.
- `worldBackups/<vm>`: last backup (`file`, `bytes`, `kept`, `seconds`, or `skipped`).
- `weekly-review/report-keeb-{fleet-hygiene,player-digest}`: rendered weekly reports.

## Infrastructure
| Host | Role |
|---|---|
| **keeb-dev-02** (`10.0.0.4`) | Proxmox node; VM disks on `local-lvm` (local thin pool, 93k random IOPS). Nothing auto-starts after power loss: start swampctl (117) and worker-01 (118) first. |
| **swampctl** (`10.0.0.163`, vmid 117) | Control plane: swamp serve (schedules, API, MCP, dashboard, worker orchestrator, datastore writer lease). Alpine, own SSH key trusted by the PXE overlay. |
| **worker-01** (`10.0.0.145`, vmid 118) | Pool worker (`pool=homelab`, 4 slots), the always-on floor: metrics collection and fleet-health land here. |
| **worker-02** (vmid 119, 2G/2c) | Burst pool worker (2 slots). Parked by default; `scale-worker-pool` starts it on demand and parks it when idle. |
| **hancock** (`10.0.0.12`, physical) | Mongo datastore, Prometheus, Loki, Grafana (`http://grafana.treehouse.lan`, authless), traefik. Compose and its own dashboards: `~/git/homelab-hancock`. |
| **tftp-server** (`10.0.0.191`, vmid 103) | PXE TFTP/HTTP + local apk mirror `http://10.0.0.191/alpine`. gold-image = vmid 109. |
| **TrueNAS** (`10.0.0.59`) | `main` = 4×18TB HDD RAIDZ1 over **1Gbps**: not a hot tier (NFS 56 fsync/s vs 577 local). `pxe-data/<host>` = legacy NFS persistence. |

- **Datastore:** `@keeb/mongodb-datastore` on hancock, **format 3**, db `swamp`, tenant `keeb`, namespace `proxmox-manager`; serve on swampctl holds the writer lease, so the laptop can't read the vault locally. A cold swamp process hydrates ~170k files (~5 min), another reason to go through warm serve. Serve won't auto-continue interrupted runs (`swamp workflow recover`).

## Grafana
- **Prometheus targets are dynamic:** `fleet.json` (written every metrics tick by `syncTargets`, `instance=<vm>` without port) + static `hancock.json`, `keeb-dev.json` in `/storage/02/linux/docker/prometheus/targets`. A VM appears within 10 minutes of node-exporter answering and drops when stopped.
- **Loki:** promtail on every monitored VM ships `/var/log/*.log` + `/var/log/messages` with `host=<vm>`, including swampctl's `swamp-serve.log` and workers' `swamp-worker.log`.
- **Dashboards** (`swamp/grafana/dashboards`): `game-servers` (status, players, collection staleness, node health; logs of player activity and serve's workflow log), `node-exporter-full`, `cadvisor`. Server lists come from Prometheus labels, so new VMs need no dashboard edits. Hancock's own dashboards (caddy, media library) live in `homelab-hancock`.
- **Alerts** (`swamp/grafana/alerts`): disk, CPU, memory, metrics-stale (`game_metrics_collected_at`), container OOM/restarts → Discord contact point.
- **Annotations:** game start/stop/reboot (`["game", "<verb>", "<vm>"]`), bot deploys, modpack upgrades/rollbacks.

## Gotchas
- **swamp on Alpine** needs real glibc beside musl: Debian `libc6` + `libgcc-s1` in `/usr/lib/x86_64-linux-gnu`, `/lib64/ld-linux-x86-64.so.2` → it (`lib/swamp_host.ts`). gcompat lacks `__res_init`; sgerrand segfaults.
- **Disk installs inherit PXE NFS** (`/home`, `/var/lib/docker` from TrueNAS) unless `pxePersistence: detach`; swamp's SQLite on NFS blocks in D-state.
- **Stale busybox locks** (`/etc/group+`, `/etc/passwd+`, left by a write cut off by a shutdown) make every later `addgroup`/`adduser` fail, including package pre-install scripts. That is how factorio ended up with node-exporter installed but no `prometheus` user. `monitoringAgent.install` clears locks older than 5 min.
- **Skipped `forEach` iterations carry no model** in step records: resolve by step name (`collect-<behavior>`).
- **Palworld** is a hand-started container whose settings are env-only (the image regenerates its ini every boot). `palworldDocker run` replays the full env from the definition, passwords from the vault.
- Generic `@keeb/*` extensions load from `~/git/swamp-extensions/*` (`.swamp-sources.yaml`); project models are `swamp/local-models` (`@keeb/proxmox-manager`); `@john/*` and `@swamp/*` are pinned in `swamp/extensions/models/upstream_extensions.json`. Secrets stay in the vault under the ignored `swamp/.swamp/`.
- The swamp version string `20260206…-sha.` is a dev-build artifact and always current.

## Reference
- [REFERENCE.md](./REFERENCE.md): modpack COW layout, PXE, add-a-game-server checklist, extension-authoring notes.
- [docs/worker-fleet-architecture.md](./docs/worker-fleet-architecture.md): control-plane design and decisions.
- Method/argument detail: `swamp behavior list <keyword> --json` or `swamp behavior type describe <type> --compact --json`. Fetch, don't memorize.
- Coverage check for this file: `swamp behavior run claude-md generate --input dryRun=true` (`@keeb/claude-maker`) builds a machine index of every workflow, method and data spec into `claude-md/claude-md`; diff it against this file. Never run it without `dryRun=true`: it overwrites CLAUDE.md.
