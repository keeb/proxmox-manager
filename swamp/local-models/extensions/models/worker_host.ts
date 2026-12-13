// @keeb/swamp/worker-host — what a pool worker does to and for itself.
//
// Unlike @keeb/swamp/worker (run on the controller, SSHes *to* a worker),
// these methods execute wherever the step is placed: dispatched to a worker,
// the body runs in that worker's process, so commands here are local to the
// worker VM. Run them as `fanOut` lanes (one per pool worker) with
// `behaviorType: "@keeb/swamp/worker-host"` + `behaviorName: worker-host`;
// swamp suffixes the name per worker, so each worker keeps its own records.
import { z } from "npm:zod@4";
import type { MethodContext, MethodResult } from "./lib/context.ts";
import { isValidSshHost, run, SSH_OPTS } from "./lib/ssh.ts";

const GlobalArgs = z.object({});
type Ctx = MethodContext<z.infer<typeof GlobalArgs>>;

const POOL_KEY = "/root/.ssh/id_ed25519";

async function sh(script: string) {
  return await run("sh", ["-c", script]);
}

const SelfTestSchema = z.object({
  hostname: z.string(),
  swampVersion: z.string(),
  kernel: z.string(),
  uptimeSeconds: z.number(),
  load1: z.number(),
  memAvailableMb: z.number(),
  rootFreeMb: z.number(),
  poolKeyFingerprint: z.string(),
  reach: z.record(z.string(), z.string()),
  healthy: z.boolean(),
  problems: z.array(z.string()),
  timestamp: z.string(),
});

const SelfTestArgs = z.object({
  reachHosts: z.array(z.string().nullable()).default([]).describe(
    "IPs this worker must reach over SSH with the pool key (null entries skipped)",
  ),
  minRootFreeMb: z.number().default(1024),
});

const PatchSchema = z.object({
  hostname: z.string(),
  upgraded: z.array(z.string()),
  kernelRunning: z.string(),
  kernelInstalled: z.string(),
  rebootNeeded: z.boolean(),
  rebootScheduled: z.boolean(),
  output: z.string(),
  timestamp: z.string(),
});

const PatchArgs = z.object({
  reboot: z.boolean().default(false).describe(
    "Schedule a reboot (60s out, so this step finishes first) when the kernel changed",
  ),
});

export const model = {
  type: "@keeb/swamp/worker-host",
  version: "2026.12.12.1",
  resources: {
    selftest: {
      description: "A worker's view of itself: runtime, resources, pool-key reach",
      schema: SelfTestSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    patch: {
      description: "Result of an apk upgrade on the worker",
      schema: PatchSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  globalArguments: GlobalArgs,
  methods: {
    selfTest: {
      description:
        "Runs ON the worker: swamp version, load, memory, disk, and SSH reach to hosts with the pool key",
      arguments: SelfTestArgs,
      execute: async (
        args: z.infer<typeof SelfTestArgs>,
        ctx: Ctx,
      ): Promise<MethodResult> => {
        const facts = await sh(
          [
            "hostname",
            "/usr/local/bin/swamp --version 2>/dev/null | head -n1",
            "uname -r",
            "cut -d. -f1 /proc/uptime",
            "cut -d' ' -f1 /proc/loadavg",
            "awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo",
            "df -Pm / | awk 'NR==2{print $4}'",
            `ssh-keygen -lf ${POOL_KEY}.pub 2>/dev/null | cut -d' ' -f2`,
          ].map((c) => `{ ${c}; } || echo`).join("; "),
        );
        const [hostname, swampVersion, kernel, up, load, mem, free, fp] = facts
          .stdout.split("\n").map((s) => s.trim());

        const problems: string[] = [];
        if (!swampVersion) problems.push("swamp binary does not run");
        if (!fp) problems.push(`no pool key at ${POOL_KEY}`);
        if (Number(free) < args.minRootFreeMb) {
          problems.push(`root fs: ${free}MB free < ${args.minRootFreeMb}MB`);
        }

        const reach: Record<string, string> = {};
        await Promise.all(
          args.reachHosts.filter(isValidSshHost).map(async (h) => {
            const r = await run("ssh", [
              ...SSH_OPTS,
              "-o",
              "BatchMode=yes",
              `root@${h}`,
              "true",
            ]);
            reach[h] = r.code === 0
              ? "ok"
              : `failed: ${r.stderr.trim().split("\n").pop()?.slice(0, 120)}`;
            if (r.code !== 0) problems.push(`cannot SSH to ${h}`);
          }),
        );

        const out = {
          hostname,
          swampVersion,
          kernel,
          uptimeSeconds: Number(up) || 0,
          load1: Number(load) || 0,
          memAvailableMb: Number(mem) || 0,
          rootFreeMb: Number(free) || 0,
          poolKeyFingerprint: fp ?? "",
          reach,
          healthy: problems.length === 0,
          problems,
          timestamp: new Date().toISOString(),
        };
        ctx.logger.info("{host}: {state} {problems}", {
          host: hostname,
          state: out.healthy ? "healthy" : "UNHEALTHY",
          problems: problems.join("; "),
        });
        const h = await ctx.writeResource("selftest", "selftest", out);
        if (!out.healthy) {
          throw new Error(`${hostname}: ${problems.join("; ")}`);
        }
        return { dataHandles: [h] };
      },
    },

    patch: {
      description:
        "Runs ON the worker: apk upgrade; reports (and optionally schedules) the reboot a new kernel needs",
      arguments: PatchArgs,
      execute: async (
        args: z.infer<typeof PatchArgs>,
        ctx: Ctx,
      ): Promise<MethodResult> => {
        const hostname = (await sh("hostname")).stdout.trim();
        const up = await sh("apk update -q && apk upgrade --no-progress 2>&1");
        if (up.code !== 0) {
          throw new Error(`${hostname}: apk upgrade failed: ${up.stdout.slice(-800)}`);
        }
        const upgraded = [...up.stdout.matchAll(/Upgrading (\S+) \(([^)]*)\)/g)]
          .map((m) => `${m[1]} ${m[2]}`);
        const k = await sh(
          "uname -r; ls -1 /lib/modules | sort -V | tail -n1",
        );
        const [kernelRunning, kernelInstalled] = k.stdout.trim().split("\n");
        const rebootNeeded = !!kernelInstalled && kernelInstalled !== kernelRunning;
        let rebootScheduled = false;
        if (rebootNeeded && args.reboot) {
          // detached, so the dispatch completes before the worker goes down;
          // OpenRC starts swamp-worker on boot under the same --cache-dir identity
          await sh("setsid sh -c 'sleep 60; reboot' >/dev/null 2>&1 < /dev/null &");
          rebootScheduled = true;
        }
        ctx.logger.info("{host}: {n} packages upgraded; kernel {run} → {inst}{rb}", {
          host: hostname,
          n: upgraded.length,
          run: kernelRunning,
          inst: kernelInstalled,
          rb: rebootScheduled ? " (reboot in 60s)" : rebootNeeded ? " (reboot needed)" : "",
        });
        const h = await ctx.writeResource("patch", "patch", {
          hostname,
          upgraded,
          kernelRunning,
          kernelInstalled: kernelInstalled ?? "",
          rebootNeeded,
          rebootScheduled,
          output: up.stdout.slice(-4000),
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [h] };
      },
    },
  },
};
