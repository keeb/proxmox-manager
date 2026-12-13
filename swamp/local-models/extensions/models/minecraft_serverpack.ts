// @keeb/minecraft/serverpack — versioned Minecraft server-pack installs on a
// single VM with a "copy on write" layout:
//
//   ~/game                  -> game-<activeFileId>     (symlink)
//   ~/game-<fileId>/        full install: mods/, config/, world/, start.sh, ...
//
// Each installation owns its own world. Forking copies the active install's
// world into the new install so play continues from that snapshot. Rollback
// is a symlink swap — the previous install's world is untouched.
//
// Which pack to install comes in as plain arguments; workflows wire them from
// the curseforge modpack's data with CEL.
import { z } from "npm:zod@4";
import type { MethodContext, MethodResult } from "./lib/context.ts";
import { requireHost, scpTo, shq, sshExec, sshExecRaw } from "./lib/ssh.ts";

const GlobalArgs = z.object({
  sshHost: z.string().nullable().describe(
    "SSH hostname/IP — set via CEL from fleet, null while the VM is stopped",
  ),
  sshUser: z.string().default("root"),
  serverParent: z.string().default("/root").describe(
    "Directory holding the versioned game dirs and the active symlink (absolute; ~ won't expand in some shells)",
  ),
  linkName: z.string().default("game").describe(
    "Symlink name within serverParent (active install)",
  ),
  stagingDir: z.string().default("/tmp/serverpacks").describe(
    "Where uploaded zips are staged on the remote host",
  ),
});
type G = z.infer<typeof GlobalArgs>;
type Ctx = MethodContext<G>;

const InstallSchema = z.object({
  fileId: z.string(),
  serverDir: z.string(),
  bytesOnDisk: z.number().nullable(),
  installedAt: z.string(),
  forkedFrom: z.string().nullable().describe(
    "fileId of the install whose world was copied in",
  ),
});

const ActiveSchema = z.object({
  fileId: z.string().nullable(),
  serverDir: z.string().nullable(),
  link: z.string(),
  switchedAt: z.string(),
  previousFileId: z.string().nullable(),
});

const InstalledListSchema = z.object({
  installs: z.array(z.object({
    fileId: z.string(),
    serverDir: z.string(),
    bytes: z.number(),
    isActive: z.boolean(),
  })),
  active: z.string().nullable(),
  collectedAt: z.string(),
});
type Installed = z.infer<typeof InstalledListSchema>["installs"][number];

const FileId = z.string().min(1).describe(
  'Server-pack fileId — CEL: data.latest("<modpack>", "<slug>").?attributes.?latestFileId.orValue("")',
);

const InstallArgs = z.object({
  fileId: FileId,
  localPath: z.string().min(1).describe(
    'Absolute local path to the downloaded zip — CEL: data.latest("<modpack>", "<slug>").?attributes.?latestLocalPath.orValue("")',
  ),
});

const ForkStateArgs = z.object({
  fileId: FileId.describe(
    "fileId of the install that receives the forked world",
  ),
  fromFileId: z.string().default("").describe(
    "Override the fork source. Defaults to the current active install.",
  ),
});

const ActivateArgs = z.object({
  fileId: FileId.describe("fileId of the install to activate"),
});

// helpers ────────────────────────────────────────────────────────────────────

interface Target {
  host: string;
  user: string;
  g: G;
}

function target(ctx: Ctx): Target {
  return {
    host: requireHost(ctx.globalArgs, "is the target VM running?"),
    user: ctx.globalArgs.sshUser,
    g: ctx.globalArgs,
  };
}

function serverDirFor(parent: string, fileId: string): string {
  return `${parent}/game-${fileId}`;
}

async function remoteExists(t: Target, path: string): Promise<boolean> {
  return (await sshExecRaw(t.host, t.user, `test -e ${shq(path)}`)).code === 0;
}

async function bytesOnDisk(t: Target, dir: string): Promise<number | null> {
  const r = await sshExecRaw(
    t.host,
    t.user,
    `du -sb ${shq(dir)} | awk '{print $1}'`,
  );
  return parseInt(r.stdout.trim(), 10) || null;
}

interface ActiveInstall {
  fileId: string | null;
  serverDir: string | null;
  kind: "symlink" | "dir" | "missing";
}

async function readActive(t: Target): Promise<ActiveInstall> {
  const { serverParent: parent, linkName } = t.g;
  const link = `${parent}/${linkName}`;
  const kindRes = await sshExecRaw(
    t.host,
    t.user,
    `if [ -L ${shq(link)} ]; then echo symlink; elif [ -d ${
      shq(link)
    } ]; then echo dir; else echo missing; fi`,
  );
  const kind = kindRes.stdout.trim() as ActiveInstall["kind"];
  if (kind === "symlink") {
    const r = await sshExecRaw(
      t.host,
      t.user,
      `readlink ${shq(link)} 2>/dev/null || true`,
    );
    const out = r.stdout.trim();
    if (!out) return { fileId: null, serverDir: null, kind };
    const resolved = out.startsWith("/")
      ? out
      : `${parent}/${out.replace(/^\.\//, "")}`;
    const m = resolved.match(/\/game-([^/]+)\/?$/);
    return { fileId: m ? m[1] : null, serverDir: resolved, kind };
  }
  if (kind === "dir") {
    // Real directory at the link path — pre-bootstrap layout. Treat it as a
    // synthetic 'preexisting' install so the first deploy can fork its world.
    return { fileId: "preexisting", serverDir: link, kind };
  }
  return { fileId: null, serverDir: null, kind: "missing" };
}

async function writeInstall(
  ctx: Ctx,
  t: Target,
  fileId: string,
  forkedFrom: string | null,
): Promise<MethodResult> {
  const serverDir = serverDirFor(t.g.serverParent, fileId);
  const handle = await ctx.writeResource("install", fileId, {
    fileId,
    serverDir,
    bytesOnDisk: await bytesOnDisk(t, serverDir),
    installedAt: new Date().toISOString(),
    forkedFrom,
  });
  return { dataHandles: [handle] };
}

// model ──────────────────────────────────────────────────────────────────────

export const model = {
  type: "@keeb/minecraft/serverpack",
  version: "2026.12.12.1",
  resources: {
    install: {
      description:
        "A versioned server-pack install on the remote VM. Instance name = fileId.",
      schema: InstallSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    active: {
      description:
        "Current active install (symlink target). Instance name = linkName (default 'game').",
      schema: ActiveSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    installed: {
      description:
        "Snapshot of all installs found on disk. Instance name = 'snapshot'.",
      schema: InstalledListSchema,
      lifetime: "infinite",
      garbageCollection: 5,
    },
  },
  globalArguments: GlobalArgs,
  methods: {
    install: {
      description:
        "Upload a server-pack zip to the VM and unzip it into <serverParent>/game-<fileId>/ (skipped when that install already has a start.sh). Does NOT touch the active install or fork the world — call forkState (after stopping the server) and then activate.",
      arguments: InstallArgs,
      execute: async (
        args: z.infer<typeof InstallArgs>,
        ctx: Ctx,
      ): Promise<MethodResult> => {
        const t = target(ctx);
        const { fileId, localPath } = args;
        const { serverParent, stagingDir } = t.g;
        const newDir = serverDirFor(serverParent, fileId);
        const remoteZip = `${stagingDir}/serverpack-${fileId}.zip`;

        // Idempotent: re-running a deploy after a downstream failure skips
        // the upload + unzip.
        if (await remoteExists(t, `${newDir}/start.sh`)) {
          ctx.logger.info("{dir}/start.sh exists — skipping upload + unzip", {
            dir: newDir,
          });
          return writeInstall(ctx, t, fileId, null);
        }
        if (await remoteExists(t, newDir)) {
          throw new Error(
            `${newDir} exists on ${t.host} without a start.sh (a partial install?). Remove it by hand and re-run.`,
          );
        }

        await sshExec(
          t.host,
          t.user,
          `mkdir -p ${shq(stagingDir)} ${
            shq(serverParent)
          } && (which unzip >/dev/null 2>&1 || (which apk >/dev/null 2>&1 && apk add --no-cache unzip) || (which apt >/dev/null 2>&1 && apt-get install -y unzip))`,
        );
        ctx.logger.info("uploading {src} -> {host}:{dest}", {
          src: localPath,
          host: t.host,
          dest: remoteZip,
        });
        await scpTo(t.host, t.user, localPath, remoteZip);

        ctx.logger.info("unzipping into {dir}", { dir: newDir });
        const tmp = `${newDir}.unpacking`;
        await sshExec(
          t.host,
          t.user,
          `rm -rf ${shq(tmp)} && mkdir -p ${shq(tmp)} && unzip -q ${
            shq(remoteZip)
          } -d ${shq(tmp)}`,
        );
        // ServerPackCreator zips sometimes wrap everything in a top-level
        // folder, sometimes don't. EULA is auto-accepted — the operator
        // already accepted it on the existing install.
        await sshExec(
          t.host,
          t.user,
          `set -e; entries=$(ls -A ${
            shq(tmp)
          }); count=$(printf '%s\\n' "$entries" | wc -l); if [ "$count" = "1" ] && [ -d ${
            shq(tmp)
          }/$entries ]; then mv ${shq(tmp)}/$entries ${shq(newDir)} && rmdir ${
            shq(tmp)
          }; else mv ${shq(tmp)} ${shq(newDir)}; fi; ` +
            `[ -f ${shq(newDir)}/start.sh ] && chmod +x ${
              shq(newDir)
            }/start.sh || true; ` +
            `printf 'eula=true\\n' > ${shq(newDir)}/eula.txt; rm -f ${
              shq(remoteZip)
            }`,
        );
        const result = await writeInstall(ctx, t, fileId, null);
        ctx.logger.info("installed {dir}", { dir: newDir });
        return result;
      },
    },

    forkState: {
      description:
        "Copy the world + admin-state (server.properties, ops.json, banned-*, whitelist, variables.txt) from the currently-active install into a new install. Run this AFTER stopping the server so the world isn't mid-write.",
      arguments: ForkStateArgs,
      execute: async (
        args: z.infer<typeof ForkStateArgs>,
        ctx: Ctx,
      ): Promise<MethodResult> => {
        const t = target(ctx);
        const { fileId } = args;
        const newDir = serverDirFor(t.g.serverParent, fileId);
        if (!(await remoteExists(t, newDir))) {
          throw new Error(
            `Target install ${newDir} does not exist — run install first.`,
          );
        }

        let sourceDir: string | null = null;
        let forkedFrom: string | null = null;
        if (args.fromFileId) {
          sourceDir = serverDirFor(t.g.serverParent, args.fromFileId);
          if (!(await remoteExists(t, sourceDir))) {
            throw new Error(
              `fromFileId=${args.fromFileId}: ${sourceDir} does not exist`,
            );
          }
          forkedFrom = args.fromFileId;
        } else {
          const active = await readActive(t);
          if (active.fileId === fileId) {
            ctx.logger.info(
              "{fileId} is already the active install; nothing to fork",
              { fileId },
            );
            return writeInstall(ctx, t, fileId, null);
          }
          if (active.fileId && active.serverDir) {
            sourceDir = active.serverDir;
            forkedFrom = active.fileId;
          }
        }
        if (!sourceDir) {
          ctx.logger.info("no active install to fork from; skipping", {});
          return writeInstall(ctx, t, fileId, null);
        }
        ctx.logger.info("forking {from} ({dir}) into {to}", {
          from: forkedFrom,
          dir: sourceDir,
          to: fileId,
        });

        // user_jvm_args.txt and the world+admin state are wholesale-forked.
        const stateFiles = [
          "server.properties",
          "ops.json",
          "banned-players.json",
          "banned-ips.json",
          "whitelist.json",
          "user_jvm_args.txt",
          "server-icon.png",
        ];
        await sshExec(
          t.host,
          t.user,
          stateFiles.map((f) =>
            `{ [ -e ${shq(`${sourceDir}/${f}`)} ] && cp -a ${
              shq(`${sourceDir}/${f}`)
            } ${shq(`${newDir}/${f}`)} || true; }`
          ).join("; "),
        );

        // variables.txt is NOT wholesale-copied — keep the new pack's
        // version-detection fields and carry over only the user-tunable ones.
        // SKIP_JAVA_CHECK is forced: the VM's Java is system-managed and
        // ServerPackCreator's Jabba auto-installer doesn't work on musl.
        const src = shq(`${sourceDir}/variables.txt`);
        const dst = shq(`${newDir}/variables.txt`);
        const carryKeys = [
          "JAVA_ARGS",
          "ADDITIONAL_ARGS",
          "JAVA",
          "RESTART",
          "WAIT_FOR_USER_INPUT",
        ];
        const forced: Record<string, string> = {
          SKIP_JAVA_CHECK: "true",
          WAIT_FOR_USER_INPUT: "false",
        };
        if (await remoteExists(t, `${sourceDir}/variables.txt`)) {
          for (const key of carryKeys) {
            await sshExec(
              t.host,
              t.user,
              `set -e; line=$(grep -E '^${key}=' ${src} | tail -1 || true); if [ -n "$line" ]; then if grep -qE '^${key}=' ${dst}; then sed -i "s|^${key}=.*|$line|" ${dst}; else printf '%s\\n' "$line" >> ${dst}; fi; fi`,
            );
          }
        }
        for (const [k, v] of Object.entries(forced)) {
          await sshExec(
            t.host,
            t.user,
            `set -e; if grep -qE '^${k}=' ${dst}; then sed -i 's|^${k}=.*|${k}=${v}|' ${dst}; else printf '%s\\n' '${k}=${v}' >> ${dst}; fi`,
          );
        }

        const worldNameRes = await sshExecRaw(
          t.host,
          t.user,
          `grep -E '^level-name=' ${
            shq(`${sourceDir}/server.properties`)
          } 2>/dev/null | head -1 | sed 's/^level-name=//' | tr -d '\\r'`,
        );
        const world = worldNameRes.stdout.trim() || "world";
        ctx.logger.info("copying world {world} (+ _nether/_the_end)", {
          world,
        });
        for (const dim of [world, `${world}_nether`, `${world}_the_end`]) {
          await sshExec(
            t.host,
            t.user,
            `rm -rf ${shq(`${newDir}/${dim}`)}; [ -d ${
              shq(`${sourceDir}/${dim}`)
            } ] && cp -a ${shq(`${sourceDir}/${dim}`)} ${
              shq(`${newDir}/${dim}`)
            } || true`,
          );
        }
        return writeInstall(ctx, t, fileId, forkedFrom);
      },
    },

    activate: {
      description:
        "Atomically point the active symlink at <serverParent>/game-<fileId>. Stop the Minecraft server first; this only swaps the symlink (bootstrapping a pre-managed real dir to game-preexisting) and records the 'active' resource.",
      arguments: ActivateArgs,
      execute: async (
        args: z.infer<typeof ActivateArgs>,
        ctx: Ctx,
      ): Promise<MethodResult> => {
        const t = target(ctx);
        const { fileId } = args;
        const { serverParent, linkName } = t.g;
        const dir = serverDirFor(serverParent, fileId);
        if (!(await remoteExists(t, dir))) {
          throw new Error(
            `Cannot activate fileId=${fileId}: ${dir} does not exist`,
          );
        }

        const prev = await readActive(t);
        const linkPath = `${serverParent}/${linkName}`;
        if (prev.kind === "dir") {
          const bootstrapDir = serverDirFor(serverParent, "preexisting");
          if (await remoteExists(t, bootstrapDir)) {
            throw new Error(
              `Cannot bootstrap: ${linkPath} is a real directory AND ${bootstrapDir} already exists. Resolve manually.`,
            );
          }
          if (dir === linkPath) {
            throw new Error(
              `Cannot activate fileId=${fileId}: would overwrite the existing real directory at ${linkPath}.`,
            );
          }
          ctx.logger.info("bootstrap: renaming {link} -> {dir}", {
            link: linkPath,
            dir: bootstrapDir,
          });
          await sshExec(
            t.host,
            t.user,
            `mv ${shq(linkPath)} ${shq(bootstrapDir)}`,
          );
        }

        // `ln -sfn` replaces the link in one rename.
        await sshExec(t.host, t.user, `ln -sfn ${shq(dir)} ${shq(linkPath)}`);
        ctx.logger.info("{link} -> {dir} (was {prev})", {
          link: linkPath,
          dir,
          prev: prev.fileId ?? "<none>",
        });

        const handle = await ctx.writeResource("active", linkName, {
          fileId,
          serverDir: dir,
          link: linkPath,
          switchedAt: new Date().toISOString(),
          previousFileId: prev.fileId,
        });
        return { dataHandles: [handle] };
      },
    },

    listInstalled: {
      description:
        "List all server-pack installs on disk (directories named game-*). Writes an 'installed' resource.",
      arguments: z.object({}),
      execute: async (
        _args: Record<string, never>,
        ctx: Ctx,
      ): Promise<MethodResult> => {
        const t = target(ctx);
        const { serverParent } = t.g;
        const active = await readActive(t);
        // BusyBox `find` (on Alpine) doesn't support -printf. Use a portable shell loop.
        const r = await sshExecRaw(
          t.host,
          t.user,
          `set -e; cd ${
            shq(serverParent)
          } 2>/dev/null && for d in game-*; do [ -d "$d" ] && [ ! -L "$d" ] || continue; size=$(du -sb "$d" 2>/dev/null | awk '{print $1}'); printf '%s\\t%s\\n' "$d" "$size"; done`,
        );
        const installs: Installed[] = [];
        for (const line of r.stdout.split("\n")) {
          const [name = "", bytes = "0"] = line.split("\t");
          const m = name.match(/^game-(.+)$/);
          if (!m) continue;
          installs.push({
            fileId: m[1],
            serverDir: `${serverParent}/${name}`,
            bytes: parseInt(bytes, 10) || 0,
            isActive: active.fileId === m[1],
          });
        }
        installs.sort((a, b) => b.fileId.localeCompare(a.fileId));
        const handle = await ctx.writeResource("installed", "snapshot", {
          installs,
          active: active.fileId,
          collectedAt: new Date().toISOString(),
        });
        ctx.logger.info("{count} install(s); active={active}", {
          count: installs.length,
          active: active.fileId ?? "<none>",
        });
        return { dataHandles: [handle] };
      },
    },
  },
};
