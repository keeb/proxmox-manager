// @keeb/fleet-hygiene — renders the fleetPolicy.hygiene step of a run
// (weekly-review) as markdown: what in the fleet nothing manages, what has
// been stopped for weeks, and what looks half-built. Findings only; every
// deletion stays a human decision.

type Handle = { name: string; version: number };
type Step = {
  stepName: string;
  modelType: string;
  modelId: string;
  methodName: string;
  status: string;
  dataHandles?: Handle[];
};
type Finding = { severity: string; kind: string; vmName: string; detail: string };

/** The slice of the report context this report uses. */
interface ReportContext {
  stepExecutions: Step[];
  dataRepository: {
    getContent(modelType: string, modelId: string, name: string, version?: number): Promise<Uint8Array | null>;
  };
}

const dec = new TextDecoder();

const KIND_TITLE: Record<string, string> = {
  unnamed: "Unnamed VMs",
  "orphan-sandbox": "Sandboxes without a lease",
  "missing-vm": "Game behaviors pointing at missing VMs",
  unmanaged: "VMs nothing manages",
  "long-stopped": "Stopped for a long time",
};

export const report = {
  name: "@keeb/fleet-hygiene",
  description: "Fleet hygiene findings from fleetPolicy.hygiene (unmanaged, unnamed, long-stopped, orphaned sandboxes)",
  scope: "workflow",
  labels: ["fleet", "homelab"],
  execute: async (ctx: ReportContext) => {
    const step = ctx.stepExecutions.find((s) =>
      s.methodName === "hygiene" && s.status === "succeeded"
    );
    let h: {
      findings: Finding[];
      memory?: { totalGiB: number; usedGiB: number; committedGiB: number; ratio: number } | null;
      trackingSince: string | null;
      vmCount: number;
      stoppedGiB: number;
      timestamp: string;
    } | null = null;
    for (const d of step?.dataHandles ?? []) {
      const raw = await ctx.dataRepository.getContent(step!.modelType, step!.modelId, d.name, d.version);
      if (raw) h = JSON.parse(dec.decode(raw));
    }
    if (!h) {
      return { markdown: "# Fleet Hygiene\n\n_No hygiene step succeeded in this run._\n", json: { findings: [] } };
    }
    const byKind = new Map<string, Finding[]>();
    for (const f of h.findings) byKind.set(f.kind, [...(byKind.get(f.kind) ?? []), f]);
    const sections = Object.keys(KIND_TITLE).filter((k) => byKind.has(k)).map((k) =>
      [
        `## ${KIND_TITLE[k]} (${byKind.get(k)!.length})`,
        "",
        ...byKind.get(k)!.map((f) => `- ${f.severity === "warn" ? "⚠️ " : ""}**${f.vmName}**: ${f.detail}`),
        "",
      ].join("\n")
    );
    const warn = h.findings.filter((f) => f.severity === "warn").length;
    const md = [
      "# Fleet Hygiene",
      "",
      `_${h.timestamp} · ${h.vmCount} VMs · ${h.stoppedGiB} GiB allocated to stopped VMs · tracking since ${h.trackingSince?.slice(0, 10) ?? "-"}_`,
      "",
      h.findings.length ? `**${h.findings.length} findings, ${warn} need attention.**` : "**Clean: no findings.**",
      "",
      ...(h.memory
        ? [
          `**Memory:** ${h.memory.usedGiB}/${h.memory.totalGiB} GiB in use · ${h.memory.committedGiB} GiB maxmem committed to running VMs = **${h.memory.ratio}x** oversubscribed (admission budgets on observed working sets, not maxmem).`,
          "",
        ]
        : []),
      ...sections,
      "_Nothing here is deleted automatically. Verify the vmid before deleting: `swamp data query 'behavior(\"fleet\") && name == \"<vm>\"' --select '[attributes.vmid, attributes.status]'`._",
      "",
    ].join("\n");
    return {
      markdown: md,
      json: { findings: h.findings, warn, vmCount: h.vmCount, stoppedGiB: h.stoppedGiB, memory: h.memory ?? null },
    };
  },
};
