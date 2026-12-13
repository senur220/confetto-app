use crate::{err, Result};
use serde::Deserialize;
use std::time::Duration;

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Photos {
    pub face_front: String,
    pub face_left: String,
    pub face_right: String,
    /// Absent from an older server.
    #[serde(default)]
    pub face_smile: Option<String>,
    pub body: String,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Claim {
    pub job_id: String,
    pub template_id: String,
    pub outfit: Option<String>,
    pub photos: Photos,
    pub provider_request_id: Option<String>,
}

pub struct Api {
    base: String,
    key: String,
    agent: ureq::Agent,
    /// Pause before upload attempt n is `pause * n`.
    pause: Duration,
}

const UPLOAD_ATTEMPTS: u64 = 5;
/// The upload gets 1 s per 20 KB, at least a minute: it fails only if the link drops below ~20 KB/s.
const UPLOAD_MIN_RATE: u64 = 20_000;

pub fn agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .http_status_as_error(false)
        .timeout_global(Some(Duration::from_secs(180)))
        .build()
        .into()
}

impl Api {
    pub fn new(base: &str, key: &str) -> Api {
        Api { base: base.trim_end_matches('/').into(), key: key.into(), agent: agent(), pause: Duration::from_secs(2) }
    }

    pub fn with_pause(mut self, pause: Duration) -> Api {
        self.pause = pause;
        self
    }

    fn auth(&self) -> String {
        format!("Bearer {}", self.key)
    }

    /// Posts JSON; returns the status and body text. A non-2xx status is an error.
    fn post(&self, path: &str, body: &str) -> Result<(u16, String)> {
        let mut r = self
            .agent
            .post(&format!("{}{}", self.base, path))
            .header("Authorization", self.auth())
            .content_type("application/json")
            .send(body)?;
        let status = r.status().as_u16();
        let text = r.body_mut().read_to_string()?;
        if !(200..300).contains(&status) {
            return err(format!("api {path} answered {status}: {}", text.chars().take(200).collect::<String>()));
        }
        Ok((status, text))
    }

    /// Returns `paused`.
    pub fn heartbeat(&self, version: &str) -> Result<bool> {
        let (_, t) = self.post("/api/runner/heartbeat", &serde_json::json!({ "version": version }).to_string())?;
        Ok(serde_json::from_str::<serde_json::Value>(&t)?["paused"].as_bool().unwrap_or(false))
    }

    pub fn claim(&self) -> Result<Option<Claim>> {
        let (status, t) = self.post("/api/runner/claim", "{}")?;
        if status == 204 || t.trim().is_empty() {
            return Ok(None);
        }
        Ok(Some(serde_json::from_str(&t)?))
    }

    pub fn submitted(&self, job: &str, request_id: &str, model: &str) -> Result<()> {
        let body = serde_json::json!({ "providerRequestId": request_id, "model": model }).to_string();
        self.post(&format!("/api/runner/job/{job}/submitted"), &body).map(|_| ())
    }

    pub fn fail(&self, job: &str, reason: &str, fin: bool, cost: f64) -> Result<()> {
        let body = serde_json::json!({ "reason": reason, "final": fin, "costUsd": cost }).to_string();
        self.post(&format!("/api/runner/job/{job}/fail"), &body).map(|_| ())
    }

    /// Only a labelled clip can be uploaded. Up to 5 attempts on a network error or a 5xx; the file stays on disk
    /// for all of them and the caller deletes it afterwards. Any other answer is final.
    pub fn put_clip(&self, job: &str, clip: &crate::video::LabeledClip, cost: f64) -> Result<String> {
        let bytes = std::fs::read(clip.path())?;
        let limit = Duration::from_secs((bytes.len() as u64 / UPLOAD_MIN_RATE).max(60));
        let mut last = String::new();
        for attempt in 0..UPLOAD_ATTEMPTS {
            if attempt > 0 {
                std::thread::sleep(self.pause * attempt as u32);
            }
            match self.put_once(job, &bytes, cost, limit) {
                Ok(id) => return Ok(id),
                Err((msg, true)) => return err(msg),
                Err((msg, false)) => {
                    crate::log(&format!("upload attempt {} of {UPLOAD_ATTEMPTS}: {msg}", attempt + 1));
                    last = msg;
                }
            }
        }
        err(format!("upload failed after {UPLOAD_ATTEMPTS} attempts: {last}"))
    }

    /// The error flag says "final, do not retry".
    fn put_once(&self, job: &str, bytes: &[u8], cost: f64, limit: Duration) -> std::result::Result<String, (String, bool)> {
        let mut r = self
            .agent
            .put(&format!("{}/api/runner/job/{job}/clip", self.base))
            .config()
            .timeout_global(Some(limit))
            .build()
            .header("Authorization", self.auth())
            .header("Content-Type", "video/mp4")
            .header("X-Cost-Usd", format!("{cost:.4}"))
            .send(bytes)
            .map_err(|e| (crate::Error::from(e).0, false))?;
        let status = r.status().as_u16();
        let t = r.body_mut().read_to_string().map_err(|e| (crate::Error::from(e).0, false))?;
        match status {
            200..=299 => {
                let v: serde_json::Value = serde_json::from_str(&t).map_err(|e| (format!("json: {e}"), true))?;
                Ok(v["clipId"].as_str().unwrap_or_default().to_string())
            }
            s => Err((format!("clip upload answered {s}"), !(s >= 500 || s == 429 || s == 408))),
        }
    }

    /// Checks that one photo address answers with a JPEG. The bytes are dropped: scans never touch the disk here.
    pub fn check_photo(&self, addr: &str) -> Result<()> {
        let mut r = self.agent.get(&self.public_url(addr)).call()?;
        let status = r.status().as_u16();
        if status != 200 {
            return err(format!("photo fetch answered {status}"));
        }
        let bytes = r.body_mut().read_to_vec()?;
        if bytes.len() < 100 || bytes[..2] != [0xFF, 0xD8] {
            return err("photo is not a JPEG");
        }
        Ok(())
    }

    /// The public address the provider will fetch.
    pub fn public_url(&self, addr: &str) -> String {
        if addr.starts_with("http") { addr.to_string() } else { format!("{}{}", self.base, addr) }
    }
}
