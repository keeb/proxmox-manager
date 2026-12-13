// The one way the bot talks to swamp: serve's WebSocket protocol through
// swamp's own client library. No CLI, no repo, no datastore on the bot host.
//
// Every call takes an optional Discord user id. A user who linked their
// swamp-club account (`!link`) acts as themselves through a delegated token —
// their grants ∩ the integration ceiling ∩ what they consented to. Everyone
// else goes through the bot's own token (user:discord-bot, grants/discord-bot.yaml).
import {
  type DataQueryReply,
  type ModelGetReply,
  type ModelSearchItem,
  type ModelSearchReply,
  SwampClient,
  SwampClientError,
  SwampHttpError,
  type WorkflowGetData,
  type WorkflowGetReply,
} from "@swamp-club/swamp-lib";
import { config } from "./config.ts";
import { delegatedTokens } from "./link.ts";

/** The bot's own connection: long-lived, reconnects on the next call. */
const botClient = new SwampClient(config.swampServeUrl, { token: config.swampToken });

/** Discord user id the call acts for; undefined = the bot itself. */
export type Actor = string | undefined;

/**
 * Run `fn` on the actor's client. A linked user gets a short-lived client
 * on a fresh access token (serve closes a delegated socket when its token
 * expires); a refused handshake refreshes once and tries again.
 */
async function withClient<T>(actor: Actor, fn: (c: SwampClient) => Promise<T>): Promise<T> {
  const tokens = actor ? await delegatedTokens(actor) : null;
  if (!tokens) return await fn(botClient);

  let token = await tokens.accessToken();
  for (let attempt = 0;; attempt++) {
    const client = new SwampClient(config.swampServeUrl, { token });
    try {
      await client.connect();
    } catch (err) {
      client.close();
      const refreshed = attempt === 0 && /\b401\b/.test(String(err))
        ? await tokens.unauthorized(token)
        : null;
      if (!refreshed) throw err;
      token = refreshed;
      continue;
    }
    try {
      return await fn(client);
    } finally {
      client.close();
    }
  }
}

// ---------- reads ----------

/** `model.search`: every behavior the actor may read. */
export async function searchBehaviors(as?: Actor): Promise<ModelSearchItem[]> {
  const reply = await withClient(as, (c) => c.request<ModelSearchReply>("model.search", {}));
  return reply.data.results;
}

/** `model.get`: a behavior with its (redacted) globalArguments. */
export async function getBehavior(name: string, as?: Actor) {
  const reply = await withClient(
    as,
    (c) => c.request<ModelGetReply>("model.get", { modelIdOrName: name }),
  );
  return reply.data;
}

/** `workflow.get`: jobs and steps, for the progress embed. */
export async function getWorkflow(name: string, as?: Actor): Promise<WorkflowGetData> {
  const reply = await withClient(
    as,
    (c) => c.request<WorkflowGetReply>("workflow.get", { workflowIdOrName: name }),
  );
  return reply.data;
}

/**
 * `data.query` with a `select`: one projected value per matching (latest)
 * record. A list select (`[a, b]`) yields arrays, a scalar select values.
 */
export async function queryData<T = unknown>(
  predicate: string,
  select: string,
  as?: Actor,
): Promise<T[]> {
  const reply = await withClient(
    as,
    (c) => c.request<DataQueryReply>("data.query", { predicate, select }),
  );
  const p = reply.data.projected;
  if (!p) return [];
  return (p.shape === "scalar" ? p.values : p.rows) as T[];
}

// ---------- runs ----------

export type StepStatus = "in_progress" | "done" | "failed";

export interface RunOutcome {
  ok: boolean;
  /** swamp's error text when !ok */
  error?: string;
}

/**
 * `workflow.run` as a stream: `onStep` sees each step of the run as serve
 * reports it (awaited, so callers can serialize UI edits with the stream).
 */
export async function runWorkflow(
  name: string,
  inputs: Record<string, string>,
  onStep?: (step: string, status: StepStatus) => Promise<void>,
  as?: Actor,
): Promise<RunOutcome> {
  const errors: string[] = [];
  try {
    return await withClient(as, async (c) => {
      for await (const e of c.workflowRunStream({ workflowIdOrName: name, inputs })) {
        switch (e.kind) {
          case "step_started":
            await onStep?.(e.stepId, "in_progress");
            break;
          case "step_completed":
          case "step_skipped":
            await onStep?.(e.stepId, "done");
            break;
          case "step_failed":
            if (!e.allowedFailure) errors.push(`${e.stepId}: ${e.error}`);
            await onStep?.(e.stepId, e.allowedFailure ? "done" : "failed");
            break;
          case "completed": {
            const ok = e.run.status === "succeeded";
            const stepErrors = e.run.jobs.flatMap((j) => j.steps)
              .filter((s) => s.error && !s.allowedFailure).map((s) => `${s.name}: ${s.error}`);
            const error = [...new Set([...errors, ...stepErrors])].join("\n");
            console.log(`[swamp] workflow ${name} (${e.run.id}): ${e.run.status}`);
            return ok ? { ok } : { ok, error: error || `run ${e.run.status}` };
          }
          case "cancelled":
            return { ok: false, error: `run cancelled${e.reason ? `: ${e.reason}` : ""}` };
          case "suspended":
            return { ok: false, error: `run ${e.run.id} is waiting at ${e.stepId}: ${e.prompt}` };
        }
      }
      return { ok: false, error: "serve ended the run's stream without a result" };
    });
  } catch (err) {
    console.log(`[swamp] workflow ${name}: failed`);
    return { ok: false, error: [...errors, errorText(err)].join("\n") };
  }
}

/** `model.method.run`: a behavior method, settled when it completes. */
export async function runMethod(
  behavior: string,
  method: string,
  inputs: Record<string, string>,
  as?: Actor,
): Promise<RunOutcome> {
  try {
    const run = await withClient(
      as,
      (c) => c.modelMethodRun({ modelIdOrName: behavior, methodName: method, inputs }),
    );
    console.log(`[swamp] ${behavior}.${method}: ${run.status}`);
    return run.status === "failed" ? { ok: false, error: `${method} failed` } : { ok: true };
  } catch (err) {
    console.log(`[swamp] ${behavior}.${method}: failed`);
    return { ok: false, error: errorText(err) };
  }
}

/** A readable, bounded error message (the tail is where the cause sits). */
export function errorText(err: unknown): string {
  let text = err instanceof Error ? err.message : String(err);
  if (
    (err instanceof SwampClientError || err instanceof SwampHttpError) &&
    err.code === "consent_required"
  ) {
    text += `\nYour swamp link doesn't cover this: run \`${config.commandPrefix}link\` again.`;
  }
  return text.trim().slice(-1000) || "swamp failed with no message";
}
