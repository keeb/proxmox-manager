Model-driven automation of a Proxmox homelab (node keeb-dev-02): VM lifecycle, game servers driven from Discord, PXE/diskless Alpine, and an elastic swamp worker pool — orchestrated by `swamp serve` on the **swampctl** control plane.

## Run against swampctl
Everything stateful runs on **swampctl** (`wss://10.0.0.163:9090`, vmid 117), not locally. Work from `~/git/proxmox-manager/swamp` and source `. ~/.config/swamp/swampctl.env` once per shell (sets `SWAMP_SERVE_URL`, the admin token read from the vault, and the private CA); after that every `swamp workflow run` / `behavior run` / `data query` executes on swampctl. Local runs fight serve for the per-model and global datastore locks (a local `fleet.create` timed out behind serve's `fleet.sync`) and write secrets into this laptop's per-host `local_encryption` vault, which serve can't read.
- **Ship local edits:** `swamp behavior run swamp-controller syncRepo` — rsyncs repo source dirs, extension sources at their mirrored absolute paths (so `.swamp-sources.yaml` stays valid), `../bot`, and merges the vault additively. Workflow YAML hot-reloads. Changed extension code (models, reports) needs a restart: `swamp behavior run swamp-controller configureServe` — run that one **locally** (through serve it restarts serve mid-run).
- **Health:** `swamp behavior run swamp-controller status` (OpenRC state, `/ready`, log tail) · `swamp workflow schedule list` · `swamp worker list` · `swamp run history --active`. Dashboard at `https://10.0.0.163:9090/dashboard`, MCP at `/mcp`.

## Job loop
Interpret intent → compile to swamp workflows or behavior methods → measure with `swamp data query`. Swamp is your runtime; it gives you perfect memory of everything that has ever run. It is also your agency. Anything you want to do, you do through swamp. Don't grep disk or read source to verify — query data.

## Rules
1. **Models over shell.** Never `curl`/`ssh`/raw-API from the CLI to read or change state. Missing capability → add a method to the extension model (one method, one purpose, typed in/out). `sshExec`/`fetch` *inside* a model is the sanctioned transport; `<vm>-ssh exec` is for ad-hoc diagnostics only.
2. **Verify the vmid before anything destructive.** `swamp data query 'behavior("fleet") && name == "<vm>"' --select '[attributes.vmid, attributes.status]'` through serve — never trust the name. `remove-swamp-worker` prints the vmid in its approval gate.
3. **CEL wires models.** `data.latest("fleet", "<vm>").attributes.ip` · `data.latest("fleet", inputs.vmName)…` · `vault.get("proxmox-vault", "<key>")`. Records written by `setConfig`/`create` lack `ip`: read optional fields null-safe (`.?attributes.?ip.orValue(null)`). `data.findBySpec` returns **every version** of every record — dedupe by `version`.
4. **Fleet-centric.** One `fleet` definition holds every VM as a named resource; pools work the same way (`swamp-workers`). Per-host definitions (`<vm>-ssh`, `*Docker`, `*Tailscale`, per-server game behaviors) exist only because a direct `behavior run` can't feed `inputs.vmName` into globalArguments.
5. **Data accumulates** — versioned, immutable, the audit trail. Reference it; don't re-fetch.
6. **No dead code, but be sure.** When something is superseded, check every caller (workflows, `bot/`, docs, dashboards) before deleting. Repo workflows go with `swamp workflow delete`; `swamp/extensions/workflows/*.yaml` are files.

## Workflows (compile targets)
**Control plane & elastic workers**
- `swamp workflow run create-swamp-controller [--input vmName=swampctl]` — from nothing to a running control plane: `create-alpine-vm` (8G/4c/40G) → `bootstrap-swamp-controller`. Re-runnable. Afterwards mint the admin token once: `swamp behavior run swamp-controller mintToken --input name=keeb --input principal=user:keeb`.
- `swamp workflow run bootstrap-swamp-controller` — glibc beside musl → swamp binary (sha-compared, skipped when current) → `syncRepo` → TLS (private CA in `/etc/swamp/tls`, reissued when SANs change) + `swamp serve` under OpenRC (`/etc/init.d/swamp-serve`, env in `/etc/conf.d/swamp-serve`). The way to ship a new swamp binary to the controller.
- `swamp workflow run create-swamp-worker --input vmName=worker-NN [--input memory=4096] [--input cores=4] [--input diskSize=20] [--input concurrency=auto]` — ~70s from nothing: `create-alpine-vm` → `swamp-workers enroll` (runtime, binary, CA, fleet token, OpenRC `swamp worker connect` with a stable `--cache-dir`). Labels: `pool=homelab` (bound by the token) + `vm=<name>`. Place steps with `labels: {pool: homelab}` or `{vm: <name>}`.
- `swamp workflow run remove-swamp-worker --input vmName=<vm> [--input destroy=true]` — asserts it's a pool worker → drain → park (fleet.stop; disk + identity kept). `destroy=true` adds a manual approval showing the vmid → delete → `fleet.sync` (delete tombstones every fleet record). Approve: `swamp workflow approve remove-swamp-worker confirm-destroy --run <id> --resume`.
- `swamp workflow run worker-smoke` — auth + `fleet.sync` dispatched to any pool worker, then an assert. Worker side: `/var/log/swamp-worker.log` (Loki `host=<worker>`).
- `swamp workflow run create-alpine-vm --input vmName=<vm> [--input memory=4096] [--input cores=4] [--input diskSize=20]` — the building block: `fleet.create` → cpu=host → PXE → `alpineInstaller.install pxePersistence=detach` → disk-first → boot → `setup-monitoring`. Guarded on `create.outputs.created`: an existing VM is never reinstalled.
- `swamp workflow run authorize-controller-key [--input 'vms:json=[…]'] [--input 'extraHosts:json=["keeb@10.0.0.12"]']` — swampctl's own SSH key → `authorized_keys` on fleet VMs (stopped ones skipped) and user@host extras. Run locally (it needs your access). Follow with `deploy-apkovl` so every new PXE VM trusts the controller.
- `swamp behavior run swamp-controller <mintToken|mintWorkerToken>` — server/worker tokens through serve (fast) or over SSH on first boot. Secrets land in the vault as sensitive outputs. Grants are files in `swamp/grants/` → `swamp access reload`.

**Fleet / VMs**
- `swamp workflow run sync-fleet` — auth + `fleet.sync`: one `fleet/<vm>` record per VM (vmid, status, ip, maxmem).
- `swamp workflow run <start-vm|stop-vm|create-vm|delete-vm> --input vmName=<vm>` — auth + the `fleet` method. `start-vm` waits for an IP.
- `swamp workflow run vm-lifecycle-test [--input vmName=test-lifecycle-vm]` — create/start (IP ⇒ guest agent works)/stop/delete a throwaway VM.
- `swamp workflow run create-remote-desktop-vm --input vmName=<vm>` — Debian netinst via preseed + `fleet.sendKeys`, XFCE/xrdp/Firefox/Claude Code, joins the tailnet.
- `swamp workflow run detach-pxe-persistence --input vmName=<vm>` — strip inherited TrueNAS NFS mounts from an installed VM. **Existing VMs are left alone by decision** — palworld's Docker data lives on that share.
- `swamp behavior run fleet <lookup|start|stop|create|delete|setConfig|setBootOrder|getConfig|sendKeys|monitor|spiceConnect|sync>` — `fleet.delete` tombstones every fleet record; run `sync-fleet` after. `setConfig --input 'config:json={"cpu":"host"}'` + cold restart fixes kvm64 (no AVX → Deno/swamp/Claude spin at 100%).

**Game servers** (driven by the Discord bot)
- `swamp workflow run <start|stop|reboot|status>-minecraft --input server=<behavior> --input vmName=<vm>` — `server` is the per-server behavior (`evolution-minecraft`, `allthemonsMinecraft`, `infinityMinecraft`), which holds tmux session/dirs/script/log path. start = boot VM + start in tmux; stop = warn 30s + graceful stop + VM off; reboot = nested stop + start with a single "rebooted" annotation; status = players.
- `swamp workflow run <start|stop|reboot|status|update>-calamity` — Terraria (docker compose `calamity` + `calamityTerraria`). reboot = nested stop + start.
- `swamp behavior run <evolution-minecraft|allthemonsMinecraft|infinityMinecraft> <status|op|deop|say|warnShutdown|drawImage|collectMetrics>` — `op`/`deop --input playerName=<p>`; `drawImage` renders a PNG as block art via a datapack (MC 26.x pack format 101).
- `swamp workflow run minecraft-install --input vmName=<vm> --input serverPackPath=<zip> [--input serverDir=~/game] [--input jvmMemory=10G]` / `minecraft-install-ftb` — new server onto a VM (generic `minecraftGame` behavior). FTB packs have no CurseForge server zip → `minecraft-install-ftb`.
- **Discord bot** (`bot/`, container `discord-bot` on slate, #clankers only, role `homie`): `!help`, `!list` (sync-fleet + VM table), `!<start|stop|reboot|status|update|op|deop> <vm> [player]`. Discovers every `@keeb/minecraft/server` / `@keeb/terraria/server` behavior with a literal `serverName` — a new server needs only its behavior and a redeploy. Its swamp CLI is a thin client of swampctl as `user:discord-bot` (`grants/discord-bot.yaml`: run game workflows, read all, deny create/delete/remove/deploy). `swamp workflow run deploy-bot` (via serve) ships bot code + binary + swamp-club credential + `.env`/CA; slate holds nothing else.

**Metrics, reports, dashboards**
- `swamp workflow run collect-game-metrics` — **scheduled `*/10`** on serve. auth → sync-fleet → `scrape-targets` (`hancockMonitoring syncTargets`: rewrites hancock's `fleet.json` file_sd with every running VM whose `:9100` answers — dynamic Prometheus discovery) → one `forEach` over `inputs.servers` (behavior → VM; stopped VMs guarded, `allowFailure` per server). Renders `@keeb/fleet-report`: `swamp report get @keeb/fleet-report --workflow collect-game-metrics --markdown`. Run records kept 7d.
- `swamp workflow run post-fleet-report` — **scheduled `5 8 * * *` UTC**. Asserts a rendered report exists, then posts "**Daily Fleet Report**" + `fleet-report.md` to #clankers as the bot (`clankers`, `@keeb/discord/bot`, bot token from the vault).
- `swamp workflow run setup-monitoring --input vmName=<vm> [--input gameMetrics=true]` — idempotent: node-exporter + promtail (→ Loki, `host=<vm>`) + optional textfile collector + target refresh. `create-alpine-vm` runs it for every new VM.
- `swamp workflow run <deploy-dashboards|deploy-alerts|deploy-grafana>` — push `swamp/grafana/{dashboards,alerts}` to Grafana.
- `swamp workflow run weekly-activity-report` — **scheduled `5 12 * * *`**: what ran across every namespace in the datastore (`swampActivity`).

**Modpacks (Project Infinity, copy-on-write)**
- `check-infinity-update` → `deploy-infinity-modpack` (discover, download, upload, fork world from the active install, stop, swap `~/game` symlink, start, annotate) → `list-infinity-modpacks`. Roll back: `rollback-infinity-modpack --input fileId=<id|preexisting>`. Old installs keep their own worlds.

**PXE, network, misc**
- `swamp workflow run deploy-apkovl` — `lbu package` on gold-image (vmid 109) → overlay `/srv/http/alpine/alpine.apkovl.tar.gz` on the PXE box. Bakes authorized keys and the local apk mirror into every PXE VM.
- `init-proxy` / `configure-proxy` (nginx stream proxy on treehouse) · `setup-docker` · `sync-tailnet` · tailnet admin workflows from `@john/tailscale` (`acl-audit`, `device-*`, `user-*`, `security-audit`, … — they take behavior names as inputs).
- `generate-event-burst [--input count=6000]` — N no-op ticks in one run (telemetry burst).

## Catalog contract (what swamp produces)
- `fleet/<vm>` — one per VM: `vmid`, `vmName`, `status`, `ip`, `maxmem`, `created` (from create). The source for every IP lookup.
- `keebDev02/node` — Proxmox ticket/csrf (every workflow starts with `keebDev02.auth`).
- `<server>/<vm>` (`@keeb/minecraft|terraria/server`, spec `metrics`) — `serverRunning`, `online`, `max`, `players`, `timestamp`; plus `.prom` textfile + `/var/log/game-players.log` on the VM.
- `collect-game-metrics/report-keeb-fleet-report` — markdown fleet report; `…-json` has `running`, `stopped`, memory totals, `games`, per-step `steps`.
- `hancockMonitoring/fleetTargets` — `instances` scraped, `noExporter` skipped. `hancockMonitoring/hub` — Loki/Prometheus URLs.
- `swamp-controller/{serve,runtime,binary,repo,ssh-identity,authorized}` — controller state; `serve` carries `url`, `wsUrl`, `caPem`. `swamp-controller/<token>` — server/worker tokens (secret in vault).
- `swamp-workers/<vm>` — worker `state` (enrolled|drained), labels, version.
- `clankers/clankers` — last bot post (`messageId`, `channelId`).
- `infinityServerPack/{snapshot,active,installed}`, `projectInfinityModpack/project-infinity-0-1` — modpack installs and latest CurseForge file.
- `swampActivity/{window-7d,summary-7d}` — datastore activity.

## Infrastructure
| Host | Role |
|---|---|
| **keeb-dev-02** (`10.0.0.4`) | Proxmox node; VM disks on `local-lvm` (local thin pool — 93k random IOPS measured). Nothing auto-starts after power loss — start swampctl (117) and worker-01 (118) first. |
| **swampctl** (`10.0.0.163`, vmid 117) | Control plane: swamp serve (schedules, API, MCP, dashboard, worker orchestrator). Alpine, own SSH key trusted by the PXE overlay. |
| **worker-01** (`10.0.0.145`, vmid 118) | Pool worker (`pool=homelab`, 4 slots). |
| **slate** (`10.0.0.33`, vmid 100) | Discord bot container only; stock crontab. |
| **hancock** (`10.0.0.12`, physical) | Mongo datastore, Prometheus, Loki, Grafana (`http://grafana.treehouse.lan`, authless), traefik. Compose: `/home/keeb/code/projects/homelab-hancock` (its working copy is ahead of `~/git/homelab-hancock`). |
| **tftp-server** (`10.0.0.191`, vmid 103) | PXE TFTP/HTTP + local apk mirror `http://10.0.0.191/alpine`. gold-image = vmid 109. |
| **TrueNAS** (`10.0.0.59`) | `main` = 4×18TB HDD RAIDZ1 over a **1Gbps** link — not a hot tier (NFS measured 56 fsync/s vs 577 local). `pxe-data/<host>` = legacy NFS persistence. |

- **Datastore:** `@keeb/mongodb-datastore` on hancock, db `swamp`, tenant `keeb`, namespace `proxmox-manager` (collection prefix `t_keeb_r_proxmox-manager`). `fleet-report` and `proxmox-manager-slate` are retired namespaces. A cold swamp process hydrates ~170k active files (~5 min) — another reason to go through the warm serve. No atomic control-plane store: serve won't auto-continue interrupted runs (`swamp workflow recover`).

## Grafana & dashboards
- **Prometheus targets are dynamic:** `fleet.json` (written every metrics tick by `syncTargets`) + static `hancock.json`, `keeb-dev.json` in `/storage/02/linux/docker/prometheus/targets`. A VM appears within 10 minutes of node-exporter answering and drops when stopped. The Prometheus container must mount that directory (it didn't until 2026-12-10 → no node was scraped).
- **Loki:** promtail on every monitored VM ships `/var/log/*.log` + `/var/log/messages` with `host=<vm>` — including swampctl's `/var/log/swamp-serve.log` and workers' `/var/log/swamp-worker.log`.
- **Dashboards** (`swamp/grafana/dashboards`): `game-servers` (status, players, collection staleness, node health; Logs row = Player Activity from `game-players.log` + Workflow Execution Log from swampctl's serve log), `node-exporter-full`, `cadvisor`, `caddy-access-logs`, `media-library`. Server lists come from Prometheus labels, so new VMs need no dashboard edits.
- **Alerts** (`swamp/grafana/alerts`): disk, CPU, memory, metrics-stale (`game_metrics_collected_at`), container OOM/restarts → Discord contact point.
- **Annotations:** game start/stop/reboot (`["game", "<verb>", "<vm>"]`), bot deploys, modpack deploys.

## Gotchas
- **swamp on Alpine** needs real glibc beside musl: Debian `libc6` + `libgcc-s1` in `/usr/lib/x86_64-linux-gnu`, `/lib64/ld-linux-x86-64.so.2` → it (`local-models/.../lib/swamp_host.ts`). gcompat lacks `__res_init`; sgerrand segfaults.
- **Disk installs inherit PXE NFS** (`/home`, `/var/lib/docker` from TrueNAS) unless `pxePersistence: detach` — swamp's SQLite on NFS blocks in D-state.
- **Skipped `forEach` iterations carry no model** in step records — resolve by step name (`collect-<behavior>`).
- Definitions are tracked in git: `swamp/models` (behaviors), `swamp/workflows` + `swamp/extensions/workflows` (workflows), `swamp/vaults` (config only), `swamp/grants`. Secrets stay in the vault under the ignored `swamp/.swamp/`. Generic `@keeb/*` extensions load from `~/git/swamp-extensions/*` (see `.swamp-sources.yaml`); project models are `swamp/local-models` (`@keeb/proxmox-manager`).
- The swamp version string `20260206…-sha.` is a dev-build artifact and always current.

## Reference
- [REFERENCE.md](./REFERENCE.md) — full workflow/model tables, modpack COW layout, PXE, add-a-game-server checklist.
- [swamp/CLAUDE.md](./swamp/CLAUDE.md) — swamp's own rules and skills (swamp-managed).
- Design: [docs/worker-fleet-architecture.md](./docs/worker-fleet-architecture.md) (implemented 2026-12-10).
- Model params: `swamp behavior type describe <type> --json` — fetch, don't memorize.
- Coverage check for this file: `swamp behavior run claude-md generate --input dryRun=true` (`@keeb/claude-maker`) builds a machine index of every workflow, method and data spec into `claude-md/claude-md`; diff it against this file. Never run it without `dryRun=true` — it overwrites CLAUDE.md.
