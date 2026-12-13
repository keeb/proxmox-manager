// @keeb/fleet-report — workflow-scope report rendered by every
// collect-game-metrics run (posted daily to #clankers by post-fleet-report).
// Layout: Running/Stopped tables with totals, Fleet Summary, per-server Game Server Telemetry); data comes
// from this run's own outputs — fleet.sync's per-VM records and each game
// server's collectMetrics — so every configured server appears, not a
// hardcoded list. Servers skipped because their VM is stopped show OFFLINE
// with their last recorded check.

type Handle = { name: string; version: number; specName?: string };
type Step = {
  stepName: string;
  modelName: string;
  modelType: string;
  modelId: string;
  methodName: string;
  status: string;
  dataHandles?: Handle[];
};

type Row = Record<string, unknown>;

/** The slice of the report context this report uses. */
interface ReportContext {
  stepExecutions: Step[];
  workflowRunId: string;
  workflowStatus: string;
  dataRepository: {
    getContent(
      modelType: string,
      modelId: string,
      name: string,
      version?: number,
    ): Promise<Uint8Array | null>;
    findAllForModel(
      modelType: string,
      modelId: string,
    ): Promise<Array<{ name: string; version: number; createdAt?: string }>>;
  };
  definitionRepository: {
    findByNameGlobal(
      name: string,
    ): Promise<{ type: unknown; definition: { id: unknown } } | null>;
  };
}

const dec = new TextDecoder();

async function read(
  ctx: ReportContext,
  modelType: string,
  modelId: string,
  h: { name: string; version: number },
): Promise<Row | null> {
  const raw = await ctx.dataRepository.getContent(
    modelType,
    modelId,
    h.name,
    h.version,
  );
  if (!raw) return null;
  try {
    return JSON.parse(dec.decode(raw));
  } catch {
    return null;
  }
}

/** Newest data record of a game-server behavior that is a metrics snapshot. */
async function lastCheck(
  ctx: ReportContext,
  modelType: string,
  modelId: string,
): Promise<Row | null> {
  let all: Array<{ name: string; version: number; createdAt?: string }> = [];
  try {
    all = await ctx.dataRepository.findAllForModel(modelType, modelId);
  } catch {
    return null;
  }
  const newest = [...all].sort((a, b) =>
    String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? ""))
  );
  for (const d of newest.slice(0, 10)) {
    const c = await read(ctx, modelType, modelId, d);
    if (c && "serverRunning" in c) return c;
  }
  return null;
}

const gb = (bytes?: number) => (bytes ? Math.round(bytes / 1073741824) : 0);

// collect-<behavior> is the forEach step name for each game server
const SERVER_STEP = /^collect-(.+)$/;

const GAME_LABEL: Record<string, string> = {
  "@keeb/minecraft/server": "Minecraft",
  "@keeb/terraria/server": "Terraria",
  "@keeb/docker-game/server": "Docker",
};

/** Host RAM from the latest keebDev02/status record (refreshed by every admission check). */
async function hostMemory(
  ctx: ReportContext,
): Promise<{ total: number; used: number; at: string } | null> {
  const def = await ctx.definitionRepository.findByNameGlobal("keebDev02")
    .catch(() => null);
  if (!def) return null;
  const raw = await ctx.dataRepository.getContent(
    String(def.type),
    String(def.definition.id),
    "status",
  ).catch(() => null);
  if (!raw) return null;
  try {
    const s = JSON.parse(dec.decode(raw));
    return typeof s.memoryTotal === "number"
      ? { total: s.memoryTotal, used: s.memoryUsed ?? s.memoryTotal - s.memoryFree, at: String(s.timestamp ?? "") }
      : null;
  } catch {
    return null;
  }
}

export const report = {
  name: "@keeb/fleet-report",
  description:
    "Fleet snapshot (running/stopped VMs, memory totals, summary) + per-game-server telemetry",
  scope: "workflow",
  labels: ["fleet", "homelab"],
  execute: async (ctx: ReportContext) => {
    const steps = ctx.stepExecutions;
    const vms: Row[] = [];
    const games: Row[] = [];

    for (const s of steps) {
      if (
        s.methodName === "sync" && s.modelType?.endsWith("proxmox/vm") &&
        s.status === "succeeded"
      ) {
        for (const h of s.dataHandles ?? []) {
          const d = await read(ctx, s.modelType, s.modelId, h);
          if (d) vms.push(d);
        }
        continue;
      }
      const m = SERVER_STEP.exec(s.stepName ?? "");
      if (!m || s.stepName === "collect") continue;
      const server = s.modelName || m[1];
      // A guarded (skipped) forEach iteration carries no model — resolve it by name.
      let modelType = s.modelType || "";
      let modelId = s.modelId || "";
      if (!modelId) {
        const found = await ctx.definitionRepository.findByNameGlobal(server)
          .catch(() => null);
        if (found) {
          modelType = String(found.type);
          modelId = String(found.definition.id);
        }
      }
      let metrics: Row | null = null;
      for (const h of s.dataHandles ?? []) {
        metrics = (await read(ctx, modelType, modelId, h)) ?? metrics;
      }
      if (!metrics && modelType && modelId) {
        // skipped (VM stopped) or failed: fall back to the server's last recorded check
        metrics = await lastCheck(ctx, modelType, modelId);
      }
      games.push({
        server,
        type: modelType,
        status: s.status,
        ...(metrics ?? {}),
      });
    }

    vms.sort((a, b) => String(a.vmName).localeCompare(String(b.vmName)));
    games.sort((a, b) => String(a.server).localeCompare(String(b.server)));
    const running = vms.filter((v) => v.status === "running");
    const stopped = vms.filter((v) => v.status !== "running");
    const memRun = running.reduce((n, v) => n + gb(v.maxmem as number), 0);
    const memStop = stopped.reduce((n, v) => n + gb(v.maxmem as number), 0);
    // oversubscription: maxmem committed to running VMs vs. host RAM
    const host = await hostMemory(ctx);
    const committedBytes = running.reduce((n, v) => n + Number(v.maxmem ?? 0), 0);
    const memory = host
      ? {
        hostGb: gb(host.total),
        usedGb: gb(host.used),
        committedGb: gb(committedBytes),
        ratio: Math.round((committedBytes / host.total) * 100) / 100,
        usedAt: host.at,
      }
      : null;

    const row = (v: Row) =>
      `| ${
        v.status === "running" ? `**${v.vmName}**` : v.vmName
      } | ${v.vmid} | ${v.status} | ${
        v.status === "running" ? v.ip ?? "-" : "-"
      } | ${gb(v.maxmem as number) ? `${gb(v.maxmem as number)}GB` : "-"} |`;
    const table = (rows: Row[]) =>
      [
        "| VM | VMID | Status | IP | Memory |",
        "|:---|-----:|:-------|:---|-------:|",
        ...rows.map(row),
      ].join("\n");

    const gameSection = (g: Row) => {
      const label = GAME_LABEL[String(g.type)] ?? "game";
      const online = g.status === "succeeded" && g.serverRunning === true;
      const players = Array.isArray(g.players) ? g.players : [];
      const lines = [`### ${g.server} (${label})`, ""];
      if (online) {
        lines.push("- Status: **ONLINE**");
        lines.push(
          `- Players: ${g.online ?? 0}${
            g.max !== undefined ? `/${g.max}` : ""
          }`,
        );
        if (players.length) lines.push(`- Online: ${players.join(", ")}`);
      } else {
        lines.push(
          `- Status: **OFFLINE**${
            g.status === "skipped"
              ? " (VM stopped)"
              : g.status === "failed"
              ? " (collection failed)"
              : ""
          }`,
        );
      }
      lines.push(`- Last check: ${g.timestamp ?? "-"}`);
      return lines.join("\n");
    };

    const md = [
      `# Fleet Report`,
      ``,
      `_Generated: ${new Date().toISOString()} · run ${
        ctx.workflowRunId.slice(0, 8)
      } · ${ctx.workflowStatus}_`,
      ``,
      `## Running VMs (${running.length})`,
      ``,
      table(running),
      ``,
      `**Total allocated:** ${memRun}GB RAM across ${running.length} running VMs`,
      ``,
      `## Stopped VMs (${stopped.length})`,
      ``,
      table(stopped),
      ``,
      `**Total idle capacity:** ${memStop}GB RAM across ${stopped.length} stopped VMs`,
      ``,
      `## Fleet Summary`,
      ``,
      `- **Running:** ${running.length}`,
      `- **Stopped:** ${stopped.length}`,
      `- **Total:** ${vms.length}`,
      `- **Active memory:** ${memRun}GB`,
      `- **Idle memory:** ${memStop}GB`,
      `- **Total provisioned:** ${memRun + memStop}GB`,
      ...(memory
        ? [
          `- **Oversubscription:** ${memory.committedGb}GB committed to running VMs on a ${memory.hostGb}GB host = **${memory.ratio}x** · ${memory.usedGb}GB actually in use (as of ${memory.usedAt.slice(0, 16).replace("T", " ")} UTC)`,
        ]
        : []),
      ``,
      `## Game Server Telemetry`,
      ``,
      ...(games.length
        ? games.map(gameSection).join("\n\n").split("\n")
        : ["_No game servers configured._"]),
      ``,
    ].join("\n");

    return {
      markdown: md,
      json: {
        running: running.map((v) => v.vmName),
        stopped: stopped.map((v) => v.vmName),
        memoryRunningGb: memRun,
        memoryStoppedGb: memStop,
        memory,
        games,
        steps: steps.map((s) => ({
          step: s.stepName,
          model: s.modelName,
          method: s.methodName,
          status: s.status,
        })),
      },
    };
  },
};
