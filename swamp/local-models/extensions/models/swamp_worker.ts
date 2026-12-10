// @keeb/swamp/worker — elastic swamp workers on Proxmox VMs.
//
// One definition (`swamp-workers`) for the whole pool; each VM is a named
// resource (fleet-centric, like `fleet`). A worker is a stock Alpine VM plus:
// glibc beside musl + the swamp binary (lib/swamp_host.ts, shared with the
// controller), the controller's CA, a fleet enrollment token, and an OpenRC
// `swamp worker connect` service with a stable --cache-dir so it re-enrolls
// on the same machine identity after reboots.
//
// Elasticity lives in workflows: create-swamp-worker (fleet.create → install
// Alpine → enroll) to add capacity, fleet.stop/start to park/unpark it, and
// placement (`labels: {pool: homelab}`) to send steps to it.
import { z } from "npm:zod@4";
import { isValidSshHost, sshExec, sshExecRaw } from "./lib/ssh.ts";
import {
  binaryCurrent,
  ensureRuntime,
  pushBinary,
  SWAMP_BIN,
} from "./lib/swamp_host.ts";

const GlobalArgs = z.object({
  sshHost: z.string().describe(
    "Worker VM IP — CEL: data.latest(\"fleet\", inputs.vmName).attributes.ip",
  ),
  sshUser: z.string().default("root"),
});

const WORKER_DIR = "/etc/swamp-worker";
const CACHE_DIR = "/var/lib/swamp-worker";

const WorkerSchema = z.object({
  vmName: z.string(),
  ip: z.string(),
  orchestrator: z.string(),
  labels: z.record(z.string(), z.string()),
  concurrency: z.string(),
  version: z.string(),
  state: z.enum(["enrolled", "drained"]),
  timestamp: z.string(),
});

function q(s: string) {
  return `'${s.replaceAll("'", "'\\''")}'`;
}

function openrc(orchestrator: string, labels: Record<string, string>, concurrency: string, idle: string) {
  const labelArgs = Object.entries(labels).map(([k, v]) => `--label ${k}=${v}`).join(" ");
  return `#!/sbin/openrc-run
name="swamp-worker"
description="swamp remote-execution worker (dials ${orchestrator})"
command="${SWAMP_BIN}"
command_args="worker connect ${orchestrator} --token-file ${WORKER_DIR}/enroll.token --server-token-file ${WORKER_DIR}/server.token --ca-cert ${WORKER_DIR}/ca.pem --cache-dir ${CACHE_DIR} --concurrency ${concurrency} ${idle ? `--idle-timeout ${idle}` : ""} ${labelArgs}"
command_user="root"
directory="${CACHE_DIR}"
supervisor="supervise-daemon"
respawn_delay=5
respawn_max=0
output_log="/var/log/swamp-worker.log"
error_log="/var/log/swamp-worker.log"

depend() {
  need net
}
`;
}

export const model = {
  type: "@keeb/swamp/worker",
  version: "2026.12.09.1",
  resources: {
    worker: {
      description: "A pool worker VM's enrollment state",
      schema: WorkerSchema,
      lifetime: "infinite",
      garbageCollection: 5,
    },
  },
  globalArguments: GlobalArgs,
  methods: {
    enroll: {
      description:
        "Make a running Alpine VM a swamp worker: glibc + binary + CA + tokens + OpenRC `worker connect`; idempotent",
      arguments: z.object({
        vmName: z.string(),
        orchestrator: z.string().describe("wss://<controller>:9090"),
        caPem: z.string(),
        enrollToken: z.string().meta({ sensitive: true }),
        serverToken: z.string().meta({ sensitive: true }),
        labels: z.record(z.string(), z.string()).default({}),
        concurrency: z.string().default("auto"),
        idleTimeout: z.string().default("").describe(
          "Drain+exit when idle this long (scale-to-zero); empty = stay up",
        ),
      }),
      execute: async (args, ctx) => {
        const { sshHost, sshUser = "root" } = ctx.globalArgs;
        if (!isValidSshHost(sshHost)) {
          throw new Error(`${args.vmName} has no IP — is it running?`);
        }
        const log = ctx.logger;
        log.info("{vm}: runtime", { vm: args.vmName });
        await ensureRuntime(sshHost, sshUser);
        let version: string;
        if (await binaryCurrent(sshHost, sshUser)) {
          version = (await sshExec(sshHost, sshUser, `${SWAMP_BIN} --version`)).stdout.trim();
        } else {
          log.info("{vm}: pushing swamp binary", { vm: args.vmName });
          version = await pushBinary(sshHost, sshUser);
        }

        const labels = { vm: args.vmName, ...args.labels };
        await sshExec(
          sshHost,
          sshUser,
          `umask 077 && mkdir -p ${WORKER_DIR} ${CACHE_DIR} && cat > ${WORKER_DIR}/bundle`,
          {
            stdin: JSON.stringify({
              ca: args.caPem,
              enroll: args.enrollToken,
              server: args.serverToken,
            }),
          },
        );
        // unpack without echoing secrets through argv
        await sshExec(
          sshHost,
          sshUser,
          `cd ${WORKER_DIR} && umask 077 && jq -r .enroll bundle > enroll.token && jq -r .server bundle > server.token && jq -r .ca bundle > ca.pem && chmod 644 ca.pem && rm bundle`,
        );
        await sshExec(
          sshHost,
          sshUser,
          "cat > /etc/init.d/swamp-worker && chmod +x /etc/init.d/swamp-worker",
          { stdin: openrc(args.orchestrator, labels, args.concurrency, args.idleTimeout) },
        );
        await sshExec(
          sshHost,
          sshUser,
          "rc-update add swamp-worker default >/dev/null; rc-service swamp-worker restart",
        );
        // connected = the log says so within ~60s
        const up = await sshExecRaw(
          sshHost,
          sshUser,
          "for i in $(seq 1 30); do grep -qiE 'connected|enrolled|ready for dispatch' /var/log/swamp-worker.log && exit 0; sleep 2; done; tail -n 30 /var/log/swamp-worker.log; exit 1",
        );
        if (up.code !== 0) {
          throw new Error(`${args.vmName} did not connect: ${up.stdout.slice(-1500)}`);
        }
        const h = await ctx.writeResource("worker", args.vmName, {
          vmName: args.vmName,
          ip: sshHost,
          orchestrator: args.orchestrator,
          labels,
          concurrency: args.concurrency,
          version,
          state: "enrolled",
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [h] };
      },
    },

    drain: {
      description:
        "Stop the worker service (in-flight dispatches finish first); the VM can then be stopped",
      arguments: z.object({ vmName: z.string() }),
      execute: async (args, ctx) => {
        const { sshHost, sshUser = "root" } = ctx.globalArgs;
        if (isValidSshHost(sshHost)) {
          await sshExecRaw(sshHost, sshUser, "rc-service swamp-worker stop");
        }
        const h = await ctx.writeResource("worker", args.vmName, {
          vmName: args.vmName,
          ip: sshHost ?? "",
          orchestrator: "",
          labels: {},
          concurrency: "",
          version: "",
          state: "drained",
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [h] };
      },
    },
  },
};
