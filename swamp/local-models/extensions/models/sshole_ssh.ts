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
import type { MethodContext, MethodResult } from "./lib/context.ts";
import { SSH_OPTS } from "./lib/ssh.ts";
// swamp has no import specifier for another extension's modules, so reuse the
// pulled package's probe by path (installed from the lockfile; manifest dependency).
import {
  DEFAULT_TIMEOUT_MS,
  runArgv,
  scanTarget,
} from "../../../.swamp/pulled-extensions/@swamp/cve/sshole/models/_lib/transport.ts";

const TargetSchema = z.object({
  name: z.string().describe("Label for the result (e.g. fleet VM name)"),
  host: z.string().describe("SSH hostname or IP"),
  user: z.string().default("root").describe(
    "SSH user (root to enumerate '*' accounts)",
  ),
});

const ScanHostsArgs = z.object({
  targets: z.array(TargetSchema).min(1).describe("Hosts to scan"),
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
        arguments: ScanHostsArgs,
        execute: async (
          args: z.infer<typeof ScanHostsArgs>,
          ctx: MethodContext<unknown>,
        ): Promise<MethodResult> => {
          const handles = [];
          const failures: string[] = [];
          for (const t of args.targets) {
            if (
              !/^[A-Za-z0-9._-]+$/.test(t.user) ||
              !/^[A-Za-z0-9.:_-]+$/.test(t.host)
            ) {
              failures.push(`${t.name}: refusing unsafe host/user`);
              continue;
            }
            const runner = (script: string, timeoutMs = DEFAULT_TIMEOUT_MS) =>
              runArgv(
                [
                  "ssh",
                  "-o",
                  "BatchMode=yes",
                  ...SSH_OPTS,
                  `${t.user}@${t.host}`,
                  "sh",
                  "-s",
                ],
                timeoutMs,
                script,
              );
            try {
              const status = await scanTarget(runner, `${t.name} (${t.host})`);
              ctx.logger.info(
                "{name} ({host}): {verdict} [{risk}] — {summary}",
                {
                  name: t.name,
                  host: t.host,
                  verdict: status.verdict,
                  risk: status.riskLevel,
                  summary: status.summary,
                },
              );
              handles.push(
                await ctx.writeResource(
                  "status",
                  safeInstance(t.name),
                  status as unknown as Record<string, unknown>,
                ),
              );
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              ctx.logger.warning("{name} ({host}): scan FAILED — {msg}", {
                name: t.name,
                host: t.host,
                msg,
              });
              failures.push(`${t.name}: ${msg}`);
            }
          }
          if (handles.length === 0) {
            throw new Error(`All scans failed:\n${failures.join("\n")}`);
          }
          if (failures.length) {
            ctx.logger.warning("Failed targets:\n{failures}", {
              failures: failures.join("\n"),
            });
          }
          return { dataHandles: handles };
        },
      },
    },
  ],
};
