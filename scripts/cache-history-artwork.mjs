// Build a small first-party thumbnail pack from the two public catalogs.
// This command has no Vault inputs and needs no credentials.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, mkdir, writeFile, readdir, unlink } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import path from "node:path";
import { photoURL, rasterExtension } from "./cache-share-photos.mjs";

const run = promisify(execFile);
const FOLDER = "assets/history-artwork";
const MANIFEST = "data/history-artwork.json";
const IMAGE = /^[a-f0-9]{32}\.webp$/;
const LIMIT = 256;
const MONTH_LIMIT = 128;
const MAX_THUMBNAIL = 12 * 1024;
const hash = (value) => createHash("sha256").update(value).digest("hex").slice(0, 32);
const key = (name) => String(name || "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim();
const rank = (counts = {}) => Object.keys(counts).sort((a, b) => counts[b] - counts[a] || a.localeCompare(b, "en"));

function publicImage(raw) {
  const url = photoURL(raw);
  if (!url) return null;
  const { hostname, pathname, search } = new URL(url);
  if (search) return null;
  if (hostname === "cdn-images.dzcdn.net" && /^\/images\/artist\/[a-f0-9]+\/[\w-]+\.jpg$/.test(pathname)) {
    return url.replace(/\/[^/]+$/, "/250x250-000000-80-0-0.jpg");
  }
  if (hostname === "lastfm-img.freetls.fastly.net" && /^\/i\/u\/\d+x\d+\/[a-f0-9]+\.(?:jpg|png)$/.test(pathname)) return url;
  if (hostname === "f4.bcbits.com" && /^\/img\/\d+_\d+\.jpg$/.test(pathname)) return url;
  return null;
}

export function publicArtworkCandidates(identity, artistCatalog) {
  const albums = Object.create(null);
  for (const album of identity.topAlbums || []) {
    const artist = key(album.artist), title = key(album.name), url = publicImage(album.image);
    if (artist && title && url) (albums[artist] ??= Object.create(null))[title] = url;
  }
  const artistNames = [
    ...(identity.topArtistsMonth || []).map((a) => key(a.name)),
    ...(identity.recentTracks || []).map((a) => key(a.artist)),
    ...Object.keys(albums),
    ...rank(identity.artistCounts?.month).filter((artist) => publicImage(artistCatalog[artist]?.image)).slice(0, MONTH_LIMIT),
    ...rank(identity.artistCounts?.overall),
  ];
  const artists = Object.create(null);
  for (const artist of new Set(artistNames)) {
    const url = publicImage(artistCatalog[artist]?.image);
    if (url) artists[artist] = url;
    if (Object.keys(artists).length >= LIMIT) break;
  }
  return { albums, artists };
}

async function thumbnail(url) {
  const { stdout } = await run("curl", ["--fail", "--silent", "--show-error", "--max-time", "18", "--max-filesize", "1048576", url],
    { encoding: "buffer", maxBuffer: 1024 * 1024 });
  const format = rasterExtension(stdout);
  // Feed identified raster input only. Read one frame and discard metadata.
  const args = ["-limit", "width", "4096", "-limit", "height", "4096", "-limit", "memory", "48MiB",
    `${format}:-[0]`, "-auto-orient", "-thumbnail", "128x128>", "-strip", "-quality", "72", "webp:-"];
  const child = execFile("magick", args, { encoding: "buffer", maxBuffer: MAX_THUMBNAIL, timeout: 10_000 });
  const bytes = await new Promise((resolve, reject) => {
    const chunks = [];
    child.stdout.on("data", (data) => chunks.push(data));
    child.stdin.on("error", reject);
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error("Thumbnail conversion failed")));
    child.stdin.end(stdout);
  });
  if (bytes.length > MAX_THUMBNAIL || rasterExtension(bytes) !== "webp") throw new Error("Invalid thumbnail");
  return bytes;
}

export async function buildHistoryArtwork(root, load = thumbnail) {
  const read = async (file) => JSON.parse(await readFile(path.join(root, file), "utf8"));
  const [identity, catalog, old] = await Promise.all([
    read("data/identity.json"), read("data/artist-images.json"), read(MANIFEST).catch(() => ({})),
  ]);
  const { albums, artists } = publicArtworkCandidates(identity, catalog.artists);
  const urls = [...new Set([...Object.values(albums).flatMap(Object.values), ...Object.values(artists)])];
  const folder = path.join(root, FOLDER);
  await mkdir(folder, { recursive: true });
  const resolved = new Map();
  let cursor = 0;
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (cursor < urls.length) {
      const url = urls[cursor++];
      const source = hash(url);
      try {
        let name = old.sources?.[source];
        const saved = IMAGE.test(name || "") ? await readFile(path.join(folder, name)).catch(() => null) : null;
        if (!saved || `${hash(saved)}.webp` !== name) {
          const bytes = await load(url);
          name = `${hash(bytes)}.webp`;
          await writeFile(path.join(folder, name), bytes);
        }
        resolved.set(url, name);
      } catch {
        // Missing images use the next fallback. A broken source does not block the rest.
      }
    }
  }));
  if (urls.length && !resolved.size) throw new Error("No artwork available; previous pack retained");
  const local = (entries) => Object.fromEntries(Object.entries(entries).flatMap(([name, url]) => resolved.has(url) ? [[name, resolved.get(url)]] : []));
  const sources = Object.fromEntries(urls.flatMap((url) => resolved.has(url) ? [[hash(url), resolved.get(url)]] : []));
  const albumFiles = Object.fromEntries(Object.entries(albums).map(([name, releases]) => [name, local(releases)]).filter(([, entries]) => Object.keys(entries).length));
  const manifest = { albums: albumFiles, artists: local(artists), sources };
  await writeFile(path.join(root, MANIFEST), `${JSON.stringify(manifest)}\n`);
  const kept = new Set(resolved.values());
  for (const file of await readdir(folder)) if (IMAGE.test(file) && !kept.has(file)) await unlink(path.join(folder, file));
  return { attempted: urls.length, uniqueThumbnails: kept.size, covers: Object.values(albumFiles).reduce((sum, entries) => sum + Object.keys(entries).length, 0), artists: Object.keys(manifest.artists).length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(await buildHistoryArtwork(fileURLToPath(new URL("../", import.meta.url))));
}
