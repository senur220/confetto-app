use crate::{err, Result};
use std::path::{Path, PathBuf};
use std::time::Duration;

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Model {
    Wan,
    Magi,
    /// Happy Wan, video edit mode: one source film in, the same film out with the edits the prompt asks for.
    HappyWanEdit,
}

impl Model {
    pub fn name(self) -> &'static str {
        match self {
            Model::Wan => "wan-3.0",
            Model::Magi => "magi-2",
            Model::HappyWanEdit => "happy-wan-edit",
        }
    }
    /// Endpoint id on the provider; the same path serves submit and the free estimate.
    pub fn path(self) -> &'static str {
        match self {
            Model::Wan => "alibaba/wan-3.0/reference-to-video",
            Model::Magi => "sand/magi-2/reference-to-video",
            // open.higgsfield.ai/models/alibaba/happy-wan/video-edit/api-reference, read 13 Dec 2026
            Model::HappyWanEdit => "alibaba/happy-wan/video-edit",
        }
    }
    /// Most reference images one request takes. Both schemas say `image_urls` holds at most 10
    /// (docs.higgsfield.ai Wan 3.0 reference-to-video, open.higgsfield.ai MAGI-2), read 12 Dec 2026.
    pub fn max_images(self) -> usize {
        if self == Model::HappyWanEdit { 50 } else { 10 }
    }
    pub fn is_edit(self) -> bool {
        self == Model::HappyWanEdit
    }
    pub fn min_duration(self) -> u32 {
        match self {
            Model::Wan => 2,
            Model::Magi => 4,
            Model::HappyWanEdit => 0,
        }
    }
    pub fn parse(s: &str) -> Result<Model> {
        match s {
            "wan" | "wan-3.0" => Ok(Model::Wan),
            "magi" | "magi-2" => Ok(Model::Magi),
            "happy-wan-edit" => Ok(Model::HappyWanEdit),
            _ => err("model must be wan-3.0, magi-2 or happy-wan-edit"),
        }
    }
}

/// Where ffmpeg lives and which PNG is burned in as the AI mark.
#[derive(Clone)]
pub struct Tools {
    pub ffmpeg: String,
    pub ffprobe: String,
    pub mark: PathBuf,
}

impl Tools {
    pub fn from_env() -> Tools {
        Tools {
            ffmpeg: env("CONFETTO_FFMPEG").unwrap_or_else(|| "ffmpeg".into()),
            ffprobe: env("CONFETTO_FFPROBE").unwrap_or_else(|| "ffprobe".into()),
            mark: PathBuf::from(env("CONFETTO_MARK").unwrap_or_else(|| concat!(env!("CARGO_MANIFEST_DIR"), "/assets/ai-mark.png").into())),
        }
    }
}

#[derive(Clone)]
pub struct Config {
    pub api: String,
    pub runner_key: String,
    pub work: PathBuf,
    pub materiale: PathBuf,
    pub cap_usd: f64,
    /// `CONFETTO_RESOLUTION`: replaces the recipe's resolution for this run.
    pub resolution_override: Option<String>,
    pub poll_min: Duration,
    pub poll_max: Duration,
    pub poll_timeout: Duration,
    pub tools: Tools,
}

fn env(k: &str) -> Option<String> {
    std::env::var(k).ok().filter(|v| !v.trim().is_empty())
}

impl Config {
    /// For `run`: needs the API address and runner key.
    pub fn from_env() -> Result<Config> {
        Self::load(true)
    }

    /// For commands that never talk to the Confetto API (`once`).
    pub fn from_env_local() -> Result<Config> {
        Self::load(false)
    }

    fn load(need_api: bool) -> Result<Config> {
        let (api, runner_key) = (env("CONFETTO_API"), env("CONFETTO_RUNNER_KEY"));
        if need_api && api.is_none() {
            return err("CONFETTO_API missing");
        }
        if need_api && runner_key.is_none() {
            return err("CONFETTO_RUNNER_KEY missing");
        }
        let (api, runner_key) = (api.unwrap_or_default(), runner_key.unwrap_or_default());
        let num = |k: &str, d: &str| env(k).unwrap_or_else(|| d.into());
        let cap_usd: f64 = num("CONFETTO_CAP_USD", "15").parse().or_else(|_| err("CONFETTO_CAP_USD is not a number"))?;
        let secs = |k: &str, d: &str| -> Result<Duration> {
            num(k, d).parse().map(Duration::from_secs).or_else(|_| err(format!("{k} is not a number")))
        };
        Ok(Config {
            api: api.trim_end_matches('/').to_string(),
            runner_key,
            work: PathBuf::from(num("CONFETTO_WORK", concat!(env!("CARGO_MANIFEST_DIR"), "/work"))),
            materiale: PathBuf::from(num("CONFETTO_MATERIALE", concat!(env!("CARGO_MANIFEST_DIR"), "/../materiale"))),
            cap_usd,
            resolution_override: env("CONFETTO_RESOLUTION"),
            poll_min: secs("CONFETTO_POLL_MIN_SECS", "2")?,
            poll_max: secs("CONFETTO_POLL_MAX_SECS", "10")?,
            poll_timeout: secs("CONFETTO_POLL_TIMEOUT_SECS", "6300")?,
            tools: Tools::from_env(),
        })
    }
}

/// What one template asks of the provider. Read from `templates/{id}/recipe.json`:
/// `{"model":"happy-wan-edit","mode":"video_edit","resolution":"720p","aspect":"9:16","audio":false}`;
/// `duration` (2..30) is only for the reference models, an edit follows the source film.
#[derive(Clone, Debug)]
pub struct Recipe {
    pub model: Model,
    pub resolution: String,
    pub aspect: String,
    /// Seconds. For an edit: the source film's length rounded up, because the provider bills input plus output seconds.
    pub duration: u32,
    pub audio: bool,
    /// The template's own film; set for an edit, which needs exactly one.
    pub source: Option<PathBuf>,
}

/// A reason code for the job (`UNKNOWN_TEMPLATE`, `NO_RECIPE`, `BAD_RECIPE`, `NO_SOURCE`) and a detail for the log.
pub type RecipeError = (&'static str, String);

impl Recipe {
    pub fn load(tpl: &Path, tools: &Tools, resolution_override: Option<&str>) -> std::result::Result<Recipe, RecipeError> {
        if !tpl.is_dir() {
            return Err(("UNKNOWN_TEMPLATE", "no such template folder".into()));
        }
        let text = std::fs::read_to_string(tpl.join("recipe.json")).map_err(|_| ("NO_RECIPE", "recipe.json missing".to_string()))?;
        let bad = |why: &str| ("BAD_RECIPE", why.to_string());
        let v: serde_json::Value = serde_json::from_str(&text).map_err(|e| bad(&format!("recipe.json: {e}")))?;
        let model = Model::parse(v["model"].as_str().unwrap_or("")).map_err(|e| bad(&e.0))?;
        // `mode` names what the endpoint does; it must agree with the model so a typo cannot start a different job
        let mode = v["mode"].as_str().unwrap_or(if model.is_edit() { "video_edit" } else { "reference" });
        if mode != if model.is_edit() { "video_edit" } else { "reference" } {
            return Err(bad("mode does not fit the model"));
        }
        let resolution = resolution_override.or(v["resolution"].as_str()).unwrap_or("720p").to_string();
        if !["480p", "720p", "1080p"].contains(&resolution.as_str()) || (model == Model::Magi && resolution != "1080p") {
            return Err(bad("resolution not allowed for this model"));
        }
        let aspect = v["aspect"].as_str().unwrap_or("9:16").to_string();
        let (duration, source) = if model.is_edit() {
            let src = tpl.join("source.mp4");
            if !src.is_file() {
                return Err(("NO_SOURCE", "source.mp4 missing".into()));
            }
            let secs = crate::video::probe(tools, &src).map_err(|e| ("NO_SOURCE", e.0))?.duration;
            if !(1.0..=45.0).contains(&secs) {
                return Err(("NO_SOURCE", format!("source film is {secs:.1} s; the edit takes 1..45 s")));
            }
            (secs.ceil() as u32, Some(src))
        } else {
            let d = v["duration"].as_u64().unwrap_or(8) as u32;
            if !(model.min_duration()..=30).contains(&d) {
                return Err(bad("duration out of range"));
            }
            (d, None)
        };
        Ok(Recipe { model, resolution, aspect, duration, audio: v["audio"].as_bool().unwrap_or(true), source })
    }
}
