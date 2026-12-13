# Reference

What the CLI can't tell you. For commands, the catalog contract and infrastructure see [CLAUDE.md](./CLAUDE.md); for methods and arguments, `swamp behavior type describe <type> --compact --json`.

## Repository layout

```
swamp/
  models/@keeb/<type>/<name>.yaml   behavior definitions (also @john/*, @swamp/*)
  workflows/                        workflows authored here
  extensions/workflows/             this fleet's versions of the @keeb/* template workflows
  local-models/                     @keeb/proxmox-manager: project-only behavior types + the fleet report
    extensions/models/lib/ssh.ts         the one SSH/scp/rsync transport for every local type
    extensions/models/lib/swamp_host.ts  glibc-beside-musl runtime + swamp binary push (controller and workers)
    extensions/models/lib/context.ts     typed method contexts
  grants/                           serve access policy (discord-bot)
  grafana/{dashboards,alerts}/      pushed by deploy-dashboards / deploy-alerts
  vaults/                           vault config only; secrets live under the ignored .swamp/
  .swamp-sources.yaml               loads generic @keeb/* types from ~/git/swamp-extensions
bot/                                Discord bot (Deno), a thin client of swampctl
docs/worker-fleet-architecture.md   control-plane design and decisions
```

Project types (`local-models`): `@keeb/swamp/controller`, `@keeb/swamp/worker`, `@keeb/swamp/activity`, `@keeb/minecraft/serverpack`, `@keeb/curseforge/modpack`, the `sshole` `scanHosts` extension, and the `@keeb/fleet-report` report. Everything else (proxmox, ssh, docker, alpine, minecraft, terraria, prometheus, grafana, nginx, tailscale, discord, claude-maker) is a generic package in `~/git/swamp-extensions`.

## Adding a game server

1. Install it: `minecraft-install` / `minecraft-install-ftb`, or a container for a Docker game. Both installers finish with `setup-monitoring gameMetrics=true`, so Prometheus picks the VM up from the dynamic `fleet.json` with no registration step.
2. Add a behavior with a **literal** `serverName` and `sshHost: '${{ data.latest("fleet", "<vm>").attributes.?ip.orValue(null) }}'`: `swamp/models/@keeb/minecraft/server/<name>.yaml`, or `@keeb/docker-game/server/<name>.yaml` (container name, `game`, a player `query` kind: `palworld-rest`, `rcon`, `terraria-console`; `composeDir` enables `update`). Each type has shared `<verb>-minecraft` / `<verb>-docker-game` workflows; no per-server workflows.
3. Add `<behavior>: <vm>` to `inputs.servers` in `collect-game-metrics`.
4. For `!op`/`!deop`, add `behavior:<behavior>` to `swamp/grants/discord-bot.yaml` (grant patterns can't end in a wildcard), then `swamp access reload --server "$SWAMP_SERVE_URL"`.
5. To expose it publicly: `configure-proxy --input vmName=<vm> --input portMap=…`.
6. `syncRepo`, then `deploy-bot`. The bot discovers servers at startup and on `!list`.

## Modpack updates (Project Infinity)

Project Infinity ships server packs as separate CurseForge "additional files" (`Serverfiles_*.zip` beside each main file). `projectInfinityModpack` (`@keeb/curseforge/modpack`) resolves the latest one through CurseForge's internal API, driven by a Playwright-warmed Chromium context to clear Cloudflare (`swamp/scripts/curseforge-scraper.js`). `infinityServerPack` (`@keeb/minecraft/serverpack`) lays out versioned installs:

```
~/game            -> game-<fileId>          active install (symlink)
~/game-<oldId>/   previous version, untouched, kept for rollback
~/game-<newId>/
  ├── mods/, config/, libraries/, server.jar, start.sh   from the server pack zip
  ├── world/                                             forked from the active install at deploy time
  ├── server.properties, ops.json, whitelist.json, …     forked from the active install
  └── variables.txt                                      new defaults + JAVA_ARGS/SKIP_JAVA_CHECK carried from old
```

- **Copy-on-write worlds.** Each install owns its world. A deploy copies (`cp -a`) the active install's world into the new one, then swaps the symlink atomically (`ln -sfn`). Rollback just re-points the symlink; the old world is pristine because the new install played on its own copy. `forkState` refuses to fork an install into itself.
- **Pre-existing installs.** If `~/game` is still a real directory, `activate` renames it to `~/game-preexisting/` first.
- **Idempotent.** `download` skips the 600+ MB Playwright round-trip when a local file of the right size exists; `install` skips upload+unzip when `game-<fileId>/start.sh` exists.
- **Wiring.** `install`/`forkState`/`activate` take `fileId` (and `install` `localPath`) as typed arguments, wired with CEL from `projectInfinityModpack`'s `project-infinity-0-1` record; the deploy workflow then nests `rollback-infinity-modpack fork=true` for the stop/swap/start/annotate half.
- **Java on Alpine.** ServerPackCreator's start.sh auto-installs Java via Jabba, which needs glibc. `forkState` sets `SKIP_JAVA_CHECK=true` and `WAIT_FOR_USER_INPUT=false` and carries `JAVA_ARGS`/`ADDITIONAL_ARGS`/`JAVA`/`RESTART` forward.

## PXE

- **tftp-server** (`10.0.0.191`, vmid 103): TFTP serves kernel + initramfs from `/tftp/`; lighttpd serves the apkovl and modloop from `/srv/http/alpine/`, plus the local apk mirror at `http://10.0.0.191/alpine` (x86_64 + noarch, signed).
- **gold-image** (vmid 109): PXE-booted diskless Alpine where the overlay is developed. `deploy-apkovl` runs `lbu package` there and publishes `/srv/http/alpine/alpine.apkovl.tar.gz`, baking authorized keys (including swampctl's) and the mirror repo + key into every PXE VM.
- Disk installs (`alpineInstaller.install`) inherit the overlay's TrueNAS NFS mounts unless `pxePersistence: detach`.

## Game metrics

Each game server's `collectMetrics` SSHes to its VM, reads the live player list (tmux `list` for Minecraft; the definition's `query` kind for Docker games), writes `/var/lib/node_exporter/textfile_collector/game_<type>.prom`, appends a JSON line to `/var/log/game-players.log`, and writes a `metrics` record. Behaviors take a nullable `sshHost`, so a stopped VM (no IP) yields `serverRunning: false` instead of a schema error.

## Extension-authoring notes

- `writeResource(specName, instanceName, data[, overrides])`. Fields holding vault-derived values need `.meta({ sensitive: true })`, or the secret redactor rewrites them to `***` (a corrupted ticket shows up as a 401). Never vault a short value like `keeb`: the redactor would mask every string containing it, vault key names included.
- Swamp validates **every** method's argument schema when a behavior loads. Arguments that come from workflow inputs need a default (`z.string().default("")`) plus a runtime guard, or definition CEL like `inputs.?x.orValue("")`.
- `modelIdOrName` in a workflow step is a static string; `forEach` `self.*` works in step names and inputs, not there.
- Workflow-step `inputs` override per-method arguments from the definition.
- CEL `data.latest()` in a workflow is snapshotted at workflow start; pass a value produced mid-run through step outputs or a nested workflow, not by re-reading data.
- VMs need `qemu-guest-agent` and `agent: 1` for IP discovery.
- Pin every `npm:`/`jsr:` import version; swamp bundles them.

## Troubleshooting

- **Minecraft crashes on start:** read `/tmp/mc-start-<tmuxSession>.log` on the VM. Usual culprits are bad JVM flags in `variables.txt` (`-XX:+PrefetchCopyIntervalInBytes=512` must be `-XX:PrefetchCopyIntervalInBytes=512`) and `SERVERSTARTERJAR_FORCE_FETCH=true` re-downloading server.jar every start.
- **Alpine promtail:** the package is `loki-promtail` (+ `-openrc`), the service `loki-promtail` (`promtail` on older stable). It was removed from Alpine ≥3.21, so it comes from the local mirror. `apk info -e <pkg>` shows whether it's really installed.
- **Stuck locks:** `swamp datastore lock status` / `swamp datastore lock release --force [--model <name>]`.
- **Datastore inspection:** `~/git/mongo-stats` (`treehouse` behavior) reports per-namespace size and lock documents.
