//! Downloads that survive a slow, dropping link: no global timeout, an idle timeout, and `Range` resume.
use crate::{err, scrub, Error, Result};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::Duration;

#[derive(Clone)]
pub struct Retry {
    /// No bytes for this long counts as a failed attempt.
    pub idle: Duration,
    pub attempts: u32,
    /// Pause before attempt n is `pause * n`.
    pub pause: Duration,
}

impl Default for Retry {
    fn default() -> Retry {
        Retry { idle: Duration::from_secs(60), attempts: 6, pause: Duration::from_secs(2) }
    }
}

/// No global timeout; the body bound only stops a thread that is stuck on a dead socket.
pub fn download_agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .http_status_as_error(false)
        .timeout_global(None)
        .timeout_connect(Some(Duration::from_secs(30)))
        .timeout_recv_response(Some(Duration::from_secs(60)))
        .timeout_recv_body(Some(Duration::from_secs(1800)))
        .build()
        .into()
}

fn part_path(dest: &Path) -> PathBuf {
    let mut s = dest.as_os_str().to_owned();
    s.push(".part");
    PathBuf::from(s)
}

/// Fetches `url` into `dest`. Bytes arrive in `dest.part`, which later attempts (and later calls) continue
/// with a `Range` request; `dest` appears only when the file is complete.
pub fn download(agent: &ureq::Agent, url: &str, dest: &Path, retry: &Retry) -> Result<()> {
    let part = part_path(dest);
    let mut last = String::from("no attempt");
    for attempt in 0..retry.attempts {
        if attempt > 0 {
            std::thread::sleep(retry.pause * attempt);
        }
        match once(agent, url, &part, retry.idle) {
            Ok(()) => {
                let _ = std::fs::remove_file(dest);
                std::fs::rename(&part, dest)?;
                return Ok(());
            }
            Err((msg, true)) => return err(msg),
            Err((msg, false)) => {
                crate::log(&format!("download attempt {} of {}: {msg}", attempt + 1, retry.attempts));
                last = msg;
            }
        }
    }
    err(format!("download failed after {} attempts: {last}", retry.attempts))
}

/// One request. The error flag says "permanent, do not retry".
fn once(agent: &ureq::Agent, url: &str, part: &Path, idle: Duration) -> std::result::Result<(), (String, bool)> {
    let transient = |e: &dyn std::fmt::Display| (scrub(&e.to_string()), false);
    let have = std::fs::metadata(part).map(|m| m.len()).unwrap_or(0);
    let mut req = agent.get(url);
    if have > 0 {
        req = req.header("Range", format!("bytes={have}-"));
    }
    let resp = req.call().map_err(|e| transient(&Error::from(e)))?;
    let status = resp.status().as_u16();
    let mut file = match status {
        206 => std::fs::OpenOptions::new().append(true).open(part),
        200 => std::fs::File::create(part), // the server ignored the range: start over
        416 if have > 0 => return Ok(()),   // nothing left to fetch
        s if s >= 500 || s == 429 => return Err((format!("download answered {s}"), false)),
        s => return Err((format!("download answered {s}"), true)),
    }
    .map_err(|e| (format!("io: {e}"), true))?;
    let expect: Option<u64> = resp.headers().get("content-length").and_then(|v| v.to_str().ok()).and_then(|v| v.parse().ok());
    let mut reader = resp.into_body().into_with_config().limit(1 << 30).reader();

    // a reader thread feeds chunks; waiting on the channel with a timeout is the idle timeout
    let (tx, rx) = mpsc::sync_channel::<std::io::Result<Vec<u8>>>(4);
    std::thread::spawn(move || {
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            let msg = match reader.read(&mut buf) {
                Ok(0) => Ok(Vec::new()),
                Ok(n) => Ok(buf[..n].to_vec()),
                Err(e) => Err(e),
            };
            let stop = !matches!(&msg, Ok(c) if !c.is_empty());
            if tx.send(msg).is_err() || stop {
                break;
            }
        }
    });
    let mut got = 0u64;
    loop {
        match rx.recv_timeout(idle) {
            Ok(Ok(chunk)) if chunk.is_empty() => break,
            Ok(Ok(chunk)) => {
                file.write_all(&chunk).map_err(|e| (format!("io: {e}"), true))?;
                got += chunk.len() as u64;
            }
            Ok(Err(e)) => return Err((format!("connection: {e}"), false)),
            Err(mpsc::RecvTimeoutError::Timeout) => return Err((format!("no data for {} s", idle.as_secs_f32().ceil()), false)),
            Err(mpsc::RecvTimeoutError::Disconnected) => return Err(("connection dropped".into(), false)),
        }
    }
    match expect {
        Some(n) if got < n => Err((format!("connection closed after {got} of {n} bytes"), false)),
        _ => Ok(()),
    }
}
