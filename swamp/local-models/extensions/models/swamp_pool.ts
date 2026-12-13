// @keeb/swamp/pool — the elastic worker pool's reconcile loop (D5 in
// docs/worker-fleet-architecture.md).
//
// Supply: pool members are the VMs `swamp-workers` has enrolled (any state),
// still present in `fleet`. Live state comes from `workers.connected()` (CEL —
// control-plane worker records are invisible to data.* and readModelData, so
// the workflow passes them in). Demand: saturation of the connected pool
// (every slot busy) plus an explicit `want` floor a burst workflow can ask for.
// Actuators: fleet.start (the worker re-dials on boot), swamp-workers.drain +
// fleet.stop (park: disk + enrollment identity kept). One method takes every
// lock it needs once (rule 6) instead of a forEach of start/stop steps.
//
// Guard rails: never below `min` running members; never above `max`; never
// start a member fleetPolicy.admit refuses (the same free-RAM rule game starts
// obey, so burst workers can't starve a game server on a 32G node); never park a
// member with dispatches in flight or that worked within `idleMinutes`
// (lastSeenAt only moves on jobs, so a freshly started member is protected by
// the startedAt this method records).
import { z } from "npm:zod@4";
import type { DataHandle, MethodContext, MethodResult } from "./lib/context.ts";

const GlobalArgs = z.object({
  pool: z.string().default("homelab").describe("Value of the pool= label"),
  fleetModel: z.string().default("fleet"),
  workersModel: z.string().default("swamp-workers"),
  nodeModel: z.string().default("keebDev02"),
  admissionModel: z.string().default("fleetPolicy"),
});
type G = z.infer<typeof GlobalArgs>;

interface DataRecord {
  name: string;
  version: number;
  attributes: Record<string, unknown>;
}
interface RunResult {
  ok: boolean;
  error?: { message: string };
}
type Ctx = MethodContext<G> & {
  readModelData(model: string, spec?: string): Promise<DataRecord[]>;
  runModel(req: {
    definition: string;
    method: string;
    arguments?: Record<string, unknown>;
  }): Promise<RunResult>;
};

const MemberSchema = z.object({
  vmName: z.string(),
  vmid: z.number().nullable(),
  vmStatus: z.string(),
  connected: z.boolean(),
  worker: z.string().nullable(),
  busySlots: z.number(),
  capacity: z.number(),
  lastActivity: z.string().nullable(),
  idleMinutes: z.number().nullable(),
  maxmemMb: z.number(),
});
type Member = z.infer<typeof MemberSchema>;

const ActionSchema = z.object({
  vmName: z.string(),
  action: z.enum(["start", "park", "hold"]),
  reason: z.string(),
  ok: z.boolean(),
  detail: z.string(),
});
type Action = z.infer<typeof ActionSchema>;

const PoolStateSchema = z.object({
  pool: z.string(),
  min: z.number(),
  max: z.number(),
  want: z.number(),
  dryRun: z.boolean(),
  members: z.array(MemberSchema),
  running: z.number(),
  connected: z.number(),
  busySlots: z.number(),
  totalSlots: z.number(),
  saturated: z.boolean(),
  nodeFreeMb: z.number().nullable(),
  actions: z.array(ActionSchema),
  // vmName -> ISO time this loop last started it (idle grace)
  startedAt: z.record(z.string(), z.string()),
  summary: z.string(),
  timestamp: z.string(),
});
type PoolState = z.infer<typeof PoolStateSchema>;

const ReconcileArgs = z.object({
  connected: z.array(z.any()).default([]).describe(
    'CEL: ${{ workers.connected() }} — live worker records',
  ),
  min: z.number().int().min(0).default(1).describe(
    "Members kept running (the floor; scheduled work lands there)",
  ),
  max: z.number().int().min(0).default(3),
  want: z.number().int().min(0).default(0).describe(
    "Explicit demand: at least this many members running (burst workflows)",
  ),
  idleMinutes: z.number().min(1).default(20),
  reserveGiB: z.number().min(0).default(2).describe(
    "Passed to fleetPolicy.admit: node RAM that must stay free after a start",
  ),
  dryRun: z.boolean().default(false),
});
type Args = z.infer<typeof ReconcileArgs>;

/** workers.connected() yields data records; accept bare attributes too. */
function liveWorker(r: unknown) {
  const a = ((r as { attributes?: unknown })?.attributes ?? r) as Record<
    string,
    unknown
  >;
  return {
    name: String(a.name ?? ""),
    status: String(a.status ?? ""),
    labels: (a.labels ?? {}) as Record<string, string>,
    capacity: Number(a.capacity ?? 0),
    busy: Array.isArray(a.activeDispatchIds) ? a.activeDispatchIds.length : 0,
    lastSeenAt: typeof a.lastSeenAt === "string" ? a.lastSeenAt : null,
  };
}

function latestByName(records: DataRecord[]): Map<string, DataRecord> {
  const m = new Map<string, DataRecord>();
  for (const r of records) {
    const prev = m.get(r.name);
    if (!prev || r.version > prev.version) m.set(r.name, r);
  }
  return m;
}

const minutesSince = (iso: string | null, now: number) =>
  iso ? (now - Date.parse(iso)) / 60000 : null;

const later = (a: string | null, b: string | null) =>
  !a ? b : !b ? a : Date.parse(a) > Date.parse(b) ? a : b;

export const model = {
  type: "@keeb/swamp/pool",
  version: "2026.12.12.1",
  resources: {
    state: {
      description: "The pool as last reconciled: members, load, actions taken",
      schema: PoolStateSchema,
      lifetime: "infinite",
      garbageCollection: 50,
    },
  },
  globalArguments: GlobalArgs,
  methods: {
    reconcile: {
      description:
        "Scale the worker pool: start parked members on saturation or demand (RAM-guarded), drain+park idle members above the floor",
      arguments: ReconcileArgs,
      execute: async (args: Args, ctx: Ctx): Promise<MethodResult> => {
        const g = ctx.globalArgs;
        const log = ctx.logger;
        const now = Date.now();
        const prior = await ctx.readResource(g.pool) as PoolState | null;
        const startedAt: Record<string, string> = { ...(prior?.startedAt ?? {}) };

        // --- supply ---------------------------------------------------------
        const fleet = latestByName(await ctx.readModelData(g.fleetModel, "vm"));
        const enrolled = latestByName(
          await ctx.readModelData(g.workersModel, "worker"),
        );
        const live = args.connected.map(liveWorker).filter((w) =>
          w.labels.pool === g.pool && w.status !== "disconnected"
        );
        const liveByVm = new Map(live.map((w) => [w.labels.vm, w]));

        const members: Member[] = [...enrolled.keys()].sort().flatMap((vm) => {
          const f = fleet.get(vm)?.attributes;
          // deleted VM (no record, or fleet.delete's tombstone): not a member
          if (!f || f.status === "deleted") return [];
          const w = liveByVm.get(vm);
          const lastActivity = later(w?.lastSeenAt ?? null, startedAt[vm] ?? null);
          return [{
            vmName: vm,
            vmid: typeof f.vmid === "number" ? f.vmid : null,
            vmStatus: String(f.status ?? "unknown"),
            connected: !!w,
            worker: w?.name ?? null,
            busySlots: w?.busy ?? 0,
            capacity: w?.capacity ?? 0,
            lastActivity,
            idleMinutes: w && w.busy === 0 ? minutesSince(lastActivity, now) : null,
            maxmemMb: Math.round(Number(f.maxmem ?? 0) / 1048576),
          }];
        });

        const running = members.filter((m) => m.vmStatus === "running");
        const conn = members.filter((m) => m.connected);
        const busySlots = conn.reduce((s, m) => s + m.busySlots, 0);
        const totalSlots = conn.reduce((s, m) => s + m.capacity, 0);
        const saturated = conn.length > 0 && busySlots >= totalSlots;
        const floor = Math.min(Math.max(args.min, args.want), args.max);

        // --- decide ---------------------------------------------------------
        let target = Math.max(floor, running.length);
        if (saturated) target = Math.max(target, running.length + 1);
        target = Math.min(target, args.max);

        const actions: Action[] = [];
        const toStart: Member[] = [];
        const toPark: Member[] = [];

        if (target > running.length) {
          const parked = members.filter((m) => m.vmStatus !== "running");
          toStart.push(...parked.slice(0, target - running.length));
          if (toStart.length < target - running.length) {
            actions.push({
              vmName: "-",
              action: "hold",
              reason: `want ${target} running, only ${members.length} members — create-swamp-worker to add one`,
              ok: true,
              detail: "",
            });
          }
        } else {
          // park idle members above the floor, highest names first
          const spare = running.length - floor;
          const idle = [...running].reverse().filter((m) =>
            m.connected && m.busySlots === 0 && m.idleMinutes !== null &&
            m.idleMinutes >= args.idleMinutes
          );
          toPark.push(...idle.slice(0, Math.max(0, spare)));
        }

        // --- act ------------------------------------------------------------
        // RAM admission is the fleet-wide rule game starts use too
        // (fleetPolicy.admit: fresh node status, maxmem + reserve must fit).
        // Re-read node status before each start so the next admit sees it.
        let nodeFreeMb: number | null = null;
        for (const m of toStart) {
          const reason = saturated
            ? `pool saturated (${busySlots}/${totalSlots} slots busy)`
            : `below floor (${running.length} < ${floor})`;
          const st = await ctx.runModel({ definition: g.nodeModel, method: "status" });
          const s = (await ctx.readModelData(g.nodeModel, "status"))[0]?.attributes;
          if (st.ok && s && typeof s.memoryFree === "number") {
            nodeFreeMb = Math.round(s.memoryFree / 1048576);
          }
          const adm = st.ok
            ? await ctx.runModel({
              definition: g.admissionModel,
              method: "admit",
              arguments: { vmName: m.vmName, reserveGiB: args.reserveGiB },
            })
            : { ok: false, error: { message: `node status: ${st.error?.message}` } };
          if (!adm.ok) {
            actions.push({
              vmName: m.vmName,
              action: "hold",
              reason,
              ok: false,
              detail: `not admitted: ${adm.error?.message ?? ""}`.slice(0, 400),
            });
            continue;
          }
          if (args.dryRun) {
            actions.push({ vmName: m.vmName, action: "start", reason, ok: true, detail: "dry run" });
            continue;
          }
          log.info("start {vm}: {reason}", { vm: m.vmName, reason });
          const r = await ctx.runModel({
            definition: g.fleetModel,
            method: "start",
            arguments: { vmName: m.vmName },
          });
          if (r.ok) startedAt[m.vmName] = new Date().toISOString();
          actions.push({
            vmName: m.vmName,
            action: "start",
            reason,
            ok: r.ok,
            detail: r.ok ? "started; worker re-dials on boot" : r.error?.message ?? "",
          });
        }

        for (const m of toPark) {
          const reason = `idle ${Math.round(m.idleMinutes ?? 0)}m ≥ ${args.idleMinutes}m, above floor ${floor}`;
          if (args.dryRun) {
            actions.push({ vmName: m.vmName, action: "park", reason, ok: true, detail: "dry run" });
            continue;
          }
          log.info("park {vm}: {reason}", { vm: m.vmName, reason });
          const ip = fleet.get(m.vmName)?.attributes.ip ?? null;
          const d = await ctx.runModel({
            definition: g.workersModel,
            method: "drain",
            arguments: { vmName: m.vmName, sshHost: ip },
          });
          if (!d.ok) {
            // not drained = possibly still taking work: leave it running
            actions.push({ vmName: m.vmName, action: "park", reason, ok: false, detail: `drain failed: ${d.error?.message}` });
            continue;
          }
          const s = await ctx.runModel({
            definition: g.fleetModel,
            method: "stop",
            arguments: { vmName: m.vmName },
          });
          if (s.ok) delete startedAt[m.vmName];
          actions.push({
            vmName: m.vmName,
            action: "park",
            reason,
            ok: s.ok,
            detail: s.ok ? "drained + stopped" : `stop failed: ${s.error?.message}`,
          });
        }

        const summary =
          `${g.pool}: ${running.length}/${members.length} running, ${conn.length} connected, ` +
          `${busySlots}/${totalSlots} slots busy, floor ${floor}, max ${args.max}` +
          (actions.length
            ? " — " + actions.map((a) => `${a.action} ${a.vmName}${a.ok ? "" : " (blocked)"}`).join(", ")
            : " — steady");
        log.info(summary, {});

        const state: PoolState = {
          pool: g.pool,
          min: args.min,
          max: args.max,
          want: args.want,
          dryRun: args.dryRun,
          members,
          running: running.length,
          connected: conn.length,
          busySlots,
          totalSlots,
          saturated,
          nodeFreeMb,
          actions,
          startedAt,
          summary,
          timestamp: new Date().toISOString(),
        };
        const h: DataHandle = await ctx.writeResource("state", g.pool, state);
        return { dataHandles: [h] };
      },
    },
  },
};
