// Environment comes from the container's env file (written by the deploy-bot
// workflow); there is no dotenv loading here.
export function requireEnv(name: string): string {
  const value = Deno.env.get(name);
  if (!value) {
    console.error(`Missing required environment variable: ${name}`);
    Deno.exit(1);
  }
  return value;
}

// The bot is a client of the control plane (swamp serve on swampctl), speaking
// serve's WebSocket protocol through @swamp-club/swamp-lib. There is no local
// repo, datastore or swamp binary — fail fast if serve isn't configured.
// DENO_CERT points Deno's TLS (WebSocket and fetch) at the swampctl CA.
export const config = {
  swampServeUrl: requireEnv("SWAMP_SERVE_URL"),
  swampToken: requireEnv("SWAMP_SERVER_TOKEN"),
  /** `swi1.…` from `swamp access integration register discord-bot`; unset → no `!link` */
  integrationCredential: Deno.env.get("BOT_INTEGRATION_CREDENTIAL") || undefined,
  /** delegated tokens per Discord user; a mounted path so links survive restarts */
  stateDir: Deno.env.get("BOT_STATE_DIR") || "/opt/proxmox-manager/bot/state",
  requiredRole: Deno.env.get("REQUIRED_ROLE") || "homie",
  commandPrefix: Deno.env.get("COMMAND_PREFIX") || "!",
};
