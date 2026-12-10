/**
 * Extends `@swamp/cve/sshole` with `scanHosts` — runs the package's own
 * read-only probe on remote hosts over SSH (the base type only does local and
 * Docker targets). Fan-out: one method run scans every target and writes one
 * `status` resource per host, named after the target.
 *
 * The probe is fed on stdin to `sh -s`, exactly as the base type does it
 * locally; it never logs in with a password and changes nothing on the host.
 */
import { z } from "npm:zod@4";
import {
  DEFAULT_TIMEOUT_MS,
  runArgv,
  scanTarget,
} from "../../../.swamp/pulled-extensions/@swamp/cve/sshole/models/_lib/transport.ts";

const TargetSchema = z.object({
  name: z.string().describe("Label for the result (e.g. fleet VM name)"),
  host: z.string().describe("SSH hostname or IP"),
  user: z.string().default("root").describe("SSH user (root to enumerate '*' accounts)"),
});

function safeInstance(label: string): string {
  return label.replace(/[^A-Za-z0-9._-]/g, "_").replace(/\.\./g, "_");
}

export const extension = {
  type: "@swamp/cve/sshole",
  methods: [
    {
      scanHosts: {
        description:
          "Scan remote hosts over SSH for the *sshole OpenSSH musl password bypass (read-only probe, one status per host)",
        arguments: z.object({
          targets: z.array(TargetSchema).min(1).describe("Hosts to scan"),
        }),
        // deno-lint-ignore no-explicit-any
        execute: async (args: any, context: any) => {
          const handles = [];
          const failures: string[] = [];
          for (const t of args.targets) {
            const user = t.user ?? "root";
            if (!/^[A-Za-z0-9._-]+$/.test(user) || !/^[A-Za-z0-9.:_-]+$/.test(t.host)) {
              failures.push(`${t.name}: refusing unsafe host/user`);
              continue;
            }
            const runner = (script: string, timeoutMs = DEFAULT_TIMEOUT_MS) =>
              runArgv(
                [
                  "ssh",
                  "-o", "BatchMode=yes",
                  "-o", "StrictHostKeyChecking=no",
                  "-o", "UserKnownHostsFile=/dev/null",
                  "-o", "ConnectTimeout=10",
                  `${user}@${t.host}`,
                  "sh", "-s",
                ],
                timeoutMs,
                script,
              );
            try {
              const status = await scanTarget(runner, `${t.name} (${t.host})`);
              context.logger.info(
                `${t.name} (${t.host}): ${status.verdict} [${status.riskLevel}] — ${status.summary}`,
              );
              handles.push(
                await context.writeResource("status", safeInstance(t.name), status),
              );
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              context.logger.info(`${t.name} (${t.host}): scan FAILED — ${msg}`);
              failures.push(`${t.name}: ${msg}`);
            }
          }
          if (handles.length === 0) {
            throw new Error(`All scans failed:\n${failures.join("\n")}`);
          }
          if (failures.length) {
            context.logger.info(`Failed targets:\n${failures.join("\n")}`);
          }
          return { dataHandles: handles };
        },
      },
    },
  ],
};
