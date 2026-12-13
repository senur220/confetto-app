//! `once`: one generation from a folder of photos, without the Confetto API. Same provider, ledger, cap and label code.
use crate::config::{Config, Recipe};
use crate::job::{join_and_label, read_prompt, source_url, upload_refs, wait, Waited};
use crate::ledger::Ledger;
use crate::provider::{GenRequest, Provider, SubmitError};
use crate::{err, log, now_secs, Result};
use std::fs;
use std::path::Path;

const JOB: &str = "once";
/// `face-smile` is optional so an older photo folder still works. An edit sends the faces first and the body last.
fn slots(edit: bool) -> [&'static str; 5] {
    if edit { ["face-front", "face-smile", "face-left", "face-right", "body"] } else { ["body", "face-front", "face-smile", "face-left", "face-right"] }
}

/// Returns the cost in USD. State lives in `work/once/`: a rerun finds the saved request id and only polls.
/// To generate again on purpose, delete that folder.
pub fn once(cfg: &Config, provider: &dyn Provider, ledger: &Ledger, template: &str, photos: &Path, out: &Path) -> Result<f64> {
    if template.is_empty() || !template.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return err("bad template id");
    }
    let tpl = cfg.materiale.join("templates").join(template);
    let state = cfg.work.join("once");
    let (idfile, marker, tfile) = (state.join("request-id"), state.join("submit-started"), state.join("template"));
    fs::create_dir_all(&state)?;

    let rid = match fs::read_to_string(&idfile).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        Some(id) => {
            if fs::read_to_string(&tfile).unwrap_or_default().trim() != template {
                return err("work/once holds a run of another template; delete work/once to start a new one");
            }
            log("once: request already submitted, polling only");
            id
        }
        None if marker.exists() => return err("a submit was started and no request id was saved; not submitting again (delete work/once to override)"),
        None => {
            let recipe = Recipe::load(&tpl, &cfg.tools, cfg.resolution_override.as_deref()).map_err(|(code, why)| crate::Error(format!("{code}: {why}")))?;
            let prompt = read_prompt(&tpl, std::env::var("CONFETTO_OUTFIT").ok().as_deref())
                .ok_or(crate::Error(format!("no prompt.txt for template {template}")))?;
            let mut urls = Vec::new();
            for slot in slots(recipe.model.is_edit()) {
                let f = photos.join(format!("{slot}.jpg"));
                if !f.is_file() && slot == "face-smile" {
                    continue;
                }
                if !f.is_file() {
                    return err(format!("missing {slot}.jpg in the photos folder"));
                }
                urls.push(provider.upload(&f)?);
            }
            let max = recipe.model.max_images();
            urls.truncate(max);
            urls.extend(upload_refs(provider, &tpl, max - urls.len())?);
            let video_url = recipe.source.as_deref().map(|f| source_url(provider, f)).transpose()?;
            let req = GenRequest {
                model: recipe.model,
                prompt,
                image_urls: urls,
                duration: recipe.duration,
                resolution: recipe.resolution.clone(),
                aspect: recipe.aspect.clone(),
                audio: recipe.audio,
                video_url,
            };
            let est = provider.estimate(&req)?;
            if ledger.would_pass(est, cfg.cap_usd) {
                return err(format!("spend cap: ${:.2} spent + ${est:.2} would pass ${:.2}", ledger.total(), cfg.cap_usd));
            }
            fs::write(&marker, "1")?;
            fs::write(&tfile, template)?;
            ledger.record(JOB, "submit", est)?;
            match provider.submit(&format!("confetto-once-{}", now_secs()), &req) {
                Ok(id) => {
                    fs::write(&idfile, &id)?; // before any polling
                    id
                }
                Err(SubmitError::Rejected(w)) => {
                    ledger.record(JOB, "refund", est)?;
                    let _ = fs::remove_file(&marker);
                    return err(format!("submit rejected: {w}"));
                }
                Err(SubmitError::Unknown(w)) => return err(format!("submit unclear, spend kept in the ledger: {w}")),
            }
        }
    };

    let url = match wait(provider, cfg, JOB, &rid) {
        Waited::Done(u) => u,
        Waited::Failed(w) => return refunded(ledger, &state, format!("provider failed: {w}")),
        Waited::Nsfw => return refunded(ledger, &state, "provider rejected the content".into()),
        Waited::Canceled => return refunded(ledger, &state, "provider canceled".into()),
        Waited::Timeout => return err("timed out; rerun to poll again"),
        Waited::Stuck => return err("polling kept failing; rerun to poll again"),
    };
    let raw = state.join("raw.mp4");
    provider.download(&url, &raw)?;
    let result = join_and_label(&cfg.tools, &tpl, &raw, out);
    let _ = fs::remove_file(&raw);
    result?;
    Ok(ledger.job_cost(JOB).max(0.0))
}

/// A dead provider job is not charged: reverse the ledger line and clear the state so a new run may start.
fn refunded(ledger: &Ledger, state: &Path, why: String) -> Result<f64> {
    let spent = ledger.job_cost(JOB);
    if spent > 0.0 {
        ledger.record(JOB, "refund", spent)?;
    }
    let _ = fs::remove_dir_all(state);
    err(why)
}
