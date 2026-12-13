// @keeb/swamp/controller — turn a stock Alpine VM into the swamp control
// plane: a glibc runtime (swamp is a glibc Deno binary), the swamp binary,
// the repo's *source* dirs (never .swamp/ caches), and `swamp serve` as an
// OpenRC supervised daemon.
import { z } from "npm:zod@4";
import type { MethodContext, MethodResult } from "./lib/context.ts";
import {
  type ExecResult,
  isValidSshHost,
  requireHost,
  rsyncTo,
  run,
  scpTo,
  sshExec,
  sshExecRaw,
} from "./lib/ssh.ts";
import {
  BASE_PACKAGES,
  ensureBinary,
  ensureRuntime,
  SWAMP_BIN,
} from "./lib/swamp_host.ts";

const GlobalArgs = z.object({
  sshHost: z.string().nullable().describe(
    "Controller VM IP (CEL from fleet; null while it is stopped)",
  ),
  sshUser: z.string().default("root"),
  repoDir: z.string().default("/home/keeb/git/proxmox-manager/swamp")
    .describe(
      "Repo path on the controller. Mirrors the local path so .swamp-sources.yaml (absolute source paths) stays valid verbatim.",
    ),
});
type Ctx = MethodContext<z.infer<typeof GlobalArgs>>;

const ResultSchema = z.object({
  component: z.string(),
  success: z.boolean(),
  detail: z.string(),
  timestamp: z.string(),
}).passthrough();

const TokenSchema = z.object({
  name: z.string(),
  principal: z.string(),
  token: z.string().meta({ sensitive: true }),
  timestamp: z.string(),
});

// Repo-root source of truth. .swamp/ caches pin absolute paths and host state;
// the controller hydrates its own from the datastore and installs pulled
// extensions from the lockfile (`swamp extension install` in configureServe).
const REPO_EXCLUDES = [
  ".swamp/",
  "node_modules/",
  ".git/",
  ".claude/",
  "spice/",
  "rebuild-index/",
];

const TLS_DIR = "/etc/swamp/tls";
const NOT_RUNNING = "is the controller VM running?";

function tlsScript(san: string): string {
  const ec = "-newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes";
  return [
    "set -e",
    "apk add -q openssl",
    `mkdir -p ${TLS_DIR} && cd ${TLS_DIR} && umask 077`,
    `[ -f ca.key ] || openssl req -x509 ${ec} -keyout ca.key -out ca.pem -days 3650 -subj '/CN=homelab swamp CA'`,
    `if [ ! -f server.pem ] || [ "$(cat san.txt 2>/dev/null)" != '${san}' ]; then ` +
    `printf 'subjectAltName=${san}\\nextendedKeyUsage=serverAuth\\n' > ext.cnf; ` +
    `openssl req ${ec} -keyout server.key -out server.csr -subj '/CN=swamp-serve'; ` +
    `openssl x509 -req -in server.csr -CA ca.pem -CAkey ca.key -CAcreateserial -out server.pem -days 825 -extfile ext.cnf; ` +
    `echo '${san}' > san.txt; fi`,
    "chmod 644 ca.pem server.pem",
  ].join(" && ");
}

function openrcScript(repoDir: string, args: string[]): string {
  return `#!/sbin/openrc-run
name="swamp-serve"
description="swamp serve — control plane (schedules, webhooks, workers, API)"
command="${SWAMP_BIN}"
command_args="serve --repo-dir ${repoDir} ${args.join(" ")}"
command_user="root"
directory="${repoDir}"
supervisor="supervise-daemon"
# serve warns below 8192 open files ("may crash under load"); Alpine's
# default hard limit is 1024
rc_ulimit="-n 65536"
respawn_delay=5
respawn_max=0
output_log="/var/log/swamp-serve.log"
error_log="/var/log/swamp-serve.log"

depend() {
  need net
  after firewall
}
`;
}

async function write(
  ctx: Ctx,
  name: string,
  success: boolean,
  detail: string,
  extra: Record<string, unknown> = {},
): Promise<MethodResult> {
  const h = await ctx.writeResource("result", name, {
    component: name,
    success,
    detail,
    timestamp: new Date().toISOString(),
    ...extra,
  });
  return { dataHandles: [h] };
}

// Token/admin CLI calls. Through serve (--server) when we hold an admin
// token — fast, and serve sees the change at once. Otherwise (first boot,
// no admin token yet) over SSH on the controller, which pays a cold
// datastore hydration (~5 min on this datastore).
const ViaServe = {
  adminToken: z.string().default("").meta({ sensitive: true }),
  serverUrl: z.string().default(""),
  caPem: z.string().default(""),
};
type ViaServeArgs = { adminToken: string; serverUrl: string; caPem: string };

async function swampCli(
  ctx: Ctx,
  via: ViaServeArgs,
  argv: string[],
): Promise<ExecResult> {
  if (via.adminToken.includes("${{")) {
    throw new Error(
      `adminToken arrived unresolved (${
        via.adminToken.slice(0, 40)
      }…) — vault ref not expanded`,
    );
  }
  const viaServe = via.adminToken !== "" && via.serverUrl !== "";
  ctx.logger.info("swamp {cmd} via {via}", {
    cmd: argv.slice(0, 3).join(" "),
    via: viaServe ? `serve (token ${via.adminToken.split(".")[0]})` : "ssh",
  });
  if (viaServe) {
    const ca = await Deno.makeTempFile({ suffix: ".pem" });
    await Deno.writeTextFile(ca, via.caPem);
    try {
      return await run("swamp", [...argv, "--server", via.serverUrl], {
        env: {
          SWAMP_SERVER_TOKEN: via.adminToken,
          SWAMP_SERVE_URL: via.serverUrl,
          SWAMP_CA_CERT: ca,
          DENO_CERT: ca,
          SWAMP_NO_INBOX_NOTICE: "1",
        },
        cwd: ctx.repoDir,
      });
    } finally {
      await Deno.remove(ca).catch(() => {});
    }
  }
  const host = requireHost(ctx.globalArgs, NOT_RUNNING);
  const pre =
    `. /etc/conf.d/swamp-serve && cd ${ctx.globalArgs.repoDir} && swamp`;
  return await sshExecRaw(
    host,
    ctx.globalArgs.sshUser,
    `${pre} ${argv.join(" ")}`,
  );
}

/** Run a swamp command; throws on a non-zero exit. */
async function swampOk(
  ctx: Ctx,
  via: ViaServeArgs,
  argv: string[],
): Promise<ExecResult> {
  const r = await swampCli(ctx, via, argv);
  if (r.code !== 0) {
    throw new Error(
      `swamp ${argv.slice(0, 4).join(" ")} failed: ${
        (r.stderr + r.stdout).slice(-800)
      }`,
    );
  }
  return r;
}

/** Run a `--json` swamp command and parse its JSON (skipping any preamble). */
async function swampJson<T>(
  ctx: Ctx,
  via: ViaServeArgs,
  argv: string[],
): Promise<T> {
  const r = await swampOk(ctx, via, argv);
  const start = r.stdout.search(/^[[{]/m);
  if (start < 0) {
    throw new Error(
      `swamp ${argv.slice(0, 4).join(" ")} printed no JSON: ${
        r.stdout.slice(-400)
      }`,
    );
  }
  return JSON.parse(r.stdout.slice(start)) as T;
}

const MintTokenArgs = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  principal: z.string().describe("e.g. user:keeb, user:discord-bot"),
  rotate: z.boolean().default(false),
  ...ViaServe,
});

const MintWorkerTokenArgs = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/).default("homelab-pool-v3")
    .describe(
      "Fleet token name; an existing token is revealed and recorded, not re-created",
    ),
  duration: z.string().default("8760h"),
  labels: z.record(z.string(), z.string()).default({ pool: "homelab" })
    .describe("Bound labels for a newly created token"),
  ...ViaServe,
});

const InstallRuntimeArgs = z.object({
  debianSuite: z.string().default("trixie"),
  force: z.boolean().default(false),
  packages: z.array(z.string()).default(BASE_PACKAGES),
});

const InstallBinaryArgs = z.object({
  localPath: z.string().default("").describe("Defaults to `which swamp`"),
  force: z.boolean().default(false),
});

const SyncRepoArgs = z.object({
  includeAuth: z.boolean().default(true),
});

const ConfigureServeArgs = z.object({
  port: z.number().default(9090),
  host: z.string().default("0.0.0.0"),
  admins: z.string().default("user:keeb"),
  trustedHosts: z.string().default(""),
  flags: z.array(z.string()).default([
    "--log", // run output → serve log → promtail → Loki (Workflow Execution Log panel)
    "--dashboard",
    "--mcp",
    "--auto-resume",
    "--hot-reload",
    "--max-concurrent-scheduled-runs",
    "4",
  ]),
  env: z.record(z.string(), z.string()).default({}).meta({
    sensitive: true,
  }).describe("Extra env for the daemon (e.g. MONGO_PASSWORD)"),
});

const AuthorizeKeyArgs = z.object({
  publicKey: z.string().regex(/^ssh-(ed25519|rsa) \S+/),
  hosts: z.array(z.string().nullable()).describe(
    "IPs; null/empty entries (stopped VMs) are skipped",
  ),
  user: z.string().regex(/^[a-z_][a-z0-9_-]*$/).default("root").describe(
    "Account whose authorized_keys to append to",
  ),
});

const StatusArgs = z.object({
  port: z.number().default(9090),
  lines: z.number().default(40),
});

export const model = {
  type: "@keeb/swamp/controller",
  version: "2026.12.12.1",
  resources: {
    result: {
      description: "Controller provisioning step result",
      schema: ResultSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    token: {
      description: "Serve access token (secret stored in vault)",
      schema: TokenSchema,
      lifetime: "infinite",
      garbageCollection: 3,
    },
  },
  globalArguments: GlobalArgs,
  methods: {
    installRuntime: {
      description:
        "Base packages + glibc beside musl (lib/swamp_host.ts); idempotent",
      arguments: InstallRuntimeArgs,
      execute: async (
        args: z.infer<typeof InstallRuntimeArgs>,
        ctx: Ctx,
      ): Promise<MethodResult> => {
        const host = requireHost(ctx.globalArgs, NOT_RUNNING);
        const r = await ensureRuntime(host, ctx.globalArgs.sshUser, {
          packages: args.packages,
          suite: args.debianSuite,
          force: args.force,
        });
        return write(ctx, "runtime", true, JSON.stringify(r), r);
      },
    },

    installBinary: {
      description:
        "Copy the local swamp binary to /usr/local/bin/swamp (skipped when sha256 matches) and prove it executes",
      arguments: InstallBinaryArgs,
      execute: async (
        args: z.infer<typeof InstallBinaryArgs>,
        ctx: Ctx,
      ): Promise<MethodResult> => {
        const host = requireHost(ctx.globalArgs, NOT_RUNNING);
        const r = await ensureBinary(host, ctx.globalArgs.sshUser, args);
        return write(ctx, "binary", true, r.version, r);
      },
    },

    syncRepo: {
      description:
        "Rsync repo source dirs, ../bot, extension source repos (mirrored paths), the vault (additive) and swamp auth to the controller",
      arguments: SyncRepoArgs,
      execute: async (
        args: z.infer<typeof SyncRepoArgs>,
        ctx: Ctx,
      ): Promise<MethodResult> => {
        const host = requireHost(ctx.globalArgs, NOT_RUNNING);
        const { sshUser: user, repoDir } = ctx.globalArgs;
        const localRepo = ctx.repoDir;
        const logs: string[] = [];
        const sync = async (
          src: string,
          dst: string,
          opts: { excludes?: string[]; delete?: boolean; update?: boolean },
        ) => {
          await rsyncTo(host, user, src, dst, opts);
          logs.push(`synced ${src} -> ${dst}`);
        };

        await sync(localRepo, repoDir, {
          excludes: [...REPO_EXCLUDES, "/.swamp.yaml"],
          delete: true,
        });
        // .swamp.yaml ships without `serverAddress`: it points client
        // checkouts at serve, and serve's own checkout must not name itself.
        const config = await Deno.readTextFile(`${localRepo}/.swamp.yaml`);
        await sshExec(host, user, `cat > ${repoDir}/.swamp.yaml`, {
          stdin: config.replace(/^serverAddress:.*\n/m, ""),
        });
        logs.push("wrote .swamp.yaml (without serverAddress)");
        // deploy-bot reads ../bot relative to the repo
        await sync(`${localRepo}/../bot`, `${repoDir}/../bot`, {
          excludes: ["node_modules/", "swamp", ".env"],
          delete: true,
        });

        // Extension sources listed in .swamp-sources.yaml, mirrored at the
        // same absolute path so the file needs no rewrite.
        const sources = await Deno.readTextFile(
          `${localRepo}/.swamp-sources.yaml`,
        ).catch(() => "");
        for (const m of sources.matchAll(/path:\s*(\S+)/g)) {
          const p = m[1];
          if (p.startsWith(localRepo)) continue; // inside the repo, already synced
          await sync(p, p, {
            excludes: ["node_modules/", ".git/", ".swamp/"],
            delete: true,
          });
        }

        // Vault encryption key + secrets for proxmox-vault (local_encryption).
        // Additive (no --delete, newer wins): serve writes its own secrets
        // (tokens, Proxmox tickets) into this vault on the controller.
        await sync(
          `${localRepo}/.swamp/secrets`,
          `${repoDir}/.swamp/secrets`,
          { update: true },
        );

        if (args.includeAuth) {
          const home = Deno.env.get("HOME");
          await sshExec(host, user, "mkdir -p /root/.config/swamp");
          for (
            const f of ["auth.json", "identity.json", "auth_verified.json"]
          ) {
            try {
              await scpTo(
                host,
                user,
                `${home}/.config/swamp/${f}`,
                `/root/.config/swamp/${f}`,
              );
              logs.push(`${f}: ok`);
            } catch (e) {
              logs.push(`${f}: ${(e as Error).message}`);
            }
          }
        }
        for (const l of logs) ctx.logger.info("{line}", { line: l });
        return write(ctx, "repo", true, logs.join("\n"));
      },
    },

    configureServe: {
      description:
        "Write the OpenRC service + env for swamp serve, install pulled extensions from the lockfile, (re)start it, wait for /ready",
      arguments: ConfigureServeArgs,
      execute: async (
        args: z.infer<typeof ConfigureServeArgs>,
        ctx: Ctx,
      ): Promise<MethodResult> => {
        const host = requireHost(ctx.globalArgs, NOT_RUNNING);
        const { sshUser: user, repoDir } = ctx.globalArgs;
        // Private CA + server cert (idempotent; reissued when SANs change).
        // Workers and the bot trust ca.pem (published in this method's data).
        const sans = [
          `IP:${host}`,
          "IP:127.0.0.1",
          "DNS:localhost",
          ...args.trustedHosts.split(",").map((h) =>
            h.trim().replace(/:\d+$/, "")
          )
            .filter((h) => h && !/^\d+\.\d+\.\d+\.\d+$/.test(h))
            .map((h) => `DNS:${h}`),
        ];
        await sshExec(host, user, tlsScript([...new Set(sans)].join(",")));
        const serveArgs = [
          "--cert-file",
          `${TLS_DIR}/server.pem`,
          "--key-file",
          `${TLS_DIR}/server.key`,
          "--host",
          args.host,
          "--port",
          String(args.port),
          "--auth-mode",
          "token",
          "--admins",
          args.admins,
          ...(args.trustedHosts ? ["--trusted-hosts", args.trustedHosts] : []),
          ...args.flags,
        ];
        await sshExec(
          host,
          user,
          "cat > /etc/init.d/swamp-serve && chmod +x /etc/init.d/swamp-serve",
          { stdin: openrcScript(repoDir, serveArgs) },
        );
        const env = { HOME: "/root", SWAMP_NO_INBOX_NOTICE: "1", ...args.env };
        const conf = Object.entries(env)
          .map(([k, v]) => `export ${k}='${v.replaceAll("'", "'\\''")}'`)
          .join("\n") + "\n";
        await sshExec(
          host,
          user,
          "umask 077 && cat > /etc/conf.d/swamp-serve",
          {
            stdin: conf,
          },
        );
        // Pulled extensions come from the lockfile; .swamp/ is never synced.
        const ext = await sshExecRaw(
          host,
          user,
          `. /etc/conf.d/swamp-serve && cd ${repoDir} && swamp extension install 2>&1`,
        );
        ctx.logger.info("extension install (exit {code}): {out}", {
          code: ext.code,
          out: ext.stdout.trim().slice(-400),
        });

        await sshExec(
          host,
          user,
          "rc-update add swamp-serve default >/dev/null; rc-service swamp-serve restart",
        );
        const ready = await sshExecRaw(
          host,
          user,
          `for i in $(seq 1 90); do curl -fsS --cacert ${TLS_DIR}/ca.pem https://127.0.0.1:${args.port}/ready && exit 0; sleep 2; done; tail -n 60 /var/log/swamp-serve.log; exit 1`,
        );
        if (ready.code !== 0) {
          throw new Error(`serve not ready: ${ready.stdout.slice(-2000)}`);
        }
        const ca = await sshExec(host, user, `cat ${TLS_DIR}/ca.pem`);
        return write(ctx, "serve", true, ready.stdout.trim(), {
          url: `https://${host}:${args.port}`,
          wsUrl: `wss://${host}:${args.port}`,
          caPem: ca.stdout,
          args: serveArgs.join(" "),
        });
      },
    },

    stopServe: {
      description:
        "Stop swamp serve on the controller (OpenRC) and confirm it is down, e.g. for a datastore migration window; configureServe starts it again",
      arguments: z.object({}),
      execute: async (
        _args: Record<string, never>,
        ctx: Ctx,
      ): Promise<MethodResult> => {
        const host = requireHost(ctx.globalArgs, NOT_RUNNING);
        const user = ctx.globalArgs.sshUser;
        ctx.logger.info("Stopping swamp serve on {host}", { host });
        await sshExec(host, user, "rc-service swamp-serve stop");
        const left = await sshExecRaw(
          host,
          user,
          // the [/] keeps the pattern from matching this sh -c line itself
          "pgrep -f '^[/]usr/local/bin/swamp serve' || true",
        );
        if (left.stdout.trim() !== "") {
          throw new Error(
            `swamp serve still running on ${host} (pids ${left.stdout.trim()})`,
          );
        }
        ctx.logger.info("swamp serve stopped on {host}", { host });
        return write(ctx, "serve-stopped", true, "stopped", {
          stoppedAt: new Date().toISOString(),
        });
      },
    },

    mintToken: {
      description:
        "Mint (or rotate) a serve access token; the secret lands in the vault as a sensitive output",
      arguments: MintTokenArgs,
      execute: async (
        args: z.infer<typeof MintTokenArgs>,
        ctx: Ctx,
      ): Promise<MethodResult> => {
        const tokens = await swampJson<{ name: string }[]>(ctx, args, [
          "access",
          "token",
          "list",
          "--json",
        ]);
        if (!tokens.some((t) => t.name === args.name)) {
          await swampOk(ctx, args, [
            "access",
            "token",
            "mint",
            args.name,
            "--principal",
            args.principal,
          ]);
        } else if (args.rotate) {
          await swampOk(ctx, args, ["access", "token", "rotate", args.name]);
        }
        const rev = await swampJson<{ token: string }>(ctx, args, [
          "access",
          "token",
          "reveal",
          args.name,
          "--yes",
          "--json",
        ]);
        const h = await ctx.writeResource("token", args.name, {
          name: args.name,
          principal: args.principal,
          token: rev.token,
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [h] };
      },
    },

    mintWorkerToken: {
      description:
        "Record the elastic worker pool's fleet enrollment token (created when it does not exist yet, else revealed as-is); bound labels can't be overridden by workers",
      arguments: MintWorkerTokenArgs,
      execute: async (
        args: z.infer<typeof MintWorkerTokenArgs>,
        ctx: Ctx,
      ): Promise<MethodResult> => {
        const tokens = await swampJson<
          { name: string; labels?: Record<string, string> }[]
        >(ctx, args, ["worker", "token", "list", "--json"]);
        let labels = tokens.find((t) => t.name === args.name)?.labels;
        if (labels === undefined) {
          await swampOk(ctx, args, [
            "worker",
            "token",
            "create",
            args.name,
            "--duration",
            args.duration,
            "--max-enrollments",
            "unlimited",
            ...Object.entries(args.labels).flatMap((
              [k, v],
            ) => ["--label", `${k}=${v}`]),
            "--json",
          ]);
          labels = args.labels;
        } else {
          ctx.logger.info("worker token {name} exists; recording it", {
            name: args.name,
          });
        }
        const rev = await swampJson<{ token: string }>(ctx, args, [
          "worker",
          "token",
          "reveal",
          args.name,
          "--yes",
          "--json",
        ]);
        const h = await ctx.writeResource("token", args.name, {
          name: args.name,
          principal: `worker-pool:${JSON.stringify(labels)}`,
          token: rev.token,
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [h] };
      },
    },

    sshIdentity: {
      description:
        "Ensure the controller has its own ed25519 SSH key (serve-run steps SSH to VMs as it); publishes the public key",
      arguments: z.object({}),
      execute: async (
        _args: Record<string, never>,
        ctx: Ctx,
      ): Promise<MethodResult> => {
        const host = requireHost(ctx.globalArgs, NOT_RUNNING);
        const r = await sshExec(
          host,
          ctx.globalArgs.sshUser,
          // also trusts itself: serve-run steps that target the controller SSH to it
          "mkdir -p -m 700 /root/.ssh && { [ -f /root/.ssh/id_ed25519 ] || ssh-keygen -q -t ed25519 -N '' -C swamp-controller@$(hostname) -f /root/.ssh/id_ed25519; } && touch /root/.ssh/authorized_keys && { grep -qxF \"$(cat /root/.ssh/id_ed25519.pub)\" /root/.ssh/authorized_keys || cat /root/.ssh/id_ed25519.pub >> /root/.ssh/authorized_keys; } && cat /root/.ssh/id_ed25519.pub",
        );
        return write(ctx, "ssh-identity", true, "controller ssh key", {
          publicKey: r.stdout.trim(),
        });
      },
    },

    authorizeKey: {
      description:
        "Fan-out: append a public key to a user's authorized_keys on many hosts (idempotent); run from a machine that already has access",
      arguments: AuthorizeKeyArgs,
      execute: async (
        args: z.infer<typeof AuthorizeKeyArgs>,
        ctx: Ctx,
      ): Promise<MethodResult> => {
        const results: Record<string, string> = {};
        for (const h of args.hosts.filter(isValidSshHost)) {
          // key on stdin: nothing to quote, nothing in argv
          const r = await sshExecRaw(
            h,
            args.user,
            'read -r K && mkdir -p -m 700 ~/.ssh && touch ~/.ssh/authorized_keys && (grep -qxF "$K" ~/.ssh/authorized_keys || echo "$K" >> ~/.ssh/authorized_keys) && chmod 600 ~/.ssh/authorized_keys && echo ok',
            { stdin: `${args.publicKey.trim()}\n` },
          );
          results[h] = r.code === 0
            ? "ok"
            : `failed: ${r.stderr.trim().slice(-120)}`;
          ctx.logger.info("{host}: {res}", { host: h, res: results[h] });
        }
        const failed = Object.values(results).filter((v) => v !== "ok").length;
        return write(ctx, "authorized", failed === 0, JSON.stringify(results), {
          results,
        });
      },
    },

    status: {
      description: "Serve daemon status, /ready, and the log tail",
      arguments: StatusArgs,
      execute: async (
        args: z.infer<typeof StatusArgs>,
        ctx: Ctx,
      ): Promise<MethodResult> => {
        const host = requireHost(ctx.globalArgs, NOT_RUNNING);
        const r = await sshExecRaw(
          host,
          ctx.globalArgs.sshUser,
          `rc-service swamp-serve status; echo; curl -sS -m 5 --cacert ${TLS_DIR}/ca.pem https://127.0.0.1:${args.port}/ready; echo; tail -n ${args.lines} /var/log/swamp-serve.log`,
        );
        return write(ctx, "status", r.code === 0, r.stdout + r.stderr);
      },
    },
  },
};
