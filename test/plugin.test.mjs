import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { exportForTapTapPlay, fitTapTapText, makePlaceholderCoverPng, tapTapWidth } from "../lib/export.mjs";
import { ADAPTER_FILENAME, buildAdapterScript, injectAdapterIntoHtml } from "../lib/watermark.mjs";

import entries from "../entries.mjs";

const PLUGIN_ROOT = path.resolve(import.meta.dirname, "..");

test("login entry returns verifyUrl when CLI outputs ok:true with status:pending", async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "omg-taptap-login-"));
  try {
    writeFileSync(path.join(dataDir, "taptap-play.mjs"), "// fake cli");
    const loginEntry = entries.find((e) => e.name === "login");
    const fakeHost = {
      data: dataDir,
      progress() {},
      async run() {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            command: "login",
            status: "pending",
            verifyUrl: "https://play.taptap.com/authorize?code=TEST-1234",
            userCode: "TEST-1234",
          }),
          stderr: "",
        };
      },
    };
    const res = await loginEntry.run({ waitForApproval: false }, fakeHost);
    assert.equal(res.data.signedIn, false);
    assert.equal(res.data.verifyUrl, "https://play.taptap.com/authorize?code=TEST-1234");
    assert.equal(res.data.userCode, "TEST-1234");
    assert.match(res.text, /https:\/\/play\.taptap\.com\/authorize\?code=TEST-1234/);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("watermark adapter is mandatory, Shadow-DOM isolated, avoids external URLs, keeps text >= 11px, and uses feedStore shim", () => {
  const code = buildAdapterScript();
  assert.match(code, /Made with OhMyGame/);
  assert.match(code, /attachShadow/);
  assert.match(code, /all:initial !important/);
  assert.match(code, /pointer-events:none/);
  assert.match(code, /font-size:11px/);
  assert.match(code, /width:14px !important;height:14px !important/);
  assert.match(code, /feedStore/);
  assert.match(code, /--omg-taptap-safe-bottom/);
  assert.doesNotMatch(code, /ohmygame\.ai/i);
  assert.doesNotMatch(code, /window\.open/);
});

test("injectAdapterIntoHtml is idempotent and places adapter before game scripts", () => {
  const html = `<!doctype html><html><head><title>Demo</title></head><body><script src="game.js"></script></body></html>`;
  const once = injectAdapterIntoHtml(html);
  const twice = injectAdapterIntoHtml(once);
  assert.equal(once, twice);
  assert.ok(once.indexOf(ADAPTER_FILENAME) < once.indexOf("game.js"));
});

test("fitTapTapText enforces CJK width rules and strips control/newline chars", () => {
  assert.equal(tapTapWidth("测试"), 6);
  const fitted = fitTapTapText("这是一个非常非常非常长的中文游戏标题\n带换行", 36, "Game");
  assert.ok(tapTapWidth(fitted) <= 36);
  assert.doesNotMatch(fitted, /\n/);
});

test("makePlaceholderCoverPng creates a valid compact PNG", () => {
  const png = makePlaceholderCoverPng("#101826", 600, 800);
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.ok(png.length < 300 * 1024, `expected cover < 300KB, got ${png.length}`);
});

test("exportForTapTapPlay exports game, injects watermark, preserves .taptap-play.json, and passes taptap-play check", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "omg-taptap-play-test-"));
  try {
    writeFileSync(
      path.join(dir, "index.html"),
      `<!doctype html><html><head><meta charset="utf-8"><title>Star Hopper</title></head><body><canvas id="c"></canvas><script src="main.js"></script></body></html>`,
    );
    writeFileSync(path.join(dir, "main.js"), `localStorage.setItem('best', '10'); console.log('ready');`);
    writeFileSync(path.join(dir, "ohmygame.json"), JSON.stringify({ title: "Star Hopper" }));
    writeFileSync(path.join(dir, "README.md"), "# Should be excluded");

    const first = await exportForTapTapPlay(dir);
    assert.equal(first.watermark, true);
    assert.equal(first.generatedCover, true);
    assert.ok(existsSync(path.join(first.outAbs, ADAPTER_FILENAME)));
    assert.ok(existsSync(path.join(first.outAbs, "game.json")));
    assert.ok(existsSync(path.join(first.outAbs, "cover.png")));
    assert.ok(existsSync(path.join(first.outAbs, "locales", "en.json")));
    assert.ok(existsSync(path.join(first.outAbs, "locales", "zh-CN.json")));
    assert.ok(!existsSync(path.join(first.outAbs, "ohmygame.json")));
    assert.ok(!existsSync(path.join(first.outAbs, "README.md")));

    const exportedHtml = readFileSync(path.join(first.outAbs, "index.html"), "utf8");
    assert.match(exportedHtml, /ohmygame-taptap-play\.js/);

    // Simulate a linked TapTap Play game and verify re-export preserves .taptap-play.json.
    const linkContent = JSON.stringify({ game: "abc123", url: "https://play.taptap.com/p/abc123-star-hopper" });
    writeFileSync(path.join(first.outAbs, ".taptap-play.json"), linkContent);
    const second = await exportForTapTapPlay(dir);
    assert.equal(second.linkedGame, true);
    assert.equal(second.watermark, true);
    assert.equal(readFileSync(path.join(second.outAbs, ".taptap-play.json"), "utf8"), linkContent);

    // If a local taptap-play.mjs exists beside the repo (during CI/dev verification), run real check --json!
    const scratchCli = path.resolve(PLUGIN_ROOT, "..", "taptap-play.mjs");
    if (existsSync(scratchCli)) {
      const stdout = execFileSync(process.execPath, [scratchCli, "check", second.outAbs, "--json"], {
        encoding: "utf8",
      });
      const report = JSON.parse(stdout);
      const blocking = (report.issues ?? []).filter((i) => i.level === "block");
      assert.equal(report.ok, true, `taptap-play check failed: ${JSON.stringify(report.issues)}`);
      assert.equal(blocking.length, 0, `unexpected blocking issues: ${JSON.stringify(blocking)}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("exportForTapTapPlay succeeds under Node --permission when parent directory is unreadable", () => {
  const parent = mkdtempSync(path.join(os.tmpdir(), "omg-restricted-parent-"));
  const project = path.join(parent, "nested-game");
  try {
    mkdirSync(path.join(project, "assets"), { recursive: true });
    writeFileSync(path.join(project, "index.html"), "<!doctype html><html><head><title>Nested</title></head><body><canvas></canvas></body></html>");
    writeFileSync(path.join(project, "assets", "data.json"), JSON.stringify({ ok: true }));
    writeFileSync(path.join(project, "cover.png"), makePlaceholderCoverPng("#112233", 60, 80));

    // Replicates OhMyGame's exact Node --permission sandbox: only plugin root and project root are granted; parent is NOT.
    const exportModUrl = new URL("../lib/export.mjs", import.meta.url).href;
    const out = execFileSync(
      process.execPath,
      [
        "--permission",
        `--allow-fs-read=${PLUGIN_ROOT}`,
        `--allow-fs-read=${project}`,
        `--allow-fs-write=${project}`,
        "--input-type=module",
        "-e",
        `import { exportForTapTapPlay } from ${JSON.stringify(exportModUrl)};
         const res = await exportForTapTapPlay(${JSON.stringify(project)});
         console.log(JSON.stringify({ ok: true, files: res.files, watermark: res.watermark, cover: res.cover }));`,
      ],
      { encoding: "utf8" },
    );
    const parsed = JSON.parse(out.trim());
    assert.equal(parsed.ok, true);
    assert.equal(parsed.watermark, true);
    assert.equal(parsed.cover, "cover.png");
    assert.ok(existsSync(path.join(project, ".ohmygame", "build", "taptap-play", "assets", "data.json")));
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
