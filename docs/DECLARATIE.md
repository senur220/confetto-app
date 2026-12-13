# AI and third-party declaration (Art. 5.2)

This file lists the libraries, tools and AI-made parts of this repository. The product was built from an empty folder during the event.

## 1. Libraries and components

Versions are those resolved in `web/package-lock.json`, `api/package-lock.json` and `runner/Cargo.lock`. Licences are those stated by the package manifests.

### `web/` (guest app, static export)

| Name | Version | Licence | Use |
|---|---|---|---|
| next | 16.5.1 | MIT | app framework, static export |
| react, react-dom | 19.3.1 | MIT | user interface |
| @mediapipe/tasks-vision | 1.4.0 | Apache-2.0 | face and pose landmarks in the browser, guiding the camera |
| jsqr | 1.4.0 | Apache-2.0 | QR code reading |
| typescript | 5.9.3 | Apache-2.0 | language (dev) |
| @types/react, @types/node | 19.3.3, 22.20.8 | MIT | types (dev) |

MediaPipe files shipped in `web/public/mediapipe/`: `face_landmarker.task`, `pose_landmarker_lite.task`, `vision_wasm_internal.js`, `vision_wasm_internal.wasm`. They come from Google MediaPipe (Apache-2.0); see `NOTICE.md`.

### `api/` (Cloudflare Worker)

| Name | Version | Licence | Use |
|---|---|---|---|
| @anthropic-ai/sdk | 1.20.0 | Apache-2.0 | photo checks through the Claude API |
| wrangler | 4.173.1 | MIT OR Apache-2.0 | run and deploy the Worker (dev) |
| @cloudflare/workers-types | 4.20260702.1 | MIT OR Apache-2.0 | types (dev) |
| @cloudflare/vitest-plugin | 1.11.3 | MIT | Worker tests (dev) |
| vitest | 4.1.12 | MIT | test runner (dev) |
| typescript | 5.9.3 | Apache-2.0 | language (dev) |

### `runner/` (Rust generator)

Direct dependencies in `runner/Cargo.toml`; transitive crates are pinned in `runner/Cargo.lock`.

| Name | Version | Licence | Use |
|---|---|---|---|
| serde | 1.0.230 | MIT OR Apache-2.0 | serialisation |
| serde_json | 1.0.157 | MIT OR Apache-2.0 | JSON |
| ureq | 3.6.0 | MIT OR Apache-2.0 | HTTP requests |
| tiny_http | 0.12.0 | MIT OR Apache-2.0 | local fake server, tests only |

### `admin/` (operator panel)

| Name | Version | Licence | Use |
|---|---|---|---|
| qrcode-generator (Kazuhiko Arase) | vendored as `admin/vendor/qrcode.js` | MIT | QR codes for tickets |

### Fonts

Bricolage Grotesque and Onest, SIL Open Font License 1.1 (texts next to the fonts, listed in `NOTICE.md`).

### External tools (not in the repository)

- ffmpeg and ffprobe: the runner calls them to burn the AI mark into each clip and to cut and join clips. Installed separately; ffmpeg is licensed under LGPL or GPL depending on the build.
- Node 24, Rust (edition 2024), Docker (optional, `runner/Dockerfile`).
- Services: Cloudflare (Workers, D1, R2, Email Service), Anthropic (Claude API), Higgsfield (video API), GitHub.

## 2. AI tools used to build the product

All work was done through Claude Code.

| Model | Role |
|---|---|
| Claude Fable 5.2 | direction, API contract, design direction, prompts for images and video, review |
| Claude Opus 5.5 | code (phone screens in `web/`) |
| Claude Sonnet 5.5 | code (`api/`, `runner/`, `admin/`, project skeleton) |
| Claude Haiku 5.5 | summaries and notes |

All product code, tests, copy and design in this repository were written with these tools during the event, directed and reviewed by the team.

## 3. AI inside the product

| Component | What it does |
|---|---|
| Claude Haiku 5.5 through the Claude API | checks the guest's photos (face visible, light, sharpness, one person, full body, same person) |
| Video model through the Higgsfield API | first version: Wan 3.0 reference-to-video generates the clip; current templates: Happy Wan video edit edits the template film so only the stand-in figure becomes the guest |
| MediaPipe Face Landmarker and Pose Landmarker | run on the phone to guide the camera; no photo leaves the phone for this |

## 4. AI-made media in the repository

Details and prompts are in `materiale/PROMPTS.md`. Every person shown in the repository's images is fictional and AI-generated.

- The fictional demo person (4 stills: front, left, right, body): Nano Banana 3.
- The wall of 11 stills of fictional people at events: Nano Banana 3 and Z-Image Turbo (Z-Image Turbo ran on the team's own computer).
- The sample clip and preview of the demo person (`web/public/demo/`): Wan 3.0, with the AI mark burned in.
- The AI mark (sparkle and the letters "AI"): made by the team with HTML and a render script in `runner/assets/`.
- The Confetto logo and favicon: drawn by Claude Fable 5.2 as SVG paths computed by a Python script it wrote; no image model was used. The letters are outlines taken from the Bricolage Grotesque font (OFL) with fontTools; `favicon.ico` and `apple-icon.png` are rasterised from the same geometry with Pillow and numpy.
- The prompt text in `materiale/templates/` was written by Claude Fable 5.2; the template recipes are in the same folders.

## 5. Media not in the repository

The two template films (`hackstage`, `festival`) are kept by the team and are not distributed. Their prompts and recipes are in `materiale/templates/hackstage/` and `materiale/templates/festival/`; to run generation, put your own `source.mp4` in the template's folder.

## 6. Rules the product enforces

- A visible AI mark (sparkle and the letters "AI") is burned into every generated clip by ffmpeg; a clip without it is never delivered.
- The clip page says in words that the clip is made with AI.
- The guest's photos are deleted when the session ends (delivered, blocked, failed or expired).
- Face photos come from the live camera; every guest accepts a consent screen before any photo is taken.
