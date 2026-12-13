// Live check of the bot's swamp path, without Discord: discovery, a fleet
// query, and a read-only status-minecraft run with its step stream.
//   SWAMP_SERVE_URL=wss://… SWAMP_SERVER_TOKEN=… DENO_CERT=ca.pem deno task smoke [vm] [behavior]
import { discoverGameServers, fleetVms, gameServers } from "./commands.ts";
import { getWorkflow, queryData, runWorkflow } from "./swamp.ts";

const vmName = Deno.args[0] ?? "evolution";
const server = Deno.args[1] ?? "evolution-minecraft";

await discoverGameServers();
console.log("discovery:", Object.fromEntries([...gameServers()].map(([k, v]) => [k, v.behavior])));
console.log("fleet:", await fleetVms([...gameServers().keys()]));

const wf = await getWorkflow("status-minecraft");
console.log("status-minecraft steps:", wf.jobs.flatMap((j) => j.steps.map((s) => s.name)));
const t0 = Date.now();
const run = await runWorkflow("status-minecraft", { vmName, server }, (step, status) => {
  console.log(`  +${Date.now() - t0}ms ${status.padEnd(11)} ${step}`);
  return Promise.resolve();
});
console.log("run:", run);
console.log(
  "status record:",
  await queryData(
    `behavior("${server}") && name == "${vmName}"`,
    "attributes",
  ),
);
Deno.exit(run.ok ? 0 : 1);
