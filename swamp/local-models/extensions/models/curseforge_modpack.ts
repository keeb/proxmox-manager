// @keeb/curseforge/modpack — track a CurseForge modpack's latest server pack
// and download it. CurseForge sits behind Cloudflare, so the work happens in
// scripts/curseforge-scraper.js (Playwright with a persistent, warmed browser
// profile driving CurseForge's internal JSON API).
//
// Data: `project/<slug>` holds the latest-file pointer (latestFileId,
// latestLocalPath once downloaded) — what deploy workflows wire into
// @keeb/minecraft/serverpack with CEL; `file/<fileId>` holds per-file
// metadata and the local download.
import { z } from "npm:zod@4";
import type { Logger, MethodContext, MethodResult } from "./lib/context.ts";
import { run } from "./lib/ssh.ts";

// ── Schemas ──────────────────────────────────────────────────────────────────

const GlobalArgs = z.object({
  slug: z.string().describe(
    "CurseForge modpack slug, e.g. 'project-infinity-0-1' (last URL segment).",
  ),
  scraperScript: z.string().default("scripts/curseforge-scraper.js").describe(
    "Path to the Node.js Playwright scraper, relative to repoDir.",
  ),
  chromeProfileDir: z.string().describe(
    "Absolute path to a persistent chromium userDataDir. Wire from vault.",
  ),
  headless: z.boolean().default(true).describe(
    "Run Playwright headless. Use false for the first-ever warmup.",
  ),
  downloadDir: z.string().default("/tmp/curseforge-downloads").describe(
    "Local directory where downloaded server-pack zips are written.",
  ),
});
type G = z.infer<typeof GlobalArgs>;
type Ctx = MethodContext<G>;

const FileSchema = z.object({
  fileId: z.string(),
  fileName: z.string(),
  displayName: z.string().optional(),
  fileSize: z.number().nullable(),
  releaseType: z.number().nullable().describe("1=release, 2=beta, 3=alpha"),
  gameVersions: z.array(z.string()).default([]),
  dateCreated: z.string().nullable(),
  dateModified: z.string().nullable(),
  parentFileId: z.string().nullable(),
  parentFileName: z.string().nullable(),
  parentDateCreated: z.string().nullable(),
  localPath: z.string().nullable().default(null).describe(
    "Set after download() runs",
  ),
  downloadedAt: z.string().nullable().default(null),
  bytesOnDisk: z.number().nullable().default(null),
  discoveredAt: z.string(),
});
type FileData = z.infer<typeof FileSchema>;

const ProjectSchema = z.object({
  slug: z.string(),
  projectId: z.string(),
  // Pointer fields — kept on the project resource so workflows can chain
  // discoverLatest → download → deploy without knowing the fileId in advance.
  latestFileId: z.string().nullable().default(null),
  latestFileName: z.string().nullable().default(null),
  latestFileSize: z.number().nullable().default(null),
  latestDateCreated: z.string().nullable().default(null),
  latestLocalPath: z.string().nullable().default(null).describe(
    "Copy of file.localPath once the latest file has been downloaded",
  ),
  resolvedAt: z.string(),
});
type ProjectData = z.infer<typeof ProjectSchema>;

const DownloadArgs = z.object({
  fileId: z.string().default("").describe(
    "Server-pack file ID to download. If empty, downloads the current latest.",
  ),
});

/** A server pack as the scraper reports it. */
interface ScrapedFile {
  fileId: string;
  fileName: string;
  displayName?: string;
  fileSize?: number;
  releaseType?: number;
  gameVersions?: string[];
  dateCreated?: string;
  dateModified?: string;
  parentFileId?: string;
  parentFileName?: string;
  parentDateCreated?: string;
}
interface DiscoverResult {
  projectId: string;
  file: ScrapedFile | null;
}
interface DownloadResult {
  fileId: string;
  fileName: string;
  localPath: string;
  bytes: number;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

async function runScraper<T>(
  ctx: Ctx,
  method: "discoverLatest" | "download",
  extra: Record<string, unknown> = {},
): Promise<T> {
  const { slug, scraperScript, chromeProfileDir, headless, downloadDir } =
    ctx.globalArgs;
  const script = `${ctx.repoDir}/${scraperScript}`;
  const payload = {
    slug,
    userDataDir: chromeProfileDir,
    headless,
    downloadDir,
    ...extra,
  };
  ctx.logger.info("node {script} {method}", { script, method });
  const r = await run("node", [script, method, JSON.stringify(payload)]);
  if (r.stderr.trim()) {
    ctx.logger.debug("{stderr}", { stderr: r.stderr.trim() });
  }
  if (r.code !== 0) {
    throw new Error(
      `curseforge-scraper.js ${method} failed (exit ${r.code}): ${
        r.stderr.slice(-800)
      }`,
    );
  }
  try {
    return JSON.parse(r.stdout) as T;
  } catch {
    throw new Error(
      `curseforge-scraper.js ${method} returned non-JSON: ${
        r.stdout.slice(0, 200)
      }`,
    );
  }
}

function fileRecord(
  raw: ScrapedFile,
  now: string,
  existing: FileData | null,
): FileData {
  return {
    fileId: raw.fileId,
    fileName: raw.fileName,
    displayName: raw.displayName ?? raw.fileName,
    fileSize: raw.fileSize ?? null,
    releaseType: raw.releaseType ?? null,
    gameVersions: raw.gameVersions ?? [],
    dateCreated: raw.dateCreated ?? null,
    dateModified: raw.dateModified ?? null,
    parentFileId: raw.parentFileId ?? null,
    parentFileName: raw.parentFileName ?? null,
    parentDateCreated: raw.parentDateCreated ?? null,
    // keep a previous download of the same file
    localPath: existing?.localPath ?? null,
    downloadedAt: existing?.downloadedAt ?? null,
    bytesOnDisk: existing?.bytesOnDisk ?? null,
    discoveredAt: now,
  };
}

/** Already on disk at the recorded path with the recorded size? */
async function onDisk(file: FileData | null, log: Logger): Promise<boolean> {
  if (!file?.localPath || !file.fileSize) return false;
  try {
    const stat = await Deno.stat(file.localPath);
    if (stat.isFile && stat.size === file.fileSize) {
      log.info("{path} already on disk ({bytes} bytes) — skipping download", {
        path: file.localPath,
        bytes: stat.size,
      });
      return true;
    }
  } catch { /* not on disk */ }
  return false;
}

// ── Model ────────────────────────────────────────────────────────────────────

export const model = {
  type: "@keeb/curseforge/modpack",
  version: "2026.12.12.1",
  resources: {
    project: {
      description:
        "CurseForge project metadata + latest-file pointer. Instance name = slug.",
      schema: ProjectSchema,
      lifetime: "infinite",
      garbageCollection: 5,
    },
    file: {
      description:
        "A CurseForge server-pack file. Instance name = fileId. Updated in place when downloaded.",
      schema: FileSchema,
      lifetime: "infinite",
      garbageCollection: 50,
    },
  },
  globalArguments: GlobalArgs,
  methods: {
    discoverLatest: {
      description:
        "Hit CurseForge's internal API (via a Playwright-warmed context) for the latest server-pack file. Writes a 'file' resource keyed by fileId plus the 'project' pointer.",
      arguments: z.object({}),
      execute: async (
        _args: Record<string, never>,
        ctx: Ctx,
      ): Promise<MethodResult> => {
        const { slug } = ctx.globalArgs;
        const now = new Date().toISOString();
        const result = await runScraper<DiscoverResult>(ctx, "discoverLatest");
        if (!result.file) {
          ctx.logger.info("no server pack found for {slug}", { slug });
          const project: ProjectData = {
            slug,
            projectId: result.projectId,
            latestFileId: null,
            latestFileName: null,
            latestFileSize: null,
            latestDateCreated: null,
            latestLocalPath: null,
            resolvedAt: now,
          };
          return {
            dataHandles: [await ctx.writeResource("project", slug, project)],
          };
        }
        const existing = await ctx.readResource(result.file.fileId) as
          | FileData
          | null;
        const file = fileRecord(result.file, now, existing);
        const project: ProjectData = {
          slug,
          projectId: result.projectId,
          latestFileId: file.fileId,
          latestFileName: file.fileName,
          latestFileSize: file.fileSize,
          latestDateCreated: file.dateCreated,
          latestLocalPath: file.localPath,
          resolvedAt: now,
        };
        ctx.logger.info(
          "latest server pack: {name} (fileId={id}, {size} bytes, {date})",
          {
            name: file.fileName,
            id: file.fileId,
            size: file.fileSize ?? "?",
            date: file.dateCreated,
          },
        );
        return {
          dataHandles: [
            await ctx.writeResource("file", file.fileId, file),
            await ctx.writeResource("project", slug, project),
          ],
        };
      },
    },

    download: {
      description:
        "Download the server-pack zip for a fileId (default: the current latest). Updates the 'file' resource with localPath/bytesOnDisk/downloadedAt and, for the latest file, the project's latestLocalPath. Skips the 600MB+ fetch when the file is already on disk.",
      arguments: DownloadArgs,
      execute: async (
        args: z.infer<typeof DownloadArgs>,
        ctx: Ctx,
      ): Promise<MethodResult> => {
        const { slug } = ctx.globalArgs;
        const now = new Date().toISOString();

        let fileId = args.fileId;
        let discovered: ScrapedFile | null = null;
        if (!fileId) {
          const latest = await runScraper<DiscoverResult>(
            ctx,
            "discoverLatest",
          );
          if (!latest.file) {
            throw new Error(`No server pack available for slug=${slug}`);
          }
          discovered = latest.file;
          fileId = latest.file.fileId;
          ctx.logger.info("no fileId given — using latest {id}", {
            id: fileId,
          });
        }

        const existing = await ctx.readResource(fileId) as FileData | null;
        const dl: DownloadResult =
          existing && await onDisk(existing, ctx.logger)
            ? {
              fileId,
              fileName: existing.fileName,
              localPath: existing.localPath!,
              bytes: existing.fileSize!,
            }
            : await runScraper<DownloadResult>(ctx, "download", { fileId });

        const base: FileData = existing ??
          (discovered ? fileRecord(discovered, now, null) : {
            // last resort: only what the download told us
            ...fileRecord({ fileId, fileName: dl.fileName }, now, null),
            fileSize: dl.bytes,
          });
        const handles = [
          await ctx.writeResource("file", fileId, {
            ...base,
            localPath: dl.localPath,
            downloadedAt: now,
            bytesOnDisk: dl.bytes,
          }),
        ];
        // Refresh the pointer so workflows can reference the zip without
        // knowing the fileId.
        const project = await ctx.readResource(slug) as ProjectData | null;
        if (project?.latestFileId === fileId) {
          handles.push(
            await ctx.writeResource("project", slug, {
              ...project,
              latestLocalPath: dl.localPath,
              resolvedAt: now,
            }),
          );
        }
        ctx.logger.info("saved {path} ({bytes} bytes)", {
          path: dl.localPath,
          bytes: dl.bytes,
        });
        return { dataHandles: handles };
      },
    },
  },
};
