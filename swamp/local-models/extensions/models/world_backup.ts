// @keeb/proxmox-manager/world-backup — game world backups to TrueNAS, taken
// at stop time (server cleanly stopped, VM still up), so every `!stop` and
// every idle-reaper stop leaves a consistent copy.
//
// The game VM mounts the existing PXE persistence export (the same one
// nfs-mount.start uses), writes <export>/_backups/<vm>/<vm>-<utc>.tar.gz via a
// .part file, prunes to the newest `keep`, and unmounts. Which paths make up
// a world is configuration (globalArguments.worlds, keyed by fleet VM); a VM
// that isn't listed is skipped, not failed. TrueNAS is a 1 Gbps link: expect
// ~10 s per 100 MB.
import { z } from "npm:zod@4";
import { isValidSshHost, shq, sshExec } from "./lib/ssh.ts";

const World = z.object({
  dir: z.string().describe("Server directory (~ allowed; symlinks are followed)"),
  minecraftWorld: z.boolean().default(false).describe(
    "Back up <level-name>* from server.properties (world, world_nether, world_the_end)",
  ),
  paths: z.array(z.string()).default([]).describe("Paths relative to dir"),
});

const GlobalArgs = z.object({
  nfsServer: z.string().default("10.0.0.59"),
  nfsExport: z.string().default("/mnt/main/pxe-data"),
  sshUser: z.string().default("root"),
  keep: z.number().int().min(1).default(7),
  worlds: z.record(z.string(), World).describe("fleet VM -> what its world is"),
});
type G = z.infer<typeof GlobalArgs>;

const BackupSchema = z.object({
  vmName: z.string(),
  skipped: z.boolean(),
  file: z.string(),
  bytes: z.number(),
  kept: z.number(),
  seconds: z.number(),
  detail: z.string(),
  timestamp: z.string(),
});

type Ctx = {
  globalArgs: G;
  logger: { info(m: string, p?: Record<string, unknown>): void };
  writeResource(
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ): Promise<{ name: string }>;
};

const MOUNT = "/mnt/world-backup";

function dirExpr(dir: string): string {
  return dir === "~" || dir.startsWith("~/")
    ? `"$HOME"${dir.length > 1 ? shq(dir.slice(1)) : ""}`
    : shq(dir);
}

export function backupScript(
  g: G,
  vmName: string,
  w: z.infer<typeof World>,
): string {
  if (!/^[a-zA-Z0-9_.-]+$/.test(vmName)) throw new Error(`bad vmName ${vmName}`);
  const select = w.minecraftWorld
    ? `L=$(sed -n 's/^level-name=//p' server.properties | tr -d '\\r'); set -- "\${L:-world}"*`
    : `set -- ${w.paths.map(shq).join(" ")}`;
  if (!w.minecraftWorld && w.paths.length === 0) {
    throw new Error(`${vmName}: world has neither minecraftWorld nor paths`);
  }
  return [
    "set -e",
    "apk info -e nfs-utils >/dev/null 2>&1 || apk add -q nfs-utils",
    "modprobe nfs 2>/dev/null || true",
    `mkdir -p ${MOUNT}`,
    `mountpoint -q ${MOUNT} || mount -t nfs -o vers=3,nolock,soft,timeo=600 ${shq(`${g.nfsServer}:${g.nfsExport}`)} ${MOUNT}`,
    `trap 'cd /; umount ${MOUNT} 2>/dev/null || umount -l ${MOUNT}' EXIT`,
    `cd "$(cd ${dirExpr(w.dir)} && pwd -P)"`,
    select,
    `[ -e "$1" ] || { echo "nothing to back up in $(pwd): $*" >&2; exit 3; }`,
    `OUT=${MOUNT}/_backups/${vmName} && mkdir -p "$OUT"`,
    `F="$OUT/${vmName}-$(date -u +%Y%m%dT%H%M%SZ).tar.gz"`,
    `tar czf "$F.part" "$@" && mv "$F.part" "$F"`,
    `ls -1t "$OUT"/${vmName}-*.tar.gz | tail -n +${g.keep + 1} | xargs -r rm -f`,
    `echo "$F $(stat -c %s "$F") $(ls -1 "$OUT"/${vmName}-*.tar.gz | wc -l)"`,
  ].join("\n");
}

export const model = {
  type: "@keeb/proxmox-manager/world-backup",
  version: "2026.12.12.1",
  globalArguments: GlobalArgs,
  resources: {
    backup: {
      description: "One world backup on TrueNAS (or why it was skipped)",
      schema: BackupSchema,
      lifetime: "infinite",
      garbageCollection: 30,
    },
  },
  methods: {
    backup: {
      description:
        "Tar a stopped game server's world to TrueNAS (_backups/<vm>/), keep the newest N; unlisted VMs are skipped",
      arguments: z.object({
        vmName: z.string(),
        host: z.string().nullable().describe(
          'CEL: data.latest("fleet", inputs.vmName).attributes.?ip.orValue(null)',
        ),
      }),
      execute: async (
        args: { vmName: string; host: string | null },
        ctx: Ctx,
      ) => {
        const g = ctx.globalArgs;
        const now = new Date();
        const w = g.worlds[args.vmName];
        const record = (d: Partial<z.infer<typeof BackupSchema>>) =>
          ctx.writeResource("backup", args.vmName, {
            vmName: args.vmName,
            skipped: false,
            file: "",
            bytes: 0,
            kept: 0,
            seconds: 0,
            detail: "",
            timestamp: now.toISOString(),
            ...d,
          });
        if (!w) {
          return {
            dataHandles: [
              await record({ skipped: true, detail: "no world configured for this VM" }),
            ],
          };
        }
        if (!isValidSshHost(args.host)) {
          throw new Error(`${args.vmName} has no IP — the VM must be up to back up`);
        }
        const r = await sshExec(args.host, g.sshUser, "sh -s", {
          stdin: backupScript(g, args.vmName, w),
        });
        const [file, bytes, kept] = r.stdout.trim().split("\n").pop()!.split(" ");
        const seconds = Math.round((Date.now() - now.getTime()) / 1000);
        ctx.logger.info("{vm}: {file} ({mb} MB, {s}s, {kept} kept)", {
          vm: args.vmName,
          file,
          mb: Math.round(Number(bytes) / 1e6),
          s: seconds,
          kept,
        });
        return {
          dataHandles: [
            await record({
              file: file.replace(MOUNT, `${g.nfsServer}:${g.nfsExport}`),
              bytes: Number(bytes),
              kept: Number(kept),
              seconds,
              detail: "ok",
            }),
          ],
        };
      },
    },
  },
};
