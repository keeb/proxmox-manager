// @keeb/player-digest — renders the fleetPolicy.digest step of a run
// (weekly-review): who played, how long, and how much of each server's
// uptime had anyone on it.

type Handle = { name: string; version: number };
type Step = {
  stepName: string;
  modelType: string;
  modelId: string;
  methodName: string;
  status: string;
  dataHandles?: Handle[];
};
type Digest = {
  from: string;
  to: string;
  servers: { server: string; vmName: string; upHours: number; activeHours: number; peakOnline: number; players: number }[];
  players: { player: string; hours: number; sessions: number; servers: string[] }[];
  totalSessions: number;
  trackedDays: number;
};

/** The slice of the report context this report uses. */
interface ReportContext {
  stepExecutions: Step[];
  dataRepository: {
    getContent(modelType: string, modelId: string, name: string, version?: number): Promise<Uint8Array | null>;
  };
}

const dec = new TextDecoder();

export const report = {
  name: "@keeb/player-digest",
  description: "Player sessions and per-server active vs. up time from fleetPolicy.digest",
  scope: "workflow",
  labels: ["games", "homelab"],
  execute: async (ctx: ReportContext) => {
    const step = ctx.stepExecutions.find((s) =>
      s.methodName === "digest" && s.status === "succeeded"
    );
    let d: Digest | null = null;
    for (const h of step?.dataHandles ?? []) {
      const raw = await ctx.dataRepository.getContent(step!.modelType, step!.modelId, h.name, h.version);
      if (raw) d = JSON.parse(dec.decode(raw));
    }
    if (!d) {
      return { markdown: "# Player Digest\n\n_No digest step succeeded in this run._\n", json: {} };
    }
    const pct = (a: number, u: number) => (u > 0 ? `${Math.round((a / u) * 100)}%` : "-");
    const serverRows = d.servers.map((s) =>
      `| ${s.vmName} | ${s.upHours}h | ${s.activeHours}h | ${pct(s.activeHours, s.upHours)} | ${s.peakOnline} | ${s.players} |`
    );
    const playerRows = d.players.map((p) => `| ${p.player} | ${p.hours}h | ${p.sessions} | ${p.servers.join(", ")} |`);
    const totalUp = d.servers.reduce((n, s) => n + s.upHours, 0);
    const totalActive = d.servers.reduce((n, s) => n + s.activeHours, 0);
    const md = [
      "# Player Digest",
      "",
      `_${d.from.slice(0, 10)} → ${d.to.slice(0, 10)} · ${d.trackedDays} day(s) tracked · ${d.totalSessions} sessions_`,
      "",
      d.players.length ? `**${d.players.length} players · servers were up ${Math.round(totalUp)}h, with someone on for ${Math.round(totalActive)}h (${pct(totalActive, totalUp)}).**` : "**Nobody played this week.**",
      "",
      "## Players",
      "",
      ...(playerRows.length ? ["| Player | Time | Sessions | Servers |", "|:--|--:|--:|:--|", ...playerRows] : ["_none_"]),
      "",
      "## Servers",
      "",
      ...(serverRows.length
        ? ["| Server | Up | Active | Utilisation | Peak | Players |", "|:--|--:|--:|--:|--:|--:|", ...serverRows]
        : ["_no tracked servers_"]),
      "",
      "_Up = game server running; Active = at least one player online. The idle reaper closes most of the gap._",
      "",
    ].join("\n");
    return { markdown: md, json: d };
  },
};
