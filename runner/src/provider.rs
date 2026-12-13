use crate::api::agent;
use crate::config::Model;
use crate::{err, log, scrub, Error, Result};
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

pub struct GenRequest {
    pub model: Model,
    pub prompt: String,
    /// Public https addresses, in the order the model sees them.
    pub image_urls: Vec<String>,
    pub duration: u32,
    pub resolution: String,
    pub aspect: String,
    pub audio: bool,
    /// The source film of an edit (public address). `duration` is then the film's length in whole seconds.
    pub video_url: Option<String>,
}

pub enum Poll {
    Pending,
    /// Address of the finished video.
    Done(String),
    Failed(String),
    Nsfw,
    Canceled,
}

pub enum SubmitError {
    /// The provider answered and created nothing.
    Rejected(String),
    /// No clear answer; a job may exist and may be charged.
    Unknown(String),
}

pub trait Provider {
    /// Puts a local file where the provider can fetch it and returns the public address.
    fn upload(&self, path: &Path) -> Result<String>;
    /// The provider's own free cost estimate, in USD.
    fn estimate(&self, req: &GenRequest) -> Result<f64>;
    /// `key` is reused only when the same POST is repeated after a timeout.
    fn submit(&self, key: &str, req: &GenRequest) -> std::result::Result<String, SubmitError>;
    fn poll(&self, request_id: &str) -> Result<Poll>;
    fn download(&self, url: &str, dest: &Path) -> Result<()>;
}

// ---------- fake: costs nothing, makes a test-pattern clip with ffmpeg ----------

pub struct Fake {
    ffmpeg: String,
    price: f64,
    polls_needed: usize,
    pub submits: AtomicUsize,
    pub polls: AtomicUsize,
    /// The `image_urls` of every submit, for tests.
    pub seen: std::sync::Mutex<Vec<Vec<String>>>,
    /// Every file handed to `upload`, in order, for tests.
    pub uploads: std::sync::Mutex<Vec<std::path::PathBuf>>,
    /// The whole request of every submit, for tests: model, source address, resolution, duration.
    pub requests: std::sync::Mutex<Vec<(Model, Option<String>, String, u32)>>,
}

impl Fake {
    pub fn new(ffmpeg: &str, price: f64, polls_needed: usize) -> Fake {
        Fake { ffmpeg: ffmpeg.into(), price, polls_needed, submits: 0.into(), polls: 0.into(), seen: Default::default(), uploads: Default::default(), requests: Default::default() }
    }
}

impl Provider for Fake {
    fn upload(&self, path: &Path) -> Result<String> {
        self.uploads.lock().unwrap().push(path.to_path_buf());
        Ok(format!("https://fake.invalid/{}", path.file_name().and_then(|n| n.to_str()).unwrap_or("ref")))
    }
    fn estimate(&self, _: &GenRequest) -> Result<f64> {
        Ok(self.price)
    }
    fn submit(&self, _: &str, req: &GenRequest) -> std::result::Result<String, SubmitError> {
        self.seen.lock().unwrap().push(req.image_urls.clone());
        self.requests.lock().unwrap().push((req.model, req.video_url.clone(), req.resolution.clone(), req.duration));
        let n = self.submits.fetch_add(1, Ordering::SeqCst);
        Ok(format!("fake-{n}"))
    }
    fn poll(&self, _: &str) -> Result<Poll> {
        let n = self.polls.fetch_add(1, Ordering::SeqCst);
        Ok(if n >= self.polls_needed { Poll::Done("fake://clip".into()) } else { Poll::Pending })
    }
    fn download(&self, _: &str, dest: &Path) -> Result<()> {
        let st = std::process::Command::new(&self.ffmpeg)
            .args(["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=360x640:rate=24:duration=3"])
            .args(["-f", "lavfi", "-i", "sine=frequency=440:duration=3"])
            .args(["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest"])
            .arg(dest)
            .status()?;
        if st.success() { Ok(()) } else { err("fake clip failed") }
    }
}

// ---------- Higgsfield ----------

pub struct Higgsfield {
    base: String,
    auth: String,
    agent: ureq::Agent,
    dl_agent: ureq::Agent,
}

fn explain(status: u16) -> &'static str {
    match status {
        401 => "credentials rejected",
        403 => "insufficient balance",
        404 | 423 | 503 => "model unavailable for this key",
        422 => "request invalid",
        429 => "account queue full",
        _ => "unexpected answer",
    }
}

/// Status, our reading of it, and the provider's short `detail` (60 chars, addresses hidden).
/// A 403 is not always balance: the provider also sends 403 `model_unavailable`.
pub fn describe(status: u16, body: &str) -> String {
    let detail = match serde_json::from_str::<serde_json::Value>(body).map(|v| v["detail"].clone()) {
        Ok(serde_json::Value::String(d)) => d,
        Ok(serde_json::Value::Null) | Err(_) => String::new(),
        Ok(other) => other.to_string(),
    };
    let what = if detail.contains("model_unavailable") { "model unavailable for this key" } else { explain(status) };
    let short: String = scrub(&detail).chars().take(60).collect();
    if short.is_empty() { format!("{status}: {what}") } else { format!("{status}: {what} ({short})") }
}

/// The price in USD of one request. Accepts `{"usd": ..}`; otherwise reads the per-second rate for the resolution
/// from `pricing_description`. Two shapes are known (read 13 Dec 2026):
/// - reference models: "Without video input: 480p: $0.0375; ... With video input: ..."; rate x duration, taking the
///   "With video input" part when a source video is sent;
/// - Happy Wan edit: "480p $0.05; 720p $0.10 ... Price = (total measured input video seconds + output seconds) x rate";
///   a source video is always sent and billed as well as the output, so rate x 2 x duration.
/// `None` when no rate is found, and the caller must then refuse to submit.
pub fn estimate_usd(text: &str, resolution: &str, duration: u32, has_video: bool) -> Option<f64> {
    let v: serde_json::Value = serde_json::from_str(text).ok()?;
    if let Some(u) = v["usd"].as_f64().or_else(|| v["usd"].as_str()?.parse().ok()) {
        return (u.is_finite() && u >= 0.0).then_some(u);
    }
    let d = v["pricing_description"].as_str()?;
    let billed_twice = d.contains("input video seconds");
    let heading = if has_video { "With video input" } else { "Without video input" };
    let part = match d.find(heading) {
        Some(i) => &d[i..],
        None if d.contains("video input") => return None, // a section layout we do not know: fail closed
        None => d,
    };
    let at = part.find(resolution)? + resolution.len();
    let rest = part[at..].trim_start_matches(|c: char| c == ':' || c.is_whitespace());
    let rate: f64 = rest.strip_prefix('$')?.chars().take_while(|c| c.is_ascii_digit() || *c == '.').collect::<String>().trim_end_matches('.').parse().ok()?; // "$0.1500." ends a sentence
    let secs = f64::from(duration) * if billed_twice && has_video { 2.0 } else { 1.0 };
    (rate.is_finite() && rate > 0.0).then(|| rate * secs)
}

/// `HIGGSFIELD_API_KEY` may hold `id:secret` when `HIGGSFIELD_API_SECRET` is not set.
pub fn split_keys(key: Option<String>, secret: Option<String>) -> Option<(String, String)> {
    match (key, secret) {
        (Some(k), Some(s)) => Some((k, s)),
        (Some(k), None) => k.split_once(':').filter(|(a, b)| !a.is_empty() && !b.is_empty()).map(|(a, b)| (a.into(), b.into())),
        _ => None,
    }
}

impl Higgsfield {
    pub fn new(base: &str, key_id: &str, key_secret: &str) -> Higgsfield {
        Higgsfield {
            base: base.trim_end_matches('/').into(),
            auth: format!("Key {key_id}:{key_secret}"),
            agent: agent(),
            dl_agent: crate::net::download_agent(),
        }
    }

    pub fn body(&self, req: &GenRequest) -> String {
        if req.model.is_edit() {
            // the edit endpoint takes no aspect (the output follows the source) and only duration -1
            return serde_json::json!({
                "mode": "video_edit",
                "prompt": req.prompt,
                "video_url": req.video_url,
                "image_urls": req.image_urls,
                "duration": -1,
                "resolution": req.resolution,
                "generate_audio": req.audio,
            })
            .to_string();
        }
        serde_json::json!({
            "prompt": req.prompt,
            "image_urls": req.image_urls,
            "duration": req.duration,
            "resolution": req.resolution,
            "aspect_ratio": req.aspect,
            "generate_audio": req.audio,
        })
        .to_string()
    }

    fn post(&self, path: &str, body: &str, idem: Option<&str>) -> Result<(u16, String)> {
        let mut r = self.agent.post(&format!("{}/{path}", self.base)).header("Authorization", &self.auth).content_type("application/json");
        if let Some(k) = idem {
            r = r.header("Idempotency-Key", k);
        }
        let mut resp = r.send(body)?;
        let status = resp.status().as_u16();
        Ok((status, resp.body_mut().read_to_string()?))
    }

    /// What the free estimate says about one model, for `probe`.
    pub fn probe_model(&self, req: &GenRequest) -> String {
        match self.post(&format!("estimate/{}", req.model.path()), &self.body(req), None) {
            Ok((200, t)) => match estimate_usd(&t, &req.resolution, req.duration, req.video_url.is_some()) {
                Some(usd) => format!("ok, about ${usd:.3} for {} s at {}", req.duration, req.resolution),
                None => "answered 200 but the price could not be read".into(),
            },
            Ok((s, t)) => describe(s, &t),
            Err(e) => format!("no answer: {e}"),
        }
    }
}

impl Provider for Higgsfield {
    fn upload(&self, path: &Path) -> Result<String> {
        let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();
        let ctype = match ext.as_str() {
            "jpg" | "jpeg" => "image/jpeg",
            "png" => "image/png",
            "webp" => "image/webp",
            "mp4" => "video/mp4",
            _ => return err("upload must be jpg, png, webp or mp4"),
        };
        let (s, t) = self.post("files/generate-upload-url", &serde_json::json!({ "content_type": ctype }).to_string(), None)?;
        if s != 200 {
            return err(format!("upload address: {}", describe(s, &t)));
        }
        let v: serde_json::Value = serde_json::from_str(&t)?;
        let (Some(put), Some(public)) = (v["upload_url"].as_str(), v["public_url"].as_str()) else {
            return err("upload answer incomplete");
        };
        let bytes = std::fs::read(path)?;
        // a template film is 13 MB and the venue link 80-180 KB/s: the time limit grows with the size (1 s per 20 KB, 60 s at least)
        let limit = Duration::from_secs((bytes.len() as u64 / 20_000).max(60));
        let mut last = String::new();
        for attempt in 0..3u64 {
            if attempt > 0 {
                std::thread::sleep(Duration::from_secs(2 * attempt));
            }
            let mut r = self.agent.put(put).config().timeout_global(Some(limit)).build(); // no credentials go to the storage address
            for (k, val) in v["upload_headers"].as_object().into_iter().flatten() {
                if let Some(val) = val.as_str() {
                    r = r.header(k.as_str(), val);
                }
            }
            match r.send(&bytes[..]) {
                Ok(resp) if resp.status().is_success() => return Ok(public.to_string()),
                Ok(resp) if resp.status().as_u16() < 500 => return err(format!("upload answered {}", resp.status().as_u16())),
                Ok(resp) => last = format!("upload answered {}", resp.status().as_u16()),
                Err(e) => last = e.to_string(),
            }
            log(&format!("upload attempt {} unclear: {last}", attempt + 1));
        }
        err(last)
    }

    fn estimate(&self, req: &GenRequest) -> Result<f64> {
        let (s, t) = self.post(&format!("estimate/{}", req.model.path()), &self.body(req), None)?;
        if s != 200 {
            return err(format!("estimate: {}", describe(s, &t)));
        }
        match estimate_usd(&t, &req.resolution, req.duration, req.video_url.is_some()) {
            Some(u) => Ok(u),
            None => err("estimate had no readable price"),
        }
    }

    fn submit(&self, key: &str, req: &GenRequest) -> std::result::Result<String, SubmitError> {
        let body = self.body(req);
        let mut last = String::new();
        for attempt in 0..3 {
            if attempt > 0 {
                std::thread::sleep(Duration::from_secs(2 * attempt));
            }
            match self.post(req.model.path(), &body, Some(key)) {
                Ok((200, t)) => {
                    let id = serde_json::from_str::<serde_json::Value>(&t).ok().and_then(|v| v["request_id"].as_str().map(String::from));
                    return id.ok_or_else(|| SubmitError::Unknown("accepted without a request id".into()));
                }
                Ok((s, t)) if s >= 500 => last = describe(s, &t),
                Ok((s, t)) => return Err(SubmitError::Rejected(describe(s, &t))),
                Err(e) => last = e.to_string(),
            }
            log(&format!("submit attempt {} unclear: {last}", attempt + 1));
        }
        Err(SubmitError::Unknown(last))
    }

    fn poll(&self, id: &str) -> Result<Poll> {
        let mut r = self.agent.get(&format!("{}/requests/{id}/status", self.base)).header("Authorization", &self.auth).call()?;
        let s = r.status().as_u16();
        let t = r.body_mut().read_to_string()?;
        if s != 200 {
            return err(format!("status: {}", describe(s, &t)));
        }
        let v: serde_json::Value = serde_json::from_str(&t)?;
        Ok(match v["status"].as_str().unwrap_or("") {
            "queued" | "in_progress" => Poll::Pending,
            "completed" => match v["video"]["url"].as_str() {
                Some(u) => Poll::Done(u.into()),
                None => Poll::Failed("completed without a video".into()),
            },
            "failed" => Poll::Failed(v["error"].as_str().unwrap_or("failed").chars().take(120).collect()),
            "nsfw" => Poll::Nsfw,
            "canceled" => Poll::Canceled,
            other => return Err(Error(format!("unknown status {other}"))),
        })
    }

    fn download(&self, url: &str, dest: &Path) -> Result<()> {
        // no credentials to the file host; resumes from `dest.part`
        crate::net::download(&self.dl_agent, url, dest, &crate::net::Retry::default())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn estimate_all_shapes() {
        assert_eq!(estimate_usd(r#"{"usd":"0.094"}"#, "720p", 8, false), Some(0.094));
        assert_eq!(estimate_usd(r#"{"usd":0.5}"#, "720p", 8, false), Some(0.5));
        let d = r#"{"type":"description","pricing_description":"Wan 3.0 per second. Without video input: 480p: $0.0375; 720p: $0.0750; 1080p: $0.1500. With video input: 480p: $0.0747; 720p: $0.1493; 1080p: $0.3011."}"#;
        assert!((estimate_usd(d, "720p", 8, false).unwrap() - 0.6).abs() < 1e-9);
        assert!((estimate_usd(d, "1080p", 8, false).unwrap() - 1.2).abs() < 1e-9);
        // a source video is sent: the "With video input" rate counts, and it is higher
        assert!((estimate_usd(d, "720p", 8, true).unwrap() - 1.1944).abs() < 1e-9);
        assert!((estimate_usd(d, "480p", 15, true).unwrap() - 1.1205).abs() < 1e-9);
        // fail closed
        assert_eq!(estimate_usd(d, "4k", 8, false), None);
        assert_eq!(estimate_usd(r#"{"pricing_description":"Without video input: 720p: $0"}"#, "720p", 8, false), None);
        assert_eq!(estimate_usd(r#"{"pricing_description":"Without video input: 720p: $0.1"}"#, "720p", 8, true), None, "no video section");
        assert_eq!(estimate_usd(r#"{"type":"description"}"#, "720p", 8, false), None);
        assert_eq!(estimate_usd("not json", "720p", 8, false), None);
    }

    #[test]
    fn estimate_edit_bills_input_and_output() {
        let d = r#"{"type":"description","pricing_description":"USD per second by resolution: 480p $0.05; 720p $0.10; 1080p $0.20. Price = (total measured input video seconds + output seconds) × rate. Output seconds equal the measured source video duration."}"#;
        // a 15.04 s film is counted as 16 s: 2 x 16 x rate
        assert!((estimate_usd(d, "480p", 16, true).unwrap() - 1.6).abs() < 1e-9);
        assert!((estimate_usd(d, "720p", 16, true).unwrap() - 3.2).abs() < 1e-9);
        assert!((estimate_usd(d, "1080p", 16, true).unwrap() - 6.4).abs() < 1e-9);
        assert_eq!(estimate_usd(d, "540p", 16, true), None);
    }

    #[test]
    fn describe_reads_detail() {
        assert_eq!(describe(403, r#"{"detail":"model_unavailable"}"#), "403: model unavailable for this key (model_unavailable)");
        assert!(describe(403, r#"{"detail":"Insufficient balance"}"#).starts_with("403: insufficient balance (Insufficient"));
        assert_eq!(describe(404, "oops"), "404: model unavailable for this key");
        let long = format!(r#"{{"detail":"see https://x.example/secret {}"}}"#, "z".repeat(200));
        let d = describe(422, &long);
        assert!(!d.contains("x.example") && d.len() < 140, "{d}");
    }

    #[test]
    fn keys_split() {
        let s = |x: &str| Some(x.to_string());
        assert_eq!(split_keys(s("id:sec"), None), Some(("id".into(), "sec".into())));
        assert_eq!(split_keys(s("id"), s("sec")), Some(("id".into(), "sec".into())));
        assert_eq!(split_keys(s("idonly"), None), None);
        assert_eq!(split_keys(s("id:"), None), None);
        assert_eq!(split_keys(None, s("sec")), None);
    }
}
