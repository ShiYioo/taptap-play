// Exports an OhMyGame HTML5 project into a TapTap Play-ready static folder
// (default: .ohmygame/build/taptap-play/), injecting the OhMyGame credit watermark
// and TapTap Play sandbox adapter while preserving .taptap-play.json linkage.
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { ADAPTER_FILENAME, buildAdapterScript, injectAdapterIntoHtml } from "./watermark.mjs";

export const DEFAULT_OUT = ".ohmygame/build/taptap-play";
export const COVER_MAX_BYTES = 300 * 1024;
export const MAX_FILE_BYTES = 8 * 1024 * 1024;
export const MAX_FILES = 500;

export const ALLOWED_CATEGORIES = [
  "rpg", "adventure", "open-world", "story", "mmo", "action", "shooter", "fighting",
  "platformer", "roguelike", "survival", "horror", "strategy", "tactics", "tower-defense",
  "moba", "card", "board", "simulation", "management", "raising", "sandbox", "sports",
  "racing", "rhythm", "party", "arcade", "puzzle", "merge", "match", "casual", "idle",
];

const ALLOWED_EXTS = new Set([
  "html", "js", "mjs", "css", "json", "txt", "atlas", "fnt", "xml", "svg",
  "png", "jpg", "jpeg", "webp", "gif", "avif", "ico", "ktx2",
  "mp3", "ogg", "m4a", "wav", "webm", "mp4",
  "woff", "woff2", "ttf", "otf", "wasm", "glb", "gltf", "bin", "basis",
]);

const BUILD_CANDIDATES = ["dist", "build", "out", ".ohmygame/build/web"];
const COVER_CANDIDATES = [
  "cover.webp", "cover.png", "cover.jpg", "cover.jpeg",
  ".ohmygame/cover.webp", ".ohmygame/cover.png", ".ohmygame/cover.jpg", ".ohmygame/cover.jpeg",
];
const ROOT_SKIP_FILES = new Set([
  "ohmygame.json", "package.json", "package-lock.json", "pnpm-lock.yaml",
  "yarn.lock", "bun.lock", "bun.lockb", "tsconfig.json", "jsconfig.json",
  "vite.config.js", "vite.config.ts", "vite.config.mjs",
  "license", "license.txt", "license.md", "copying",
]);
const PRESERVE_LINK_FILES = [".taptap-play.json", ".xd-games.json"];
const VALID_PATH_PART = /^[A-Za-z0-9_.-]+$/;
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

/** TapTap Play text width: CJK / full-width / emoji count 3, ASCII counts 1. */
export function tapTapWidth(str) {
  let width = 0;
  for (const ch of Array.from(String(str ?? ""))) {
    const cp = ch.codePointAt(0) ?? 0;
    width += cp > 0x7f ? 3 : 1;
  }
  return width;
}

/** Strips line breaks / control / bidi chars and trims to TapTap Play's max width. */
export function fitTapTapText(raw, maxWidth, fallback) {
  const cleaned = String(raw ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const source = cleaned || fallback;
  let out = "";
  let width = 0;
  for (const ch of Array.from(source)) {
    const w = (ch.codePointAt(0) ?? 0) > 0x7f ? 3 : 1;
    if (width + w > maxWidth) break;
    out += ch;
    width += w;
  }
  return out.trim() || fallback;
}

function isValidRelativePath(rel) {
  if (!rel || rel.length > 160) return false;
  const parts = rel.split("/");
  return parts.every((part) => part && !part.startsWith(".") && !part.endsWith(".") && VALID_PATH_PART.test(part));
}

/** Creates `dirAbs` strictly step-by-step inside `projectRoot` so Node `--permission` never stats parent dirs outside the project. */
async function ensureDirWithin(projectRoot, dirAbs) {
  const rel = path.relative(projectRoot, dirAbs);
  if (!rel || rel === ".") return;
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Directory escapes the project: ${dirAbs}`);
  }
  let cur = projectRoot;
  for (const part of rel.split(path.sep)) {
    if (!part) continue;
    cur = path.join(cur, part);
    try {
      await mkdir(cur);
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
    }
  }
}

/** Copies a single file via readFile+writeFile instead of fs.cp, because fs.cp walks parent paths above projectRoot and fails under Node --permission. */
async function copyFileSafe(srcAbs, destAbs, projectRoot) {
  await ensureDirWithin(projectRoot, path.dirname(destAbs));
  await writeFile(destAbs, await readFile(srcAbs));
}

async function readJsonSafe(file) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return undefined;
  }
}

/** Auto-detects the HTML5 source folder for an OhMyGame project. */
export async function detectSourceFolder(projectRoot, requestedSource) {
  if (requestedSource) {
    const normalized = requestedSource.replace(/^\.\/|\/+$/g, "") || ".";
    const resolved = path.resolve(projectRoot, normalized);
    if (!resolved.startsWith(projectRoot)) throw new Error(`Source folder escapes the project: ${requestedSource}`);
    if (!existsSync(path.join(resolved, "index.html"))) {
      throw new Error(`No index.html found in ${normalized}. Build your web game first or pass --source with the folder containing index.html.`);
    }
    return { relative: normalized, absolute: resolved, isProjectRoot: normalized === "." };
  }

  const pkg = await readJsonSafe(path.join(projectRoot, "package.json"));
  const hasBuildScript = typeof pkg?.scripts?.build === "string" && pkg.scripts.build.trim().length > 0;

  // Prefer built output folders when present (especially for Vite/bundler or engine web exports).
  for (const candidate of BUILD_CANDIDATES) {
    const resolved = path.join(projectRoot, candidate);
    if (existsSync(path.join(resolved, "index.html"))) {
      return { relative: candidate, absolute: resolved, isProjectRoot: false };
    }
  }

  if (existsSync(path.join(projectRoot, "index.html"))) {
    return { relative: ".", absolute: projectRoot, isProjectRoot: true };
  }

  if (hasBuildScript) {
    throw new Error("This project has a package.json build script, but no dist/, build/, or out/ folder with index.html yet. Build the web game first, then run omg taptap-play export.");
  }
  throw new Error("No index.html found in this project or in dist/, build/, out/, or .ohmygame/build/web/. Build a web version of your game first, or pass --source.");
}

// ── Minimal pure-Node PNG encoder for a 3:4 (600x800) fallback cover ─────────────────────────────────
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/** Generates a compact 600x800 (3:4) gradient PNG (< 10 KB) matching the game's poster color. */
export function makePlaceholderCoverPng(posterHex = "#0d0e12", width = 600, height = 800) {
  const hex = HEX_COLOR.test(posterHex) ? posterHex.slice(1) : "0d0e12";
  const r0 = Number.parseInt(hex.slice(0, 2), 16);
  const g0 = Number.parseInt(hex.slice(2, 4), 16);
  const b0 = Number.parseInt(hex.slice(4, 6), 16);
  const r1 = Math.min(255, r0 + 28);
  const g1 = Math.min(255, g0 + 36);
  const b1 = Math.min(255, b0 + 52);

  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const rowOffset = y * stride;
    raw[rowOffset] = 0; // filter: None
    const t = y / (height - 1);
    const rr = Math.round(r0 + (r1 - r0) * t);
    const gg = Math.round(g0 + (g1 - g0) * t);
    const bb = Math.round(b0 + (b1 - b0) * t);
    // Draw a subtle geometric emblem in the center so the card is never a flat blank rectangle.
    for (let x = 0; x < width; x++) {
      const dx = x - width / 2;
      const dy = y - height / 2;
      const dist = Math.hypot(dx, dy);
      const ring = Math.abs(dist - 110) < 8 || dist < 44;
      const idx = rowOffset + 1 + x * 3;
      if (ring) {
        raw[idx] = Math.min(255, rr + 42);
        raw[idx + 1] = Math.min(255, gg + 48);
        raw[idx + 2] = Math.min(255, bb + 64);
      } else {
        raw[idx] = rr;
        raw[idx + 1] = gg;
        raw[idx + 2] = bb;
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function extractHtmlTitle(html) {
  const match = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  return match ? match[1].trim() : "";
}

async function collectCopyableFiles(sourceRoot, outAbs, isProjectRoot, rel = "", result = { files: [], skipped: [] }) {
  const current = rel ? path.join(sourceRoot, rel) : sourceRoot;
  const entries = (await readdir(current)).sort();
  for (const name of entries) {
    const lower = name.toLowerCase();
    if (name.startsWith(".") || lower === "node_modules") continue;
    const childRel = rel ? `${rel}/${name}` : name;
    const childAbs = path.join(sourceRoot, childRel);
    if (childAbs === outAbs || childAbs.startsWith(`${outAbs}${path.sep}`)) continue;

    const info = await lstat(childAbs);
    if (info.isSymbolicLink()) {
      result.skipped.push({ path: childRel, reason: "symlink" });
      continue;
    }
    if (info.isDirectory()) {
      if (isProjectRoot && !rel && lower === "docs") continue;
      await collectCopyableFiles(sourceRoot, outAbs, isProjectRoot, childRel, result);
      continue;
    }
    if (!info.isFile()) continue;

    if (isProjectRoot && !rel && (ROOT_SKIP_FILES.has(lower) || lower.endsWith(".md") || lower.endsWith(".markdown"))) {
      continue;
    }
    const ext = path.extname(name).slice(1).toLowerCase();
    if (!ALLOWED_EXTS.has(ext)) {
      result.skipped.push({ path: childRel, reason: `unsupported file type (.${ext || "none"})` });
      continue;
    }
    if (!isValidRelativePath(childRel)) {
      result.skipped.push({ path: childRel, reason: "path must use ASCII letters, digits, _, -, . only" });
      continue;
    }
    if (info.size > MAX_FILE_BYTES) {
      result.skipped.push({ path: childRel, reason: `exceeds 8 MiB single-file limit (${(info.size / 1048576).toFixed(1)} MiB)` });
      continue;
    }
    result.files.push({ rel: childRel, abs: childAbs, bytes: info.size });
  }
  return result;
}

/**
 * Exports the project at `projectRoot` into a TapTap Play build folder with watermark + sandbox bridge.
 */
export async function exportForTapTapPlay(projectRoot, options = {}) {
  const source = await detectSourceFolder(projectRoot, options.source);
  const outRel = (options.out || DEFAULT_OUT).replace(/^\.\/|\/+$/g, "") || DEFAULT_OUT;
  const outAbs = path.resolve(projectRoot, outRel);
  if (!outAbs.startsWith(`${projectRoot}${path.sep}`)) {
    throw new Error(`Export folder must be a subdirectory inside the project: ${outRel}`);
  }

  // Preserve .taptap-play.json / .xd-games.json and existing output game.json across clean re-exports.
  const preserved = new Map();
  for (const name of PRESERVE_LINK_FILES) {
    const file = path.join(outAbs, name);
    if (existsSync(file)) preserved.set(name, await readFile(file));
  }
  const priorOutGameJson = await readJsonSafe(path.join(outAbs, "game.json"));
  const projectGameJson = await readJsonSafe(path.join(projectRoot, "game.json"));
  const sourceGameJson = !source.isProjectRoot ? await readJsonSafe(path.join(source.absolute, "game.json")) : undefined;
  const ohmygameJson = await readJsonSafe(path.join(projectRoot, "ohmygame.json"));

  const { files, skipped } = await collectCopyableFiles(source.absolute, outAbs, source.isProjectRoot);

  await rm(outAbs, { recursive: true, force: true });
  await ensureDirWithin(projectRoot, outAbs);

  for (const [name, bytes] of preserved.entries()) {
    await writeFile(path.join(outAbs, name), bytes);
  }

  let totalBytes = 0;
  for (const file of files) {
    const dest = path.join(outAbs, file.rel);
    await copyFileSafe(file.abs, dest, projectRoot);
    totalBytes += file.bytes;
  }

  // Always write the TapTap Play sandbox bridge + mandatory OhMyGame watermark script into index.html.
  const adapterCode = buildAdapterScript();
  await writeFile(path.join(outAbs, ADAPTER_FILENAME), adapterCode, "utf8");
  totalBytes += Buffer.byteLength(adapterCode, "utf8");

  const indexPath = path.join(outAbs, "index.html");
  const originalHtml = await readFile(indexPath, "utf8");
  const injectedHtml = injectAdapterIntoHtml(originalHtml, ADAPTER_FILENAME);
  await writeFile(indexPath, injectedHtml, "utf8");

  // Resolve metadata for game.json (CLI options > source/project game.json > prior export game.json > defaults).
  const baseCfg = { ...(priorOutGameJson ?? {}), ...(projectGameJson ?? {}), ...(sourceGameJson ?? {}) };
  const folderFallback = path.basename(projectRoot).replace(/[-_]+/g, " ").trim() || "My Game";
  const htmlTitle = extractHtmlTitle(originalHtml);
  const rawTitle = options.title ?? baseCfg.title ?? ohmygameJson?.title ?? ohmygameJson?.name ?? htmlTitle ?? folderFallback;
  const title = fitTapTapText(rawTitle, 36, "My Game");
  const desc = fitTapTapText(options.desc ?? baseCfg.desc ?? `Play ${title} right in your browser.`, 120, "Play right in your browser.");
  const hint = fitTapTapText(options.hint ?? baseCfg.hint ?? "Tap or click to play", 60, "Tap to play");
  const category = ALLOWED_CATEGORIES.includes(options.category)
    ? options.category
    : ALLOWED_CATEGORIES.includes(baseCfg.category)
      ? baseCfg.category
      : "arcade";
  const tags = Array.isArray(options.tags) && options.tags.length
    ? options.tags.slice(0, 4).map((t) => fitTapTapText(t, 18, "Arcade"))
    : Array.isArray(baseCfg.tags) && baseCfg.tags.length
      ? baseCfg.tags.slice(0, 4).map((t) => fitTapTapText(t, 18, "Arcade"))
      : [fitTapTapText(category.replace(/-/g, " "), 18, "Arcade")];
  const howto = Array.isArray(options.howto) && options.howto.length >= 2
    ? options.howto.slice(0, 4).map((h) => fitTapTapText(h, 90, "Tap to play"))
    : Array.isArray(baseCfg.howto) && baseCfg.howto.length >= 2
      ? baseCfg.howto.slice(0, 4).map((h) => fitTapTapText(h, 90, "Tap to play"))
      : ["Tap or use mouse and keyboard to control", "Score points and beat your best run"];
  const inputs = Array.isArray(options.inputs) && options.inputs.length
    ? options.inputs
    : Array.isArray(baseCfg.inputs) && baseCfg.inputs.length
      ? baseCfg.inputs
      : ["tap", "mouse", "keyboard"];
  const platforms = Array.isArray(options.platforms) && options.platforms.length
    ? options.platforms
    : Array.isArray(baseCfg.platforms) && baseCfg.platforms.length
      ? baseCfg.platforms
      : ["mobile", "desktop"];
  const orientation = ["any", "portrait", "landscape"].includes(options.orientation)
    ? options.orientation
    : ["any", "portrait", "landscape"].includes(baseCfg.orientation)
      ? baseCfg.orientation
      : "any";
  const poster = HEX_COLOR.test(options.poster ?? "")
    ? options.poster
    : HEX_COLOR.test(baseCfg.poster ?? "")
      ? baseCfg.poster
      : "#0d0e12";
  const mark = typeof (options.mark ?? baseCfg.mark) === "string" && Array.from((options.mark ?? baseCfg.mark).trim()).length >= 1 && Array.from((options.mark ?? baseCfg.mark).trim()).length <= 4
    ? (options.mark ?? baseCfg.mark).trim()
    : "🎮";
  const ai = typeof options.ai === "boolean" ? options.ai : typeof baseCfg.ai === "boolean" ? baseCfg.ai : false;

  // Resolve or generate a valid cover image (required by TapTap Play checkConfig).
  let coverFile = typeof baseCfg.cover === "string" && existsSync(path.join(outAbs, baseCfg.cover)) ? baseCfg.cover : undefined;
  let generatedCover = false;
  if (!coverFile) {
    for (const candidate of COVER_CANDIDATES) {
      const candidatePath = path.join(projectRoot, candidate);
      if (!existsSync(candidatePath)) continue;
      const info = await stat(candidatePath).catch(() => undefined);
      if (!info?.isFile() || info.size > COVER_MAX_BYTES) continue;
      const ext = path.extname(candidate).toLowerCase();
      coverFile = `cover${ext}`;
      await copyFileSafe(candidatePath, path.join(outAbs, coverFile), projectRoot);
      totalBytes += info.size;
      break;
    }
  }
  if (!coverFile) {
    coverFile = "cover.png";
    const png = makePlaceholderCoverPng(poster);
    await writeFile(path.join(outAbs, coverFile), png);
    totalBytes += png.length;
    generatedCover = true;
  }

  const gameConfig = {
    title,
    desc,
    category,
    tags,
    howto,
    hint,
    inputs,
    platforms,
    orientation,
    cover: coverFile,
    poster,
    mark,
    ai,
  };
  if (ai) {
    gameConfig.demo = baseCfg.demo && typeof baseCfg.demo === "object"
      ? baseCfg.demo
      : { maxMs: 15000, end: "restart" };
    if (baseCfg.takeover === "continue" || baseCfg.takeover === "fresh") {
      gameConfig.takeover = baseCfg.takeover;
    }
  }
  if (baseCfg.slug) gameConfig.slug = baseCfg.slug;
  if (baseCfg.gamepadKeys !== undefined) gameConfig.gamepadKeys = baseCfg.gamepadKeys;
  if (baseCfg.leaderboards) gameConfig.leaderboards = baseCfg.leaderboards;
  if (baseCfg.achievements) gameConfig.achievements = baseCfg.achievements;
  if (baseCfg.multiplayer) gameConfig.multiplayer = baseCfg.multiplayer;
  if (baseCfg.nearby !== undefined) gameConfig.nearby = baseCfg.nearby;

  const gameJsonBytes = JSON.stringify(gameConfig, null, 2) + "\n";
  await writeFile(path.join(outAbs, "game.json"), gameJsonBytes, "utf8");
  totalBytes += Buffer.byteLength(gameJsonBytes, "utf8");

  // Ensure both locales/en.json and locales/zh-CN.json exist (required by TapTap Play recommendation review).
  let generatedLocales = 0;
  for (const localeFile of ["en.json", "zh-CN.json"]) {
    const localePath = path.join(outAbs, "locales", localeFile);
    if (!existsSync(localePath)) {
      await ensureDirWithin(projectRoot, path.dirname(localePath));
      const localeBody = JSON.stringify({ _meta: { title, desc, hint, tags, howto } }, null, 2) + "\n";
      await writeFile(localePath, localeBody, "utf8");
      totalBytes += Buffer.byteLength(localeBody, "utf8");
      generatedLocales++;
    }
  }

  const copiedCoverExtra = !generatedCover && coverFile && !files.some((f) => f.rel === coverFile) ? 1 : 0;
  const gameJsonExtra = files.some((f) => f.rel === "game.json") ? 0 : 1;
  const adapterExtra = files.some((f) => f.rel === ADAPTER_FILENAME) ? 0 : 1;

  return {
    source: source.relative,
    out: outRel,
    outAbs,
    files: files.length + adapterExtra + gameJsonExtra + copiedCoverExtra + (generatedCover ? 1 : 0) + generatedLocales,
    bytes: totalBytes,
    skipped,
    watermark: true,
    cover: coverFile,
    generatedCover,
    linkedGame: preserved.has(".taptap-play.json") || preserved.has(".xd-games.json"),
    config: gameConfig,
  };
}
