# Confetto contract

Contract between the parts. Written Sat 12 Dec 2026, after 10:00; it changes only through the dated entries in this document. If something here blocks a part, report it instead of working around it.

## 1. Parts

| Folder | Part | Talks to |
|---|---|---|
| `web/` | Fan pages (Next.js, static export) | API only, same origin |
| `api/` | Worker: API, database, storage, minute cron | D1, R2, Claude |
| `runner/` | Laptop generator (Rust) | API only, plus the video provider and ffmpeg |
| `admin/` | Operator panel (static, served at `/admin/`) | API only |
| `tests/` | End-to-end and parallel-request tests | reads everything, writes only here |
| `materiale/` | Image and video prompts, template parts, demo person | — |
| `docs/` | Declaration | — |

One writer per folder. Nobody edits another folder, `CONTRACT.md` or `.gitignore`. Secrets are set by name with `wrangler secret put` or environment variables and are never stored in the repository.

Origin: `https://confetto.senurpro.com`. Everything under `/api/` is the Worker; everything else is static.

## 2. Pages

| Address | Shell | What it is |
|---|---|---|
| `/` | `web` index | Landing |
| `/b/{ticketCode}` | `/b/index.html` for any code | The whole fan flow, one page; the screen follows the session state |
| `/c/{clipId}` | `/c/index.html` for any id | Clip page |
| `/admin/` | `admin` | Operator panel |

The Worker serves the `/b/` and `/c/` shells for any code or id (static export has no dynamic routes). A ticket QR is just the `/b/{ticketCode}` address.

## 3. Conventions

- JSON, camelCase. Times are ISO 8601 UTC.
- Errors: HTTP status plus `{ "error": "CODE", "message": "developer text" }`. The fan-facing wording lives in `web/`, keyed by `CODE`.
- Session id and clip id: 128-bit random, hex. Session token: 256-bit random; the database stores only its SHA-256.
- Fan requests carry `Authorization: Bearer <sessionToken>`; runner requests `Bearer <RUNNER_KEY>`; admin requests `Bearer <ADMIN_KEY>`.
- Every state change is written as "only if still in the state I read", and the changed-row count is checked. The loser of a race gets `WRONG_STEP`.
- The job row is created in the same database batch as the move to `queued`.
- The event log never holds a name, an e-mail or a photo.

## 4. Session states

`started → consented → face_ok → body_ok → queued → generating → delivered`

Side exits: `review` (waiting for the operator, still live), and the closed states `blocked`, `failed`, `expired`.

| From | To | Trigger |
|---|---|---|
| — | `started` | ticket opened |
| `started` | `consented` | consent saved |
| `consented` | `face_ok` | face check passed |
| `face_ok` | `body_ok` | body check passed |
| `body_ok` | `queued` | generate pressed (template locks here) |
| `queued` | `generating` | runner claimed the job, or the simulated path started |
| `generating` | `delivered` | clip uploaded (or simulated clip attached) |
| `generating` | `review` | runner asked for review, or a job timed out |
| `review` | `delivered` / `failed` | operator approves / rejects |
| `consented`, `face_ok` | `blocked` | second rejected check; the ticket becomes `blocked` |
| `queued`, `generating` | `failed` | final failure reported |
| `started` … `body_ok` | `expired` | 15 minutes without a request |

- Live states: everything except `delivered`, `blocked`, `failed`, `expired`. The database enforces one live session per ticket.
- Scans are deleted on every move into `delivered`, `blocked`, `failed`, `expired`.
- The ticket becomes `used` only at `delivered`. A failed or expired session leaves it `free`.

## 5. Tables

| Table | Columns |
|---|---|
| `tickets` | `code` PK, `holder`, `kind` (`standard`, `demo`), `status` (`free`, `used`, `blocked`), `created_at` |
| `sessions` | `id` PK, `ticket_code`, `token_hash`, `state`, `live` (0/1), `face_attempts`, `body_attempts`, `template_id`, `outfit`, `clip_id`, `fail_reason`, `created_at`, `updated_at`. Unique index on `ticket_code` where `live = 1`. |
| `consents` | `id` PK, `ticket_code`, `name`, `email` (nullable), `text_version`, `text_shown`, `created_at`. Kept after the session ends. |
| `jobs` | `id` PK, `session_id`, `state` (`queued`, `claimed`, `done`, `failed`), `source` (`real`, `simulated`), `media_token`, `provider_request_id`, `model`, `cost_usd`, `attempts`, `claimed_at`, `created_at`, `updated_at`. Unique index allowing a single row with `state = 'claimed'`. Unique index on `session_id`. |
| `clips` | `id` PK, `session_id`, `job_id`, `file_key`, `source`, `created_at`, `delete_after` |
| `events` | `id` PK, `at`, `session_id`, `kind`, `detail` |
| `meta` | `key` PK, `value` — holds `lastCron`, `runnerSeenAt`, `paused`, daily job counter |

New columns after the first deploy go in a new migration file; never edit an applied one.

## 6. Storage keys (bucket binding `FILES`)

| Key | What |
|---|---|
| `scans/{sessionId}/{slot}.jpg` | slot is `face-front`, `face-left`, `face-right`, `body` |
| `clips/{clipId}.mp4` | final clip, label already burned in |
| `templates/{templateId}/preview.mp4`, `poster.jpg`, `sample.mp4` | shown in the picker; `sample.mp4` is the prepared clip used by the simulated path |
| `demo/person/{slot}.jpg` | the fictional person, for demo tickets |

No route serves a scan publicly, with one exception: the short-lived media address in section 8.

## 7. Fan API

| Call | Does | Success | Errors |
|---|---|---|---|
| `POST /api/ticket/open` `{code}` (optional bearer to resume) | Starts or resumes the live session | `{token, state, kind}` | `TICKET_UNKNOWN` 404, `TICKET_USED` 409, `TICKET_BLOCKED` 403, `TICKET_BUSY` 409 |
| `GET /api/session` | Current view for the page | `{state, kind, faceAttemptsLeft, bodyAttemptsLeft, templateId, clipId, source, failReason, queueAhead}` | — |
| `POST /api/session/consent` `{name, email?, accepted, textVersion, textShown}` | Saves the consent record | `{state}` | `CONSENT_REQUIRED` 400, `NAME_TOO_SHORT` 400 |
| `PUT /api/session/photo/{slot}` (JPEG bytes) | Stores one scan; face slots need `consented`, `body` needs `face_ok` | `{ok: true}` | `PHOTO_TOO_LARGE` 413 (over 8 MB), `PHOTO_NOT_IMAGE` 415 |
| `POST /api/session/check/face` | Verifier on the three face photos | `{ok: true, state}` or `{ok: false, reason, attemptsLeft, state}` | `PHOTOS_MISSING` 400, `CHECK_DOWN` 503 |
| `POST /api/session/check/body` | Verifier on the body photo plus the face; same-person check; stores the outfit description | same shape | same |
| `GET /api/templates` | Template list | `[{id, title, status, previewUrl, posterUrl}]`, status is `live` or `soon` | — |
| `POST /api/session/generate` `{templateId}` | Locks the template, moves to `queued`, creates the job | `{state, source}` | `TEMPLATE_UNKNOWN` 400, `PAUSED` 503, `DAILY_CAP` 503 |
| `GET /api/clip/{clipId}` | Clip page data | `{createdAt, expiresAt, source, videoUrl}` | `CLIP_GONE` 410 |
| `GET /api/clip/{clipId}/video` | The file, with byte-range support (206) | mp4 | `CLIP_GONE` 410 |
| `GET /api/demo/photo/{slot}` | The fictional person's photo; only for a session on a `demo` ticket | JPEG | `NOT_DEMO` 403 |

Errors on any fan call: `NO_SESSION` 401, `WRONG_STEP` 409, `SESSION_EXPIRED` 410, `RATE_LIMITED` 429.

Rules:
- A rejected check deletes the photos of that step and counts one attempt. Two attempts per step. The second rejection moves to `blocked`.
- `CHECK_DOWN` consumes no attempt and keeps the photos. Nobody passes when the verifier is down.
- Rejection `reason` is one of: `NO_FACE`, `FACE_COVERED`, `TOO_DARK`, `BLURRY`, `SECOND_PERSON`, `NOT_FULL_BODY`, `DIFFERENT_PERSON`, `NOT_A_PHOTO`, `OTHER`. A "cannot tell" on the same-person question does not reject.
- `generate` called twice, or twice at the same moment, yields exactly one job; the second caller gets the same success answer.
- `TICKET_BUSY`: another phone holds a live session that had a request in the last 15 minutes. After that the old session expires and the new phone takes over.
- A `demo` ticket uses the same calls. The page reads the photos from `/api/demo/photo/{slot}` and uploads them in place of camera captures. A real face never enters a demo session.

## 8. Runner API

| Call | Does | Success |
|---|---|---|
| `POST /api/runner/heartbeat` `{version}` | Marks the runner alive | `{paused}` |
| `POST /api/runner/claim` | Claims the oldest queued real job, or returns the job this runner already holds | 204, or `{jobId, sessionId, templateId, outfit, photos: {faceFront, faceLeft, faceRight, body}, providerRequestId}` |
| `POST /api/runner/job/{jobId}/submitted` `{providerRequestId, model}` | Saves the provider request id before any polling | `{ok: true}` |
| `PUT /api/runner/job/{jobId}/clip` (mp4 bytes; headers `X-Cost-Usd`, optional `X-Needs-Review: 1`) | Stores the clip, closes the job, session to `delivered` or `review` | `{clipId}` |
| `POST /api/runner/job/{jobId}/fail` `{reason, final, costUsd}` | `final: false` puts the job back in the queue (at most 3 attempts in total); `final: true` fails the session | `{state}` |

Errors: `RUNNER_KEY` 401, `JOB_NOT_YOURS` 409.

- `photos` are addresses of the form `/api/media/{mediaToken}/{slot}.jpg`. They need no header, because the video provider fetches them. They work only while the job is `claimed` and for at most 30 minutes.
- The runner is alive if it sent a heartbeat in the last 90 seconds or holds a claimed job.
- A job is `real` if the runner is alive and the system is not paused at the moment of `generate`; otherwise `simulated`.
- Simulated path: no provider call and no cost. About 45 seconds after `generate`, the session gets a clip row pointing at `templates/{templateId}/sample.mp4`, marked `simulated`. It advances on `GET /api/session` reads and on the cron.
- A job is never submitted to the provider twice. A restarted runner that gets back a job with a `providerRequestId` only polls. A claimed job with no saved id after a restart is reported failed.
- The runner burns the label "Generat cu AI" into the whole clip (bottom left, light text on a dark box) before upload. A clip without the label is never uploaded.
- The runner keeps a local spend ledger and refuses to submit when the total would pass its cap.

## 9. Admin API

All need `Bearer <ADMIN_KEY>`; otherwise `ADMIN_KEY` 401.

| Call | Does |
|---|---|
| `GET /api/admin/overview` | Counters, runner alive or not, verifier mode, `lastCron`, paused flag, live sessions, recent jobs and clips |
| `GET /api/admin/tickets`, `POST /api/admin/tickets` `{tickets: [{code?, holder?, kind}]}` | List and add tickets (a missing code is generated) |
| `POST /api/admin/ticket/{code}/unblock`, `…/release` | Unblock; release for a new run (`JOB_RUNNING` 409 while its job runs) |
| `GET /api/admin/session/{id}/photo/{slot}` | A scan, for review |
| `POST /api/admin/session/{id}/approve`, `…/reject`, `…/expire` | Decide a session in `review`; expire one before the queue |
| `DELETE /api/admin/clip/{clipId}` | Delete a clip at once |
| `GET /api/admin/clip/{clipId}/video` | The clip file for the operator, also while its session is in `review` (byte ranges as on the fan route). Added 12 Dec 12:15. |

Changed 12 Dec 16:30, after the first real-phone test: **checks are lenient and capture is instant.**
- A ticket is blocked after 5 refused face checks or 5 refused body checks (was 2). A check that fails for our own reasons (model error, timeout, unreadable answer) uses no attempt.
- The face check may refuse only for face reasons, the body check only for body reasons. A reason that does not belong to the kind is ignored and logged as `check_odd`. Found live: the model refused a face set with `NOT_FULL_BODY` twice and the ticket was blocked.
- The verifier refuses only what is truly unusable for generating a likeness. Glasses, hats, turned heads, a smile, mixed light and busy backgrounds pass. "Cannot tell" never refuses.
- On the phone no capture waits for perfect stillness: the page takes the sharpest frame the moment the pose is in range. Only three things stop a capture: no face, more than one person, far too dark.

Changed 12 Dec 15:05: **the body photo is live-guided or chosen from the phone.**
- Two ways, the guest picks: (a) live capture with guidance, taken by the page itself when the whole body is in frame and still; (b) a photo chosen from the phone's gallery.
- Live guidance runs only on the phone (MediaPipe Pose Landmarker, Apache-2.0, served from our origin). Nothing but the one chosen photo is uploaded, in the existing slot `body`.
- A chosen photo gets the same on-phone check before upload (one person, head to feet visible, large enough, not too dark), so the guest hears at once what is wrong.
- The server check stays the gate for both ways: same person as `face-front`, whole body from head to feet, one person, sharp and lit well enough to generate from. Attempts and reasons do not change.
- No new slot, route, state or table.

Changed 12 Dec 14:40: **live face capture, four face photos.**
- The face step is a live camera session, not a timer and a shutter. The phone watches the face on the device, tells the guest what to fix, and takes each photo by itself when the pose is right: front, head turned to the guest's left, to the guest's right, then front again smiling.
- Face detection runs only on the phone (MediaPipe Face Landmarker, Apache-2.0, files served from our own origin). No video and no detection data leave the phone; only the four chosen frames are uploaded, as before.
- New photo slot `face-smile`. Slots are now `face-front`, `face-left`, `face-right`, `face-smile`, `body`. `POST /api/session/check/face` needs all four face photos. The verifier is told: same person in all four, one frontal neutral, two turned, one frontal smiling; glasses and other accessories are fine.
- The runner's claim answer gains `photos.faceSmile`. The generator sends the references the model accepts, in this order of priority: body, face-front, face-smile, face-left, face-right.
- States, attempts and deletion rules do not change. The body photo step does not change.
- This is guidance and photo quality, not identity proof: the checks run in the guest's browser and can be bypassed by someone who tries.

Changed 12 Dec 13:50: **demo mode is removed from the product.**
- Every ticket uses the phone's real camera. There is no simulated camera, no "demo" badge and no demo wording anywhere a guest or operator can see.
- `GET /api/demo/photo/{slot}` is removed. `POST /api/admin/tickets` no longer takes `kind`; every ticket is stored as `standard`, and `POST /api/ticket/open` and `GET /api/session` no longer return `kind`. The `kind` column stays in the database (no destructive migration); existing rows are set to `standard`.
- The fictional person's photos in `materiale/demo-person/` remain only as test fixtures, uploaded through the normal photo routes by automated tests.
- Open point (not decided, do not change): what a ticket gets when no generator is alive. Until it is decided, the server keeps the prepared sample clip path as it is.

Changed 12 Dec 13:50: **the AI mark.** The visible mark on every clip and in the interface is a watermark: a two-star sparkle followed by the letters "AI", white fading to soft pink, with the accessible name "Generat cu AI". It replaces the text label "Generat cu AI" burned into the video and the interface chips. The clip page still says in words that the clip is made with AI. A clip without the burned mark is never delivered.

Added 12 Dec 13:35: **the name on the consent must be the name on the ticket.**
- When a ticket has a `holder`, `POST /api/session/consent` compares the typed `name` with it. Both are made comparable first: lower case, diacritics removed, every character that is not a letter or digit turned into a space, split into words. They match when every word of the shorter name is among the words of the longer one, in any order (so "Popescu Ion" and "Ion-Andrei Popescu" match "Ion Popescu"), and the shorter name has at least two words, or exactly as many words as the holder when the holder has one.
- No match: `NAME_MISMATCH` 422. The answer never contains the holder's name. The fifth failed try on a ticket blocks it (`TICKET_BLOCKED`); the operator unblocks it. Each failed try and the block are written to the event log.
- The consent row stores the typed name as before, plus `holder_matched` (1 when a holder existed and matched, null when the ticket had no holder).
- A ticket with no `holder` accepts any name of two characters or more, as before. The holder's name is never sent to the phone by any fan route.
- `POST /api/admin/tickets` keeps taking `holder`; the panel can add one ticket with a holder's name.

Added 12 Dec 13:35, security baseline:
- Every response carries `Strict-Transport-Security: max-age=31536000`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` and `X-Frame-Options: DENY`. Photos and admin answers carry `Cache-Control: no-store`.
- `POST /api/ticket/open` with an unknown code counts against the caller's address: more than 10 unknown codes in 10 minutes answers `RATE_LIMITED` 429 until the window passes.
- Photos and clips are reachable only with the session's token, the runner key, the admin key, or (for a delivered clip) its unguessable id. Stored files and the database are encrypted at rest by the storage provider; traffic is HTTPS only.

Added 12 Dec 12:18: ticket codes are stored in upper case and matched without regard to case. `POST /api/ticket/open` and `POST /api/admin/tickets` trim the code and turn it to upper case before use, so a code typed by hand in lower case opens the same ticket.

Added 12 Dec 12:15: each entry of `liveSessions` in the overview carries `failReason` and `clipId` (null when absent), so the panel can say why a session is in `review` and whether it has a clip.
| `POST /api/admin/pause` `{paused}` | Stop or allow new real jobs |
| `GET /api/admin/events?session=` | Event log, filterable by session |

## 10. Cron (every minute)

Stores `lastCron`; expires idle sessions; finishes simulated jobs; sends to `review` a real job that waited over 20 minutes in the queue or was claimed over 30 minutes ago; deletes clips past `delete_after` (7 days after delivery).

## 11. Verifier

- Photos: Claude Haiku 5.5, from the Worker. Clip frames (later, first thing to be cut): Claude Opus 5.5.
- It judges only the person in the foreground, rejects only for the reasons listed in section 7, and never comments on looks, age or clothes and never identifies anyone.
- The body check also returns a plain description of the outfit, which the runner puts in the video prompt.
- `VERIFIER_MODE` is `claude` or `simulated`. `simulated` exists for local tests and is shown in the admin overview. In `claude` mode a missing key or a failed call is `CHECK_DOWN`.

## 12. Names of secrets and settings

| Where | Name |
|---|---|
| Worker secrets | `ADMIN_KEY`, `RUNNER_KEY`, `ANTHROPIC_API_KEY` |
| Worker vars | `VERIFIER_MODE`, `DAILY_JOB_CAP` (default 25) |
| Worker bindings | `DB` (D1 `confetto-hack-db`), `FILES` (R2 `confetto-hack-files`), `ASSETS` |
| Runner environment | `CONFETTO_API`, `CONFETTO_RUNNER_KEY`, `HIGGSFIELD_API_KEY`, `HIGGSFIELD_API_SECRET`, `CONFETTO_CAP_USD` (default 15) |

No secret is ever written to a file in the repo, a log or a report.

## 13. Never cut

Burned-in AI label; consent record; scan deletion; single job in flight and the runner as kill switch; admin behind a key; spend ledger.

## Changed 13 Dec 04:20: two edit templates

- The templates are `hackstage` (title "La Hackstage") and `festival` (title "La festival"), both `live`, in that order. `sala` leaves the picker and the template list; its files stay in the bucket for clips already delivered.
- A template is a finished 15 second film in which a green mannequin stands in for the guest. The guest's clip is that same film, edited by the video model so that only the mannequin becomes the guest. Nothing else in the film changes.
- Each template has a recipe in `materiale/templates/{id}/`: `recipe.json` (model slug, edit mode, resolution, aspect; the duration follows the source film), `prompt.txt` (`{outfit}` is replaced with the outfit text from the body check) and `source.mp4` (the film, kept on the generator machine, never in git).
- Production resolution is 480p, the format the live runs of 13 Dec delivered (15 s, video edit). `CONFETTO_RESOLUTION` overrides it for one run.
- Storage: `templates/{id}/preview.mp4` and `poster.jpg` are made from the film as it is, mannequin visible. `sample.mp4` is the same film with the AI mark burned in; the simulated path delivers it.
- `POST /api/runner/claim` also returns `photos.faceSmile`. The runner sends the reference images in this order: face-front, face-smile, face-left, face-right, body.
- The runner uploads a template's source film once per run and reuses it. Its cost estimate uses the provider's "with video input" rate, and a job whose estimate would pass `CONFETTO_CAP_USD` is not sent.
- `POST /api/admin/.../approve` refuses a clip whose file was deleted: `CLIP_GONE` 409, the ticket is not consumed.

## Changed 13 Dec 05:20: real jobs get two hours

The first real job with the video edit model took 52 minutes at the provider (480p, 15 s). The earlier limits (runner 25 min, Worker 30 min) failed it while it was still being made.

- Worker cron: a real job goes to `review` after 120 minutes in the queue (`QUEUE_TIMEOUT`) or 120 minutes claimed (`GENERATION_TIMEOUT`). Before: 20 and 30.
- Runner: waits for the provider 6300 seconds by default (`CONFETTO_POLL_TIMEOUT_SECS`), logs every 5 minutes while waiting, and on a final `PROVIDER_TIMEOUT` keeps the provider request id in `work/timeouts/{jobId}`.
- Sessions in `queued`, `generating` or `review` do not expire from idleness; a guest can close the page and come back.
- The waiting screen states no duration.
- One job runs at a time, so with this model the product delivers about one clip an hour per runner.

## Changed 13 Dec 08:45: ready gate, headless body copy, clip e-mail, full template film

- Face step: nothing is captured until the face has been in the circle, facing the camera, for 1.2 seconds without a break. The gate runs before the first pose and again after "Refac toate". Without face detection the gate is a button.
- `POST /api/session/check/body` takes an optional multipart part `gen`: the body photo cropped below the chin, made on the phone from the pose landmarks. The check still runs on the full photo. The verifier answers one more boolean, `gen_ok` (same photograph, no face visible). When the check passes and `gen_ok` is true, the copy is stored as `scans/{sid}/body-gen.jpg` and the runner receives it in the body slot; otherwise the full photo is used and an event `gen_skipped` is written. `gen` is never a reason to refuse a guest. It is deleted with the other scans.
- Clip e-mail: when a session becomes `delivered` and the consent holds an e-mail address, the Worker sends one message with the clip link (`consents.clip_mail_at` guards against a second send). Transport: the `EMAIL` binding (Cloudflare Email Service, sender in `MAIL_FROM`), or `RESEND_API_KEY` when there is no binding. A failed send never changes the delivery; events `mail_sent`, `mail_failed`. The event log holds no address.
- Template picker: `preview.mp4` is the template's whole 15-second film, muted; only the card in focus plays, from the start, in a loop.
- Landing: the page no longer preloads the flow's code or camera models; they load on the scan and consent screens of `/b`.
