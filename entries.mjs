// TapTap Play plugin for OhMyGame:
// Exports HTML5 projects with a subtle, TapTap Play-compliant "Made with OhMyGame" credit watermark
// and sandbox bridge, then wraps TapTap Play's official CLI (taptap-play.mjs) for sign-in, local
// sandbox preview, preflight check, test-build publishing, release, and recommendation review.
import { existsSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ALLOWED_CATEGORIES, DEFAULT_OUT, exportForTapTapPlay } from "./lib/export.mjs";

const CLI_URL = "https://play.taptap.com/create/taptap-play.mjs";
const CLI_FILE = "taptap-play.mjs";
const PROXY_PRELOAD_URL = pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "lib/proxy-preload.mjs")).href;
const PREVIEW_ID = "dev";
const DEFAULT_PREVIEW_PORT = 8790;
const MINUTE = 60_000;
let activePreviewPort = DEFAULT_PREVIEW_PORT;

const previewUrls = (port = activePreviewPort) => ({
  port,
  url: `http://127.0.0.1:${port}/?hotreload=1`,
  workbench: `http://127.0.0.1:${port}/_dev/`,
});

const cliPath = (data) => path.join(data, CLI_FILE);
const cliReady = (data) => existsSync(cliPath(data));
const resolveOut = (host, out) => {
  if (!host.project) throw new Error("This command requires an active OhMyGame project.");
  const rel = (out || DEFAULT_OUT).replace(/^\.\/|\/+$/g, "") || DEFAULT_OUT;
  const abs = path.resolve(host.project, rel);
  if (!abs.startsWith(`${host.project}${path.sep}`) && abs !== host.project) {
    throw new Error(`Folder must stay inside the project: ${rel}`);
  }
  return { rel, abs };
};

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return undefined;
  }
}

/** Downloads (or upgrades) the official single-file taptap-play.mjs into host.data. */
async function ensureCli(host, { upgrade = false } = {}) {
  const dest = cliPath(host.data);
  if (!upgrade && existsSync(dest)) return { path: dest, downloaded: false };
  host.progress(upgrade ? "Updating taptap-play.mjs from play.taptap.com" : "Downloading taptap-play.mjs from play.taptap.com");
  const response = await host.fetch(CLI_URL);
  if (!response.ok) throw new Error(`Could not download taptap-play.mjs (HTTP ${response.status}). Check your network and try again.`);
  const code = await response.text();
  if (!code.includes("taptap-play") || code.length < 1000) {
    throw new Error("Downloaded taptap-play.mjs did not look valid. Try again later.");
  }
  if (!existsSync(host.data)) {
    await mkdir(host.data).catch((err) => {
      if (err?.code !== "EEXIST") throw err;
    });
  }
  await writeFile(dest, code, "utf8");
  return { path: dest, downloaded: true, bytes: Buffer.byteLength(code, "utf8") };
}

/** Parses the single JSON object printed by `taptap-play.mjs ... --json`. */
function parseCliJson(stdout) {
  const trimmed = String(stdout ?? "").trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {}
    }
    return undefined;
  }
}

/** Runs taptap-play.mjs with --json via OhMyGame's @node program (with proxy preload). Never exposes saved tokens. */
async function runCli(host, args, { timeoutMs = 3 * MINUTE, cwd } = {}) {
  await ensureCli(host);
  const ran = await host.run("node", ["--import", PROXY_PRELOAD_URL, cliPath(host.data), ...args, "--json"], {
    timeoutMs,
    progress: false,
    ...(cwd ? { cwd } : {}),
  });
  const json = parseCliJson(ran.stdout);
  return { exitCode: ran.exitCode, json, stdout: ran.stdout, stderr: ran.stderr };
}

function formatNext(next) {
  if (!Array.isArray(next) || !next.length) return "";
  return `\nNext:\n${next.map((line) => `- ${line}`).join("\n")}`;
}

function explainCliFailure(res, fallback) {
  const j = res.json;
  if (j?.error === "authorization_pending" && j.verifyUrl) {
    return `Sign in required: open ${j.verifyUrl} in your browser (code: ${j.userCode ?? ""}) and approve, then run this command again.${formatNext(j.next)}`;
  }
  if ((j?.error === "terms_required" || j?.error === "terms_outdated")) {
    return `Creator terms must be accepted first: sign in at https://play.taptap.com/works (My community games) and accept the Creator Terms, then run this command again.${j.url ? ` (Terms text: ${j.url})` : ""}`;
  }
  if (j?.message) return `${j.message}${formatNext(j.next)}`;
  const tail = (res.stderr || res.stdout || "").trim().split("\n").slice(-8).join("\n");
  return tail ? `${fallback}\n${tail}` : fallback;
}

const outInput = {
  type: "string",
  minLength: 1,
  description: `Exported TapTap Play folder inside the project (defaults to ${DEFAULT_OUT})`,
};

export default [
  {
    name: "status",
    summary: "Check TapTap Play CLI setup, sign-in account, exported build, and live link status",
    risk: "read",
    scope: "global",
    input: {
      type: "object",
      properties: {
        out: outInput,
        remote: { type: "boolean", default: false, description: "Also fetch remote TapTap Play game and review status when linked" },
      },
    },
    examples: [{ input: {}, about: "Check TapTap Play setup and account status" }],
    async run(input, host) {
      const ready = cliReady(host.data);
      const data = {
        cliReady: ready,
        signedIn: false,
        account: null,
        pendingLogin: null,
        termsUrl: null,
        exported: false,
        out: input.out || DEFAULT_OUT,
        game: null,
        preview: null,
      };
      const lines = [ready ? "TapTap Play CLI: ready." : "TapTap Play CLI: not downloaded yet (run omg taptap-play prepare)."];

      if (ready) {
        const who = await runCli(host, ["whoami"], { timeoutMs: 30_000 }).catch(() => undefined);
        if (who?.json?.ok) {
          data.signedIn = true;
          data.account = {
            name: who.json.user?.nickname ?? who.json.user?.name ?? who.json.account?.name ?? null,
            handle: who.json.creator?.handle ?? who.json.account?.handle ?? null,
            limitBytes: who.json.package?.bytes ?? who.json.limits?.maxTotalBytes ?? null,
            termsAccepted: who.json.termsAccepted ?? null,
          };
          if (who.json.termsAccepted === false && who.json.termsUrl) {
            data.termsUrl = who.json.termsUrl;
          }
          const limitMb = data.account.limitBytes ? ` (package limit ${(data.account.limitBytes / 1048576).toFixed(0)} MiB)` : "";
          lines.push(`Account: signed in${data.account.name ? ` as ${data.account.name}` : ""}${limitMb}.`);
          if (data.termsUrl) lines.push(`Creator terms not accepted yet: ${data.termsUrl}`);
        } else {
          if (who?.json?.verifyUrl) {
            data.pendingLogin = {
              verifyUrl: who.json.verifyUrl,
              userCode: who.json.userCode ?? null,
            };
          }
          lines.push("Account: not signed in (run omg taptap-play login).");
        }
      }

      if (host.project) {
        const target = resolveOut(host, input.out);
        data.out = target.rel;
        const hasIndex = existsSync(path.join(target.abs, "index.html"));
        const gameJson = await readJson(path.join(target.abs, "game.json"));
        const linkJson = (await readJson(path.join(target.abs, ".taptap-play.json"))) ?? (await readJson(path.join(target.abs, ".xd-games.json")));
        data.exported = hasIndex && Boolean(gameJson);
        data.game = linkJson
          ? { id: linkJson.game ?? null, url: linkJson.url ?? null, base: linkJson.base ?? null, pending: linkJson.pending ?? null }
          : null;
        if (data.exported) {
          lines.push(`Export: ${target.rel}/ (${gameJson.title ?? "untitled"}${data.game?.id ? `, linked to game ${data.game.id}` : ", not published yet"}).`);
          if (data.game?.url) lines.push(`Live link: ${data.game.url}`);
        } else {
          lines.push(`Export: not exported yet (run omg taptap-play export).`);
        }

        const proc = await host.process.get(PREVIEW_ID).catch(() => undefined);
        if (proc?.status === "running") {
          const urls = previewUrls();
          data.preview = { status: "running", pid: proc.pid, ...urls };
          lines.push(`Local sandbox preview: running (${urls.url}).`);
        }

        if (input.remote && ready && data.signedIn && data.exported && data.game?.id) {
          const remote = await runCli(host, ["status", target.abs], { timeoutMs: 30_000 }).catch(() => undefined);
          if (remote?.json?.ok) {
            const r = remote.json;
            const liveUrl = r.liveLink?.url ?? r.game?.community?.url ?? r.game?.latestUrl ?? null;
            const liveSnapshot = r.liveLink?.snapshot ?? r.game?.community?.snapshot ?? r.game?.live ?? null;
            const testUrl = r.testBuild?.url ?? null;
            const latestSnapshot = r.latest?.id ?? r.testBuild?.snapshot ?? null;
            const latestCheck = r.latest?.check ?? null;
            const latestStage = r.latest?.progress?.stage ?? null;
            data.remote = {
              liveUrl,
              liveSnapshot,
              testUrl,
              latestSnapshot,
              latestCheck,
              latestStage,
              recommended: r.game?.recommended ?? false,
              canRelease: r.game?.canRelease ?? true,
              candidateSnapshot: r.game?.candidate?.snapshot ?? null,
              raw: r,
            };
            if (liveUrl) lines.push(`Public URL: ${liveUrl}`);
            if (testUrl) lines.push(`Test link: ${testUrl}`);
            if (latestSnapshot) lines.push(`Latest snapshot: ${latestSnapshot} (${latestCheck ?? "unknown"}${latestStage ? ` / ${latestStage}` : ""}).`);
            if (r.game?.recommended !== undefined) {
              lines.push(`Recommended feed: ${r.game.recommended ? "yes" : "no"}.`);
            }
          }
        }
      }

      return { text: lines.join("\n"), data };
    },
  },

  {
    name: "prepare",
    summary: "Download or update the official TapTap Play CLI (taptap-play.mjs) into plugin data",
    risk: "write",
    scope: "global",
    input: {
      type: "object",
      properties: {
        upgrade: { type: "boolean", default: false, description: "Re-download the latest taptap-play.mjs even if already present" },
      },
    },
    async run(input, host) {
      const res = await ensureCli(host, { upgrade: Boolean(input.upgrade) });
      const info = await stat(res.path);
      return {
        text: res.downloaded
          ? `TapTap Play CLI ready (${Math.round(info.size / 1024)} KB). Next: run omg taptap-play login to connect your account.`
          : `TapTap Play CLI is already installed (${Math.round(info.size / 1024)} KB). Pass --upgrade to refresh it.`,
        data: { ready: true, downloaded: res.downloaded, bytes: info.size },
      };
    },
  },

  {
    name: "login",
    summary: "Sign in to TapTap Play via browser authorization link (never asks for passwords or tokens)",
    risk: "write",
    scope: "global",
    input: {
      type: "object",
      properties: {
        interact: { type: "boolean", default: false, description: "Also request Wish Board comments and interaction permissions" },
        waitForApproval: { type: "boolean", default: false, description: "Wait for browser approval before returning (default returns the link immediately)" },
      },
    },
    async run(input, host) {
      const args = ["login"];
      if (!input.waitForApproval) args.push("--start");
      if (input.interact) args.push("--interact");
      const res = await runCli(host, args, { timeoutMs: input.waitForApproval ? 5 * MINUTE : 45_000 });
      const j = res.json;
      // Note: `taptap-play login --start --json` returns `{ ok: true, status: "pending", verifyUrl, userCode }`.
      // Always check for `verifyUrl` / pending state BEFORE treating `ok: true` as already signed in.
      if (j?.verifyUrl && j?.status !== "approved") {
        return {
          text: `Open this URL in your browser to approve TapTap Play sign-in:\n${j.verifyUrl}${j.userCode ? `\nCode: ${j.userCode}` : ""}\nAfter approving, run omg taptap-play status (or click Refresh) to confirm.`,
          data: {
            signedIn: false,
            status: "pending",
            verifyUrl: j.verifyUrl,
            userCode: j.userCode ?? null,
            expiresAt: j.expiresAt ?? null,
          },
        };
      }
      if (j?.ok) {
        const name = j.user?.nickname ?? j.user?.name ?? j.account?.name ?? null;
        return {
          text: `Signed in to TapTap Play${name ? ` as ${name}` : ""}.`,
          data: { signedIn: true, status: "approved", account: j.user ?? j.account ?? null },
        };
      }
      throw new Error(explainCliFailure(res, "TapTap Play sign-in failed."));
    },
  },

  {
    name: "export",
    summary: "Export the HTML5 game for TapTap Play with the Made with OhMyGame watermark and sandbox adapter",
    description:
      "Copies static web files into .ohmygame/build/taptap-play/ (preserving .taptap-play.json linkage), injects the non-interactive 'Made with OhMyGame' credit watermark and sandbox bridge (localStorage feedStore shim, safe-area tracking, key forwarding), generates or updates game.json and locales/en.json, and runs preflight checks when the CLI is prepared.",
    risk: "write",
    scope: "project",
    input: {
      type: "object",
      properties: {
        source: { type: "string", minLength: 1, description: "Project-relative source folder containing index.html (auto-detected if omitted)" },
        out: outInput,
        title: { type: "string", minLength: 2, maxLength: 36, description: "Game title on TapTap Play card" },
        desc: { type: "string", minLength: 6, maxLength: 120, description: "Single-line game description" },
        hint: { type: "string", minLength: 2, maxLength: 60, description: "Short control hint shown on the card" },
        category: { type: "string", enum: ALLOWED_CATEGORIES, description: "Primary TapTap Play genre category" },
        orientation: { type: "string", enum: ["any", "portrait", "landscape"], description: "Supported screen orientation" },
        poster: { type: "string", pattern: "^#[0-9a-fA-F]{6}$", description: "Loading background hex color (#rrggbb)" },
        mark: { type: "string", minLength: 1, maxLength: 4, description: "Short fallback symbol or emoji" },
        ai: { type: "boolean", description: "Set true only if the game implements TapTap Play's demo + ready/state heartbeat protocol (default false)" },
      },
    },
    async run(input, host) {
      host.progress("Exporting game for TapTap Play");
      const exported = await exportForTapTapPlay(host.project, input);
      const lines = [
        `Exported ${exported.source === "." ? "project" : `${exported.source}/`} -> ${exported.out}/ (${exported.files} files, ${(exported.bytes / 1024).toFixed(1)} KB).`,
        `Watermark: always embedded ("Made with OhMyGame", bottom-left, safe-area aware, non-interactive).`,
      ];
      if (exported.generatedCover) {
        lines.push("Cover: generated a 600x800 placeholder cover.png. Replace it with a real 3:4 game screenshot (<= 300 KB) before applying for recommendation.");
      }
      if (exported.skipped.length) {
        lines.push(`WARNING: Skipped ${exported.skipped.length} file(s) blocked by TapTap Play limits (they will 404 in preview unless fixed/compressed):`);
        for (const item of exported.skipped.slice(0, 20)) {
          lines.push(`  - ${item.path}: ${item.reason}`);
        }
        if (exported.skipped.length > 20) lines.push(`  … and ${exported.skipped.length - 20} more.`);
      }

      let checkResult = null;
      if (cliReady(host.data)) {
        host.progress("Running TapTap Play preflight check");
        const checked = await runCli(host, ["check", exported.outAbs], { timeoutMs: 60_000 }).catch(() => undefined);
        if (checked?.json) {
          checkResult = checked.json;
          const blocking = (checked.json.issues ?? []).filter((i) => i.level === "block");
          const warnings = (checked.json.issues ?? []).filter((i) => i.level === "warn");
          lines.push(
            blocking.length === 0
              ? `Preflight check: passed (${warnings.length} warning${warnings.length === 1 ? "" : "s"}, snapshot ${checked.json.snapshot ?? "n/a"}).`
              : `Preflight check: ${blocking.length} blocking issue(s) — ${blocking.map((i) => `${i.id}: ${i.message}`).join("; ")}`,
          );
        }
      } else {
        lines.push("Run omg taptap-play prepare && omg taptap-play check to run official preflight checks.");
      }

      return { text: lines.join("\n"), data: { ...exported, check: checkResult } };
    },
  },

  {
    name: "check",
    summary: "Run TapTap Play's official preflight check on the exported game build",
    risk: "read",
    scope: "project",
    input: {
      type: "object",
      properties: { out: outInput },
    },
    async run(input, host) {
      const target = resolveOut(host, input.out);
      if (!existsSync(path.join(target.abs, "index.html"))) {
        throw new Error(`No exported build in ${target.rel}/. Run omg taptap-play export first.`);
      }
      const res = await runCli(host, ["check", target.abs], { timeoutMs: 60_000 });
      const j = res.json;
      if (!j) throw new Error(explainCliFailure(res, "TapTap Play preflight check failed."));
      const issues = Array.isArray(j.issues) ? j.issues : [];
      const blocking = issues.filter((i) => i.level === "block");
      const warnings = issues.filter((i) => i.level === "warn");
      const lines = [
        j.ok
          ? `Preflight passed for ${target.rel}/ (snapshot ${j.snapshot ?? "n/a"}, ${j.files} files, ${(j.bytes / 1024).toFixed(1)} KB).`
          : `Preflight failed for ${target.rel}/ with ${blocking.length} blocking issue(s).`,
      ];
      for (const item of blocking) lines.push(`- [BLOCK] ${item.id}${item.path ? ` (${item.path})` : ""}: ${item.message}${item.fix ? ` Fix: ${item.fix}` : ""}`);
      for (const item of warnings) lines.push(`- [WARN] ${item.id}${item.path ? ` (${item.path})` : ""}: ${item.message}`);
      return { text: lines.join("\n"), data: j };
    },
  },

  {
    name: "preview",
    summary: "Start, check, or stop TapTap Play's local production-sandbox preview server",
    risk: "write",
    scope: "project",
    input: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["start", "stop", "status"], default: "start", description: "Start, stop, or inspect the local sandbox preview" },
        out: outInput,
        port: { type: "integer", minimum: 1024, maximum: 65535, default: 8790, description: "Local port for taptap-play dev" },
      },
    },
    async run(input, host) {
      const action = input.action ?? "start";
      const port = input.port ?? 8790;
      if (action === "stop") {
        const stopped = await host.process.stop(PREVIEW_ID);
        return { text: stopped.stopped ? "Stopped the TapTap Play local preview." : "The TapTap Play local preview was not running.", data: stopped };
      }
      if (action === "status") {
        const proc = await host.process.get(PREVIEW_ID);
        if (proc?.status === "running") {
          const urls = previewUrls();
          return {
            text: `TapTap Play preview is running (PID ${proc.pid}):\n- Feed preview: ${urls.url}\n- Device & safe-area workbench: ${urls.workbench}`,
            data: { ...proc, ...urls },
          };
        }
        return {
          text: "TapTap Play preview is not running.",
          data: proc ?? { id: PREVIEW_ID, status: "stopped" },
        };
      }
      const target = resolveOut(host, input.out);
      if (!existsSync(path.join(target.abs, "index.html"))) {
        throw new Error(`No exported build in ${target.rel}/. Run omg taptap-play export first.`);
      }
      await ensureCli(host);
      host.progress(`Starting TapTap Play sandbox preview on port ${port}`);
      const proc = await host.process.start(
        PREVIEW_ID,
        "node",
        [cliPath(host.data), "dev", target.abs, "--port", String(port)],
        {
          replace: true,
          ready: { url: `http://127.0.0.1:${port}/`, timeoutMs: 20_000 },
        },
      );
      activePreviewPort = port;
      const { url, workbench } = previewUrls(port);
      return {
        text: `TapTap Play sandbox preview is running:\n- Feed preview: ${url}\n- Device & safe-area workbench: ${workbench}`,
        data: { ...proc, url, workbench, port },
      };
    },
  },

  {
    name: "publish",
    summary: "Upload the exported TapTap Play build as a test build and run TapTap Play's automated red-line check",
    description:
      "Uploads a test build to play.taptap.com without changing the live public version until you explicitly run omg taptap-play release. Requires browser sign-in (omg taptap-play login) and accepted creator terms.",
    risk: "public",
    scope: "project",
    input: {
      type: "object",
      properties: {
        out: outInput,
        submitReview: { type: "boolean", default: false, description: "Also prepare a combined release + recommendation review preview" },
        force: { type: "boolean", default: false, description: "Overwrite even if the remote live snapshot changed since last sync" },
        checkWaitSeconds: { type: "integer", minimum: 0, maximum: 600, default: 90, description: "Seconds to wait for the automated red-line check (0 returns immediately)" },
        wish: { type: "string", description: "Optional TapTap Play Wish Board ID to credit on first publish" },
        message: { type: "string", maxLength: 500, description: "Optional public reply posted to the linked wish when live" },
      },
    },
    async run(input, host) {
      const target = resolveOut(host, input.out);
      if (!existsSync(path.join(target.abs, "index.html")) || !existsSync(path.join(target.abs, "game.json"))) {
        host.progress("Exporting game for TapTap Play before publishing");
        await exportForTapTapPlay(host.project, { out: target.rel });
      }
      const args = ["publish", target.abs];
      if (input.submitReview) args.push("--submit-review");
      if (input.force) args.push("--force");
      if (input.checkWaitSeconds === 0) args.push("--no-wait");
      else if (typeof input.checkWaitSeconds === "number") args.push("--wait", String(input.checkWaitSeconds));
      if (input.wish) args.push("--wish", input.wish);
      if (input.message) args.push("--message", input.message);

      host.progress("Uploading test build to TapTap Play");
      const res = await runCli(host, args, { timeoutMs: Math.max(180_000, ((input.checkWaitSeconds ?? 90) + 60) * 1000) });
      const j = res.json;
      if (!j?.ok) throw new Error(explainCliFailure(res, "TapTap Play publish failed."));

      const lines = [
        `Uploaded snapshot ${j.snapshot?.id ?? j.snapshot ?? "unknown"} to TapTap Play.`,
      ];
      if (j.testBuild?.url) lines.push(`Test link: ${j.testBuild.url}`);
      const publicUrl = j.liveLink?.url ?? j.game?.community?.url ?? j.game?.latestUrl;
      if (publicUrl) lines.push(`Public link: ${publicUrl}`);
      if (j.snapshot?.check) lines.push(`Check status: ${j.snapshot.check}${j.snapshot.progress?.stage ? ` (${j.snapshot.progress.stage})` : ""}.`);
      if (j.releasePreview) lines.push("Release preview is ready — confirm and run omg taptap-play release to make it live.");
      const nextText = formatNext(j.next);
      if (nextText) lines.push(nextText.trim());
      return { text: lines.join("\n"), data: j };
    },
  },

  {
    name: "release",
    summary: "Preview or confirm releasing a checked TapTap Play snapshot as the live public version",
    risk: "public",
    scope: "project",
    positional: ["snapshot"],
    input: {
      type: "object",
      properties: {
        snapshot: { type: "string", minLength: 4, description: "Snapshot ID returned by omg taptap-play publish" },
        out: outInput,
        confirm: { type: "string", description: "Full snapshot ID to confirm the release after reviewing the preview" },
        expected: { type: "string", description: "Exact previewed effect JSON string returned by the preview call" },
        submitReview: { type: "boolean", default: false, description: "Release and submit for recommendation feed review together" },
      },
      required: ["snapshot"],
    },
    async run(input, host) {
      const target = resolveOut(host, input.out);
      const args = ["release", input.snapshot, "--dir", target.abs];
      if (input.submitReview) args.push("--submit-review");
      if (input.confirm) args.push("--confirm", input.confirm);
      if (input.expected) args.push("--expected", input.expected);

      host.progress(input.confirm ? "Releasing snapshot on TapTap Play" : "Previewing TapTap Play release");
      const res = await runCli(host, args, { timeoutMs: 2 * MINUTE });
      const j = res.json;
      if (!j?.ok) throw new Error(explainCliFailure(res, "TapTap Play release failed."));
      const url = j.liveLink?.url ?? j.game?.latestUrl ?? j.url ?? null;
      const expected = j.effect ? JSON.stringify(j.effect) : null;
      const resolvedSnapshot = j.effect?.snapshot ?? j.released ?? input.snapshot;
      const lines = [
        input.confirm
          ? `Released snapshot ${resolvedSnapshot} on TapTap Play.${url ? `\nPublic link: ${url}` : ""}`
          : `Release preview for snapshot ${resolvedSnapshot}. Confirm to make it live.`,
      ];
      const nextText = formatNext(j.next);
      if (nextText) lines.push(nextText.trim());
      return {
        text: lines.join("\n"),
        data: { ...j, snapshot: resolvedSnapshot, expected, liveUrl: url },
      };
    },
  },

  {
    name: "quality",
    summary: "Run TapTap Play's local browser quality self-check and recommendation review rehearsal",
    description:
      "Plays the exported build in TapTap Play's local sandbox across mobile/desktop sizes and rehearses recommendation review gates (first-screen size, weak network, 4x CPU smoothness, safe area, takeover). Writes report.html and report.json under .xd-quality/ inside the export folder; never uploads anything.",
    risk: "write",
    scope: "project",
    input: {
      type: "object",
      properties: {
        out: outInput,
        quick: { type: "boolean", default: false, description: "Fast check on the first two sizes (skips extended input and recommendation rehearsal)" },
        size: { type: "string", description: "Optional viewport size(s), e.g. '390x844' or '390x844,1280x800'" },
        duration: { type: "integer", minimum: 3, maximum: 120, description: "Playtest duration in seconds per size" },
      },
    },
    async run(input, host) {
      const target = resolveOut(host, input.out);
      if (!existsSync(path.join(target.abs, "index.html"))) {
        throw new Error(`No exported build in ${target.rel}/. Run omg taptap-play export first.`);
      }
      const args = ["quality", target.abs];
      if (input.quick) args.push("--quick");
      if (input.size) args.push("--size", input.size);
      if (typeof input.duration === "number") args.push("--duration", String(input.duration));

      host.progress(input.quick ? "Running TapTap Play quick quality self-check" : "Running TapTap Play quality & recommendation rehearsal");
      const res = await runCli(host, args, { timeoutMs: 5 * MINUTE });
      const j = res.json;
      if (!j) throw new Error(explainCliFailure(res, "TapTap Play quality self-check failed."));
      const obs = Array.isArray(j.observations) ? j.observations : [];
      const reviewBlocks = obs.filter((o) => o.gate === "recommend" || o.level === "fix");
      const lines = [
        `Quality self-check completed for ${target.rel}/ (${obs.length} observation(s), ${reviewBlocks.length} fix/recommendation gate item(s)).`,
      ];
      for (const item of reviewBlocks.slice(0, 12)) {
        lines.push(`- [${item.gate === "recommend" ? "RECOMMEND" : "FIX"}] ${item.id}: ${item.finding}${item.suggestion ? ` Suggestion: ${item.suggestion}` : ""}`);
      }
      if (reviewBlocks.length > 12) lines.push(`… and ${reviewBlocks.length - 12} more in .xd-quality/report.json.`);
      return { text: lines.join("\n"), data: j };
    },
  },

  {
    name: "recommend",
    summary: "Apply for, check, reply to, recheck, withdraw, or leave the TapTap Play recommendation feed",
    risk: "public",
    scope: "project",
    positional: ["action"],
    input: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["status", "apply", "reply", "recheck", "withdraw", "leave"], default: "status", description: "Recommendation action" },
        out: outInput,
        snapshot: { type: "string", description: "Snapshot ID to submit for action=apply" },
        replace: { type: "string", description: "Previous snapshot ID to replace in an active review for action=apply" },
        thread: { type: "string", description: "Review thread ID for action=reply or action=recheck" },
        round: { type: "integer", minimum: 1, description: "Current discussion round number for action=reply or action=recheck" },
        message: { type: "string", minLength: 1, maxLength: 1000, description: "Reply or recheck evidence text (10-1000 chars for recheck)" },
        confirm: { type: "string", description: "Game ID confirmation required for action=leave" },
        pollSeconds: { type: "integer", minimum: 0, maximum: 600, description: "Optional seconds to poll for action=status" },
      },
    },
    async run(input, host) {
      const target = resolveOut(host, input.out);
      const action = input.action ?? "status";
      const args = ["recommend", action];
      if ((action === "reply" || action === "recheck") && input.thread) args.push(input.thread);
      args.push("--dir", target.abs);
      if (action === "apply" && input.snapshot) args.push("--snapshot", input.snapshot);
      if (action === "apply" && input.replace) args.push("--replace", input.replace);
      if ((action === "reply" || action === "recheck") && typeof input.round === "number") args.push("--round", String(input.round));
      if ((action === "reply" || action === "recheck") && input.message) args.push("--message", input.message);
      if (action === "leave" && input.confirm) args.push("--confirm", input.confirm);
      if (action === "status" && typeof input.pollSeconds === "number" && input.pollSeconds > 0) args.push("--wait", String(input.pollSeconds));

      const res = await runCli(host, args, { timeoutMs: Math.max(2 * MINUTE, ((input.pollSeconds ?? 0) + 60) * 1000) });
      const j = res.json;
      if (!j?.ok) throw new Error(explainCliFailure(res, `TapTap Play recommend ${action} failed.`));
      const lines = [`Recommendation (${action}): state=${j.state ?? "unknown"}${j.stage ? `, stage=${j.stage}` : ""}${j.action ? `, action=${j.action}` : ""}.`];
      const blocking = j.current?.blocking ?? (j.review?.rules ?? []).filter((r) => r.level === "block");
      if (Array.isArray(blocking) && blocking.length) {
        lines.push(`Blocking items (${blocking.length}):`);
        for (const item of blocking) lines.push(`- ${item.id}${item.thread ? ` [thread ${item.thread}]` : ""}: ${item.message}${item.fix ? ` Fix: ${item.fix}` : ""}`);
      }
      const nextText = formatNext(j.next);
      if (nextText) lines.push(nextText.trim());
      return { text: lines.join("\n"), data: j };
    },
  },
];
