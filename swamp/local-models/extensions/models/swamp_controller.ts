// @keeb/swamp/controller — turn a stock Alpine VM into the swamp control
// plane: a glibc runtime (swamp is a glibc Deno binary), the swamp binary,
// the repo's *source* dirs (never .swamp/ caches), and `swamp serve` as an
// OpenRC supervised daemon. Replaces slate's crontab-of-docker-runs.
import { z } from "npm:zod@4";
import { isValidSshHost, sshExec, sshExecRaw } from "./lib/ssh.ts";
import {
  BASE_PACKAGES,
  binaryCurrent,
  ensureRuntime,
  pushBinary,
  run,
} from "./lib/swamp_host.ts";

const GlobalArgs = z.object({
  sshHost: z.string().describe("Controller VM IP (CEL from fleet)"),
  sshUser: z.string().default("root"),
  repoDir: z.string().default("/home/keeb/git/proxmox-manager/swamp")
    .describe(
      "Repo path on the controller. Mirrors the local path so .swamp-sources.yaml (absolute source paths) stays valid verbatim.",
    ),
});

const ResultSchema = z.object({
  component: z.string(),
  success: z.boolean(),
  detail: z.string(),
  timestamp: z.string(),
}).passthrough();

const SSH_OPTS =
  "ssh -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=10";

// Repo-root source of truth. .swamp/ caches pin absolute paths and host state;
// the controller hydrates its own from the datastore.
const REPO_EXCLUDES = [
  ".swamp/",
  "node_modules/",
  ".git/",
  ".claude/",
  "spice/",
  "rebuild-index/",
];

const TLS_DIR = "/etc/swamp/tls";

function tlsScript(san: string) {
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

function host(ctx) {
  const { sshHost, sshUser = "root" } = ctx.globalArgs;
  if (!isValidSshHost(sshHost)) {
    throw new Error("sshHost is required — is the controller VM running?");
  }
  return { sshHost, sshUser };
}

async function write(ctx, name, success, detail, extra = {}) {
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

async function swampCli(ctx, args, argv: string[]) {
  if (args.adminToken && args.adminToken.includes("${{")) {
    throw new Error(
      `adminToken arrived unresolved (${args.adminToken.slice(0, 40)}…) — vault ref not expanded`,
    );
  }
  ctx.logger.info("swamp {cmd} via {via}", {
    cmd: argv.slice(0, 3).join(" "),
    via: args.adminToken && args.serverUrl ? `serve (token ${args.adminToken.split(".")[0]})` : "ssh",
  });
  if (args.adminToken && args.serverUrl) {
    // @ts-ignore Deno
    const ca = await Deno.makeTempFile({ suffix: ".pem" });
    // @ts-ignore Deno
    await Deno.writeTextFile(ca, args.caPem);
    try {
      // @ts-ignore Deno
      const out = await new Deno.Command("swamp", {
        args: [...argv, "--server", args.serverUrl],
        env: {
          SWAMP_SERVER_TOKEN: args.adminToken,
          SWAMP_SERVE_URL: args.serverUrl,
          SWAMP_CA_CERT: ca,
          DENO_CERT: ca,
          SWAMP_NO_INBOX_NOTICE: "1",
        },
        cwd: ctx.repoDir,
      }).output();
      const dec = new TextDecoder();
      return { code: out.code, stdout: dec.decode(out.stdout), stderr: dec.decode(out.stderr) };
    } finally {
      // @ts-ignore Deno
      await Deno.remove(ca).catch(() => {});
    }
  }
  const { sshHost, sshUser } = host(ctx);
  const pre = `. /etc/conf.d/swamp-serve && cd ${ctx.globalArgs.repoDir} &&`;
  return await sshExecRaw(sshHost, sshUser, `${pre} swamp ${argv.join(" ")}`);
}

async function swampCliOk(ctx, args, argv: string[]) {
  const r = await swampCli(ctx, args, argv);
  if (r.code !== 0) {
    throw new Error(`swamp ${argv.slice(0, 3).join(" ")} failed: ${(r.stderr + r.stdout).slice(-800)}`);
  }
  return r;
}

function lastJson(s: string) {
  return JSON.parse(s.slice(s.indexOf("{")));
}

function openrcScript(repoDir: string, args: string[]) {
  return `#!/sbin/openrc-run
name="swamp-serve"
description="swamp serve — control plane (schedules, webhooks, workers, API)"
command="/usr/local/bin/swamp"
command_args="serve --repo-dir ${repoDir} ${args.join(" ")}"
command_user="root"
directory="${repoDir}"
supervisor="supervise-daemon"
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

export const model = {
  type: "@keeb/swamp/controller",
  version: "2026.12.09.1",
  resources: {
    result: {
      description: "Controller provisioning step result",
      schema: ResultSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    token: {
      description: "Serve access token (secret stored in vault)",
      schema: z.object({
        name: z.string(),
        principal: z.string(),
        token: z.string().meta({ sensitive: true }),
        timestamp: z.string(),
      }),
      lifetime: "infinite",
      garbageCollection: 3,
    },
  },
  globalArguments: GlobalArgs,
  methods: {
    installRuntime: {
      description:
        "Base packages + glibc beside musl (lib/swamp_host.ts); idempotent",
      arguments: z.object({
        debianSuite: z.string().default("trixie"),
        force: z.boolean().default(false),
        packages: z.array(z.string()).default(BASE_PACKAGES),
      }),
      execute: async (args, ctx) => {
        const { sshHost, sshUser } = host(ctx);
        const r = await ensureRuntime(sshHost, sshUser, {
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
      arguments: z.object({
        localPath: z.string().default("").describe("Defaults to `which swamp`"),
        force: z.boolean().default(false),
      }),
      execute: async (args, ctx) => {
        const { sshHost, sshUser } = host(ctx);
        const same = !args.force &&
          await binaryCurrent(sshHost, sshUser, args.localPath);
        const version = same
          ? (await sshExec(sshHost, sshUser, "/usr/local/bin/swamp --version")).stdout.trim()
          : await pushBinary(sshHost, sshUser, args.localPath);
        return write(ctx, "binary", true, version, { version, copied: !same });
      },
    },

    syncRepo: {
      description:
        "Rsync repo source dirs, extension source repos (mirrored paths), vault key, .env and swamp auth to the controller",
      arguments: z.object({
        includeAuth: z.boolean().default(true),
      }),
      execute: async (args, ctx) => {
        const { sshHost, sshUser } = host(ctx);
        const { repoDir } = ctx.globalArgs;
        const localRepo = ctx.repoDir;
        const logs: string[] = [];
        const rsync = async (src: string, dst: string, excludes: string[]) => {
          await sshExec(sshHost, sshUser, `mkdir -p '${dst}'`);
          const r = await run("rsync", [
            "-az",
            "--delete",
            "-e",
            SSH_OPTS,
            ...excludes.flatMap((e) => ["--exclude", e]),
            `${src}/`,
            `${sshUser}@${sshHost}:${dst}/`,
          ]);
          if (r.code !== 0) throw new Error(`rsync ${src}: ${r.stderr}`);
          logs.push(`synced ${src} -> ${dst}`);
        };

        await rsync(localRepo, repoDir, REPO_EXCLUDES);
        // deploy-bot reads ../bot relative to the repo
        await rsync(`${localRepo}/../bot`, `${repoDir}/../bot`, [
          "node_modules/",
          "swamp",
          ".env",
        ]);

        // Extension sources listed in .swamp-sources.yaml, mirrored at the
        // same absolute path so the file needs no rewrite.
        // @ts-ignore Deno
        const sources = await Deno.readTextFile(
          `${localRepo}/.swamp-sources.yaml`,
        ).catch(() => "");
        for (const m of sources.matchAll(/path:\s*(\S+)/g)) {
          const p = m[1];
          if (p.startsWith(localRepo)) continue; // inside the repo, already synced
          await rsync(p, p, ["node_modules/", ".git/", ".swamp/"]);
        }

        // Vault encryption key for proxmox-vault (local_encryption).
        // Additive only (no --delete, newer wins): serve writes its own
        // secrets (tokens, Proxmox tickets) into this vault on the controller.
        {
          const r = await run("rsync", [
            "-az", "--update", "-e", SSH_OPTS,
            `${localRepo}/.swamp/secrets/`,
            `${sshUser}@${sshHost}:${repoDir}/.swamp/secrets/`,
          ]);
          if (r.code !== 0) throw new Error(`rsync secrets: ${r.stderr}`);
          logs.push("merged vault secrets (additive)");
        }

        // Pulled extensions that aren't in the registry (e.g. @john/tailscale)
        // can't be `extension install`ed on the controller — ship ours.
        await rsync(
          `${localRepo}/.swamp/pulled-extensions`,
          `${repoDir}/.swamp/pulled-extensions`,
          [],
        );

        if (args.includeAuth) {
          // @ts-ignore Deno
          const home = Deno.env.get("HOME");
          await sshExec(sshHost, sshUser, "mkdir -p /root/.config/swamp");
          for (const f of ["auth.json", "identity.json", "auth_verified.json"]) {
            const r = await run("scp", [
              "-o",
              "StrictHostKeyChecking=no",
              "-o",
              "UserKnownHostsFile=/dev/null",
              `${home}/.config/swamp/${f}`,
              `${sshUser}@${sshHost}:/root/.config/swamp/${f}`,
            ]);
            logs.push(`${f}: ${r.code === 0 ? "ok" : r.stderr.trim()}`);
          }
        }
        return write(ctx, "repo", true, logs.join("\n"));
      },
    },

    configureServe: {
      description:
        "Write the OpenRC service + env for swamp serve, (re)start it, wait for /ready",
      arguments: z.object({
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
      }),
      execute: async (args, ctx) => {
        const { sshHost, sshUser } = host(ctx);
        const { repoDir } = ctx.globalArgs;
        // Private CA + server cert (idempotent; reissued when SANs change).
        // Workers and the bot trust ca.pem (published in this method's data).
        const sans = [
          `IP:${sshHost}`,
          "IP:127.0.0.1",
          "DNS:localhost",
          ...args.trustedHosts.split(",").map((h) => h.trim().replace(/:\d+$/, ""))
            .filter((h) => h && !/^\d+\.\d+\.\d+\.\d+$/.test(h))
            .map((h) => `DNS:${h}`),
        ];
        await sshExec(sshHost, sshUser, tlsScript([...new Set(sans)].join(",")));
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
        await sshExec(sshHost, sshUser, "cat > /etc/init.d/swamp-serve && chmod +x /etc/init.d/swamp-serve", {
          stdin: openrcScript(repoDir, serveArgs),
        });
        const env = { HOME: "/root", SWAMP_NO_INBOX_NOTICE: "1", ...args.env };
        const conf = Object.entries(env)
          .map(([k, v]) => `export ${k}='${String(v).replaceAll("'", "'\\''")}'`)
          .join("\n") + "\n";
        await sshExec(sshHost, sshUser, "umask 077 && cat > /etc/conf.d/swamp-serve", {
          stdin: conf,
        });
        // Pulled extensions (.swamp/pulled-extensions is never synced).
        const ext = await sshExecRaw(
          sshHost,
          sshUser,
          `. /etc/conf.d/swamp-serve && cd ${repoDir} && swamp extension install 2>&1`,
        );
        ctx.logger.info("extension install: {out}", {
          out: ext.stdout.trim().slice(-400),
        });

        await sshExec(
          sshHost,
          sshUser,
          "rc-update add swamp-serve default >/dev/null; rc-service swamp-serve restart",
        );
        const ready = await sshExecRaw(
          sshHost,
          sshUser,
          `for i in $(seq 1 90); do curl -fsS --cacert ${TLS_DIR}/ca.pem https://127.0.0.1:${args.port}/ready && exit 0; sleep 2; done; tail -n 60 /var/log/swamp-serve.log; exit 1`,
        );
        if (ready.code !== 0) {
          throw new Error(`serve not ready: ${ready.stdout.slice(-2000)}`);
        }
        const ca = await sshExec(sshHost, sshUser, `cat ${TLS_DIR}/ca.pem`);
        return write(ctx, "serve", true, ready.stdout.trim(), {
          url: `https://${sshHost}:${args.port}`,
          wsUrl: `wss://${sshHost}:${args.port}`,
          caPem: ca.stdout,
          args: serveArgs.join(" "),
        });
      },
    },

    mintToken: {
      description:
        "Mint (or rotate) a serve access token; the secret lands in the vault as a sensitive output",
      arguments: z.object({
        name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
        principal: z.string().describe("e.g. user:keeb, user:discord-bot"),
        rotate: z.boolean().default(false),
        ...ViaServe,
      }),
      execute: async (args, ctx) => {
        const list = await swampCli(ctx, args, ["access", "token", "list", "--json"]);
        const exists = list.stdout.includes(`"${args.name}"`);
        if (!exists) {
          await swampCliOk(ctx, args, ["access", "token", "mint", args.name, "--principal", args.principal]);
        } else if (args.rotate) {
          await swampCliOk(ctx, args, ["access", "token", "rotate", args.name]);
        }
        const rev = await swampCliOk(ctx, args, ["access", "token", "reveal", args.name, "--yes", "--json"]);
        const h = await ctx.writeResource("token", args.name, {
          name: args.name,
          principal: args.principal,
          token: lastJson(rev.stdout).token,
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [h] };
      },
    },

    mintWorkerToken: {
      description:
        "Create (or reveal) a fleet enrollment token for the elastic worker pool; bound labels can't be overridden by workers",
      arguments: z.object({
        name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/).default("homelab-pool"),
        duration: z.string().default("8760h"),
        labels: z.record(z.string(), z.string()).default({ pool: "homelab" }),
        ...ViaServe,
      }),
      execute: async (args, ctx) => {
        const list = await swampCli(ctx, args, ["worker", "token", "list", "--json"]);
        if (!list.stdout.includes(`"${args.name}"`)) {
          await swampCliOk(ctx, args, [
            "worker", "token", "create", args.name,
            "--duration", args.duration,
            "--max-enrollments", "unlimited",
            ...Object.entries(args.labels).flatMap(([k, v]) => ["--label", `${k}=${v}`]),
            "--json",
          ]);
        }
        const rev = await swampCliOk(ctx, args, ["worker", "token", "reveal", args.name, "--yes", "--json"]);
        const h = await ctx.writeResource("token", args.name, {
          name: args.name,
          principal: `worker-pool:${JSON.stringify(args.labels)}`,
          token: lastJson(rev.stdout).token,
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [h] };
      },
    },

    sshIdentity: {
      description:
        "Ensure the controller has its own ed25519 SSH key (serve-run steps SSH to VMs as it); publishes the public key",
      arguments: z.object({}),
      execute: async (_args, ctx) => {
        const { sshHost, sshUser } = host(ctx);
        const r = await sshExec(
          sshHost,
          sshUser,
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
      arguments: z.object({
        publicKey: z.string().regex(/^ssh-(ed25519|rsa) \S+/),
        hosts: z.array(z.string().nullable()).describe("IPs; null/empty entries (stopped VMs) are skipped"),
        user: z.string().regex(/^[a-z_][a-z0-9_-]*$/).default("root").describe("Account whose authorized_keys to append to"),
      }),
      execute: async (args, ctx) => {
        const results: Record<string, string> = {};
        for (const h of args.hosts.filter((x) => isValidSshHost(x))) {
          const r = await sshExecRaw(
            h,
            args.user,
            "mkdir -p -m 700 ~/.ssh && touch ~/.ssh/authorized_keys && (grep -qxF \"$K\" ~/.ssh/authorized_keys || echo \"$K\" >> ~/.ssh/authorized_keys) && chmod 600 ~/.ssh/authorized_keys && echo ok"
              .replaceAll("$K", args.publicKey.replaceAll('"', "")),
          );
          results[h] = r.code === 0 ? "ok" : `failed: ${r.stderr.trim().slice(-120)}`;
          ctx.logger.info("{host}: {res}", { host: h, res: results[h] });
        }
        const failed = Object.values(results).filter((v) => v !== "ok").length;
        return write(ctx, "authorized", failed === 0, JSON.stringify(results), { results });
      },
    },

    status: {
      description: "Serve daemon status, /ready, and the log tail",
      arguments: z.object({
        port: z.number().default(9090),
        lines: z.number().default(40),
      }),
      execute: async (args, ctx) => {
        const { sshHost, sshUser } = host(ctx);
        const r = await sshExecRaw(
          sshHost,
          sshUser,
          `rc-service swamp-serve status; echo; curl -sS -m 5 --cacert ${TLS_DIR}/ca.pem https://127.0.0.1:${args.port}/ready; echo; tail -n ${args.lines} /var/log/swamp-serve.log`,
        );
        return write(ctx, "status", r.code === 0, r.stdout + r.stderr);
      },
    },
  },
};
