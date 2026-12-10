import { load } from "jsr:@std/dotenv";
await load({ export: true });

function requireEnv(name: string): string {
  const value = Deno.env.get(name);
  if (!value) {
    console.error(`Missing required environment variable: ${name}`);
    Deno.exit(1);
  }
  return value;
}

// The bot's swamp CLI is a thin client of the control plane (swamp serve on
// swampctl): every command executes there as the bot's token principal.
// There is no local repo or datastore — fail fast if serve isn't configured.
requireEnv("SWAMP_SERVE_URL");
requireEnv("SWAMP_SERVER_TOKEN");

export const config = {
  discordToken: requireEnv("DISCORD_TOKEN"),
  requiredRole: Deno.env.get("REQUIRED_ROLE") || "proxmox-admin",
  commandPrefix: Deno.env.get("COMMAND_PREFIX") || "!",
};
