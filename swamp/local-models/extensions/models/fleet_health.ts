// @keeb/fleet/health — in-guest health of every running VM, probed over SSH.
//
// Complements what already exists rather than repeating it: node-exporter has
// CPU/mem/disk time series, fleetPolicy.hygiene judges the *inventory*. This
// answers the questions only a shell on the box can: are updates pending, is
// a reboot owed (new kernel installed), did a service crash, has the clock
// drifted (palworld's runs ~90s behind), is node-exporter actually running.
//
// Built to run on the worker pool: one method probes every host in parallel
// (rule 6: one lock, one execution), SSHing with the pool key.
import { z } from "npm:zod@4";
import type { DataHandle, MethodContext, MethodResult } from "./lib/context.ts";
import { run, SSH_OPTS } from "./lib/ssh.ts";

const GlobalArgs = z.object({
  fleetModel: z.string().default("fleet"),
});
type G = z.infer<typeof GlobalArgs>;
interface DataRecord {
  name: string;
  version: number;
  attributes: Record<string, unknown>;
}
type Ctx = MethodContext<G> & {
  readModelData(model: string, spec?: string): Promise<DataRecord[]>;
};

const HostSchema = z.object({
  vmName: z.string(),
  target: z.string(),
  reachable: z.boolean(),
  os: z.string(),
  uptimeHours: z.number(),
  load1: z.number(),
  cores: z.number(),
  memUsedPct: z.number(),
  diskUsedPct: z.number(),
  updates: z.number(),
  kernelRunning: z.string(),
  kernelInstalled: z.string(),
  rebootNeeded: z.boolean(),
  crashedServices: z.array(z.string()),
  clockSkewSeconds: z.number(),
  nodeExporter: z.boolean(),
  findings: z.array(z.string()),
  grade: z.enum(["ok", "warn", "crit"]),
  timestamp: z.string(),
});
type Host = z.infer<typeof HostSchema>;

const SummarySchema = z.object({
  probed: z.number(),
  ok: z.number(),
  warn: z.number(),
  crit: z.number(),
  unreachable: z.array(z.string()),
  rebootNeeded: z.array(z.string()),
  pendingUpdates: z.number(),
  findings: z.array(z.object({ vmName: z.string(), grade: z.string(), finding: z.string() })),
  markdown: z.string(),
  timestamp: z.string(),
});

const ProbeArgs = z.object({
  exclude: z.array(z.string()).default([]).describe("Fleet VM names to skip"),
  users: z.record(z.string(), z.string()).default({}).describe(
    "vmName -> SSH user (default root)",
  ),
  extraHosts: z.record(z.string(), z.string()).default({}).describe(
    'Non-fleet hosts: name -> "user@ip"',
  ),
  parallel: z.number().int().min(1).default(8),
  diskWarnPct: z.number().default(85),
  memWarnPct: z.number().default(90),
  skewWarnSeconds: z.number().default(30),
});
type Args = z.infer<typeof ProbeArgs>;

// POSIX sh; Alpine (apk/OpenRC) and Debian (apt/systemd). Read-only: no
// `apk update`, so "updates" is as of the host's last index refresh.
const PROBE = String.raw`
. /etc/os-release 2>/dev/null; echo "os=$ID"
echo "uptime=$(cut -d. -f1 /proc/uptime)"
echo "load1=$(cut -d' ' -f1 /proc/loadavg)"
echo "cores=$(grep -c ^processor /proc/cpuinfo)"
awk '/MemTotal/{t=$2}/MemAvailable/{a=$2}END{if(t)print "mem=" int(100-100*a/t)}' /proc/meminfo
df -P / | awk 'NR==2{gsub("%","",$5); print "disk=" $5}'
echo "kernelRunning=$(uname -r)"
if command -v apk >/dev/null 2>&1; then
  echo "updates=$(apk -u list 2>/dev/null | wc -l)"
  echo "kernelInstalled=$(ls -1 /lib/modules 2>/dev/null | sort -V | tail -n1)"
  echo "crashed=$(rc-status --crashed 2>/dev/null | tr '\n' ' ')"
elif command -v apt >/dev/null 2>&1; then
  echo "updates=$(apt list --upgradable 2>/dev/null | grep -c upgradable)"
  [ -f /var/run/reboot-required ] && echo "rebootRequired=1"
  echo "crashed=$(systemctl --failed --no-legend --plain 2>/dev/null | awk '{print $1}' | tr '\n' ' ')"
fi
{ pgrep -x node_exporter || pgrep -f node-exporter; } >/dev/null 2>&1 && echo "exporter=1"
echo "epoch=$(date +%s)"
`;

async function probeOne(
  vmName: string,
  target: string,
  a: Args,
): Promise<Host> {
  const t0 = Date.now();
  const r = await run("ssh", [
    ...SSH_OPTS,
    "-o",
    "BatchMode=yes",
    target,
    "sh -s",
  ], { stdin: PROBE });
  const mid = (t0 + Date.now()) / 2000;
  const kv: Record<string, string> = {};
  for (const line of r.stdout.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) kv[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  const now = new Date().toISOString();
  if (r.code !== 0 && !kv.epoch) {
    return {
      vmName, target, reachable: false, os: "", uptimeHours: 0, load1: 0,
      cores: 0, memUsedPct: 0, diskUsedPct: 0, updates: 0, kernelRunning: "",
      kernelInstalled: "", rebootNeeded: false, crashedServices: [],
      clockSkewSeconds: 0, nodeExporter: false,
      findings: [`unreachable: ${r.stderr.trim().split("\n").pop()?.slice(0, 160) ?? ""}`],
      grade: "crit", timestamp: now,
    };
  }
  const num = (k: string) => Number(kv[k] ?? 0) || 0;
  const h: Host = {
    vmName,
    target,
    reachable: true,
    os: kv.os ?? "",
    uptimeHours: Math.round(num("uptime") / 360) / 10,
    load1: num("load1"),
    cores: num("cores"),
    memUsedPct: num("mem"),
    diskUsedPct: num("disk"),
    updates: num("updates"),
    kernelRunning: kv.kernelRunning ?? "",
    kernelInstalled: kv.kernelInstalled ?? "",
    rebootNeeded: kv.rebootRequired === "1" ||
      (!!kv.kernelInstalled && kv.kernelInstalled !== kv.kernelRunning),
    crashedServices: (kv.crashed ?? "").split(/\s+/).filter(Boolean),
    clockSkewSeconds: Math.round(num("epoch") - mid),
    nodeExporter: kv.exporter === "1",
    findings: [],
    grade: "ok",
    timestamp: now,
  };
  const crit: string[] = [];
  const warn: string[] = [];
  if (h.diskUsedPct >= 95) crit.push(`root fs ${h.diskUsedPct}% full`);
  else if (h.diskUsedPct >= a.diskWarnPct) warn.push(`root fs ${h.diskUsedPct}% full`);
  if (h.memUsedPct >= a.memWarnPct) warn.push(`memory ${h.memUsedPct}% used`);
  if (h.cores && h.load1 > h.cores * 1.5) warn.push(`load ${h.load1} on ${h.cores} cores`);
  if (h.crashedServices.length) crit.push(`crashed: ${h.crashedServices.join(", ")}`);
  if (Math.abs(h.clockSkewSeconds) >= a.skewWarnSeconds) {
    warn.push(`clock ${h.clockSkewSeconds > 0 ? "+" : ""}${h.clockSkewSeconds}s off`);
  }
  if (h.rebootNeeded) {
    warn.push(`reboot owed (running ${h.kernelRunning}, installed ${h.kernelInstalled || "newer"})`);
  }
  if (!h.nodeExporter) warn.push("node-exporter not running (setup-monitoring)");
  if (h.updates > 0) warn.push(`${h.updates} package updates pending`);
  h.findings = [...crit, ...warn];
  h.grade = crit.length ? "crit" : warn.length ? "warn" : "ok";
  return h;
}

function markdown(hosts: Host[], ts: string): string {
  const icon = { ok: "🟢", warn: "🟡", crit: "🔴" } as const;
  const rows = hosts.map((h) =>
    `| ${icon[h.grade]} ${h.vmName} | ${h.reachable ? h.os : "—"} | ${
      h.reachable ? `${h.uptimeHours}h` : "—"
    } | ${h.reachable ? `${h.diskUsedPct}%` : "—"} | ${h.reachable ? `${h.memUsedPct}%` : "—"} | ${
      h.updates || ""
    } | ${h.findings.join("; ") || "—"} |`
  );
  return [
    `## Fleet health — ${ts.slice(0, 16).replace("T", " ")} UTC`,
    "",
    "| VM | OS | Up | Disk | Mem | Updates | Findings |",
    "|---|---|---|---|---|---|---|",
    ...rows,
  ].join("\n");
}

export const model = {
  type: "@keeb/fleet/health",
  version: "2026.12.12.1",
  resources: {
    host: {
      description: "One VM's in-guest health, as last probed",
      schema: HostSchema,
      lifetime: "infinite",
      garbageCollection: 48,
    },
    summary: {
      description: "Fleet-wide health roll-up + markdown table",
      schema: SummarySchema,
      lifetime: "infinite",
      garbageCollection: 48,
    },
  },
  globalArguments: GlobalArgs,
  methods: {
    probe: {
      description:
        "SSH into every running fleet VM (plus extras) in parallel: updates, reboot owed, crashed services, clock skew, disk/mem, node-exporter",
      arguments: ProbeArgs,
      execute: async (args: Args, ctx: Ctx): Promise<MethodResult> => {
        const latest = new Map<string, DataRecord>();
        for (const r of await ctx.readModelData(ctx.globalArgs.fleetModel, "vm")) {
          const p = latest.get(r.name);
          if (!p || r.version > p.version) latest.set(r.name, r);
        }
        const targets: [string, string][] = [];
        for (const [vm, r] of [...latest].sort()) {
          const ip = r.attributes.ip;
          if (r.attributes.status !== "running" || typeof ip !== "string" || !ip) continue;
          if (args.exclude.includes(vm)) continue;
          targets.push([vm, `${args.users[vm] ?? "root"}@${ip}`]);
        }
        targets.push(...Object.entries(args.extraHosts));

        const hosts: Host[] = [];
        for (let i = 0; i < targets.length; i += args.parallel) {
          hosts.push(
            ...await Promise.all(
              targets.slice(i, i + args.parallel).map(([vm, t]) => probeOne(vm, t, args)),
            ),
          );
        }

        const handles: DataHandle[] = [];
        for (const h of hosts) {
          ctx.logger.info("{vm}: {grade} {findings}", {
            vm: h.vmName,
            grade: h.grade,
            findings: h.findings.join("; "),
          });
          handles.push(await ctx.writeResource("host", h.vmName, h));
        }
        const ts = new Date().toISOString();
        handles.push(
          await ctx.writeResource("summary", "summary", {
            probed: hosts.length,
            ok: hosts.filter((h) => h.grade === "ok").length,
            warn: hosts.filter((h) => h.grade === "warn").length,
            crit: hosts.filter((h) => h.grade === "crit").length,
            unreachable: hosts.filter((h) => !h.reachable).map((h) => h.vmName),
            rebootNeeded: hosts.filter((h) => h.rebootNeeded).map((h) => h.vmName),
            pendingUpdates: hosts.reduce((s, h) => s + h.updates, 0),
            findings: hosts.flatMap((h) =>
              h.findings.map((f) => ({ vmName: h.vmName, grade: h.grade, finding: f }))
            ),
            markdown: markdown(hosts, ts),
            timestamp: ts,
          }),
        );
        return { dataHandles: handles };
      },
    },
  },
};
