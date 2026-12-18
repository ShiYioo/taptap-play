---
name: taptap-play
description: Export OhMyGame HTML5 games with a Made with OhMyGame credit watermark and TapTap Play sandbox adapter, preview locally, check red lines, and publish to play.taptap.com.
metadata:
  ohmygame-title: TapTap Play Publishing
  ohmygame-title-zh-CN: TapTap Play 发布
  ohmygame-description-zh-CN: 自动注入 Made with OhMyGame 水印并适配 TapTap Play 沙箱，支持本地预览、预检、发布测试版与上线。
  ohmygame-categories: publishing
---

# Publishing an OhMyGame HTML5 Game to TapTap Play

Use this plugin's `omg taptap-play` commands to turn an OhMyGame HTML5 project into a TapTap Play-ready build at `.ohmygame/build/taptap-play/` and publish it to `https://play.taptap.com`.

## Standard workflow

1. **Ensure the official CLI is downloaded**:
   ```sh
   omg taptap-play prepare
   ```
2. **Export with the OhMyGame watermark and sandbox bridge**:
   - If the project uses a bundler (`package.json` with `scripts.build`), run the build first so `dist/`, `build/`, or `out/` contains `index.html`.
   - Then run:
     ```sh
     omg taptap-play export
     ```
   - By default, export copies allowed static files into `.ohmygame/build/taptap-play/`, preserves `.taptap-play.json` so re-publishes update the same game, injects `ohmygame-taptap-play.js` (a non-interactive `Made with OhMyGame` watermark at the bottom-left + a safe `localStorage`/`feedStore` shim and safe-area listener), ensures `game.json` and `locales/en.json` exist, and runs preflight checks.
3. **Preview in TapTap Play's production sandbox**:
   ```sh
   omg taptap-play preview --action start
   ```
   Verify the game starts without network/storage errors and that the watermark stays clear of the HUD and TapTap Play safe areas. Stop when done (`omg taptap-play preview --action stop`).
4. **Sign in (once per machine)**:
   ```sh
   omg taptap-play login
   ```
   Show the returned `verifyUrl` to the human so they can approve sign-in in a browser. Never ask for passwords or tokens.
5. **Upload a test build**:
   ```sh
   omg taptap-play publish
   ```
   Share the returned `testBuild.url` with the author. Wait for explicit confirmation before releasing.
6. **Release after author confirmation**:
   - Preview the release effect: `omg taptap-play release <snapshot>`
   - Confirm once approved: `omg taptap-play release <snapshot> --confirm <fullSnapshot> --expected '<previewJson>'`
7. **Apply for the recommendation feed (optional)**:
   - Replace the auto-generated placeholder `cover.png` with a real 3:4 game screenshot (about 600×800, ≤ 300 KB, no text/watermark on the cover).
   - Keep first-screen download under 3 MiB (hard limit 4 MiB).
   - Run `omg taptap-play recommend apply` and monitor with `omg taptap-play recommend status`.

## Compliance & watermark guardrails

- **Never add external URLs, domains (`ohmygame.ai`), QR codes, or promotional CTAs** ("visit ...", "download ...", "play more at ...") in the game UI, `game.json`, or `cover` — TapTap Play's automated AI screenshot/text checker rejects external promotion (`luring players to other sites`).
- Keep the credit watermark strictly brand-only (`Made with OhMyGame`), non-interactive (`pointer-events: none`), `>= 11px`, and clear of the top 52px host bar.
- Never load external CDN scripts, fonts, images, or APIs in the exported game; bundle every asset locally with relative paths.
