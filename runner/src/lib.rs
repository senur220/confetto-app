//! Confetto laptop generator: claims jobs from the API, calls the video provider, burns the label, uploads.
pub mod api;
pub mod config;
pub mod job;
pub mod ledger;
pub mod net;
pub mod once;
pub mod provider;
pub mod video;

use std::fmt;

#[derive(Debug)]
pub struct Error(pub String);
pub type Result<T> = std::result::Result<T, Error>;

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for Error {}

pub fn err<T>(msg: impl Into<String>) -> Result<T> {
    Err(Error(msg.into()))
}
impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        Error(format!("io: {e}"))
    }
}
impl From<serde_json::Error> for Error {
    fn from(e: serde_json::Error) -> Self {
        Error(format!("json: {e}"))
    }
}
impl From<ureq::Error> for Error {
    fn from(e: ureq::Error) -> Self {
        // ureq messages can carry the address; media addresses hold the job's access token
        Error(scrub(&format!("network: {e}")))
    }
}

/// Hides every web address and media path in a log line.
pub fn scrub(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    'outer: while !rest.is_empty() {
        for p in ["http://", "https://", "/api/media/"] {
            if rest.starts_with(p) {
                let end = rest.find(|c: char| c.is_whitespace() || "\"')<>".contains(c)).unwrap_or(rest.len());
                out.push_str("<address>");
                rest = &rest[end..];
                continue 'outer;
            }
        }
        let c = rest.chars().next().unwrap();
        out.push(c);
        rest = &rest[c.len_utf8()..];
    }
    out
}

pub fn log(msg: &str) {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    eprintln!("[{}] {}", secs, scrub(msg));
}

pub fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::scrub;

    #[test]
    fn scrub_hides_addresses() {
        let s = scrub("GET https://x.example/a?b=1 failed; fetched /api/media/tok123/body.jpg ok");
        assert_eq!(s, "GET <address> failed; fetched <address> ok");
        assert!(!s.contains("tok123"));
    }
}
