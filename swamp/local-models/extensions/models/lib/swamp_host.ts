// Shared "make an Alpine VM able to run swamp" steps, used by both the
// controller (@keeb/swamp/controller) and the elastic workers
// (@keeb/swamp/worker), so the two can never drift.
//
// swamp is a glibc Deno binary (needs GLIBC_2.27+ and a glibc libgcc_s).
// gcompat lacks __res_init; sgerrand's glibc segfaults on it. What works is
// real glibc *beside* musl (the denoland/deno:alpine approach): Debian's
// libc6 + libgcc-s1 in /usr/lib/x86_64-linux-gnu (a dir musl never searches)
// with /lib64/ld-linux-x86-64.so.2 pointing at it. musl binaries are untouched.
import { run, scpTo, sshExec, sshExecRaw } from "./ssh.ts";

const MULTIARCH = "/usr/lib/x86_64-linux-gnu";
export const SWAMP_BIN = "/usr/local/bin/swamp";

export const BASE_PACKAGES = [
  "bash",
  "curl",
  "ca-certificates",
  "rsync",
  "openssh-client",
  "git",
  "libgcc",
  "libstdc++",
  "tzdata",
  "jq",
];

function debianGlibcScript(suite: string): string {
  const D = "https://deb.debian.org/debian";
  return [
    "set -e",
    "apk del -q gcompat glibc glibc-bin 2>/dev/null || true",
    "rm -f /etc/apk/keys/sgerrand.rsa.pub /lib/ld-linux-x86-64.so.2",
    "apk add -q xz zstd binutils",
    "rm -rf /tmp/glibc && mkdir -p /tmp/glibc/root && cd /tmp/glibc",
    `wget -q -O Packages.xz ${D}/dists/${suite}/main/binary-amd64/Packages.xz`,
    "xz -df Packages.xz",
    "for p in libc6 libgcc-s1; do " +
    `f=$(awk -v p=$p '$1=="Package:"{c=($2==p)} c&&$1=="Filename:"{print $2; exit}' Packages); ` +
    `wget -q -O $p.deb ${D}/$f; ` +
    "mkdir -p x-$p; (cd x-$p && ar x ../$p.deb && tar -xf data.tar.* -C ../root); " +
    "done",
    `mkdir -p ${MULTIARCH} /lib64`,
    `for d in root/usr/lib/x86_64-linux-gnu root/lib/x86_64-linux-gnu; do if [ -d $d ]; then cp -a $d/. ${MULTIARCH}/; fi; done`,
    `ln -sf ${MULTIARCH}/ld-linux-x86-64.so.2 /lib64/ld-linux-x86-64.so.2`,
    "rm -rf /tmp/glibc",
  ].join(" && ");
}

/** Base packages + glibc. Idempotent: skips the glibc fetch once in place. */
export async function ensureRuntime(
  host: string,
  user: string,
  opts: { packages?: string[]; suite?: string; force?: boolean } = {},
): Promise<{ glibcInstalled: boolean }> {
  const pkgs = (opts.packages ?? BASE_PACKAGES).join(" ");
  await sshExec(host, user, `apk update -q && apk add -q ${pkgs}`);
  const have = await sshExecRaw(
    host,
    user,
    `[ "$(readlink /lib64/ld-linux-x86-64.so.2)" = "${MULTIARCH}/ld-linux-x86-64.so.2" ] && [ -f ${MULTIARCH}/libgcc_s.so.1 ]`,
  );
  const installed = opts.force === true || have.code !== 0;
  if (installed) {
    await sshExec(host, user, debianGlibcScript(opts.suite ?? "trixie"));
  }
  const avx = await sshExecRaw(host, user, "grep -c -w avx2 /proc/cpuinfo");
  if (avx.code !== 0 || avx.stdout.trim() === "0") {
    throw new Error(
      "no AVX2 on this VM — set cpu=host (fleet setConfig) and cold-restart; Deno spins at 100% on kvm64",
    );
  }
  return { glibcInstalled: installed };
}

async function localSwamp(localPath: string): Promise<string> {
  const path = localPath || (await run("which", ["swamp"])).stdout.trim();
  if (!path) throw new Error("no local swamp binary on PATH");
  return path;
}

/**
 * Make SWAMP_BIN on the host the local swamp binary: skipped when the sha256
 * already matches (280MB copies add up), otherwise an atomic scp+mv. Either
 * way the remote binary must execute.
 */
export async function ensureBinary(
  host: string,
  user: string,
  opts: { localPath?: string; force?: boolean } = {},
): Promise<{ version: string; copied: boolean }> {
  const local = await localSwamp(opts.localPath ?? "");
  const mine = (await run("sha256sum", [local])).stdout.split(" ")[0];
  const theirs = (await sshExecRaw(host, user, `sha256sum ${SWAMP_BIN}`))
    .stdout.split(" ")[0];
  const copied = opts.force === true || mine === "" || mine !== theirs;
  if (copied) {
    await scpTo(host, user, local, `${SWAMP_BIN}.new`);
    await sshExec(
      host,
      user,
      `chmod +x ${SWAMP_BIN}.new && mv ${SWAMP_BIN}.new ${SWAMP_BIN}`,
    );
  }
  const v = await sshExecRaw(
    host,
    user,
    `timeout 120 ${SWAMP_BIN} --version 2>&1`,
  );
  if (v.code !== 0) {
    throw new Error(
      `swamp does not execute (exit ${v.code}): ${v.stdout.slice(-800)}`,
    );
  }
  return { version: v.stdout.trim(), copied };
}
