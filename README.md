# Proxmox Manager

A homelab run entirely through [swamp](https://github.com/swamp-club/swamp): a Proxmox fleet of game-server VMs that friends start and stop from Discord, diskless and disk-installed Alpine VMs built from a PXE gold image, and an elastic pool of swamp workers, all orchestrated by one `swamp serve` control plane.

Everything is a typed behavior, a declarative workflow or a CEL expression over versioned data. There are no cron scripts, no hand-run SSH and no state outside the datastore.

## Architecture

```
          Discord #clankers               laptop
                 │                          │  swamp … --server wss://swampctl:9090
     discord-bot (on swampctl)              │
         thin client as user:discord-bot    │
                 └────────────┬─────────────┘
                              ▼
   ┌──────────────────────────────────────────────────────────────┐
   │ swampctl: swamp serve                                         │
   │ schedules · workflows · grants · vault · dashboard · MCP      │
   │ */10 collect-game-metrics · daily fleet report · activity     │
   └───────┬──────────────────────────┬───────────────────────────┘
           │ dispatch (wss)           │ Proxmox API · SSH
   worker pool (pool=homelab)    keeb-dev-02: game VMs, gold image, PXE
                              │
              hancock: Mongo datastore · Prometheus · Loki · Grafana
```

- **One fleet, one source of truth.** A single `fleet` behavior holds every Proxmox VM as a named resource (`vmid`, `status`, `ip`), logs in to Proxmox itself, and is what every other behavior reads its host from: `data.latest("fleet", "<vm>").attributes.?ip.orValue(null)`.
- **Building blocks compose.** `create-alpine-vm` takes a VM from nothing to a disk-installed, monitored Alpine host in about 70 seconds. The control plane (`create-swamp-controller`) and every worker (`create-swamp-worker`) are built from it.
- **Game servers are data-driven.** The bot discovers every Minecraft and Docker-game behavior (Palworld, Factorio, Calamity) and maps chat verbs to workflows; adding a server is one behavior file.
- **Observability without registration.** Each metrics tick rewrites Prometheus's file_sd from the fleet, so a new VM shows up in Grafana with no edits.

## Layout

```
swamp/models/        behavior definitions, @keeb/<type>/<name>.yaml
swamp/workflows/     workflows (and extensions/workflows/)
swamp/local-models/  project-only behavior types and the fleet report
swamp/grants/        serve access policy
swamp/grafana/       dashboards and alert rules
bot/                 Discord bot (Deno)
docs/                design notes
```

Generic types (Proxmox, SSH, Docker, Alpine, Minecraft, Terraria, Prometheus, Grafana, nginx, Tailscale, Discord) are published `@keeb/*` extensions on the swamp registry.

## Start here

- [CLAUDE.md](./CLAUDE.md): how to operate it, every workflow, what data it produces, the infrastructure.
- [REFERENCE.md](./REFERENCE.md): layout, adding a game server, the copy-on-write modpack pipeline, PXE, authoring notes.
- [docs/worker-fleet-architecture.md](./docs/worker-fleet-architecture.md): why the control plane looks the way it does.

## License

MIT
