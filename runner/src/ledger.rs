use crate::{now_secs, Result};
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::PathBuf;

/// Append-only spend list, one JSON object per line. A "refund" line reverses a "submit" line.
pub struct Ledger {
    path: PathBuf,
}

#[derive(Serialize, Deserialize)]
struct Line {
    at: u64,
    job: String,
    kind: String,
    usd: f64,
}

impl Ledger {
    pub fn new(path: PathBuf) -> Ledger {
        Ledger { path }
    }

    fn lines(&self) -> Vec<Line> {
        std::fs::read_to_string(&self.path)
            .unwrap_or_default()
            .lines()
            .filter_map(|l| serde_json::from_str(l).ok())
            .collect()
    }

    fn sum(lines: impl Iterator<Item = Line>) -> f64 {
        lines.map(|l| if l.kind == "refund" { -l.usd } else { l.usd }).sum()
    }

    pub fn total(&self) -> f64 {
        Self::sum(self.lines().into_iter())
    }

    pub fn job_cost(&self, job: &str) -> f64 {
        Self::sum(self.lines().into_iter().filter(|l| l.job == job))
    }

    /// Writes before the provider call, so a crash cannot lose spend.
    pub fn record(&self, job: &str, kind: &str, usd: f64) -> Result<()> {
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let line = serde_json::to_string(&Line { at: now_secs(), job: job.into(), kind: kind.into(), usd })?;
        let mut f = std::fs::OpenOptions::new().create(true).append(true).open(&self.path)?;
        writeln!(f, "{line}")?;
        f.sync_all()?;
        Ok(())
    }

    /// True when adding `usd` would pass the cap.
    pub fn would_pass(&self, usd: f64, cap: f64) -> bool {
        self.total() + usd > cap + 1e-9
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn totals_and_cap() {
        let p = std::env::temp_dir().join(format!("confetto-ledger-{}.jsonl", std::process::id()));
        let _ = std::fs::remove_file(&p);
        let l = Ledger::new(p.clone());
        assert_eq!(l.total(), 0.0);
        l.record("a", "submit", 4.0).unwrap();
        l.record("b", "submit", 6.0).unwrap();
        l.record("b", "refund", 6.0).unwrap();
        assert_eq!(l.total(), 4.0);
        assert_eq!(l.job_cost("b"), 0.0);
        assert!(!l.would_pass(11.0, 15.0));
        assert!(l.would_pass(11.01, 15.0));
        let _ = std::fs::remove_file(p);
    }
}
