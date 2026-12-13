// @keeb/proxmox-manager/fleet-policy — the decision layer over the fleet.
//
// Pure data joins: every method reads records other behaviors already wrote
// (fleet/<vm>, game-server metrics, keebDev02/status) plus this behavior's own
// ledger, and writes a typed decision. Workflows act on the decisions
// (reap-idle, spawn-sandbox, reap-sandboxes, start-*), the bot shows them.
//
//   observe    every metrics tick: idle/down streaks, player sessions, daily usage
//   idlePlan   which servers/VMs to stop (respects holds)
//   hold       keep a VM up for N hours (`!hold`)
//   admit      refuse to boot a VM that doesn't fit in free node RAM
//   lease      sandbox VM ownership + expiry (`!spawn`, `!extend`, `!release`)
//   leasePlan  expired sandboxes to delete (vmid-checked), reconciles gone ones
//   hygiene    fleet findings (unmanaged, unnamed, long-stopped, orphans)
//   digest     player sessions + server usage over N days
//
// Game metrics keep only 10 versions (~100 min), so long-lived history lives
// here: one `ledger` record plus one `day` record per UTC day.
import { z } from "npm:zod@4";

const GIB = 1024 ** 3;
const MIN = 60_000;
const SANDBOX_PREFIX = "sbx-";
const MAX_LEASE_HOURS = 72;
// The reaper never plans a stop for these, whatever the servers map says.
const NEVER_REAP = [
  "swampctl",
  "tftp-server",
  "gold-image",
  "remote-desktop",
];

// ---------- shapes other behaviors write ----------
type Vm = {
  vmid: number;
  vmName: string;
  status?: string;
  ip?: string | null;
  maxmem?: number;
};
type Metrics = {
  serverRunning?: boolean;
  online?: number | null;
  max?: number | null;
  players?: string[];
  timestamp?: string;
};
type NodeStatus = { memoryTotal: number; memoryFree: number; timestamp: string };
type DataRecord = {
  name: string;
  modelType?: string;
  specName?: string;
  attributes: unknown;
};

type Ctx = {
  definition: { name: string };
  logger: {
    info(m: string, p?: Record<string, unknown>): void;
    warning(m: string, p?: Record<string, unknown>): void;
  };
  writeResource(
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ): Promise<{ name: string }>;
  readResource(name: string): Promise<Record<string, unknown> | null>;
  readModelData(model: string, spec?: string): Promise<DataRecord[]>;
  queryData(predicate: string, select?: string): Promise<unknown[]>;
};

// ---------- own records ----------
const ServerState = z.object({
  behavior: z.string(),
  vmName: z.string(),
  game: z.string(),
  vmStatus: z.string(),
  serverRunning: z.boolean(),
  online: z.number(),
  players: z.array(z.string()),
  idleSince: z.string().nullable(),
  downSince: z.string().nullable(),
  lastActiveAt: z.string().nullable(),
  sampleAt: z.string().nullable(),
});
type ServerState = z.infer<typeof ServerState>;

const VmState = z.object({
  vmName: z.string(),
  vmid: z.number(),
  status: z.string(),
  maxmem: z.number(),
  firstSeenAt: z.string(),
  lastRunningAt: z.string().nullable(),
});
type VmState = z.infer<typeof VmState>;

const MemorySchema = z.object({
  totalGiB: z.number(),
  usedGiB: z.number(),
  committedGiB: z.number().describe("maxmem of running VMs"),
  ratio: z.number().describe("committed / total: oversubscription"),
  at: z.string(),
});
type Memory = z.infer<typeof MemorySchema>;

/** Host RAM vs. maxmem committed to running VMs, from keebDev02/status + fleet. */
async function memoryPicture(
  ctx: Ctx,
  vms: Map<string, Vm>,
): Promise<Memory | null> {
  const st = (await ctx.readModelData("keebDev02", "status"))[0]
    ?.attributes as (NodeStatus & { memoryUsed?: number }) | undefined;
  if (!st?.memoryTotal) return null;
  const committed = [...vms.values()]
    .filter((v) => v.status === "running")
    .reduce((n, v) => n + (v.maxmem ?? 0), 0);
  return {
    totalGiB: gib(st.memoryTotal),
    usedGiB: gib(st.memoryUsed ?? st.memoryTotal - st.memoryFree),
    committedGiB: gib(committed),
    ratio: Math.round((committed / st.memoryTotal) * 100) / 100,
    at: st.timestamp,
  };
}

const LedgerSchema = z.object({
  startedAt: z.string(),
  observedAt: z.string(),
  memory: MemorySchema.nullable().optional(),
  servers: z.record(z.string(), ServerState),
  vms: z.record(z.string(), VmState),
  openSessions: z.record(z.string(), z.string()),
});
type Ledger = z.infer<typeof LedgerSchema>;

const Session = z.object({
  server: z.string(),
  vmName: z.string(),
  player: z.string(),
  start: z.string(),
  end: z.string(),
  minutes: z.number(),
});
type Session = z.infer<typeof Session>;

const Usage = z.object({
  vmName: z.string(),
  upMinutes: z.number(),
  activeMinutes: z.number(),
  peakOnline: z.number(),
});
const DaySchema = z.object({
  date: z.string(),
  servers: z.record(z.string(), Usage),
  sessions: z.array(Session),
});
type Day = z.infer<typeof DaySchema>;

const IdlePlanSchema = z.object({
  minecraft: z.array(z.object({
    server: z.string(),
    vmName: z.string(),
    idleMinutes: z.number(),
  })),
  terraria: z.array(z.object({
    server: z.string(),
    vmName: z.string(),
    workflow: z.string(),
    idleMinutes: z.number(),
  })),
  docker: z.array(z.object({
    server: z.string(),
    vmName: z.string(),
    idleMinutes: z.number(),
  })),
  vms: z.array(z.object({ vmName: z.string(), downMinutes: z.number() })),
  held: z.array(z.string()),
  count: z.number(),
  message: z.string(),
  timestamp: z.string(),
});

const HoldSchema = z.object({
  vmName: z.string(),
  until: z.string(),
  by: z.string(),
  timestamp: z.string(),
});

const AdmissionSchema = z.object({
  vmName: z.string(),
  admitted: z.boolean(),
  forced: z.boolean(),
  needGiB: z.number().describe("Expected working set (not maxmem)"),
  basis: z.string().describe("Where needGiB came from"),
  maxmemGiB: z.number(),
  committedRatio: z.number().describe("Running maxmem incl. this VM / host RAM"),
  freeGiB: z.number(),
  reserveGiB: z.number(),
  candidates: z.array(z.object({
    vmName: z.string(),
    memGiB: z.number(),
    reason: z.string(),
  })),
  message: z.string(),
  timestamp: z.string(),
});

const LeaseSchema = z.object({
  vmName: z.string(),
  vmid: z.number(),
  owner: z.string(),
  purpose: z.string(),
  createdAt: z.string(),
  expiresAt: z.string(),
  state: z.enum(["active", "gone"]),
  timestamp: z.string(),
});
type Lease = z.infer<typeof LeaseSchema>;

const LeasePlanSchema = z.object({
  expired: z.array(z.object({
    vmName: z.string(),
    vmid: z.number(),
    owner: z.string(),
    expiresAt: z.string(),
  })),
  active: z.array(z.object({
    vmName: z.string(),
    owner: z.string(),
    expiresAt: z.string(),
  })),
  skipped: z.array(z.string()),
  count: z.number(),
  message: z.string(),
  timestamp: z.string(),
});

const Finding = z.object({
  severity: z.enum(["warn", "info"]),
  kind: z.string(),
  vmName: z.string(),
  detail: z.string(),
});
const HygieneSchema = z.object({
  findings: z.array(Finding),
  memory: MemorySchema.nullable(),
  trackingSince: z.string().nullable(),
  vmCount: z.number(),
  stoppedGiB: z.number(),
  timestamp: z.string(),
});

const DigestSchema = z.object({
  from: z.string(),
  to: z.string(),
  servers: z.array(z.object({
    server: z.string(),
    vmName: z.string(),
    upHours: z.number(),
    activeHours: z.number(),
    peakOnline: z.number(),
    players: z.number(),
  })),
  players: z.array(z.object({
    player: z.string(),
    hours: z.number(),
    sessions: z.number(),
    servers: z.array(z.string()),
  })),
  totalSessions: z.number(),
  trackedDays: z.number(),
  timestamp: z.string(),
});

// ---------- helpers ----------
const ServersArg = z.record(z.string(), z.string()).describe(
  "game-server behavior -> fleet VM (same map as collect-game-metrics inputs.servers)",
);

const iso = (d: Date) => d.toISOString();
const minutesSince = (from: string, now: Date) =>
  Math.max(0, Math.round((now.getTime() - Date.parse(from)) / MIN));
const gib = (bytes?: number) => Math.round(((bytes ?? 0) / GIB) * 10) / 10;
const day = (d: Date) => iso(d).slice(0, 10);

function gameOf(modelType?: string): string {
  if (modelType?.includes("minecraft")) return "minecraft";
  if (modelType?.includes("terraria")) return "terraria";
  if (modelType?.includes("docker-game")) return "docker";
  return "unknown";
}

async function fleet(ctx: Ctx): Promise<Map<string, Vm>> {
  const recs = await ctx.readModelData("fleet", "vm");
  const out = new Map<string, Vm>();
  for (const r of recs) {
    const v = r.attributes as Vm;
    if (v?.vmName && typeof v.vmid === "number") out.set(v.vmName, v);
  }
  return out;
}

async function latestMetrics(
  ctx: Ctx,
  behavior: string,
): Promise<{ m: Metrics; game: string } | null> {
  const recs = await ctx.readModelData(behavior, "metrics");
  let best: { m: Metrics; game: string } | null = null;
  for (const r of recs) {
    const m = r.attributes as Metrics;
    if (!m?.timestamp) continue;
    if (!best || Date.parse(m.timestamp) > Date.parse(best.m.timestamp!)) {
      best = { m, game: gameOf(r.modelType) };
    }
  }
  return best;
}

const GAME_TYPES = [
  "@keeb/minecraft/server",
  "@keeb/terraria/server",
  "@keeb/docker-game/server",
];

/**
 * behavior -> fleet VM for every game server, from the metrics records
 * collect-game-metrics writes (record name = serverName = fleet VM).
 * `freshMinutes` keeps only servers collected recently (running VMs);
 * omit it for every game server that ever reported.
 */
async function gameServers(
  ctx: Ctx,
  vms: Map<string, Vm>,
  freshMinutes?: number,
): Promise<Record<string, string>> {
  const rows = (await ctx.queryData(
    `specName == "metrics" && (${GAME_TYPES.map((t) => `modelType == "${t}"`).join(" || ")})`,
    '{"behavior": modelName, "vm": name, "ts": attributes.timestamp}',
  )) as { behavior?: string; vm?: string; ts?: string }[];
  const now = Date.now();
  const out: Record<string, string> = {};
  for (const r of rows) {
    if (!r?.behavior || !r.vm || !vms.has(r.vm)) continue;
    if (freshMinutes !== undefined && (!r.ts || now - Date.parse(r.ts) > freshMinutes * MIN)) continue;
    out[r.behavior] = r.vm;
  }
  return out;
}

/**
 * Highest memory use Prometheus saw for a VM over `window`: pve-exporter's
 * pve_memory_usage_bytes{id="qemu/<vmid>"} (job pve), else the guest's
 * MemTotal - MemAvailable (node-exporter, instance=<vm>). null when there is
 * no hub record, no series, or Prometheus doesn't answer.
 */
async function observedPeak(
  ctx: Ctx,
  vmName: string,
  vmid: number,
  window: string,
): Promise<number | null> {
  const hub = (await ctx.readModelData("hancockMonitoring", "hub"))[0]
    ?.attributes as { prometheusUrl?: string } | undefined;
  if (!hub?.prometheusUrl || !/^[A-Za-z0-9_.-]+$/.test(vmName) || !/^\d+[smhdw]$/.test(window)) {
    return null;
  }
  // the hypervisor's view first (pve-exporter, every VM, what the host pays),
  // then the guest's own working set (node-exporter) where only that exists
  // `> 0` drops the zeros pve-exporter reports while a VM is stopped, so a VM
  // with no real pve history yet falls through to its node-exporter history
  const q = `max(max_over_time((pve_memory_usage_bytes{id="qemu/${vmid}"} > 0)[${window}:5m]))` +
    ` or max(max_over_time((node_memory_MemTotal_bytes{instance=~"${vmName}(:9100)?"} - node_memory_MemAvailable_bytes{instance=~"${vmName}(:9100)?"})[${window}:5m]))`;
  try {
    const res = await fetch(
      `${hub.prometheusUrl}/api/v1/query?query=${encodeURIComponent(q)}`,
      { signal: AbortSignal.timeout(5000) },
    );
    if (!res.ok) return null;
    const body = await res.json() as {
      data?: { result?: { value?: [number, string] }[] };
    };
    const v = Number(body.data?.result?.[0]?.value?.[1]);
    return Number.isFinite(v) && v > 0 ? v : null;
  } catch (err) {
    ctx.logger.warning("prometheus peak query failed: {err}", { err: String(err) });
    return null;
  }
}

async function ledger(ctx: Ctx): Promise<Ledger | null> {
  return (await ctx.readResource("ledger")) as Ledger | null;
}

async function own<T>(ctx: Ctx, spec: string): Promise<T[]> {
  return (await ctx.readModelData(ctx.definition.name, spec)).map((r) =>
    r.attributes as T
  );
}

function activeHolds(
  holds: z.infer<typeof HoldSchema>[],
  now: Date,
): Set<string> {
  return new Set(
    holds.filter((h) => Date.parse(h.until) > now.getTime()).map((h) =>
      h.vmName
    ),
  );
}

// ---------- methods ----------
export const model = {
  type: "@keeb/proxmox-manager/fleet-policy",
  version: "2026.12.12.1",
  globalArguments: z.object({}),
  resources: {
    ledger: {
      description: "Rolling fleet state: idle/down streaks, open player sessions, last-running per VM",
      schema: LedgerSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    day: {
      description: "One UTC day of player sessions + per-server up/active minutes",
      schema: DaySchema,
      lifetime: "infinite",
      garbageCollection: 3,
    },
    plan: {
      description: "Idle-stop decision for one reaper tick",
      schema: IdlePlanSchema,
      lifetime: "infinite",
      garbageCollection: 50,
    },
    hold: {
      description: "Keep a VM up (exempt from the idle reaper) until a time",
      schema: HoldSchema,
      lifetime: "infinite",
      garbageCollection: 5,
    },
    admission: {
      description: "RAM admission decision for booting a VM",
      schema: AdmissionSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    lease: {
      description: "Sandbox VM ownership and expiry",
      schema: LeaseSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    leasePlan: {
      description: "Expired sandboxes to delete (vmid-verified)",
      schema: LeasePlanSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    hygiene: {
      description: "Fleet hygiene findings",
      schema: HygieneSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    digest: {
      description: "Player sessions and server usage over a window",
      schema: DigestSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    observe: {
      description:
        "Fold the latest fleet + game metrics into the ledger: idle/down streaks, player sessions, daily usage",
      arguments: z.object({
        servers: ServersArg.optional().describe(
          "Override; default = derived from metrics records collected within staleMinutes (collect-game-metrics' servers input is the one registry)",
        ),
        staleMinutes: z.number().default(20).describe(
          "A metrics sample older than this is ignored (state carried over, never reaped on stale data)",
        ),
      }),
      execute: async (
        args: { servers?: Record<string, string>; staleMinutes: number },
        ctx: Ctx,
      ) => {
        const now = new Date();
        const nowIso = iso(now);
        const vms = await fleet(ctx);
        const servers = args.servers ?? await gameServers(ctx, vms, args.staleMinutes);
        const prev = await ledger(ctx);
        const led: Ledger = prev ?? {
          startedAt: nowIso,
          observedAt: nowIso,
          servers: {},
          vms: {},
          openSessions: {},
        };
        // usage accrues for the time since the last observation (capped so a
        // missed tick doesn't count as hours of uptime)
        const elapsed = prev
          ? Math.min(15, minutesSince(prev.observedAt, now))
          : 0;

        const dayName = `day-${day(now)}`;
        const today: Day = ((await ctx.readResource(dayName)) as Day | null) ??
          { date: day(now), servers: {}, sessions: [] };
        const close = (key: string, server: string, vmName: string) => {
          const start = led.openSessions[key];
          if (!start) return;
          delete led.openSessions[key];
          today.sessions.push({
            server,
            vmName,
            player: key.slice(server.length + 1),
            start,
            end: nowIso,
            minutes: minutesSince(start, now),
          });
        };
        const closeAll = (server: string, vmName: string) => {
          for (const key of Object.keys(led.openSessions)) {
            if (key.startsWith(`${server}|`)) close(key, server, vmName);
          }
        };

        // VMs: last time seen running
        for (const [name, v] of vms) {
          const p = led.vms[name];
          led.vms[name] = {
            vmName: name,
            vmid: v.vmid,
            status: v.status ?? "unknown",
            maxmem: v.maxmem ?? 0,
            firstSeenAt: p?.firstSeenAt ?? nowIso,
            lastRunningAt: v.status === "running"
              ? nowIso
              : p?.lastRunningAt ?? null,
          };
        }
        for (const name of Object.keys(led.vms)) {
          if (!vms.has(name)) delete led.vms[name];
        }

        for (const [behavior, vmName] of Object.entries(servers)) {
          const p = led.servers[behavior];
          const vmStatus = vms.get(vmName)?.status ?? "missing";
          const latest = await latestMetrics(ctx, behavior);
          const base: ServerState = p ?? {
            behavior,
            vmName,
            game: latest?.game ?? "unknown",
            vmStatus,
            serverRunning: false,
            online: 0,
            players: [],
            idleSince: null,
            downSince: null,
            lastActiveAt: null,
            sampleAt: null,
          };
          const s: ServerState = {
            ...base,
            vmName,
            vmStatus,
            game: latest?.game ?? base.game,
          };

          if (vmStatus !== "running") {
            Object.assign(s, {
              serverRunning: false,
              online: 0,
              players: [],
              idleSince: null,
              downSince: null,
            });
            closeAll(behavior, vmName);
          } else if (
            !latest || minutesSince(latest.m.timestamp!, now) > args.staleMinutes
          ) {
            ctx.logger.info("{b}: no fresh metrics; state carried over", {
              b: behavior,
            });
          } else {
            const m = latest.m;
            const at = m.timestamp!;
            const players = m.players ?? [];
            // null = the server couldn't be asked: never treat as idle
            const unknown = m.online === null && m.serverRunning === true;
            const online = m.online ?? players.length;
            s.sampleAt = at;
            s.serverRunning = m.serverRunning === true;
            s.online = online;
            s.players = players;
            if (!s.serverRunning) {
              s.downSince = base.downSince ?? at;
              s.idleSince = null;
              closeAll(behavior, vmName);
            } else if (unknown) {
              s.downSince = null;
              s.idleSince = null;
            } else if (online > 0) {
              s.downSince = null;
              s.idleSince = null;
              s.lastActiveAt = at;
              const here = new Set(players);
              for (const key of Object.keys(led.openSessions)) {
                if (
                  key.startsWith(`${behavior}|`) &&
                  !here.has(key.slice(behavior.length + 1))
                ) close(key, behavior, vmName);
              }
              for (const pl of players) {
                led.openSessions[`${behavior}|${pl}`] ??= at;
              }
            } else {
              s.downSince = null;
              s.idleSince = base.idleSince ?? at;
              closeAll(behavior, vmName);
            }
          }

          const u = today.servers[behavior] ??
            { vmName, upMinutes: 0, activeMinutes: 0, peakOnline: 0 };
          if (s.serverRunning) u.upMinutes += elapsed;
          if (s.serverRunning && s.online > 0) u.activeMinutes += elapsed;
          u.peakOnline = Math.max(u.peakOnline, s.online);
          today.servers[behavior] = u;
          led.servers[behavior] = s;
        }
        for (const b of Object.keys(led.servers)) {
          if (!(b in servers)) {
            const s = led.servers[b];
            closeAll(b, s.vmName);
            delete led.servers[b];
          }
        }
        led.observedAt = nowIso;
        led.memory = await memoryPicture(ctx, vms);

        ctx.logger.info(
          "observed {n} servers, {s} open sessions, {c} sessions today",
          {
            n: Object.keys(led.servers).length,
            s: Object.keys(led.openSessions).length,
            c: today.sessions.length,
          },
        );
        return {
          dataHandles: [
            await ctx.writeResource("ledger", "ledger", led),
            await ctx.writeResource("day", dayName, today),
          ],
        };
      },
    },

    idlePlan: {
      description:
        "Decide what the reaper stops: servers idle (0 players) or VMs whose game server is down, past a threshold; held VMs exempt",
      arguments: z.object({
        idleMinutes: z.number().default(30),
        downMinutes: z.number().default(30),
        protect: z.array(z.string()).default(NEVER_REAP).describe(
          "VMs the reaper must never stop (infra); swamp-workers VMs are always protected too",
        ),
      }),
      execute: async (
        args: { idleMinutes: number; downMinutes: number; protect: string[] },
        ctx: Ctx,
      ) => {
        const now = new Date();
        const led = await ledger(ctx);
        const held = activeHolds(
          await own<z.infer<typeof HoldSchema>>(ctx, "hold"),
          now,
        );
        const plan = {
          minecraft: [] as z.infer<typeof IdlePlanSchema>["minecraft"],
          terraria: [] as z.infer<typeof IdlePlanSchema>["terraria"],
          docker: [] as z.infer<typeof IdlePlanSchema>["docker"],
          vms: [] as z.infer<typeof IdlePlanSchema>["vms"],
          held: [] as string[],
        };
        const lines: string[] = [];
        // a VM hosting several servers is stopped only if all of them qualify
        const byVm = new Map<string, ServerState[]>();
        for (const s of Object.values(led?.servers ?? {})) {
          if (s.vmStatus !== "running") continue;
          byVm.set(s.vmName, [...(byVm.get(s.vmName) ?? []), s]);
        }
        const workers = (await ctx.readModelData("swamp-workers", "worker"))
          .map((r) => (r.attributes as { vmName?: string }).vmName ?? r.name);
        const protectedVms = new Set([...args.protect, ...NEVER_REAP, ...workers]);
        for (const [vmName, ss] of byVm) {
          if (protectedVms.has(vmName)) {
            ctx.logger.warning("{vm} is protected infra; never reaped", { vm: vmName });
            continue;
          }
          if (held.has(vmName)) {
            plan.held.push(vmName);
            continue;
          }
          const idle = ss.map((s) =>
            s.idleSince ? minutesSince(s.idleSince, now) : -1
          );
          const down = ss.map((s) =>
            s.downSince ? minutesSince(s.downSince, now) : -1
          );
          if (down.every((d) => d >= args.downMinutes)) {
            const d = Math.min(...down);
            plan.vms.push({ vmName, downMinutes: d });
            lines.push(
              `**${vmName}** VM was up with no game server running for ${d}m, so I powered it off`,
            );
            continue;
          }
          if (ss.length !== 1) continue;
          const [s] = ss;
          const i = idle[0];
          if (i < args.idleMinutes) continue;
          if (s.game === "minecraft") {
            plan.minecraft.push({ server: s.behavior, vmName, idleMinutes: i });
          } else if (s.game === "terraria") {
            plan.terraria.push({
              server: s.behavior,
              vmName,
              workflow: `stop-${vmName}`,
              idleMinutes: i,
            });
          } else if (s.game === "docker") {
            plan.docker.push({ server: s.behavior, vmName, idleMinutes: i });
          } else continue;
          lines.push(`**${vmName}** had no players for ${i}m, so I stopped it`);
        }
        const count = plan.minecraft.length + plan.terraria.length +
          plan.docker.length + plan.vms.length;
        const message = count
          ? `💤 Idle reaper: ${lines.join("; ")}. \`!start <vm>\` brings it back, \`!hold <vm> [hours]\` keeps it up.`
          : "";
        ctx.logger.info("idle plan: {count} to stop, held: {held}", {
          count,
          held: plan.held.join(",") || "none",
        });
        return {
          dataHandles: [
            await ctx.writeResource("plan", "idle", {
              ...plan,
              count,
              message,
              timestamp: iso(now),
            }),
          ],
        };
      },
    },

    hold: {
      description:
        "Exempt a VM from the idle reaper for N hours (0 clears the hold)",
      arguments: z.object({
        vmName: z.string(),
        hours: z.number().min(0).max(MAX_LEASE_HOURS).default(4),
        by: z.string().default("cli"),
      }),
      execute: async (
        args: { vmName: string; hours: number; by: string },
        ctx: Ctx,
      ) => {
        const vms = await fleet(ctx);
        if (!vms.has(args.vmName)) {
          throw new Error(`no fleet VM named ${args.vmName}`);
        }
        const now = new Date();
        const until = new Date(now.getTime() + args.hours * 60 * MIN);
        return {
          dataHandles: [
            await ctx.writeResource("hold", `hold-${args.vmName}`, {
              vmName: args.vmName,
              until: iso(until),
              by: args.by,
              timestamp: iso(now),
            }),
          ],
        };
      },
    },

    admit: {
      description:
        "Overcommit-aware RAM admission: fail unless RAM in use + the VM's expected working set (observed 30-day peak from Prometheus, else 60% of maxmem) leaves at least reserveGiB free; names idle VMs that could be stopped. Run keebDev02.status first.",
      arguments: z.object({
        vmName: z.string(),
        memoryMiB: z.number().optional().describe(
          "Memory of a VM that doesn't exist yet (create); default = fleet maxmem",
        ),
        reserveGiB: z.number().default(2).describe(
          "Floor of host RAM that must stay free after the VM's working set lands (the OOM guard)",
        ),
        force: z.boolean().default(false),
        maxStatusAgeMinutes: z.number().default(10),
        fallbackFraction: z.number().min(0.1).max(1).default(0.6).describe(
          "Working-set estimate as a fraction of maxmem when no observed peak exists",
        ),
        peakWindow: z.string().default("30d").describe("Prometheus range for the observed peak"),
      }),
      execute: async (
        args: {
          vmName: string;
          memoryMiB?: number;
          reserveGiB: number;
          force: boolean;
          maxStatusAgeMinutes: number;
          fallbackFraction: number;
          peakWindow: string;
        },
        ctx: Ctx,
      ) => {
        const now = new Date();
        const vms = await fleet(ctx);
        const vm = vms.get(args.vmName);
        const status = (await ctx.readModelData("keebDev02", "status"))[0]
          ?.attributes as NodeStatus | undefined;
        const maxmem = args.memoryMiB !== undefined
          ? args.memoryMiB * 1024 * 1024
          : vm?.maxmem ?? 0;
        const committed = [...vms.values()]
          .filter((v) => v.status === "running" && v.vmName !== args.vmName)
          .reduce((n, v) => n + (v.maxmem ?? 0), 0) + maxmem;
        const ratio = status?.memoryTotal
          ? Math.round((committed / status.memoryTotal) * 100) / 100
          : 0;
        const write = async (
          d: {
            admitted: boolean;
            needGiB: number;
            basis: string;
            freeGiB: number;
            candidates: z.infer<typeof AdmissionSchema>["candidates"];
            message: string;
          },
        ) =>
          await ctx.writeResource("admission", `admission-${args.vmName}`, {
            vmName: args.vmName,
            forced: args.force,
            reserveGiB: args.reserveGiB,
            maxmemGiB: gib(maxmem),
            committedRatio: ratio,
            timestamp: iso(now),
            ...d,
          });

        if (vm?.status === "running") {
          return {
            dataHandles: [
              await write({
                admitted: true,
                needGiB: 0,
                basis: "already running",
                freeGiB: gib(status?.memoryFree),
                candidates: [],
                message: `${args.vmName} is already running`,
              }),
            ],
          };
        }
        if (!status) {
          throw new Error("no keebDev02 status record — run keebDev02.status first");
        }
        if (minutesSince(status.timestamp, now) > args.maxStatusAgeMinutes) {
          throw new Error(
            `keebDev02 status is ${minutesSince(status.timestamp, now)}m old — run keebDev02.status first`,
          );
        }

        // expected working set: what this VM has actually used, else a fraction of maxmem
        const peak = vm && args.memoryMiB === undefined
          ? await observedPeak(ctx, args.vmName, vm.vmid, args.peakWindow)
          : null;
        const need = peak !== null
          ? Math.min(peak, maxmem || peak)
          : maxmem * args.fallbackFraction;
        const basis = peak !== null
          ? `observed ${args.peakWindow} peak`
          : `${Math.round(args.fallbackFraction * 100)}% of ${gib(maxmem)} GiB maxmem`;
        const free = status.memoryFree - args.reserveGiB * GIB;
        const admitted = need <= free;

        // what could make room: idle/down game VMs first, longest idle first
        const led = await ledger(ctx);
        const candidates = Object.values(led?.servers ?? {})
          .filter((s) => s.vmStatus === "running" && (s.idleSince || s.downSince))
          .map((s) => {
            const since = (s.idleSince ?? s.downSince)!;
            return {
              vmName: s.vmName,
              memGiB: gib(vms.get(s.vmName)?.maxmem),
              reason: `${s.idleSince ? "idle" : "server down"} ${minutesSince(since, now)}m`,
              since: Date.parse(since),
            };
          })
          .sort((a, b) => a.since - b.since)
          .map(({ since: _s, ...c }) => c);

        const freeGiB = gib(Math.max(0, free));
        const hint = candidates.length
          ? ` Could stop: ${candidates.map((c) => `${c.vmName} (${c.memGiB} GiB, ${c.reason})`).join(", ")}.`
          : "";
        // one decimal, or two when one decimal would print the same number
        // on both sides (12.0 vs 12.0 reads as a contradiction)
        const dp = (need / GIB).toFixed(1) === (Math.max(0, free) / GIB).toFixed(1) ? 2 : 1;
        const needS = (need / GIB).toFixed(dp);
        const freeS = (Math.max(0, free) / GIB).toFixed(dp);
        const over = `committed ${gib(committed)}/${gib(status.memoryTotal)} GiB = ${ratio}x`;
        const message = admitted
          ? `${args.vmName} fits: expects ${needS} GiB (${basis}), ${freeS} GiB free after ${args.reserveGiB} GiB floor; ${over}`
          : `${args.vmName} expects ${needS} GiB (${basis}) but only ${freeS} GiB is free (after ${args.reserveGiB} GiB floor); ${over}.${hint}`;
        const handle = await write({
          admitted,
          needGiB: Math.round((need / GIB) * 100) / 100,
          basis,
          freeGiB,
          candidates,
          message,
        });
        if (!admitted && !args.force) {
          throw new Error(`${message} Retry with force to boot anyway.`);
        }
        if (!admitted) ctx.logger.warning("forced: {m}", { m: message });
        return { dataHandles: [handle] };
      },
    },
    lease: {
      description:
        `Record or extend a sandbox lease (VM name must start with ${SANDBOX_PREFIX}; binds the current vmid)`,
      arguments: z.object({
        vmName: z.string().startsWith(SANDBOX_PREFIX),
        hours: z.number().min(0).max(MAX_LEASE_HOURS).default(4),
        mode: z.enum(["set", "extend"]).default("set").describe(
          "set = expire `hours` from now (0 = expire now); extend = add `hours` to the current expiry",
        ),
        owner: z.string().default("cli"),
        purpose: z.string().default(""),
      }),
      execute: async (
        args: {
          vmName: string;
          hours: number;
          mode: "set" | "extend";
          owner: string;
          purpose: string;
        },
        ctx: Ctx,
      ) => {
        const now = new Date();
        const vm = (await fleet(ctx)).get(args.vmName);
        if (!vm) throw new Error(`no fleet VM named ${args.vmName}`);
        const prior = (await own<Lease>(ctx, "lease")).find((l) =>
          l.vmName === args.vmName && l.vmid === vm.vmid && l.state === "active"
        );
        if (args.mode === "extend" && !prior) {
          throw new Error(`${args.vmName} has no active lease to extend`);
        }
        const from = args.mode === "extend"
          ? Math.max(now.getTime(), Date.parse(prior!.expiresAt))
          : now.getTime();
        const cap = now.getTime() + MAX_LEASE_HOURS * 60 * MIN;
        const expiresAt = new Date(Math.min(from + args.hours * 60 * MIN, cap));
        const lease: Lease = {
          vmName: args.vmName,
          vmid: vm.vmid,
          owner: prior?.owner ?? args.owner,
          purpose: prior?.purpose || args.purpose,
          createdAt: prior?.createdAt ?? iso(now),
          expiresAt: iso(expiresAt),
          state: "active",
          timestamp: iso(now),
        };
        return {
          dataHandles: [
            await ctx.writeResource("lease", `lease-${args.vmName}`, lease),
          ],
        };
      },
    },

    leasePlan: {
      description:
        "List expired sandbox leases whose VM still has the leased vmid (safe to delete); mark leases of vanished VMs gone",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        const now = new Date();
        const vms = await fleet(ctx);
        const leases = (await own<Lease>(ctx, "lease")).filter((l) =>
          l.state === "active"
        );
        const handles: { name: string }[] = [];
        const expired: z.infer<typeof LeasePlanSchema>["expired"] = [];
        const active: z.infer<typeof LeasePlanSchema>["active"] = [];
        const skipped: string[] = [];
        for (const l of leases) {
          const vm = vms.get(l.vmName);
          if (!vm) {
            handles.push(
              await ctx.writeResource("lease", `lease-${l.vmName}`, {
                ...l,
                state: "gone",
                timestamp: iso(now),
              }),
            );
            continue;
          }
          if (vm.vmid !== l.vmid || !l.vmName.startsWith(SANDBOX_PREFIX)) {
            skipped.push(
              `${l.vmName}: leased vmid ${l.vmid}, fleet says ${vm.vmid}, so I won't touch it`,
            );
            continue;
          }
          if (Date.parse(l.expiresAt) <= now.getTime()) {
            expired.push({
              vmName: l.vmName,
              vmid: l.vmid,
              owner: l.owner,
              expiresAt: l.expiresAt,
            });
          } else {
            active.push({
              vmName: l.vmName,
              owner: l.owner,
              expiresAt: l.expiresAt,
            });
          }
        }
        const message = expired.length
          ? `🧹 Sandbox lease expired, deleting: ${expired.map((e) => `**${e.vmName}** (vmid ${e.vmid}, ${e.owner})`).join(", ")}`
          : "";
        for (const s of skipped) ctx.logger.warning("{s}", { s });
        handles.push(
          await ctx.writeResource("leasePlan", "sandboxes", {
            expired,
            active,
            skipped,
            count: expired.length,
            message,
            timestamp: iso(now),
          }),
        );
        return { dataHandles: handles };
      },
    },

    hygiene: {
      description:
        "Fleet findings: unnamed VMs, VMs nothing manages, long-stopped VMs, sandbox VMs without a lease",
      arguments: z.object({
        infra: z.array(z.string()).default([
          "swampctl",
                  "tftp-server",
          "gold-image",
          "remote-desktop",
        ]).describe("VMs managed outside game/worker/sandbox definitions"),
        staleDays: z.number().default(30),
      }),
      execute: async (
        args: { infra: string[]; staleDays: number },
        ctx: Ctx,
      ) => {
        const now = new Date();
        const vms = await fleet(ctx);
        const led = await ledger(ctx);
        // game servers = every behavior that has ever reported metrics
        const servers = await gameServers(ctx, vms);
        const leases = new Set(
          (await own<Lease>(ctx, "lease")).filter((l) => l.state === "active")
            .map((l) => l.vmName),
        );
        const workers = new Set(
          (await ctx.readModelData("swamp-workers", "worker")).map((r) =>
            (r.attributes as { vmName?: string }).vmName ?? r.name
          ),
        );
        const games = new Set(Object.values(servers));
        const infra = new Set(args.infra);
        const findings: z.infer<typeof Finding>[] = [];
        let stoppedBytes = 0;

        for (const [name, v] of [...vms].sort(([a], [b]) => a.localeCompare(b))) {
          const running = v.status === "running";
          if (!running) stoppedBytes += v.maxmem ?? 0;
          if (/^VM \d+$/.test(name)) {
            findings.push({
              severity: "warn",
              kind: "unnamed",
              vmName: name,
              detail: `vmid ${v.vmid} has no name in Proxmox (${gib(v.maxmem)} GiB, ${v.status})`,
            });
          }
          const managed = games.has(name) || workers.has(name) ||
            leases.has(name) || infra.has(name);
          if (name.startsWith(SANDBOX_PREFIX) && !leases.has(name)) {
            findings.push({
              severity: "warn",
              kind: "orphan-sandbox",
              vmName: name,
              detail: "sandbox VM with no active lease (spawn failed half-way?), so the reaper won't delete it",
            });
          } else if (!managed) {
            findings.push({
              severity: "info",
              kind: "unmanaged",
              vmName: name,
              detail: `no game behavior, worker, lease or infra role (${gib(v.maxmem)} GiB, ${v.status})`,
            });
          }
          if (!running) {
            const last = led?.vms[name]?.lastRunningAt;
            const days = last
              ? Math.floor(minutesSince(last, now) / 1440)
              : led
              ? Math.floor(minutesSince(led.startedAt, now) / 1440)
              : 0;
            if (days >= args.staleDays) {
              findings.push({
                severity: "info",
                kind: "long-stopped",
                vmName: name,
                detail: last
                  ? `stopped for ${days} days (last running ${last.slice(0, 10)})`
                  : `not seen running in ${days} days of tracking`,
              });
            }
          }
        }
        for (const s of Object.values(led?.servers ?? {})) {
          if (!vms.has(s.vmName)) {
            findings.push({
              severity: "warn",
              kind: "missing-vm",
              vmName: s.vmName,
              detail: `${s.behavior} points at a VM that isn't in the fleet`,
            });
          }
        }
        return {
          dataHandles: [
            await ctx.writeResource("hygiene", "hygiene", {
              findings,
              memory: await memoryPicture(ctx, vms),
              trackingSince: led?.startedAt ?? null,
              vmCount: vms.size,
              stoppedGiB: gib(stoppedBytes),
              timestamp: iso(now),
            }),
          ],
        };
      },
    },

    digest: {
      description:
        "Summarise the last N days of player sessions and server up/active time from the ledger's day records",
      arguments: z.object({ days: z.number().min(1).max(31).default(7) }),
      execute: async (args: { days: number }, ctx: Ctx) => {
        const now = new Date();
        const led = await ledger(ctx);
        const daysRead: Day[] = [];
        for (let i = 0; i < args.days; i++) {
          const d = day(new Date(now.getTime() - i * 1440 * MIN));
          const rec = (await ctx.readResource(`day-${d}`)) as Day | null;
          if (rec) daysRead.push(rec);
        }
        // sessions still open count up to now
        const sessions: Session[] = daysRead.flatMap((d) => d.sessions);
        for (const [key, start] of Object.entries(led?.openSessions ?? {})) {
          const [server, ...rest] = key.split("|");
          sessions.push({
            server,
            vmName: led?.servers[server]?.vmName ?? server,
            player: rest.join("|"),
            start,
            end: iso(now),
            minutes: minutesSince(start, now),
          });
        }
        const servers = new Map<
          string,
          { vmName: string; up: number; active: number; peak: number; players: Set<string> }
        >();
        for (const d of daysRead) {
          for (const [b, u] of Object.entries(d.servers)) {
            const s = servers.get(b) ??
              { vmName: u.vmName, up: 0, active: 0, peak: 0, players: new Set<string>() };
            s.up += u.upMinutes;
            s.active += u.activeMinutes;
            s.peak = Math.max(s.peak, u.peakOnline);
            servers.set(b, s);
          }
        }
        const players = new Map<
          string,
          { minutes: number; sessions: number; servers: Set<string> }
        >();
        for (const s of sessions) {
          const p = players.get(s.player) ??
            { minutes: 0, sessions: 0, servers: new Set<string>() };
          p.minutes += s.minutes;
          p.sessions += 1;
          p.servers.add(s.vmName);
          players.set(s.player, p);
          servers.get(s.server)?.players.add(s.player);
        }
        const h = (m: number) => Math.round((m / 60) * 10) / 10;
        return {
          dataHandles: [
            await ctx.writeResource("digest", `digest-${args.days}d`, {
              from: iso(new Date(now.getTime() - args.days * 1440 * MIN)),
              to: iso(now),
              servers: [...servers].map(([server, s]) => ({
                server,
                vmName: s.vmName,
                upHours: h(s.up),
                activeHours: h(s.active),
                peakOnline: s.peak,
                players: s.players.size,
              })).sort((a, b) => b.activeHours - a.activeHours || b.upHours - a.upHours),
              players: [...players].map(([player, p]) => ({
                player,
                hours: h(p.minutes),
                sessions: p.sessions,
                servers: [...p.servers].sort(),
              })).sort((a, b) => b.hours - a.hours),
              totalSessions: sessions.length,
              trackedDays: daysRead.length,
              timestamp: iso(now),
            }),
          ],
        };
      },
    },
  },
};
