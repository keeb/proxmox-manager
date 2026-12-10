import { z } from "npm:zod@4";
import { sshExec, isValidSshHost } from "./lib/ssh.ts";

const GlobalArgs = z.object({
  sshHost: z.string().describe("SSH hostname/IP of the target host"),
  sshUser: z.string().default("root").describe("SSH user"),
  remoteDir: z.string().describe("Remote directory for the swamp repo"),
});

const RepoSchema = z.object({
  remoteDir: z.string(),
  component: z.string(),
  success: z.boolean(),
  logs: z.string().optional(),
  timestamp: z.string(),
});


export const model = {
  type: "@keeb/swamp/repo",
  version: "2026.02.11.1",
  resources: {
    "repo": {
      description: "Swamp repo sync result",
      schema: RepoSchema,
      lifetime: "infinite",
      garbageCollection: 5,
    },
  },
  globalArguments: GlobalArgs,
  methods: {
    syncCode: {
      description: "Rsync a local directory (e.g. ../bot) to the remote host, --delete, with caller-supplied excludes",
      arguments: z.object({
        excludes: z.union([z.array(z.string()), z.string()]).default([]).describe("Additional rsync excludes"),
        localDir: z.string().optional().describe("Override source directory (absolute or relative to repoDir)"),
        remoteSubdir: z.string().optional().describe("Subdirectory within remoteDir to sync into"),
      }),
      execute: async (args, context) => {
        const { sshHost, sshUser = "root", remoteDir } = context.globalArgs;
        if (!isValidSshHost(sshHost)) throw new Error("sshHost is required — is the target VM running?");

        const userExcludes = typeof args.excludes === "string" ? JSON.parse(args.excludes) : args.excludes;
        const sourceDir = args.localDir
          ? (args.localDir.startsWith("/") ? args.localDir : `${context.repoDir}/${args.localDir}`)
          : context.repoDir;
        const targetDir = args.remoteSubdir ? `${remoteDir}/${args.remoteSubdir}` : remoteDir;
        const logs = [];
        const log = (msg) => logs.push(msg);

        log(`Ensuring rsync on ${sshHost}`);
        await sshExec(sshHost, sshUser, `which rsync || apk add rsync`);

        const excludeArgs = [];
        for (const ex of userExcludes) {
          excludeArgs.push("--exclude", ex);
        }

        log(`Syncing ${sourceDir} to ${sshUser}@${sshHost}:${targetDir}`);
        // @ts-ignore - Deno API
        const rsync = new Deno.Command("rsync", {
          args: [
            "-avz", "--delete",
            "-e", "ssh -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=10",
            ...excludeArgs,
            `${sourceDir}/`,
            `${sshUser}@${sshHost}:${targetDir}/`,
          ],
        });
        const result = await rsync.output();
        const rsyncOut = new TextDecoder().decode(result.stdout);
        if (result.code !== 0) {
          const err = new TextDecoder().decode(result.stderr);
          throw new Error(`rsync failed: ${err}`);
        }
        log(`Repo synced`);
        log(rsyncOut.trim());

        const handle = await context.writeResource("repo", "code", {
          remoteDir,
          component: "code",
          success: true,
          logs: logs.join("\n"),
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    syncBinary: {
      description: "Copy swamp binary to remote host",
      arguments: z.object({
        binaryName: z.string().default("swamp").describe("Name of the binary to find via which (ignored if localPath set)"),
        remotePath: z.string().default("swamp").describe("Relative path within remoteDir for the binary"),
        localPath: z.string().default("").describe("Absolute path to a specific binary to copy. Overrides which lookup."),
      }),
      execute: async (args, context) => {
        const { sshHost, sshUser = "root", remoteDir } = context.globalArgs;
        if (!isValidSshHost(sshHost)) throw new Error("sshHost is required — is the target VM running?");

        const binaryName = args.binaryName || "swamp";
        const remotePath = args.remotePath || "swamp";
        const logs = [];
        const log = (msg) => logs.push(msg);

        let localPath = args.localPath;
        if (!localPath) {
          log(`Finding local ${binaryName} binary`);
          // @ts-ignore - Deno API
          const whichCmd = new Deno.Command("which", { args: [binaryName] });
          const whichResult = await whichCmd.output();
          localPath = new TextDecoder().decode(whichResult.stdout).trim();
          if (!localPath) throw new Error(`${binaryName} binary not found on host`);
        } else {
          log(`Using explicit localPath ${localPath}`);
        }

        const fullRemotePath = `${remoteDir}/${remotePath}`;
        const remoteParent = fullRemotePath.substring(0, fullRemotePath.lastIndexOf("/"));

        log(`Copying ${localPath} to ${sshUser}@${sshHost}:${fullRemotePath}`);
        await sshExec(sshHost, sshUser, `mkdir -p ${remoteParent}`);

        // @ts-ignore - Deno API
        const scp = new Deno.Command("scp", {
          args: [
            "-o", "StrictHostKeyChecking=no",
            "-o", "UserKnownHostsFile=/dev/null",
            localPath,
            `${sshUser}@${sshHost}:${fullRemotePath}`,
          ],
        });
        const scpResult = await scp.output();
        if (scpResult.code !== 0) {
          const err = new TextDecoder().decode(scpResult.stderr);
          throw new Error(`scp ${binaryName} binary failed: ${err}`);
        }

        await sshExec(sshHost, sshUser, `chmod +x ${fullRemotePath}`);
        log(`Binary copied to ${fullRemotePath}`);

        const handle = await context.writeResource("repo", "binary", {
          remoteDir,
          component: "binary",
          success: true,
          logs: logs.join("\n"),
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    syncAuth: {
      description: "Copy swamp auth config to remote host",
      arguments: z.object({}),
      execute: async (_args, context) => {
        const { sshHost, sshUser = "root" } = context.globalArgs;
        if (!isValidSshHost(sshHost)) throw new Error("sshHost is required — is the target VM running?");

        const logs = [];
        const log = (msg) => logs.push(msg);

        // @ts-ignore - Deno API
        const home = Deno.env.get("HOME");
        const localPath = `${home}/.config/swamp/auth.json`;

        log(`Ensuring ~/.config/swamp/ on ${sshHost}`);
        await sshExec(sshHost, sshUser, "mkdir -p ~/.config/swamp");

        log(`Copying auth.json to ${sshUser}@${sshHost}`);
        // @ts-ignore - Deno API
        const scp = new Deno.Command("scp", {
          args: [
            "-o", "StrictHostKeyChecking=no",
            "-o", "UserKnownHostsFile=/dev/null",
            "-o", "ConnectTimeout=10",
            localPath,
            `${sshUser}@${sshHost}:.config/swamp/auth.json`,
          ],
        });
        const result = await scp.output();
        if (result.code !== 0) {
          const err = new TextDecoder().decode(result.stderr);
          throw new Error(`scp auth.json failed: ${err}`);
        }
        log("Auth config synced");

        const handle = await context.writeResource("repo", "auth", {
          remoteDir: context.globalArgs.remoteDir,
          component: "auth",
          success: true,
          logs: logs.join("\n"),
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },
  },
};
