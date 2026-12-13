import { Client, GatewayIntentBits } from "discord.js";
import { config, requireEnv } from "./config.ts";
import { discoverGameServers, handleMessage } from "./commands.ts";
import { linkingEnabled } from "./link.ts";

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

client.once("clientReady", () => {
  console.log(`Logged in as ${client.user?.tag}`);
  console.log(`Prefix: ${config.commandPrefix}`);
  console.log(`Required role: ${config.requiredRole}`);
  console.log(`swamp: ${config.swampServeUrl}, account linking ${linkingEnabled ? "on" : "off"}`);
  // A failed discovery (serve down) leaves the registry empty; `!list` retries.
  discoverGameServers().catch((err) => console.error("[discovery] failed:", err));
});

client.on("messageCreate", (message) => {
  handleMessage(message).catch((err) => {
    console.error("Error handling message:", err);
  });
});

client.login(requireEnv("DISCORD_TOKEN"));
