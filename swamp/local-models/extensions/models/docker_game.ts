// @keeb/docker-game/server — a game server that is one Docker container on a
// fleet VM (palworld today; anything with a container + a player query).
//
// Same contract as @keeb/minecraft/server and @keeb/terraria/server, so the
// bot discovers it (literal serverName), collect-game-metrics can collect it,
// fleetPolicy reaps it when idle and admits it on RAM:
//   start / warnShutdown / stop / status / collectMetrics
// `server` (data name "server") and `metrics` (data name = serverName)
// records carry serverRunning, online, max, players. Data names are unique
// per behavior across specs, so the two must never share a name.
//
// The container itself is created elsewhere (palworldDocker run, docker
// compose, …) with a restart policy; this behavior only starts/stops it and
// asks it who's online. `online: null` means "couldn't ask" — the idle
// reaper never stops a server whose player count is unknown.
import { z } from "npm:zod@4";
import { isValidSshHost, shq, sshExec, sshExecRaw } from "./lib/ssh.ts";

const PalworldRest = z.object({
  kind: z.literal("palworld-rest"),
  port: z.number().default(8212),
  user: z.string().default("admin"),
  password: z.string().meta({ sensitive: true }).describe(
    "ADMIN_PASSWORD — vault.get(...)",
  ),
});
const Rcon = z.object({
  kind: z.literal("rcon"),
  port: z.number().default(27015),
  passwordFile: z.string().describe(
    "Path on the VM holding the RCON password (e.g. factoriotools' config/rconpw); read over SSH",
  ),
  dialect: z.enum(["factorio"]).default("factorio"),
});
const TerrariaConsole = z.object({
  kind: z.literal("terraria-console"),
  tmuxInContainer: z.boolean().default(true).describe(
    "The server console is a tmux session inside the container (jacobsmile/tmodloader images)",
  ),
});
const NoQuery = z.object({ kind: z.literal("none") });

const GlobalArgs = z.object({
  serverName: z.string().describe(
    "Literal server name = fleet VM name (the bot discovers servers by it)",
  ),
  sshHost: z.string().nullable().describe(
    'CEL: data.latest("fleet", "<vm>").attributes.?ip.orValue(null)',
  ),
  sshUser: z.string().default("root"),
  containerName: z.string(),
  game: z.string().regex(/^[a-z0-9_]+$/).describe(
    "Prometheus game label + textfile name (game_<game>.prom)",
  ),
  query: z.discriminatedUnion("kind", [
    PalworldRest,
    Rcon,
    TerrariaConsole,
    NoQuery,
  ]).default({ kind: "none" }),
  composeDir: z.string().optional().describe(
    "Compose project dir on the VM (~ allowed); enables `update` (pull + up -d)",
  ),
});
type G = z.infer<typeof GlobalArgs>;

const ServerSchema = z.object({
  serverRunning: z.boolean(),
  online: z.number().nullable(),
  max: z.number().nullable(),
  players: z.array(z.string()),
  detail: z.string(),
  timestamp: z.string(),
});
type Server = z.infer<typeof ServerSchema>;

type Ctx = {
  globalArgs: G;
  logger: {
    info(m: string, p?: Record<string, unknown>): void;
    warning(m: string, p?: Record<string, unknown>): void;
  };
  writeResource(
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ): Promise<{ name: string }>;
};

// ---------- container + player query ----------

async function containerRunning(g: G, host: string): Promise<boolean> {
  const r = await sshExecRaw(
    host,
    g.sshUser,
    `docker inspect -f '{{.State.Running}}' ${shq(g.containerName)} 2>/dev/null`,
  );
  return r.code === 0 && r.stdout.trim() === "true";
}

async function palworld(
  q: z.infer<typeof PalworldRest>,
  host: string,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<unknown> {
  const res = await fetch(`http://${host}:${q.port}/v1/api/${path}`, {
    method,
    headers: {
      authorization: `Basic ${btoa(`${q.user}:${q.password}`)}`,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`palworld ${path}: HTTP ${res.status}`);
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

// ---------- Source RCON (Valve protocol; factorio speaks it) ----------

function rconPacket(id: number, type: number, body: string): Uint8Array {
  const b = new TextEncoder().encode(body);
  const buf = new Uint8Array(14 + b.length);
  const v = new DataView(buf.buffer);
  v.setInt32(0, 10 + b.length, true);
  v.setInt32(4, id, true);
  v.setInt32(8, type, true);
  buf.set(b, 12);
  return buf; // two trailing NULs already zero
}

async function rcon(
  host: string,
  port: number,
  password: string,
  command: string,
): Promise<string> {
  const conn = await Deno.connect({ hostname: host, port });
  const timer = setTimeout(() => conn.close(), 10_000);
  try {
    let pending = new Uint8Array(0);
    const readPacket = async () => {
      for (;;) {
        if (pending.length >= 4) {
          const size = new DataView(pending.buffer, pending.byteOffset).getInt32(0, true);
          if (pending.length >= 4 + size) {
            const v = new DataView(pending.buffer, pending.byteOffset);
            const pkt = {
              id: v.getInt32(4, true),
              type: v.getInt32(8, true),
              body: new TextDecoder().decode(pending.subarray(12, 4 + size - 2)),
            };
            pending = pending.slice(4 + size);
            return pkt;
          }
        }
        const chunk = new Uint8Array(4096);
        const n = await conn.read(chunk);
        if (n === null) throw new Error("rcon: connection closed");
        const next = new Uint8Array(pending.length + n);
        next.set(pending);
        next.set(chunk.subarray(0, n), pending.length);
        pending = next;
      }
    };
    await conn.write(rconPacket(1, 3, password));
    for (;;) {
      const p = await readPacket();
      if (p.type === 2) {
        if (p.id === -1) throw new Error("rcon: authentication failed");
        break;
      }
    }
    await conn.write(rconPacket(2, 2, command));
    for (;;) {
      const p = await readPacket();
      if (p.id === 2 && p.type === 0) return p.body;
    }
  } finally {
    clearTimeout(timer);
    try {
      conn.close();
    } catch { /* already closed by the timeout */ }
  }
}

async function rconCall(
  g: G,
  q: z.infer<typeof Rcon>,
  host: string,
  command: string,
): Promise<string> {
  const pw = (await sshExec(host, g.sshUser, `cat ${shq(q.passwordFile)}`)).stdout.trim();
  if (!pw) throw new Error(`rcon: ${q.passwordFile} is empty`);
  return await rcon(host, q.port, pw, command);
}

/** factorio `/players online` → "Online players (2):\n  a (online)\n  b (online)" */
export function parseFactorioPlayers(out: string): { online: number; players: string[] } {
  const players = [...out.matchAll(/^\s+(\S+) \(online\)/gm)].map((m) => m[1]);
  const n = out.match(/Online players \((\d+)\)/);
  return { online: n ? Number(n[1]) : players.length, players };
}

// ---------- terraria / tModLoader console (tmux inside the container) ----------

/** Type a console command into the server's tmux session and return the pane after `waitMs`. */
async function consoleCall(
  g: G,
  host: string,
  command: string,
  waitMs = 2000,
): Promise<string> {
  const c = shq(g.containerName);
  const has = await sshExecRaw(host, g.sshUser, `docker exec ${c} tmux has-session 2>/dev/null`);
  if (has.code !== 0) throw new Error("no tmux console session in the container");
  await sshExec(host, g.sshUser, `docker exec ${c} tmux send-keys ${shq(command)} Enter`);
  await new Promise((r) => setTimeout(r, waitMs));
  return (await sshExec(host, g.sshUser, `docker exec ${c} tmux capture-pane -p`)).stdout;
}

/**
 * The last `playing` reply in a tModLoader pane:
 *   ": No players connected."  or  ": name (ip:port)" lines then "N player(s) connected."
 * null when no reply could be found.
 */
export function parseTerrariaPlaying(
  pane: string,
): { online: number; players: string[] } | null {
  const lines = pane.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/:\s*No players connected\./.test(lines[i])) return { online: 0, players: [] };
    const n = lines[i].match(/(\d+)\s+players?\s+connected\./);
    if (!n) continue;
    const online = Number(n[1]);
    const players: string[] = [];
    for (let j = i - 1; j >= 0 && players.length < online; j--) {
      const m = lines[j].trim().match(/^:\s*(\S+)\s+\(/);
      if (!m) break;
      players.unshift(m[1]);
    }
    return { online, players };
  }
  return null;
}

/** Who's online, or null when the server can't be asked. */
async function players(
  g: G,
  host: string,
  ctx: Ctx,
): Promise<{ online: number | null; max: number | null; players: string[] }> {
  if (g.query.kind === "none") return { online: null, max: null, players: [] };
  if (g.query.kind === "rcon") {
    try {
      const p = parseFactorioPlayers(await rconCall(g, g.query, host, "/players online"));
      return { online: p.online, max: null, players: p.players };
    } catch (err) {
      ctx.logger.warning("rcon player query failed: {err}", { err: String(err) });
      return { online: null, max: null, players: [] };
    }
  }
  if (g.query.kind === "terraria-console") {
    try {
      const p = parseTerrariaPlaying(await consoleCall(g, host, "playing"));
      if (!p) ctx.logger.warning("could not parse the `playing` reply", {});
      return { online: p?.online ?? null, max: null, players: p?.players ?? [] };
    } catch (err) {
      ctx.logger.warning("console player query failed: {err}", { err: String(err) });
      return { online: null, max: null, players: [] };
    }
  }
  const q = g.query;
  try {
    const list = (await palworld(q, host, "GET", "players")) as {
      players?: { name?: string }[];
    };
    const names = (list.players ?? []).map((p) => p.name ?? "?");
    const settings = (await palworld(q, host, "GET", "settings").catch(
      () => null,
    )) as { ServerPlayerMaxNum?: number } | null;
    return {
      online: names.length,
      max: settings?.ServerPlayerMaxNum ?? null,
      players: names,
    };
  } catch (err) {
    ctx.logger.warning("player query failed: {err}", { err: String(err) });
    return { online: null, max: null, players: [] };
  }
}

async function snapshot(ctx: Ctx): Promise<Server> {
  const g = ctx.globalArgs;
  const now = new Date().toISOString();
  if (!isValidSshHost(g.sshHost)) {
    return {
      serverRunning: false,
      online: 0,
      max: null,
      players: [],
      detail: "VM stopped (no IP)",
      timestamp: now,
    };
  }
  if (!(await containerRunning(g, g.sshHost))) {
    return {
      serverRunning: false,
      online: 0,
      max: null,
      players: [],
      detail: `container ${g.containerName} not running`,
      timestamp: now,
    };
  }
  const p = await players(g, g.sshHost, ctx);
  return {
    serverRunning: true,
    ...p,
    detail: p.online === null
      ? "running; player count unknown"
      : `${p.online} online`,
    timestamp: now,
  };
}

// Prometheus textfile + JSON log line, same format as the minecraft/terraria
// extensions so the game-servers dashboard picks it up unchanged.
function promText(g: G, s: Server): string {
  const l = `game="${g.game}",server="${g.serverName}"`;
  const lines = [
    `# TYPE game_server_running gauge`,
    `game_server_running{${l}} ${s.serverRunning ? 1 : 0}`,
  ];
  if (s.online !== null) {
    lines.push(`# TYPE game_players_online gauge`, `game_players_online{${l}} ${s.online}`);
  }
  if (s.max !== null) {
    lines.push(`# TYPE game_players_max gauge`, `game_players_max{${l}} ${s.max}`);
  }
  lines.push(
    `# TYPE game_metrics_collected_at gauge`,
    `game_metrics_collected_at{${l}} ${Math.floor(Date.now() / 1000)}`,
  );
  return lines.join("\n") + "\n";
}

async function writeTextfile(g: G, host: string, s: Server): Promise<void> {
  const dir = "/var/lib/node_exporter/textfile_collector";
  const file = `${dir}/game_${g.game}.prom`;
  const log = JSON.stringify({
    ts: s.timestamp,
    game: g.game,
    server: g.serverName,
    running: s.serverRunning,
    online: s.online,
    max: s.max,
    players: s.players,
  });
  await sshExec(
    host,
    g.sshUser,
    `mkdir -p ${dir} && printf '%s' ${shq(promText(g, s))} > ${file}.tmp && mv ${file}.tmp ${file} && printf '%s\\n' ${shq(log)} >> /var/log/game-players.log`,
  );
}

function host(ctx: Ctx): string {
  const h = ctx.globalArgs.sshHost;
  if (!isValidSshHost(h)) {
    throw new Error(`${ctx.globalArgs.serverName} has no IP — is the VM running?`);
  }
  return h;
}

const NoArgs = z.object({});

export const model = {
  type: "@keeb/docker-game/server",
  version: "2026.12.12.1",
  globalArguments: GlobalArgs,
  resources: {
    server: {
      description: "Game server operation / status result",
      schema: ServerSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    metrics: {
      description: "Player metrics collection result",
      schema: ServerSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    start: {
      description: "Start the container (idempotent) and wait until it is running",
      arguments: NoArgs,
      execute: async (_a: Record<string, never>, ctx: Ctx) => {
        const g = ctx.globalArgs;
        const h = host(ctx);
        await sshExec(
          h,
          g.sshUser,
          `docker start ${shq(g.containerName)} >/dev/null && for i in $(seq 1 30); do [ "$(docker inspect -f '{{.State.Running}}' ${shq(g.containerName)})" = true ] && exit 0; sleep 2; done; exit 1`,
        );
        const s = await snapshot(ctx);
        return {
          dataHandles: [await ctx.writeResource("server", "server", s)],
        };
      },
    },

    warnShutdown: {
      description: "Announce the shutdown in game (when the server can be asked) and wait 30s",
      arguments: NoArgs,
      execute: async (_a: Record<string, never>, ctx: Ctx) => {
        const g = ctx.globalArgs;
        const h = host(ctx);
        let detail = "no in-game announce for this server";
        if (g.query.kind !== "none" && (await containerRunning(g, h))) {
          try {
            const msg = "Server shutting down in 30 seconds";
            if (g.query.kind === "palworld-rest") {
              await palworld(g.query, h, "POST", "announce", { message: msg });
            } else if (g.query.kind === "rcon") {
              await rconCall(g, g.query, h, msg); // plain text = chat as <server>
            } else {
              await consoleCall(g, h, `say ${msg}`, 500);
            }
            detail = "announced; waited 30s";
            await new Promise((r) => setTimeout(r, 30_000));
          } catch (err) {
            detail = `announce failed: ${err}`;
            ctx.logger.warning("{d}", { d: detail });
          }
        }
        const s = { ...(await snapshot(ctx)), detail };
        return {
          dataHandles: [await ctx.writeResource("server", "server", s)],
        };
      },
    },

    stop: {
      description: "Save the world (when the server can be asked), then stop the container gracefully",
      arguments: z.object({ timeoutSeconds: z.number().default(60) }),
      execute: async (a: { timeoutSeconds: number }, ctx: Ctx) => {
        const g = ctx.globalArgs;
        const h = host(ctx);
        if (g.query.kind !== "none" && (await containerRunning(g, h))) {
          const save = g.query.kind === "palworld-rest"
            ? palworld(g.query, h, "POST", "save")
            : g.query.kind === "rcon"
            ? rconCall(g, g.query, h, "/server-save")
            : consoleCall(g, h, "save", 5000);
          await save.catch((err) =>
            ctx.logger.warning("save failed: {err}", { err: String(err) })
          );
        }
        await sshExec(
          h,
          g.sshUser,
          `docker stop -t ${a.timeoutSeconds} ${shq(g.containerName)} >/dev/null 2>&1 || true`,
        );
        const s = await snapshot(ctx);
        if (s.serverRunning) throw new Error(`${g.containerName} is still running`);
        return {
          dataHandles: [await ctx.writeResource("server", "server", s)],
        };
      },
    },

    update: {
      description:
        "Pull the compose project's images and recreate changed containers (`docker compose pull && up -d`); needs composeDir",
      arguments: NoArgs,
      execute: async (_a: Record<string, never>, ctx: Ctx) => {
        const g = ctx.globalArgs;
        if (!g.composeDir) {
          throw new Error(`${g.serverName} has no composeDir, so there's nothing to update`);
        }
        const h = host(ctx);
        const dir = g.composeDir === "~" || g.composeDir.startsWith("~/")
          ? `"$HOME"${g.composeDir.length > 1 ? shq(g.composeDir.slice(1)) : ""}`
          : shq(g.composeDir);
        const r = await sshExec(
          h,
          g.sshUser,
          `cd ${dir} && docker compose pull 2>&1 && docker compose up -d 2>&1`,
        );
        ctx.logger.info("{out}", { out: r.stdout.trim().slice(-800) });
        const s = await snapshot(ctx);
        if (!s.serverRunning) throw new Error(`${g.containerName} is not running after update`);
        return {
          dataHandles: [
            await ctx.writeResource("server", "server", { ...s, detail: `updated; ${s.detail}` }),
          ],
        };
      },
    },

    status: {
      description: "Container state + who's online",
      arguments: NoArgs,
      execute: async (_a: Record<string, never>, ctx: Ctx) => {
        const s = await snapshot(ctx);
        ctx.logger.info("{name}: {d}", { name: ctx.globalArgs.serverName, d: s.detail });
        return {
          dataHandles: [await ctx.writeResource("server", "server", s)],
        };
      },
    },

    collectMetrics: {
      description: "Collect player metrics: data record + Prometheus textfile + JSON log line",
      arguments: NoArgs,
      execute: async (_a: Record<string, never>, ctx: Ctx) => {
        const g = ctx.globalArgs;
        const s = await snapshot(ctx);
        if (isValidSshHost(g.sshHost)) {
          await writeTextfile(g, g.sshHost, s).catch((err) =>
            ctx.logger.warning("textfile write failed: {err}", { err: String(err) })
          );
        }
        return {
          dataHandles: [await ctx.writeResource("metrics", g.serverName, s)],
        };
      },
    },
  },
};
