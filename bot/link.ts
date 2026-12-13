// Per-person actions: the bot is a swamp integration (`discord-bot`), and a
// Discord user who runs `!link` consents on swamp-club to let it act as them.
// Their commands then run with their delegated token — their own grants,
// narrowed by the ceiling below — and show up as them in swamp's audit trail.
// Without BOT_INTEGRATION_CREDENTIAL none of this is active and every command
// runs as user:discord-bot.
import {
  type CeilingDocument,
  DelegatedTokens,
  type DelegatedTokenSet,
  SwampHttpError,
  SwampIntegrationClient,
  type TokenSource,
  type TokenStore,
} from "@swamp-club/swamp-lib";
import type { Message } from "discord.js";
import { config } from "./config.ts";

/**
 * What the bot may do for a linked person: the run/read set of
 * swamp/grants/discord-bot.yaml, no vault or access. The integration's
 * registered ceiling must be at least this (see the register command in
 * the bot's README); keep the two in step.
 */
export const RUN_WORKFLOWS = [
  "start-minecraft",
  "stop-minecraft",
  "reboot-minecraft",
  "status-minecraft",
  "start-docker-game",
  "stop-docker-game",
  "reboot-docker-game",
  "status-docker-game",
  "update-docker-game",
  "sync-fleet",
  "spawn-sandbox",
];
export const RUN_BEHAVIORS = [
  "evolution-minecraft",
  "allthemonsMinecraft",
  "infinityMinecraft",
  "fleetPolicy",
];
const LINK_CEILING: CeilingDocument = {
  version: 1,
  ceiling: [
    { actions: ["read"], resource: "workflow:*" },
    { actions: ["read"], resource: "model:*" },
    { actions: ["read"], resource: "data:*" },
    ...RUN_WORKFLOWS.map((w) => ({ actions: ["read", "run"], resource: `workflow:${w}` })),
    ...RUN_BEHAVIORS.map((b) => ({ actions: ["read", "run"], resource: `model:${b}` })),
  ],
};

const integration = config.integrationCredential
  ? new SwampIntegrationClient(config.swampServeUrl.replace(/^ws/, "http"), {
    credential: config.integrationCredential,
  })
  : null;

export const linkingEnabled = integration !== null;

// ---------- persistence: one JSON file under the mounted state dir ----------

interface LinkState {
  /** Discord user id → delegation id */
  users: Record<string, string>;
  /** delegation id → tokens (the refresh token is a secret: file is 0600) */
  tokens: Record<string, DelegatedTokenSet>;
}

const STATE_FILE = `${config.stateDir}/delegations.json`;
let state: LinkState | null = null;
let writing: Promise<void> = Promise.resolve();

async function load(): Promise<LinkState> {
  if (state) return state;
  try {
    state = JSON.parse(await Deno.readTextFile(STATE_FILE)) as LinkState;
  } catch (err) {
    if (!(err instanceof Deno.errors.NotFound)) throw err;
    state = { users: {}, tokens: {} };
  }
  return state;
}

/** Serialized, atomic (tmp + rename) writes of the whole state. */
function persist(): Promise<void> {
  writing = writing.catch(() => {}).then(async () => {
    await Deno.mkdir(config.stateDir, { recursive: true, mode: 0o700 });
    const tmp = `${STATE_FILE}.tmp`;
    await Deno.writeTextFile(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    await Deno.rename(tmp, STATE_FILE);
  });
  return writing;
}

const store: TokenStore = {
  load: async (id) => (await load()).tokens[id] ?? null,
  save: async (id, set) => {
    (await load()).tokens[id] = { ...set };
    await persist();
  },
};

async function forget(userId: string): Promise<void> {
  const s = await load();
  const id = s.users[userId];
  if (!id) return;
  delete s.users[userId];
  delete s.tokens[id];
  sources.delete(userId);
  await persist();
}

// ---------- tokens for a command ----------

const sources = new Map<string, TokenSource>();

/**
 * The user's delegated token source, refreshed by DelegatedTokens before it
 * expires; null when linking is off or they never linked (→ the bot's token).
 * A link that has ended is forgotten, with a message telling them to relink.
 */
export async function delegatedTokens(userId: string): Promise<TokenSource | null> {
  if (!integration) return null;
  const delegationId = (await load()).users[userId];
  if (!delegationId) return null;
  const cached = sources.get(userId);
  if (cached) return cached;

  const tokens = new DelegatedTokens({
    integration,
    store,
    delegationId,
    onTokenEvent: (e) => {
      if (e.kind === "save_failed") console.error(`[link] saving ${e.delegationId}:`, e.error);
    },
  });
  const ended = async (err: unknown): Promise<never> => {
    if (err instanceof SwampHttpError && err.linkEnded) {
      await forget(userId);
      throw new Error(
        `Your swamp link has ended. Run \`${config.commandPrefix}link\` to link again ` +
          `(until then your commands run as the bot).`,
      );
    }
    throw err;
  };
  const source: TokenSource = {
    accessToken: (o) => tokens.accessToken(o).catch(ended),
    unauthorized: (refused, o) => tokens.unauthorized(refused, o).catch(ended),
  };
  sources.set(userId, source);
  return source;
}

// ---------- !link / !unlink ----------

/** swamp-club / serve refusals of a link start, in words for a Discord user. */
const LINK_REFUSALS: Record<string, string> = {
  links_require_plan:
    "swamp-club only links accounts for a collective with an active trial or paid plan.",
  links_require_collective_client:
    "This swamp serve isn't registered with a collective's swamp-club client, so swamp-club won't link accounts to it yet.",
  links_not_enabled: "swamp-club doesn't offer account links for this serve yet.",
  club_unavailable: "swamp-club can't be reached right now. Try again later.",
  club_busy: "swamp-club is busy. Try again in a minute.",
  team_not_ready: "swamp serve is mid-upgrade. Try again shortly.",
  ceiling_too_wide:
    "The bot asks for more than its swamp integration allows; an admin needs to widen the integration's ceiling.",
  invalid_client: "The bot's swamp integration credential was refused (revoked?).",
};

function linkError(err: unknown): string {
  if (err instanceof SwampHttpError) {
    const known = LINK_REFUSALS[err.code];
    return known ? `${known} (\`${err.code}\`)` : `swamp refused the link: ${err.message}`;
  }
  return `Linking failed: ${err instanceof Error ? err.message : String(err)}`;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * `!link`: start a delegation link, DM the consent URL to the person only,
 * poll until they consent (or it expires), and keep the tokens.
 */
export async function handleLink(message: Message): Promise<void> {
  if (!integration) {
    await message.reply("Account linking isn't set up on this bot; commands run as the bot.");
    return;
  }
  if (!message.guild) {
    await message.reply(`Run \`${config.commandPrefix}link\` in the server, not in a DM.`);
    return;
  }
  const user = message.author;
  let link;
  try {
    link = await integration.startLink({
      external: {
        platform: "discord",
        teamId: message.guild.id,
        userId: user.id,
        display: user.globalName ?? user.username,
        workspace: message.guild.name,
      },
      ceiling: LINK_CEILING,
    });
  } catch (err) {
    console.error("[link] start refused:", err);
    await message.reply(linkError(err));
    return;
  }

  // The consent URL goes to the person only, never into the channel.
  const minutes = Math.max(1, Math.round(link.expiresIn / 60));
  try {
    await user.send(
      `Open this to let the bot act as you in swamp (only your grants, only game commands). ` +
        `It expires in ${minutes} min:\n${link.consentUrl}`,
    );
  } catch {
    await message.reply("I couldn't DM you the link. Allow DMs from this server and try again.");
    return;
  }
  await message.reply("Check your DMs to finish linking.");

  const deadline = Date.now() + link.expiresIn * 1000;
  let interval = link.interval;
  while (Date.now() < deadline) {
    await sleep(Math.max(1, interval) * 1000);
    let outcome;
    try {
      outcome = await integration.redeemLink(link);
    } catch (err) {
      console.error("[link] redeem failed:", err);
      await user.send(linkError(err)).catch(() => {});
      return;
    }
    switch (outcome.kind) {
      case "pending":
        interval = outcome.intervalSeconds || interval;
        continue;
      case "issued": {
        const s = await load();
        const old = s.users[user.id];
        if (old && old !== outcome.tokens.delegationId) delete s.tokens[old];
        s.users[user.id] = outcome.tokens.delegationId;
        s.tokens[outcome.tokens.delegationId] = outcome.tokens;
        sources.delete(user.id);
        await persist();
        const who = outcome.person.username ? ` as **${outcome.person.username}**` : "";
        console.log(`[link] ${user.tag} linked (${outcome.tokens.delegationId})`);
        await user.send(`Linked${who}. Your bot commands now run as you in swamp.`)
          .catch(() => {});
        return;
      }
      case "refused":
        await user.send(`The link was refused: ${outcome.reason}.`).catch(() => {});
        return;
      case "ended":
        await user.send(`The link ended before it finished: ${outcome.cause}.`).catch(() => {});
        return;
      case "already_redeemed":
        return;
    }
  }
  await user.send(`The link expired. Run \`${config.commandPrefix}link\` to try again.`)
    .catch(() => {});
}

/** `!unlink`: end the delegation on serve (and swamp-club) and drop the tokens. */
export async function handleUnlink(message: Message): Promise<void> {
  const s = integration ? await load() : null;
  const id = s?.users[message.author.id];
  if (!integration || !s || !id) {
    await message.reply("You have no swamp link; your commands run as the bot.");
    return;
  }
  try {
    const tokens = s.tokens[id];
    if (tokens) await integration.endLink(tokens.refreshToken);
  } catch (err) {
    if (!(err instanceof SwampHttpError && err.linkEnded)) {
      await message.reply(linkError(err));
      return;
    }
  }
  await forget(message.author.id);
  await message.reply("Unlinked. Your commands run as the bot again.");
}
