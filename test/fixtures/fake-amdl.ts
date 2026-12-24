#!/usr/bin/env bun
/**
 * A stand-in for `amdl` with the parts of its CLI and `/api/v1` the plugin
 * uses: `version`, and `serve --config` with health, wrapper status,
 * downloads (which "finish" after a moment, writing a file and an .lrc per
 * track), job detail, cancel and record deletion. Album links download two
 * tracks, album-track links one; a track named "fail" fails. Album 300 has
 * two music videos as well, one done at once and one that never ends.
 * Processing rules are kept in `rules.json` next to the database.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const [command, ...args] = process.argv.slice(2);
if (command === "version") {
  console.log(JSON.stringify({ version: "v2.3.0", commit: "fake" }));
  process.exit(0);
}
if (command !== "serve") {
  console.error(
    JSON.stringify({ error: { code: "usage_error", message: "fake" } }),
  );
  process.exit(2);
}

const configFile = args[args.indexOf("--config") + 1];
const config = Bun.YAML.parse(await readFile(configFile, "utf8")) as {
  server: { listen: string };
  database: { path: string };
  download: { downloads_dir: string; library_path_format: string };
  wrapper: { address: string };
};
const [host, port] = config.server.listen.split(":");
const downloads = config.download.downloads_dir;
const rulesFile = path.join(path.dirname(config.database.path), "rules.json");
const rules: Record<string, unknown> = JSON.parse(
  await readFile(rulesFile, "utf8").catch(() => "{}"),
);

interface Item {
  id: string;
  adam_id: string;
  index: number;
  kind: string;
  title: string;
  artist: string;
  album: string;
  status: string;
  codec?: string;
  bit_depth?: number;
  sample_rate?: number;
  output_path?: string;
  error?: string;
}
interface Job {
  id: string;
  status: string;
  progress: number;
  resource: { kind: string; id: string };
  items: Item[];
}
const jobs = new Map<string, Job>();
const records = new Map<string, string>();
let next = 1;

function json(body: unknown, status = 200) {
  return Response.json(body, { status });
}

async function run(job: Job, overrides: { quality_priority?: string[] }) {
  job.status = "running";
  const codec = overrides.quality_priority?.[0] ?? "alac";
  await Bun.sleep(300);
  if (job.status === "cancelled") return;
  for (const item of job.items) {
    if (item.title === "fail") {
      item.status = "failed";
      item.error = "decrypt failed";
      continue;
    }
    if (item.title === "endless") {
      item.status = "downloading";
      continue;
    }
    const extension = item.kind === "song" ? ".m4a" : ".mp4";
    const file = path.join(
      downloads,
      "library",
      job.resource.id,
      `${String(item.index + 1).padStart(2, "0")}. ${item.title}${extension}`,
    );
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `audio ${item.adam_id}`);
    if (item.kind === "song")
      await writeFile(file.replace(/\.m4a$/, ".lrc"), "[00:01.00]la la\n");
    Object.assign(item, {
      status: "completed",
      codec,
      bit_depth: 24,
      sample_rate: 96000,
      output_path: file,
    });
    job.progress = (item.index + 1) / job.items.length;
  }
  if (job.items.some((item) => item.status === "downloading")) return;
  job.status = job.items.every((item) => item.status === "failed")
    ? "failed"
    : "completed";
}

Bun.serve({
  hostname: host,
  port: Number(port),
  async fetch(request) {
    const url = new URL(request.url);
    const route = url.pathname.replace(/^\/api\/v1/, "");
    if (route === "/health") return json({ status: "ok" });
    if (route === "/wrapper/status") {
      return json({
        ready: true,
        logged_in: true,
        regions: ["us"],
        login_supported: true,
        token_set: false,
      });
    }
    if (route === "/rules") return json({ rules: Object.values(rules) });
    const ruleMatch = /^\/rules\/([^/]+)$/.exec(route);
    if (ruleMatch) {
      const id = ruleMatch[1];
      if (request.method === "PUT") {
        rules[id] = { id, ...((await request.json()) as object) };
      } else if (id in rules) {
        delete rules[id];
      } else {
        return json({ error: { code: "rule_not_found", message: id } }, 404);
      }
      await writeFile(rulesFile, JSON.stringify(rules));
      return json(rules[id] ?? { status: "deleted" });
    }
    if (route === "/downloads" && request.method === "POST") {
      const body = (await request.json()) as {
        urls: string[];
        overrides: { quality_priority?: string[] };
      };
      const link = new URL(body.urls[0]);
      const albumId = link.pathname.split("/").pop() as string;
      const song = link.searchParams.get("i");
      if (records.has(albumId)) {
        return json({
          results: [
            {
              url: body.urls[0],
              status: "already_downloaded",
              resource: { kind: "album", id: albumId },
            },
          ],
        });
      }
      const id = `job_${next++}`;
      const titles = song
        ? [song === "666" ? "fail" : "Only Song"]
        : albumId === "300"
          ? ["One", "clip", "endless", "Two"]
          : ["One", "Two"];
      const job: Job = {
        id,
        status: "queued",
        progress: 0,
        resource: { kind: "album", id: albumId },
        items: titles.map((title, index) => ({
          id: `${id}_${index}`,
          adam_id: song ?? `${albumId}${index}`,
          index,
          kind: ["clip", "endless"].includes(title) ? "music-video" : "song",
          title,
          artist: "Fake Artist",
          album: "Fake Album",
          status: "queued",
        })),
      };
      jobs.set(id, job);
      records.set(albumId, id);
      run(job, body.overrides);
      return json(
        {
          accepted: 1,
          rejected: 0,
          results: [
            {
              url: body.urls[0],
              status: "accepted",
              resource: job.resource,
              job: { id, status: "queued" },
            },
          ],
        },
        202,
      );
    }
    const jobMatch = /^\/downloads\/([^/]+)(\/cancel)?$/.exec(route);
    if (jobMatch) {
      const job = jobs.get(jobMatch[1]);
      if (!job)
        return json({ error: { code: "job_not_found", message: "no" } }, 404);
      if (jobMatch[2]) {
        job.status = "cancelled";
        return json({ job });
      }
      const { items, ...rest } = job;
      return json({ job: rest, items, event_cursor: 0 });
    }
    const recordMatch = /^\/library\/albums\/([^/]+)$/.exec(route);
    if (recordMatch && request.method === "DELETE") {
      if (!records.delete(recordMatch[1])) {
        return json(
          { error: { code: "resource_not_found", message: "no" } },
          404,
        );
      }
      return new Response(null, { status: 204 });
    }
    return json({ error: { code: "route_not_found", message: route } }, 404);
  },
});
