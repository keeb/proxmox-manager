// The single SSH transport for @keeb/proxmox-manager models: one option set,
// exec (raw/checked, optional stdin), scp, rsync, and the "is the VM up?"
// host guard. Everything that touches a remote host goes through here.

/** Options every ssh/scp/rsync invocation shares. */
export const SSH_OPTS: readonly string[] = [
  "-o",
  "StrictHostKeyChecking=no",
  "-o",
  "UserKnownHostsFile=/dev/null",
  "-o",
  "ConnectTimeout=10",
];

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  /** Piped to the process; never put secrets in argv. */
  stdin?: string;
  env?: Record<string, string>;
  cwd?: string;
}

/** Run a local binary and decode its output; never throws on a non-zero exit. */
export async function run(
  bin: string,
  args: string[],
  opts: RunOptions = {},
): Promise<ExecResult> {
  const cmd = new Deno.Command(bin, {
    args,
    env: opts.env,
    cwd: opts.cwd,
    stdin: opts.stdin === undefined ? "null" : "piped",
    stdout: "piped",
    stderr: "piped",
  });
  let out: Deno.CommandOutput;
  if (opts.stdin === undefined) {
    out = await cmd.output();
  } else {
    const child = cmd.spawn();
    const w = child.stdin.getWriter();
    await w.write(new TextEncoder().encode(opts.stdin));
    await w.close();
    out = await child.output();
  }
  const dec = new TextDecoder();
  return {
    code: out.code,
    stdout: dec.decode(out.stdout),
    stderr: dec.decode(out.stderr),
  };
}

/** Run a remote command; never throws on a non-zero exit. */
export function sshExecRaw(
  host: string,
  user: string,
  command: string,
  opts: { stdin?: string } = {},
): Promise<ExecResult> {
  return run("ssh", [...SSH_OPTS, `${user}@${host}`, command], opts);
}

/** Run a remote command; throws on a non-zero exit. */
export async function sshExec(
  host: string,
  user: string,
  command: string,
  opts: { stdin?: string } = {},
): Promise<ExecResult> {
  const r = await sshExecRaw(host, user, command, opts);
  if (r.code !== 0) {
    throw new Error(
      `SSH command failed (exit ${r.code}): ${
        (r.stderr || r.stdout).slice(-500)
      }`,
    );
  }
  return r;
}

/** Copy a local file to `dest` on the host. */
export async function scpTo(
  host: string,
  user: string,
  src: string,
  dest: string,
): Promise<void> {
  const r = await run("scp", [
    "-q",
    ...SSH_OPTS,
    src,
    `${user}@${host}:${dest}`,
  ]);
  if (r.code !== 0) throw new Error(`scp ${src} failed: ${r.stderr.trim()}`);
}

export interface RsyncOptions {
  /** rsync --exclude patterns, relative to the source dir. */
  excludes?: string[];
  /** Remove remote files that are gone locally (excluded paths are kept). */
  delete?: boolean;
  /** Skip files that are newer on the receiver (additive merge). */
  update?: boolean;
}

/** Sync a local directory's contents into a remote directory (created). */
export async function rsyncTo(
  host: string,
  user: string,
  src: string,
  dest: string,
  opts: RsyncOptions = {},
): Promise<void> {
  await sshExec(host, user, `mkdir -p ${shq(dest)}`);
  const r = await run("rsync", [
    "-az",
    ...(opts.delete ? ["--delete"] : []),
    ...(opts.update ? ["--update"] : []),
    "-e",
    ["ssh", ...SSH_OPTS].join(" "),
    ...(opts.excludes ?? []).flatMap((e) => ["--exclude", e]),
    `${src.replace(/\/+$/, "")}/`,
    `${user}@${host}:${dest.replace(/\/+$/, "")}/`,
  ]);
  if (r.code !== 0) throw new Error(`rsync ${src} failed: ${r.stderr.trim()}`);
}

export function isValidSshHost(host: unknown): host is string {
  return typeof host === "string" && host !== "" && host !== "null" &&
    host !== "undefined";
}

/**
 * The host a method should SSH to. Fleet CEL yields null (or the strings
 * "null"/"undefined") for a stopped VM — fail with a hint, not an ssh error.
 */
export function requireHost(
  globalArgs: { sshHost?: string | null },
  hint = "is the VM running?",
): string {
  const h = globalArgs.sshHost;
  if (!isValidSshHost(h)) throw new Error(`sshHost is not set — ${hint}`);
  return h;
}

/** POSIX single-quote a string for a remote shell. */
export function shq(s: string): string {
  return `'${s.replaceAll("'", "'\\''")}'`;
}
