# Confetto

Confetto gives each attendee of a festival, concert or company event a short personal video of themselves at the event. The guest opens a ticket link on a phone, takes a few photos with the camera, picks a template, and receives an AI-generated clip of about 15 seconds. Every clip carries a visible AI mark and the clip page says it was made with AI.

Built by team SENUR at HACKSTAGE, Bucharest, 12-13 Dec 2026.

- Live: https://confetto.senurpro.com
- Walkthrough of the whole flow: https://confetto.senurpro.com/demo

## Guest flow

1. The guest opens `/b/{ticketCode}` (the QR code on a ticket is this address).
2. They read and accept the consent screen.
3. Face step: four face photos (front, left, right, smile) taken with the camera, which the guest reviews and can retake. A check on the server decides if they pass.
4. Body step: one full-body photo, checked against the face photos.
5. They pick a template. Two templates (Hackstage and festival).
   A template is a finished 15 second film in which a green stand-in figure plays the guest. The guest's clip is the same film, edited by the video model so that only the stand-in becomes the guest. Recipes and prompts are in `materiale/templates/{id}/`. The films themselves are not in the repository: to run generation, put your own `source.mp4` in the template's folder.
6. They press generate. The job is queued; the page shows progress.
7. The generator produces the clip. The photos are deleted and the ticket is marked used.
8. The guest gets the clip page at `/c/{clipId}` to watch and download.

Session states: `started`, `consented`, `face_ok`, `body_ok`, `queued`, `generating`, `delivered`, plus `review`, `blocked`, `failed`, `expired`. The full contract (routes, tables, error codes) is in [`CONTRACT.md`](CONTRACT.md).

## Architecture

| Folder | What it is |
|---|---|
| `web/` | Next.js 16 / React 19 static export: landing page, the guest flow (`/b`), the clip page (`/c`), the `/demo` walkthrough. Face and pose guidance runs in the browser with MediaPipe models. |
| `api/` | One Cloudflare Worker: JSON API under `/api/`, serves the static files, D1 database, R2 storage, and a cron trigger that runs every minute (expires idle sessions, deletes old clips). Photo checks call the Claude API; a simulated verifier exists for local work. |
| `runner/` | Rust program that runs on a laptop. It polls the Worker for queued jobs, calls the video model through the Higgsfield API (Happy Wan video edit: the template film plus the guest's five photos), burns the AI mark into the result with ffmpeg, and uploads the clip. It keeps a local spend ledger and stops at a configurable cap. |
| `admin/` | Static operator panel served at `/admin/`: tickets, queue, pause, review, clip removal. Protected by `ADMIN_KEY`. |

The Worker serves `web/` and `admin/` from one `dist/` folder built by `scripts/assemble.mjs`.

## Rules the product enforces

- Face photos come from the live camera (`getUserMedia`); the face step has no file picker. The body step also lets a guest choose an existing image, which goes through the same checks.
- One clip per ticket: the database allows one live session per ticket, and a ticket becomes `used` only when its clip is delivered.
- Photo checks: face visible and uncovered, enough light, sharp, one person, full body for the body step, same person in face and body photos. Five refused checks on a step block the ticket; a failure on our side uses no attempt.
- Photos are deleted when a session ends in `delivered`, `blocked`, `failed` or `expired`.
- A clip is kept for 7 days, then deleted by the cron job.
- An AI mark (a sparkle and the letters "AI") is burned into every generated clip by ffmpeg; the clip page states it in words.
- A daily job cap (`DAILY_JOB_CAP`, default 25) and an operator pause switch limit generation.

## Run locally

Requirements: Node 24, npm. For the runner also Rust (edition 2024) and ffmpeg.

```
npm --prefix web install
npm --prefix api install
```

Create `api/.dev.vars` (not committed) with these names:

```
ADMIN_KEY=...
RUNNER_KEY=...
ANTHROPIC_API_KEY=...        # only for VERIFIER_MODE=claude
VERIFIER_MODE=simulated      # "simulated" needs no API key
```

Then, from the repository root:

```
npm run dev                      # builds web + admin into dist/, applies D1 migrations locally, starts wrangler dev
npm --prefix api run seed:local  # creates ten local test tickets STD-1 to STD-10
```

Open `http://localhost:8787/b/STD-1`. The operator panel is at `http://localhost:8787/admin/`.

Runner (optional, needs a video provider account):

```
cd runner
cargo run -- run --dry   # fake provider, no cost, test-pattern clips
cargo run -- run         # real provider
```

A `runner/Dockerfile` is included (see `runner/README.md`). In this public copy the landing page's hero clip is replaced by the sample clip of the fictional person.

Runner settings are read from the environment (names only in `runner/.env.example`; `api/.dev.vars.example` for the Worker): `CONFETTO_API`, `CONFETTO_RUNNER_KEY`, `HIGGSFIELD_API_KEY`, `HIGGSFIELD_API_SECRET`, and optionally `CONFETTO_RESOLUTION`, `CONFETTO_MATERIALE`, `CONFETTO_CAP_USD`, `CONFETTO_WORK`, `CONFETTO_FFMPEG`, `CONFETTO_FFPROBE`, `CONFETTO_MARK`. Other subcommands: `probe`, `label <in> <out>`, `once <templateId> <photosDir> <out.mp4> [--dry]`.

## Deploy

`api/wrangler.jsonc` defines the Worker `confetto-hack`, a D1 database `confetto-hack-db`, an R2 bucket `confetto-hack-files`, a one-minute cron, and a custom domain. To deploy to another Cloudflare account, create the D1 database and R2 bucket, replace the `database_id` and the route in that file, then:

```
cd api
npx wrangler secret put ADMIN_KEY
npx wrangler secret put RUNNER_KEY
npx wrangler secret put ANTHROPIC_API_KEY
npx wrangler d1 migrations apply DB --remote
cd ..
npm run deploy                         # builds, then wrangler deploy
npm --prefix api run template:remote -- <templateId> <folder>   # uploads sample.mp4, preview.mp4, poster.jpg for a template
```

Secrets are set by name only and never stored in the repository.

## Tests

```
npm --prefix api test                   # vitest on the Worker (workerd), config in api/wrangler.test.jsonc
npm --prefix api run typecheck
cd runner && cargo test                 # runner flow tests with a local fake server
node web/lib/faceGuide.check.mts        # face guidance rules
node web/lib/bodyGuide.check.mts        # body guidance rules
```

## Repository layout

```
web/        guest pages (Next.js), public assets, MediaPipe models, fonts
api/        Worker source (src/), D1 migrations, tests, seed and template scripts
runner/     Rust generator, AI mark asset, tests
admin/      operator panel
scripts/    assemble.mjs (builds dist/)
docs/       DECLARATIE.md (AI and third-party declaration)
materiale/  AI-generated demo material and its prompts
CONTRACT.md the API and state contract between the parts
```

## AI use

The code was written with AI coding assistants under the team's direction. The product itself uses the Claude API for photo checks and a video model through Higgsfield for the clips. The demo person and all example people in the images are AI-generated and fictional. Tools, models, libraries and AI-made parts are listed in [`docs/DECLARATIE.md`](docs/DECLARATIE.md).

## Third-party

Fonts Bricolage Grotesque and Onest are under the SIL Open Font License (texts next to the fonts). Face and pose landmark models and the WebAssembly runtime in `web/public/mediapipe/` come from Google MediaPipe.

## Licence

All rights reserved by team SENUR; see [`LICENSE`](LICENSE). The repository is public so the HACKSTAGE 2026 jury and organiser can read and evaluate it; it is not open source. The organiser's rights under the event rules (Art. 8.1 and 8.4) are unaffected.
