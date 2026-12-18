# TapTap Play Plugin for OhMyGame

An [OhMyGame](https://ohmygame.ai) plugin that exports HTML5 games into [TapTap Play](https://play.taptap.com)-ready builds—automatically injecting a subtle, TapTap Play-compliant **"Made with OhMyGame"** credit watermark and sandbox adapter—and wraps TapTap Play's official CLI (`taptap-play.mjs`) for local sandbox preview, preflight checks, test-build publishing, release confirmation, and recommendation review.

## Features

- **Automatic OhMyGame Credit Watermark**: Injects the OhMyGame logo + `Made with OhMyGame` pill in the bottom-left corner (configurable corner & opacity):
  - Strictly brand-only credit (no URLs, domains, QR codes, or external promotion CTAs that trigger TapTap Play red-line rejections).
  - Non-interactive (`pointer-events: none; user-select: none`) and `>= 11px` font size so it never interferes with gameplay or triggers `taptap-play quality` tap-target / tiny-text warnings.
  - Dynamically tracks TapTap Play host `safe` area messages (`--omg-taptap-safe-bottom`, `--omg-taptap-safe-top`, `--omg-taptap-safe-right`) and `env(safe-area-inset-*)`.
- **TapTap Play Sandbox Bridge (`ohmygame-taptap-play.js`)**:
  - Wraps `window.localStorage` safely inside TapTap Play's `sandbox="allow-scripts"` iframe, reading initial saves from `window.name` (`feedStore`) and syncing human-mode writes back via `parent.postMessage({ __g: 1, type: 'store', data }, '*')`.
  - Listens for host `init`, `safe`, `run`, `mode`, `mute`, and `unlock` messages, forwards navigation keys (`Escape`, `PageUp`, `PageDown`), and reports `activity`.
  - Exposes `window.omgTapTapPlay` for games that want deeper integration.
- **Zero-Friction Export (`omg taptap-play export`)**:
  - Auto-detects static project roots or built outputs (`dist/`, `build/`, `out/`, `.ohmygame/build/web/`).
  - Preserves `.taptap-play.json` across re-exports so updates stay linked to the same TapTap Play game.
  - Generates valid `game.json`, `locales/en.json`, and a fallback 600×800 `cover.png` if no cover image exists yet.
- **Native OhMyGame Project Panel & Agent Skill**:
  - Includes a bilingual (English / 简体中文) project panel built with OhMyGame's plugin UI kit and a bundled Agent Skill (`skills/taptap-play/SKILL.md`).

## Installation

```sh
omg plugin add ShiYioo/taptap-play --yes
```

Then star it in any HTML5 game project:

```sh
omg plugin star taptap-play
```

## Quick Start

```sh
# 1. Download TapTap Play's official single-file CLI into plugin data
omg taptap-play prepare

# 2. Export your HTML5 game with the OhMyGame watermark + sandbox bridge
omg taptap-play export

# 3. Preview locally inside TapTap Play's production sandbox
omg taptap-play preview --action start

# 4. Sign in via browser approval link (no passwords or manual tokens)
omg taptap-play login

# 5. Upload a test build and run TapTap Play's automated red-line check
omg taptap-play publish

# 6. Preview and confirm release to go live
omg taptap-play release <snapshot>
omg taptap-play release <snapshot> --confirm <fullSnapshot> --expected '<previewJson>'
```

## License

MIT
