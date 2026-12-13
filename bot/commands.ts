import { Message } from "discord.js";
import { config } from "./config.ts";
import { hasRequiredRole } from "./access.ts";
import {
  accessDeniedEmbed,
  errorEmbed,
  helpEmbed,
  pendingEmbed,
  statusEmbed,
  type StepStatus,
  successEmbed,
  vmListEmbed,
  type WorkflowStep,
  workflowStepsEmbed,
} from "./formatting.ts";
import {
  type Actor,
  errorText,
  getBehavior,
  getWorkflow,
  queryData,
  runMethod,
  runWorkflow,
  searchBehaviors,
} from "./swamp.ts";
import { handleLink, handleUnlink, linkingEnabled } from "./link.ts";

type Verb = "start" | "stop" | "reboot" | "update" | "status" | "op" | "deop";

interface GameServer {
  vmName: string; // the behavior's literal serverName — also its fleet VM
  behavior: string; // per-server behavior (e.g. evolution-minecraft)
  game: GameType;
}

interface GameType {
  verbs: Verb[];
  /** The workflow (and its inputs) that performs a workflow verb on a server. */
  workflow(verb: Verb, server: GameServer): { name: string; inputs: Record<string, string> };
}

// Everything game-specific lives here; a new server of a known type needs only
// its behavior (with a literal serverName) and a `!list` to be picked up.
const GAME_TYPES: Record<string, GameType> = {
  // One workflow per verb (start-minecraft, …), told which behavior to drive.
  "@keeb/minecraft/server": {
    verbs: ["start", "stop", "reboot", "status", "op", "deop"],
    workflow: (verb, s) => ({
      name: `${verb}-minecraft`,
      inputs: { vmName: s.vmName, server: s.behavior },
    }),
  },
  // One container on a fleet VM (palworld, factorio, calamity): shared
  // *-docker-game workflows, told which behavior to drive.
  "@keeb/docker-game/server": {
    verbs: ["start", "stop", "reboot", "status", "update"],
    workflow: (verb, s) => ({
      name: `${verb}-docker-game`,
      inputs: { vmName: s.vmName, server: s.behavior },
    }),
  },
};

/** op/deop call the behavior method directly; everything else is a workflow. */
const PLAYER_VERBS = new Set<Verb>(["op", "deop"]);
const ALL_VERBS = new Set<string>(Object.values(GAME_TYPES).flatMap((g) => g.verbs));

let servers = new Map<string, GameServer>();

/**
 * Rebuild the server registry from the behaviors on serve. Runs at startup and
 * on `!list` — not per message.
 */
export async function discoverGameServers(): Promise<void> {
  const results = await searchBehaviors();
  const found = await Promise.all(
    results.filter((b) => GAME_TYPES[b.type]).map(async (b) => {
      const def = await getBehavior(b.name);
      const serverName = def.globalArguments?.serverName;
      // Templated serverNames (e.g. the generic minecraftGame) aren't a server.
      if (typeof serverName !== "string" || serverName.includes("${{")) return null;
      return { vmName: serverName, behavior: b.name, game: GAME_TYPES[b.type] };
    }),
  );
  servers = new Map(found.filter((s) => s !== null).map((s) => [s.vmName, s]));
  console.log(`[discovery] ${servers.size} server(s): ${[...servers.keys()].join(", ")}`);
}

async function getWorkflowSteps(workflowName: string, as: Actor): Promise<WorkflowStep[]> {
  const wf = await getWorkflow(workflowName, as);
  return wf.jobs.flatMap((job) =>
    job.steps.map((s) => ({ name: s.name, description: s.description || s.name }))
  );
}

/**
 * Run a workflow, ticking its steps off in one Discord message as serve
 * streams step events (`workflow.run`).
 */
async function runWorkflowWithProgress(
  message: Message,
  label: string,
  target: string,
  name: string,
  inputs: Record<string, string>,
): Promise<boolean> {
  const as = message.author.id;
  let steps: WorkflowStep[];
  try {
    steps = await getWorkflowSteps(name, as);
  } catch (err) {
    await message.reply({ embeds: [errorEmbed(label, target, errorText(err))] });
    return false;
  }

  const index = new Map(steps.map((s, i) => [s.name, i]));
  const statuses: StepStatus[] = steps.map(() => "pending");
  const render = (error?: string) => ({
    embeds: [workflowStepsEmbed(label, target, steps, statuses, error)],
  });
  const reply = await message.reply(render());

  const result = await runWorkflow(name, inputs, async (step, status) => {
    const i = index.get(step);
    if (i === undefined) return; // a nested run's step
    statuses[i] = status;
    await reply.edit(render()).catch(() => {});
  }, as);

  if (result.ok) statuses.fill("done");
  else if (!statuses.includes("failed")) {
    // Failed before/after any step reported (auth, evaluation): blame the first unfinished one.
    const i = statuses.findIndex((s) => s !== "done");
    statuses[i < 0 ? statuses.length - 1 : i] = "failed";
  }
  await reply.edit(render(result.error));
  return result.ok;
}

// ---------- fleet policy: holds and sandboxes (behavior fleetPolicy) ----------

const POLICY_COMMANDS = new Set(["hold", "spawn", "extend", "release", "sandboxes"]);
const LINK_COMMANDS = new Set(["link", "unlink"]);
const SANDBOX_PREFIX = "sbx-";
const MAX_HOURS = 72;

function hoursArg(raw: string | undefined, fallback: number): number | null {
  if (raw === undefined) return fallback;
  const h = Number(raw);
  return Number.isFinite(h) && h >= 0 && h <= MAX_HOURS ? h : null;
}

/** `sbx-<name>` from a user-typed name (letters, digits, dashes; ≤20 chars). */
function sandboxName(raw: string | undefined): string | null {
  const n = raw?.toLowerCase().replace(/^sbx-/, "").replace(/[^a-z0-9-]/g, "").slice(0, 20);
  return n ? `${SANDBOX_PREFIX}${n}` : null;
}

/** Run a fleetPolicy method and reply with a success line or the error. */
async function policyCall(
  message: Message,
  label: string,
  target: string,
  method: string,
  inputs: Record<string, string>,
  ok: string,
): Promise<void> {
  const reply = await message.reply({ embeds: [pendingEmbed(label, target)] });
  const result = await runMethod("fleetPolicy", method, inputs, message.author.id);
  if (result.ok) await reply.edit({ content: ok, embeds: [] });
  else await reply.edit({ embeds: [errorEmbed(label, target, result.error ?? "failed")] });
}

async function handlePolicy(message: Message, verb: string, arg?: string, extra?: string) {
  const p = config.commandPrefix;
  const who = message.author.username;
  if (verb === "sandboxes") {
    try {
      const results = await queryData<[string, string, string] | null>(
        `behavior("fleetPolicy") && specName == "lease" && attributes.state == "active"`,
        "[attributes.vmName, attributes.owner, attributes.expiresAt]",
        message.author.id,
      );
      const rows = results.filter((r) => r !== null).map(([vm, owner, exp]) =>
        `- **${vm}** (${owner}) expires <t:${Math.floor(Date.parse(exp) / 1000)}:R>`
      );
      await message.reply(rows.length ? rows.join("\n") : "No active sandboxes.");
    } catch (err) {
      await message.reply({ embeds: [errorEmbed("sandboxes", "fleet", errorText(err))] });
    }
    return;
  }
  if (verb === "hold") {
    const vmName = arg?.toLowerCase();
    const hours = hoursArg(extra, 4);
    if (!vmName || !servers.has(vmName) || hours === null) {
      await message.reply(
        `Usage: \`${p}hold <vm> [hours 0-${MAX_HOURS}]\`: keeps a game server from being idle-stopped (0 clears). ` +
          `Servers: ${[...servers.keys()].join(", ")}`,
      );
      return;
    }
    await policyCall(
      message,
      "hold",
      vmName,
      "hold",
      { vmName, hours: String(hours), by: who },
      hours
        ? `🔒 **${vmName}** won't be idle-stopped for ${hours}h.`
        : `🔓 Hold on **${vmName}** cleared.`,
    );
    return;
  }
  const vmName = sandboxName(arg);
  const hours = hoursArg(extra, verb === "release" ? 0 : 4);
  if (!vmName || hours === null || (verb === "spawn" && hours === 0)) {
    await message.reply(
      `Usage: \`${p}spawn <name> [hours]\` · \`${p}extend <name> [hours]\` · \`${p}release <name>\` (1-${MAX_HOURS}h; VMs are named sbx-<name>)`,
    );
    return;
  }
  if (verb === "spawn") {
    const ok = await runWorkflowWithProgress(message, "spawn", vmName, "spawn-sandbox", {
      vmName,
      hours: String(hours),
      owner: who,
    });
    if (ok) {
      const ip = await queryData<string | null>(
        `behavior("fleet") && name == "${vmName}"`,
        "attributes.ip",
        message.author.id,
      ).then((r) => r[0]).catch(() => null);
      await message.reply(
        `🧪 **${vmName}** is up${ip ? ` at \`${ip}\`` : ""} for ${hours}h. ` +
          `\`${p}extend ${vmName.slice(SANDBOX_PREFIX.length)} <hours>\` to keep it, ` +
          `\`${p}release ${
            vmName.slice(SANDBOX_PREFIX.length)
          }\` to delete it at the next hourly sweep.`,
      );
    }
    return;
  }
  if (verb === "extend") {
    await policyCall(message, "extend", vmName, "lease", {
      vmName,
      hours: String(hours),
      mode: "extend",
      owner: who,
    }, `⏳ **${vmName}** lease extended by ${hours}h.`);
    return;
  }
  // release: expire now; reap-sandboxes deletes it within the hour
  await policyCall(message, "release", vmName, "lease", {
    vmName,
    hours: "0",
    mode: "set",
    owner: who,
  }, `🗑️ **${vmName}** released, so it'll be deleted at the next hourly sweep.`);
}

/** `!status`: run the status workflow, then read the record it wrote. */
async function showStatus(message: Message, server: GameServer): Promise<void> {
  const reply = await message.reply({ embeds: [pendingEmbed("status", server.vmName)] });
  const { name, inputs } = server.game.workflow("status", server);
  const as = message.author.id;
  const run = await runWorkflow(name, inputs, undefined, as);
  if (!run.ok) {
    await reply.edit({ embeds: [errorEmbed("status", server.vmName, run.error ?? "failed")] });
    return;
  }
  try {
    // The `<vm>` record: status writes it as spec `server`, collect-game-metrics
    // as `metrics` (same attributes); its latest version is the freshest reading.
    const [status] = await queryData<Parameters<typeof statusEmbed>[1]>(
      `behavior("${server.behavior}") && name == "${server.vmName}"`,
      "attributes",
      as,
    );
    if (!status) throw new Error(`no status record for ${server.behavior}`);
    await reply.edit({ embeds: [statusEmbed(server.vmName, status)] });
  } catch (err) {
    await reply.edit({ embeds: [errorEmbed("status", server.vmName, errorText(err))] });
  }
}

/** `!op` / `!deop`: the behavior method, with a sanitized player name. */
async function setOperator(message: Message, verb: Verb, server: GameServer, player?: string) {
  const playerName = player?.replace(/[^a-zA-Z0-9_]/g, "");
  if (!playerName) {
    await message.reply(
      `Usage: \`${config.commandPrefix}${verb} <vm> <player>\` (letters, numbers, underscores)`,
    );
    return;
  }
  const target = `${server.vmName} ${playerName}`;
  const reply = await message.reply({ embeds: [pendingEmbed(verb, target)] });
  const result = await runMethod(server.behavior, verb, { playerName }, message.author.id);
  await reply.edit({
    embeds: [
      result.ok ? successEmbed(verb, target) : errorEmbed(verb, target, result.error ?? "failed"),
    ],
  });
}

/** `!list`: refresh the fleet and the server registry, then show the game VMs. */
async function listServers(message: Message): Promise<void> {
  const reply = await message.reply({ embeds: [pendingEmbed("list", "game servers")] });
  const as = message.author.id;
  try {
    const sync = await runWorkflow("sync-fleet", {}, undefined, as);
    if (!sync.ok) throw new Error(sync.error);
    await discoverGameServers();
    const vms = await fleetVms([...servers.keys()], as);
    await reply.edit({ embeds: [vmListEmbed(vms)] });
  } catch (err) {
    await reply.edit({ embeds: [errorEmbed("list", "game servers", errorText(err))] });
  }
}

/** The fleet records (vmid, status) of the named VMs. */
export async function fleetVms(names: string[], as?: Actor) {
  const rows = await queryData<[string, number, string] | null>(
    `behavior("fleet") && name in ${JSON.stringify(names)}`,
    "[name, attributes.vmid, attributes.status]",
    as,
  );
  return rows.filter((r) => r !== null).map(([name, vmid, status]) => ({ name, vmid, status }));
}

/** The registry `discoverGameServers` built, for diagnostics. */
export function gameServers(): ReadonlyMap<string, { behavior: string }> {
  return servers;
}

export async function handleMessage(message: Message): Promise<void> {
  if (message.author.bot) return;
  if (!message.content.startsWith(config.commandPrefix)) return;

  // Only respond in #clankers
  const channelName = "name" in message.channel ? message.channel.name : undefined;
  if (channelName && channelName !== "clankers") return;

  const [command, vmArg, player] = message.content.slice(config.commandPrefix.length).trim()
    .split(/\s+/);
  const verb = command?.toLowerCase();
  const isCommand = verb === "help" || verb === "list" || ALL_VERBS.has(verb) ||
    POLICY_COMMANDS.has(verb) || LINK_COMMANDS.has(verb);
  if (!isCommand) return;
  console.log(`[cmd] ${message.author.tag} in #${channelName ?? "DM"}: ${message.content}`);

  if (verb === "help") {
    await message.reply({ embeds: [helpEmbed(config.commandPrefix, linkingEnabled)] });
    return;
  }
  if (!hasRequiredRole(message.member, config.requiredRole)) {
    await message.reply({ embeds: [accessDeniedEmbed(config.requiredRole)] });
    return;
  }
  if (verb === "link") return await handleLink(message);
  if (verb === "unlink") return await handleUnlink(message);
  if (verb === "list") return await listServers(message);
  if (POLICY_COMMANDS.has(verb)) return await handlePolicy(message, verb, vmArg, player);

  const vmName = vmArg?.toLowerCase();
  if (!vmName) {
    await message.reply(`Usage: \`${config.commandPrefix}${verb} <vm>\``);
    return;
  }
  const server = servers.get(vmName);
  if (!server) {
    await message.reply(
      `Unknown server: **${vmName}**. Available: ${[...servers.keys()].join(", ") || "none"} ` +
        `(\`${config.commandPrefix}list\` refreshes)`,
    );
    return;
  }
  const v = verb as Verb;
  if (!server.game.verbs.includes(v)) {
    await message.reply(
      `**${vmName}** doesn't support \`${v}\`. Available: ${server.game.verbs.join(", ")}`,
    );
    return;
  }

  if (v === "status") return await showStatus(message, server);
  if (PLAYER_VERBS.has(v)) return await setOperator(message, v, server, player);
  const { name, inputs } = server.game.workflow(v, server);
  // `!start <vm> force` boots past RAM admission (fleetPolicy.admit)
  if (v === "start" && player?.toLowerCase() === "force") inputs.force = "true";
  await runWorkflowWithProgress(message, v, server.vmName, name, inputs);
}
