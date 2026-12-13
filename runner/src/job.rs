use crate::api::{Api, Claim};
use crate::config::{Config, Recipe};
use crate::ledger::Ledger;
use crate::provider::{GenRequest, Poll, Provider, SubmitError};
use crate::{err, log, video, Result};
use std::fs;
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

pub struct Ctx<'a> {
    pub cfg: &'a Config,
    pub api: &'a Api,
    pub provider: &'a dyn Provider,
    pub ledger: &'a Ledger,
}

#[derive(Debug, PartialEq, Clone, Copy)]
pub enum Outcome {
    Delivered,
    Failed,
    /// Nothing was submitted and the runner must stop.
    CapReached,
    /// Not settled; the job stays claimed and is picked up again.
    Stuck,
}

/// Heartbeat, then claim and process at most one job. `None` when paused or nothing is queued.
pub fn step(ctx: &Ctx) -> Result<Option<Outcome>> {
    if ctx.api.heartbeat(env!("CARGO_PKG_VERSION"))? {
        return Ok(None);
    }
    Ok(ctx.api.claim()?.map(|c| process(ctx, &c)))
}

/// Runs `f` while a second thread sends a heartbeat every `every`. The API calls a runner dead after 90 s without
/// one, so this goes on while a job waits, downloads, labels or uploads. A failed heartbeat is only logged.
pub fn with_heartbeats<T>(api: &Api, every: Duration, f: impl FnOnce() -> T) -> T {
    let stop = AtomicBool::new(false);
    std::thread::scope(|s| {
        s.spawn(|| {
            let (tick, mut since) = (every.min(Duration::from_secs(1)), Instant::now());
            while !stop.load(Ordering::Relaxed) {
                std::thread::sleep(tick);
                if since.elapsed() >= every {
                    since = Instant::now();
                    if let Err(e) = api.heartbeat(env!("CARGO_PKG_VERSION")) {
                        log(&format!("heartbeat failed: {e}"));
                    }
                }
            }
        });
        let out = f();
        stop.store(true, Ordering::Relaxed);
        out
    })
}

pub fn run_loop(ctx: &Ctx) -> Result<()> {
    with_heartbeats(ctx.api, Duration::from_secs(25), || run_loop_inner(ctx))
}

fn run_loop_inner(ctx: &Ctx) -> Result<()> {
    loop {
        match step(ctx) {
            Ok(Some(Outcome::CapReached)) => return err("spend cap reached; raise CONFETTO_CAP_USD to go on"),
            Ok(Some(Outcome::Stuck)) => std::thread::sleep(Duration::from_secs(5)),
            Ok(Some(_)) => {}
            Ok(None) => std::thread::sleep(Duration::from_secs(3)),
            Err(e) => {
                log(&format!("loop error: {e}"));
                std::thread::sleep(Duration::from_secs(5));
            }
        }
    }
}

/// One log line per phase with its duration.
fn phase(job: &str, name: &str, since: Instant) {
    log(&format!("job {job}: {name} took {:.1}s", since.elapsed().as_secs_f32()));
}

fn safe_id(s: &str) -> bool {
    !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn fail(ctx: &Ctx, job: &str, reason: &str, fin: bool) -> Outcome {
    let cost = ctx.ledger.job_cost(job).max(0.0);
    log(&format!("job {job} failed: {reason} (final={fin}, cost={cost:.3})"));
    if let Err(e) = ctx.api.fail(job, reason, fin, cost) {
        log(&format!("could not report the failure: {e}"));
    }
    Outcome::Failed
}

fn refund(ctx: &Ctx, job: &str) {
    let spent = ctx.ledger.job_cost(job);
    if spent > 0.0 {
        let _ = ctx.ledger.record(job, "refund", spent);
    }
}

/// The local job folder goes away on every path except "not settled", where it holds the saved request id.
fn process(ctx: &Ctx, claim: &Claim) -> Outcome {
    if !safe_id(&claim.job_id) {
        log("claim has an unsafe job id; skipped");
        return Outcome::Stuck;
    }
    let dir = ctx.cfg.work.join("jobs").join(&claim.job_id);
    let mut keep = false;
    let out = run(ctx, claim, &dir, &mut keep);
    if !keep {
        let _ = fs::remove_dir_all(&dir);
    }
    out
}

fn run(ctx: &Ctx, claim: &Claim, dir: &Path, keep: &mut bool) -> Outcome {
    let job = claim.job_id.as_str();
    if !safe_id(&claim.template_id) {
        return fail(ctx, job, "BAD_TEMPLATE", true);
    }
    let tpl = ctx.cfg.materiale.join("templates").join(&claim.template_id);
    let marker = dir.join("submit-started");
    let idfile = dir.join("request-id");

    let saved = claim
        .provider_request_id
        .clone()
        .or_else(|| fs::read_to_string(&idfile).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()));
    let rid = match saved {
        Some(id) => {
            // restart: the job is only polled, never submitted again
            if fs::create_dir_all(dir).is_err() {
                return Outcome::Stuck;
            }
            let model = fs::read_to_string(dir.join("model")).unwrap_or_else(|_| "unknown".into());
            if claim.provider_request_id.is_none() && save_id(ctx, job, &id, model.trim()).is_err() {
                *keep = true;
                return Outcome::Stuck;
            }
            log(&format!("job {job}: resuming, polling only"));
            id
        }
        // a submit was started before the restart and nothing was saved: cannot know, so never submit again
        None if marker.exists() => return fail(ctx, job, "RESTART_NO_ID", true),
        None => match submit_fresh(ctx, claim, &tpl, dir, keep) {
            Ok(id) => id,
            Err(o) => return o,
        },
    };

    let t = Instant::now();
    let waited = wait(ctx.provider, ctx.cfg, job, &rid);
    phase(job, "wait", t);
    match waited {
        Waited::Done(url) => finish(ctx, job, &url, &tpl, dir, keep),
        Waited::Failed(why) => {
            log(&format!("provider failed: {why}"));
            refund(ctx, job);
            fail(ctx, job, "PROVIDER_FAILED", false)
        }
        Waited::Nsfw => {
            refund(ctx, job);
            fail(ctx, job, "PROVIDER_NSFW", true)
        }
        Waited::Canceled => {
            refund(ctx, job);
            fail(ctx, job, "PROVIDER_CANCELED", false)
        }
        // may still finish and be charged: keep the spend, do not requeue
        // the paid result can still be fetched later, so the request id is kept outside the job folder
        Waited::Timeout => {
            keep_timeout_id(ctx.cfg, job, &rid);
            fail(ctx, job, "PROVIDER_TIMEOUT", true)
        }
        Waited::Stuck => {
            *keep = true;
            Outcome::Stuck
        }
    }
}

fn save_id(ctx: &Ctx, job: &str, id: &str, model: &str) -> Result<()> {
    let mut last = crate::Error("no attempt".into());
    for attempt in 0..5u64 {
        match ctx.api.submitted(job, id, model) {
            Ok(()) => return Ok(()),
            Err(e) => {
                log(&format!("saving the request id failed: {e}"));
                last = e;
                std::thread::sleep(Duration::from_millis(500 * (attempt + 1)));
            }
        }
    }
    Err(last)
}

/// The template's prompt with `{outfit}` filled in. The text is the director's; missing or empty means no job.
pub fn read_prompt(tpl: &Path, outfit: Option<&str>) -> Option<String> {
    let t = fs::read_to_string(tpl.join("prompt.txt")).ok()?;
    (!t.trim().is_empty()).then(|| t.trim().replace("{outfit}", outfit.unwrap_or("")))
}

/// Uploads the first `room` files of `refs/` (sorted by name) and returns their public addresses in that order.
/// Only the ones that fit are uploaded.
pub fn upload_refs(provider: &dyn Provider, tpl: &Path, room: usize) -> Result<Vec<String>> {
    let mut refs: Vec<_> = fs::read_dir(tpl.join("refs"))
        .map(|d| d.filter_map(|e| e.ok()).map(|e| e.path()).filter(|p| p.is_file()).collect())
        .unwrap_or_default();
    refs.sort();
    refs.iter().take(room).map(|r| provider.upload(r)).collect()
}

/// The public address of a template's source film. Uploaded once per run: the next job with the same file reuses it
/// (the provider keeps uploads for days). The key holds size and time, so a replaced film is uploaded again.
pub fn source_url(provider: &dyn Provider, file: &Path) -> Result<String> {
    static SENT: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
    let meta = fs::metadata(file)?;
    let key = format!("{}|{}|{:?}", file.display(), meta.len(), meta.modified().ok());
    let sent = SENT.get_or_init(Default::default);
    if let Some(url) = sent.lock().unwrap().get(&key) {
        return Ok(url.clone());
    }
    let url = provider.upload(file)?;
    sent.lock().unwrap().insert(key, url.clone());
    Ok(url)
}

/// References in the order the model sees them. An edit goes face first, as the prompt says (images 1-4 faces,
/// image 5 the body); the reference models keep the body first so the limit never cuts it.
pub fn photo_slots<'a>(p: &'a crate::api::Photos, edit: bool) -> Vec<(&'static str, &'a String)> {
    let mut faces = vec![("face-front", &p.face_front)];
    if let Some(a) = &p.face_smile {
        faces.push(("face-smile", a));
    }
    faces.extend([("face-left", &p.face_left), ("face-right", &p.face_right)]);
    let mut slots = Vec::new();
    if edit {
        slots.extend(faces);
        slots.push(("body", &p.body));
    } else {
        slots.push(("body", &p.body));
        slots.extend(faces);
    }
    slots
}

/// Recipe, photos, prompt, references, source film, estimate, cap check, then the one submit. `Err` carries the outcome already reported.
fn submit_fresh(ctx: &Ctx, claim: &Claim, tpl: &Path, dir: &Path, keep: &mut bool) -> std::result::Result<String, Outcome> {
    let job = claim.job_id.as_str();
    // up to here nothing was submitted, so a requeue (final = false) is safe
    if fs::create_dir_all(dir).is_err() {
        return Err(fail(ctx, job, "NO_WORK_DIR", false));
    }
    // a template without a usable recipe never falls back to another one; nothing is uploaded or estimated for it
    let recipe = match Recipe::load(tpl, &ctx.cfg.tools, ctx.cfg.resolution_override.as_deref()) {
        Ok(r) => r,
        Err((reason, why)) => {
            log(&format!("template {}: {why}", claim.template_id));
            return Err(fail(ctx, job, reason, true));
        }
    };
    // priority order; what does not fit the model's limit is dropped from the end
    let slots = photo_slots(&claim.photos, recipe.model.is_edit());
    for &(slot, addr) in &slots {
        // the provider fetches the photos itself; here they are only checked, and never written to disk
        if let Err(e) = ctx.api.check_photo(addr) {
            log(&format!("photo {slot}: {e}"));
            return Err(fail(ctx, job, "PHOTO_FETCH", false));
        }
    }
    let Some(prompt) = read_prompt(tpl, claim.outfit.as_deref()) else { return Err(fail(ctx, job, "NO_PROMPT", true)) };
    let max = recipe.model.max_images();
    let mut image_urls: Vec<String> = slots.iter().take(max).map(|(_, a)| ctx.api.public_url(a)).collect();
    match upload_refs(ctx.provider, tpl, max - image_urls.len()) {
        Ok(mut u) => image_urls.append(&mut u),
        Err(e) => {
            log(&format!("reference upload: {e}"));
            return Err(fail(ctx, job, "REF_UPLOAD", false));
        }
    }
    // still before the submit marker, so a failed upload of the film is a plain requeue
    let video_url = match recipe.source.as_deref().map(|f| source_url(ctx.provider, f)).transpose() {
        Ok(u) => u,
        Err(e) => {
            log(&format!("source film upload: {e}"));
            return Err(fail(ctx, job, "SOURCE_UPLOAD", false));
        }
    };
    let req = GenRequest {
        model: recipe.model,
        prompt,
        image_urls,
        duration: recipe.duration,
        resolution: recipe.resolution.clone(),
        aspect: recipe.aspect.clone(),
        audio: recipe.audio,
        video_url,
    };
    let est = match ctx.provider.estimate(&req) {
        Ok(e) => e,
        Err(e) => {
            log(&format!("estimate: {e}"));
            return Err(fail(ctx, job, "ESTIMATE", false));
        }
    };
    if ctx.ledger.would_pass(est, ctx.cfg.cap_usd) {
        log(&format!("spend cap: ${:.2} spent + ${est:.2} would pass ${:.2}", ctx.ledger.total(), ctx.cfg.cap_usd));
        fail(ctx, job, "SPEND_CAP", false);
        return Err(Outcome::CapReached);
    }
    // marker first, then the ledger line, then the one POST
    let marker = dir.join("submit-started");
    if fs::write(&marker, "1").is_err() || ctx.ledger.record(job, "submit", est).is_err() {
        let _ = fs::remove_file(&marker);
        return Err(fail(ctx, job, "NO_LEDGER", false));
    }
    let t = Instant::now();
    match ctx.provider.submit(&format!("confetto-{job}"), &req) {
        Ok(id) => {
            let _ = fs::write(dir.join("request-id"), &id);
            let _ = fs::write(dir.join("model"), recipe.model.name());
            let saved = save_id(ctx, job, &id, recipe.model.name());
            phase(job, "submit", t);
            if saved.is_err() {
                *keep = true;
                return Err(Outcome::Stuck);
            }
            Ok(id)
        }
        Err(SubmitError::Rejected(why)) => {
            log(&format!("submit rejected: {why}"));
            refund(ctx, job);
            Err(fail(ctx, job, "SUBMIT_REJECTED", true))
        }
        Err(SubmitError::Unknown(why)) => {
            log(&format!("submit unclear: {why}"));
            Err(fail(ctx, job, "SUBMIT_UNCLEAR", true))
        }
    }
}

pub enum Waited {
    Done(String),
    Failed(String),
    Nsfw,
    Canceled,
    Timeout,
    Stuck,
}

/// Writes `work/timeouts/<job>` holding the request id; the job folder itself is deleted right after.
fn keep_timeout_id(cfg: &Config, job: &str, rid: &str) {
    let dir = cfg.work.join("timeouts");
    if fs::create_dir_all(&dir).and_then(|_| fs::write(dir.join(job), rid)).is_err() {
        log(&format!("job {job}: could not save the request id of the timed out job"));
    }
}

/// How often a long wait says it is still alive.
const STILL_WAITING: Duration = Duration::from_secs(300);

pub fn wait(provider: &dyn Provider, cfg: &Config, job: &str, rid: &str) -> Waited {
    let start = Instant::now();
    let mut next_note = STILL_WAITING;
    let mut delay = cfg.poll_min;
    let mut errors = 0;
    loop {
        match provider.poll(rid) {
            Ok(Poll::Pending) => errors = 0,
            Ok(Poll::Done(u)) => return Waited::Done(u),
            Ok(Poll::Failed(w)) => return Waited::Failed(w),
            Ok(Poll::Nsfw) => return Waited::Nsfw,
            Ok(Poll::Canceled) => return Waited::Canceled,
            Err(e) => {
                errors += 1;
                log(&format!("poll error {errors}: {e}"));
                if errors >= 8 {
                    return Waited::Stuck;
                }
            }
        }
        if start.elapsed() > cfg.poll_timeout {
            return Waited::Timeout;
        }
        if start.elapsed() >= next_note {
            log(&format!("job {job}: still waiting, {} min", start.elapsed().as_secs() / 60));
            next_note += STILL_WAITING;
        }
        let jitter = Duration::from_millis(u64::from(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.subsec_nanos()).unwrap_or(0) % 400));
        std::thread::sleep(delay + jitter.min(delay));
        delay = (delay * 3 / 2).min(cfg.poll_max);
    }
}

fn finish(ctx: &Ctx, job: &str, url: &str, tpl: &Path, dir: &Path, keep: &mut bool) -> Outcome {
    let raw = dir.join("raw.mp4");
    let t = Instant::now();
    if let Err(e) = ctx.provider.download(url, &raw) {
        log(&format!("download: {e}"));
        // the finished clip stays on the provider for days and the partial file stays here;
        // the next claim polls, then resumes the download. The job is never submitted again.
        *keep = true;
        return Outcome::Stuck;
    }
    phase(job, "download", t);
    let t = Instant::now();
    let labelled = join_and_label(&ctx.cfg.tools, tpl, &raw, &dir.join("final.mp4"));
    phase(job, "label", t);
    let clip = match labelled {
        Ok(c) => c,
        Err(e) => {
            log(&format!("label step: {e}"));
            return fail(ctx, job, "NO_LABEL", true);
        }
    };
    let cost = ctx.ledger.job_cost(job).max(0.0);
    let t = Instant::now();
    let sent = ctx.api.put_clip(job, &clip, cost); // retries inside; the file stays for every attempt
    phase(job, "upload", t);
    match sent {
        Ok(id) => {
            log(&format!("job {job} delivered as clip {id}"));
            Outcome::Delivered
        }
        Err(e) => {
            log(&format!("upload: {e}"));
            // final failure for this round: drop the video, keep only the saved id
            let _ = fs::remove_file(dir.join("raw.mp4"));
            let _ = fs::remove_file(dir.join("final.mp4"));
            *keep = true;
            Outcome::Stuck
        }
    }
}

/// Puts the template's intro and outro around the generated middle (when the files exist) and burns the label.
pub fn join_and_label(tools: &crate::config::Tools, tpl: &Path, raw: &Path, out: &Path) -> Result<video::LabeledClip> {
    let (intro, outro) = (tpl.join("intro.mp4"), tpl.join("outro.mp4"));
    let mut parts = Vec::new();
    if intro.is_file() {
        parts.push(intro);
    }
    let mid = parts.len();
    parts.push(raw.to_path_buf());
    if outro.is_file() {
        parts.push(outro);
    }
    video::finalize(tools, &parts, mid, out)
}
