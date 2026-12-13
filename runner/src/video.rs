use crate::config::Tools;
use crate::{err, Result};
use std::path::{Path, PathBuf};
use std::process::Command;

/// A clip that went through the mark step. Only `finalize` can make one, and the uploader only takes one.
pub struct LabeledClip(PathBuf);

impl LabeledClip {
    pub fn path(&self) -> &Path {
        &self.0
    }
}

pub struct Info {
    pub width: u32,
    pub height: u32,
    pub duration: f64,
    pub has_audio: bool,
}

pub fn probe(tools: &Tools, file: &Path) -> Result<Info> {
    let out = Command::new(&tools.ffprobe)
        .args(["-v", "error", "-print_format", "json", "-show_streams", "-show_format"])
        .arg(file)
        .output()
        .or_else(|e| err(format!("cannot start ffprobe: {e}")))?;
    if !out.status.success() {
        return err("ffprobe could not read the clip");
    }
    let v: serde_json::Value = serde_json::from_slice(&out.stdout)?;
    let streams = v["streams"].as_array().cloned().unwrap_or_default();
    let video = streams.iter().find(|s| s["codec_type"] == "video");
    let Some(video) = video else { return err("clip has no video stream") };
    Ok(Info {
        width: video["width"].as_u64().unwrap_or(0) as u32,
        height: video["height"].as_u64().unwrap_or(0) as u32,
        duration: v["format"]["duration"].as_str().and_then(|d| d.parse().ok()).unwrap_or(0.0),
        has_audio: streams.iter().any(|s| s["codec_type"] == "audio"),
    })
}

/// The filter graph: every part is scaled to the middle's size at 24 fps (silent audio is added where a part has
/// none), the parts are joined, and the AI mark (input number `mark`) is overlaid bottom left on the whole result.
pub fn filter_graph(infos: &[Info], size: (u32, u32), mark: usize) -> String {
    let (w, h) = size;
    let mut g = String::new();
    for (i, inf) in infos.iter().enumerate() {
        g += &format!(
            "[{i}:v]scale={w}:{h}:force_original_aspect_ratio=decrease,pad={w}:{h}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=24,format=yuv420p[v{i}];"
        );
        if inf.has_audio {
            g += &format!("[{i}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[a{i}];");
        } else {
            g += &format!("anullsrc=r=48000:cl=stereo,atrim=duration={:.3}[a{i}];", inf.duration.max(0.1));
        }
    }
    for i in 0..infos.len() {
        g += &format!("[v{i}][a{i}]");
    }
    g += &format!("concat=n={}:v=1:a=1[vc][aout];", infos.len());
    // mark height about 4.5 % of the video height, margin about 4 % of the width
    let (mh, margin) = (((f64::from(h) * 0.045).round() as u32).max(12) & !1, ((f64::from(w) * 0.04).round() as u32).max(4));
    g += &format!("[{mark}:v]scale=-2:{mh}:flags=lanczos,format=rgba[m];[vc][m]overlay=x={margin}:y=H-h-{margin}:format=auto,format=yuv420p[vout]");
    g
}

/// The middle's size, shrunk to fit 720x1280 (1280x720 for a landscape clip) and never enlarged. Even numbers.
pub fn fit(w: u32, h: u32) -> (u32, u32) {
    let (bw, bh) = if w >= h { (1280, 720) } else { (720, 1280) };
    let k = (f64::from(bw) / f64::from(w)).min(f64::from(bh) / f64::from(h)).min(1.0);
    (((f64::from(w) * k) as u32) & !1, ((f64::from(h) * k) as u32) & !1)
}

/// Joins `parts` (intro, middle, outro; at least the middle) and burns the AI mark over the whole result.
/// `parts[middle_index]` sets the size. Fails unless ffmpeg exits 0 and the output has bytes.
pub fn finalize(tools: &Tools, parts: &[PathBuf], middle_index: usize, out: &Path) -> Result<LabeledClip> {
    let infos: Vec<Info> = parts.iter().map(|p| probe(tools, p)).collect::<Result<_>>()?;
    let mid = &infos[middle_index];
    if mid.width == 0 || mid.height == 0 {
        return err("clip has no size");
    }
    if !tools.mark.is_file() {
        return err("the AI mark image is missing");
    }
    let graph = filter_graph(&infos, fit(mid.width, mid.height), parts.len());
    let _ = std::fs::remove_file(out);
    let mut cmd = Command::new(&tools.ffmpeg);
    cmd.args(["-v", "error", "-y"]);
    for p in parts {
        cmd.arg("-i").arg(p);
    }
    cmd.arg("-i").arg(&tools.mark);
    cmd.args(["-filter_complex", &graph, "-map", "[vout]", "-map", "[aout]"])
        // about 2.5 Mbit/s video keeps an 8 s clip near 3 MB for a slow venue link; the mark overlay is the only encode
        .args(["-c:v", "libx264", "-preset", "veryfast", "-b:v", "2500k", "-maxrate", "2500k", "-bufsize", "5000k", "-pix_fmt", "yuv420p"])
        .args(["-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart"])
        .arg(out);
    let run = cmd.output().or_else(|e| err(format!("cannot start ffmpeg: {e}")))?;
    if !run.status.success() {
        let tail: String = String::from_utf8_lossy(&run.stderr).chars().rev().take(300).collect::<Vec<_>>().into_iter().rev().collect();
        return err(format!("ffmpeg failed: {tail}"));
    }
    match std::fs::metadata(out) {
        Ok(m) if m.len() > 0 => Ok(LabeledClip(out.to_path_buf())),
        _ => err("ffmpeg left no output"),
    }
}
