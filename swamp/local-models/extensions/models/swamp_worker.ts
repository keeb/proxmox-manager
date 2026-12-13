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
import type { MethodContext, MethodResult } from "./lib/context.ts";
import {
  isValidSshHost,
  requireHost,
  run,
  sshExec,
  sshExecRaw,
} from "./lib/ssh.ts";
import { ensureBinary, ensureRuntime, SWAMP_BIN } from "./lib/swamp_host.ts";

const GlobalArgs = z.object({
  sshHost: z.string().nullable().describe(
    'Worker VM IP — CEL: data.latest("fleet", inputs.vmName).?attributes.?ip.orValue(null); null while the VM is stopped',
  ),
  sshUser: z.string().default("root"),
});
type Ctx = MethodContext<z.infer<typeof GlobalArgs>>;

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
type Worker = z.infer<typeof WorkerSchema>;

const EnrollArgs = z.object({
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
  poolKey: z.string().default("").meta({ sensitive: true }).describe(
    "Pool SSH private key (poolIdentity) installed as root's id_ed25519, so placed steps SSH to fleet VMs; empty = leave as is",
  ),
});

const DrainArgs = z.object({ vmName: z.string() });

// The pool's SSH identity: one ed25519 key every worker carries, distinct
// from the controller's own key, so the pool's reach can be granted
// (authorize-pool-key) or revoked (rotate + re-enroll) as a unit, and a new
// worker needs no per-VM authorization.
const PoolIdentitySchema = z.object({
  publicKey: z.string(),
  privateKey: z.string().meta({ sensitive: true }),
  fingerprint: z.string(),
  timestamp: z.string(),
});
const POOL_IDENTITY = "pool-key";
const PoolIdentityArgs = z.object({
  rotate: z.boolean().default(false).describe(
    "Mint a new key (then authorize-pool-key + re-enroll every worker)",
  ),
});

function openrc(
  orchestrator: string,
  labels: Record<string, string>,
  concurrency: string,
  idle: string,
): string {
  const labelArgs = Object.entries(labels).map(([k, v]) => `--label ${k}=${v}`)
    .join(" ");
  return `#!/sbin/openrc-run
name="swamp-worker"
description="swamp remote-execution worker (dials ${orchestrator})"
command="${SWAMP_BIN}"
command_args="worker connect ${orchestrator} --token-file ${WORKER_DIR}/enroll.token --server-token-file ${WORKER_DIR}/server.token --ca-cert ${WORKER_DIR}/ca.pem --cache-dir ${CACHE_DIR} --concurrency ${concurrency} ${
    idle ? `--idle-timeout ${idle}` : ""
  } ${labelArgs}"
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
  version: "2026.12.12.1",
  resources: {
    worker: {
      description: "A pool worker VM's enrollment state",
      schema: WorkerSchema,
      lifetime: "infinite",
      garbageCollection: 5,
    },
    identity: {
      description: "The pool's shared SSH identity (private half is a vaulted secret)",
      schema: PoolIdentitySchema,
      lifetime: "infinite",
      garbageCollection: 3,
    },
  },
  globalArguments: GlobalArgs,
  methods: {
    enroll: {
      description:
        "Make a running Alpine VM a swamp worker: glibc + binary + CA + tokens + OpenRC `worker connect`; idempotent",
      arguments: EnrollArgs,
      execute: async (
        args: z.infer<typeof EnrollArgs>,
        ctx: Ctx,
      ): Promise<MethodResult> => {
        const host = requireHost(
          ctx.globalArgs,
          `${args.vmName} has no IP — is it running?`,
        );
        const { sshUser } = ctx.globalArgs;
        ctx.logger.info("{vm}: runtime", { vm: args.vmName });
        await ensureRuntime(host, sshUser);
        const { version, copied } = await ensureBinary(host, sshUser);
        ctx.logger.info("{vm}: swamp {version} ({how})", {
          vm: args.vmName,
          version,
          how: copied ? "pushed" : "already current",
        });

        const labels = { vm: args.vmName, ...args.labels };
        // Secrets travel over stdin and are unpacked remotely, never via argv.
        await sshExec(
          host,
          sshUser,
          `umask 077 && mkdir -p ${WORKER_DIR} ${CACHE_DIR} && cat > ${WORKER_DIR}/bundle && cd ${WORKER_DIR} && jq -r .enroll bundle > enroll.token && jq -r .server bundle > server.token && jq -r .ca bundle > ca.pem && chmod 644 ca.pem && ` +
            // pool identity: placed steps SSH to fleet VMs as the pool
            `if [ "$(jq -r .key bundle)" != "" ]; then mkdir -p -m 700 /root/.ssh && jq -r .key bundle > /root/.ssh/id_ed25519 && chmod 600 /root/.ssh/id_ed25519 && ssh-keygen -y -f /root/.ssh/id_ed25519 > /root/.ssh/id_ed25519.pub; fi && rm bundle`,
          {
            stdin: JSON.stringify({
              ca: args.caPem,
              enroll: args.enrollToken,
              server: args.serverToken,
              key: args.poolKey.trimEnd(), // jq -r supplies the final newline
            }),
          },
        );
        await sshExec(
          host,
          sshUser,
          "cat > /etc/init.d/swamp-worker && chmod +x /etc/init.d/swamp-worker",
          {
            stdin: openrc(
              args.orchestrator,
              labels,
              args.concurrency,
              args.idleTimeout,
            ),
          },
        );
        await sshExec(
          host,
          sshUser,
          "rc-update add swamp-worker default >/dev/null; rc-service swamp-worker restart",
        );
        // connected = the log says so within ~60s
        const up = await sshExecRaw(
          host,
          sshUser,
          "for i in $(seq 1 30); do grep -qiE 'connected|enrolled|ready for dispatch' /var/log/swamp-worker.log && exit 0; sleep 2; done; tail -n 30 /var/log/swamp-worker.log; exit 1",
        );
        if (up.code !== 0) {
          throw new Error(
            `${args.vmName} did not connect: ${up.stdout.slice(-1500)}`,
          );
        }
        const worker: Worker = {
          vmName: args.vmName,
          ip: host,
          orchestrator: args.orchestrator,
          labels,
          concurrency: args.concurrency,
          version,
          state: "enrolled",
          timestamp: new Date().toISOString(),
        };
        return {
          dataHandles: [
            await ctx.writeResource("worker", args.vmName, worker),
          ],
        };
      },
    },

    drain: {
      description:
        "Stop the worker service (in-flight dispatches finish first); the VM can then be stopped. Keeps the enrollment details recorded by enroll",
      arguments: DrainArgs,
      execute: async (
        args: z.infer<typeof DrainArgs>,
        ctx: Ctx,
      ): Promise<MethodResult> => {
        const { sshHost, sshUser } = ctx.globalArgs;
        if (isValidSshHost(sshHost)) {
          const r = await sshExecRaw(
            sshHost,
            sshUser,
            "rc-service swamp-worker stop",
          );
          ctx.logger.info("{vm}: rc-service swamp-worker stop → exit {code}", {
            vm: args.vmName,
            code: r.code,
          });
        } else {
          ctx.logger.info("{vm}: VM is stopped; nothing to drain", {
            vm: args.vmName,
          });
        }
        const prior = await ctx.readResource(args.vmName) as Worker | null;
        const worker: Worker = {
          vmName: args.vmName,
          ip: prior?.ip ?? (isValidSshHost(sshHost) ? sshHost : ""),
          orchestrator: prior?.orchestrator ?? "",
          labels: prior?.labels ?? {},
          concurrency: prior?.concurrency ?? "",
          version: prior?.version ?? "",
          state: "drained",
          timestamp: new Date().toISOString(),
        };
        return {
          dataHandles: [
            await ctx.writeResource("worker", args.vmName, worker),
          ],
        };
      },
    },

    poolIdentity: {
      description:
        "Ensure the pool's shared SSH key exists (minted once, private half vaulted); publishes the public key for authorize-pool-key",
      arguments: PoolIdentityArgs,
      execute: async (
        args: z.infer<typeof PoolIdentityArgs>,
        ctx: Ctx,
      ): Promise<MethodResult> => {
        const prior = await ctx.readResource(POOL_IDENTITY) as
          | z.infer<typeof PoolIdentitySchema>
          | null;
        if (prior?.publicKey && prior.privateKey && !args.rotate) {
          // never re-write it: a re-read secret may be a vault reference
          ctx.logger.info("pool key {fp} (existing)", { fp: prior.fingerprint });
          return { dataHandles: [] };
        }
        const dir = await Deno.makeTempDir();
        try {
          const k = await run("ssh-keygen", [
            "-q", "-t", "ed25519", "-N", "", "-C", "swamp-worker-pool",
            "-f", `${dir}/id`,
          ]);
          if (k.code !== 0) throw new Error(`ssh-keygen failed: ${k.stderr}`);
          const publicKey = (await Deno.readTextFile(`${dir}/id.pub`)).trim();
          const privateKey = await Deno.readTextFile(`${dir}/id`);
          const fingerprint = (await run("ssh-keygen", ["-lf", `${dir}/id.pub`]))
            .stdout.split(" ")[1] ?? "";
          ctx.logger.info("pool key {fp} ({how})", {
            fp: fingerprint,
            how: prior ? "rotated" : "minted",
          });
          return {
            dataHandles: [
              await ctx.writeResource("identity", POOL_IDENTITY, {
                publicKey,
                privateKey,
                fingerprint,
                timestamp: new Date().toISOString(),
              }),
            ],
          };
        } finally {
          await Deno.remove(dir, { recursive: true }).catch(() => {});
        }
      },
    },
  },
};
