use confetto_runner::api::Api;
use confetto_runner::config::{Config, Model, Tools};
use confetto_runner::job::{run_loop, Ctx};
use confetto_runner::ledger::Ledger;
use confetto_runner::once::once;
use confetto_runner::provider::{split_keys, Fake, GenRequest, Higgsfield, Provider};
use confetto_runner::{err, log, video, Result};
use std::path::PathBuf;

const HIGGSFIELD: &str = "https://api.higgsfield.ai";

fn keys() -> Option<(String, String)> {
    let get = |k| std::env::var(k).ok().filter(|v| !v.trim().is_empty());
    split_keys(get("HIGGSFIELD_API_KEY"), get("HIGGSFIELD_API_SECRET"))
}

fn run(dry: bool) -> Result<()> {
    let cfg = Config::from_env()?;
    let api = Api::new(&cfg.api, &cfg.runner_key);
    let (provider, ledger): (Box<dyn Provider>, Ledger) = if dry {
        // the fake provider costs nothing; its own ledger keeps real spend clean
        (Box::new(Fake::new(&cfg.tools.ffmpeg, 0.0, 2)), Ledger::new(cfg.work.join("ledger-dry.jsonl")))
    } else {
        let Some((id, secret)) = keys() else { return err("keys missing: set HIGGSFIELD_API_KEY (id:secret, or id plus HIGGSFIELD_API_SECRET)") };
        (Box::new(Higgsfield::new(HIGGSFIELD, &id, &secret)), Ledger::new(cfg.work.join("ledger.jsonl")))
    };
    log(&format!("runner started (cap ${:.2}, spent ${:.2})", cfg.cap_usd, ledger.total()));
    run_loop(&Ctx { cfg: &cfg, api: &api, provider: provider.as_ref(), ledger: &ledger })
}

fn probe() -> Result<()> {
    let Some((id, secret)) = keys() else {
        println!("keys missing: set HIGGSFIELD_API_KEY (id:secret, or id plus HIGGSFIELD_API_SECRET)");
        return Ok(());
    };
    let hf = Higgsfield::new(HIGGSFIELD, &id, &secret);
    for model in [Model::Wan, Model::Magi, Model::HappyWanEdit] {
        let edit = model.is_edit();
        let req = GenRequest {
            model,
            prompt: "probe".into(),
            image_urls: vec!["https://example.com/input.jpg".into()],
            // the edit is probed with the 15 s template film length, which is what a job would be billed for
            duration: if edit { 15 } else { model.min_duration().max(5) },
            resolution: if model == Model::Magi { "1080p" } else { "720p" }.into(),
            aspect: "9:16".into(),
            audio: true,
            video_url: edit.then(|| "https://example.com/source.mp4".to_string()),
        };
        println!("{:14} {}", model.name(), hf.probe_model(&req));
    }
    Ok(())
}

fn once_cmd(args: &[String]) -> Result<()> {
    let dry = args.iter().any(|a| a == "--dry");
    let pos: Vec<&String> = args.iter().filter(|a| *a != "--dry").collect();
    let [template, photos, out] = pos[..] else { return err("usage: confetto-runner once <templateId> <photosDir> <out.mp4> [--dry]") };
    let cfg = Config::from_env_local()?;
    let (provider, ledger): (Box<dyn Provider>, Ledger) = if dry {
        (Box::new(Fake::new(&cfg.tools.ffmpeg, 0.0, 1)), Ledger::new(cfg.work.join("ledger-dry.jsonl")))
    } else {
        let Some((id, secret)) = keys() else { return err("keys missing: set HIGGSFIELD_API_KEY (id:secret, or id plus HIGGSFIELD_API_SECRET)") };
        (Box::new(Higgsfield::new(HIGGSFIELD, &id, &secret)), Ledger::new(cfg.work.join("ledger.jsonl")))
    };
    let cost = once(&cfg, provider.as_ref(), &ledger, template, &PathBuf::from(photos), &PathBuf::from(out))?;
    println!("clip written to {out}; cost ${cost:.4}; spent in total ${:.4}", ledger.total());
    Ok(())
}

fn label(args: &[String]) -> Result<()> {
    let [input, output] = args else { return err("usage: confetto-runner label <in> <out>") };
    let clip = video::finalize(&Tools::from_env(), &[PathBuf::from(input)], 0, &PathBuf::from(output))?;
    println!("labelled clip written to {}", clip.path().display());
    Ok(())
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let result = match args.first().map(String::as_str) {
        Some("run") => run(args.iter().any(|a| a == "--dry")),
        Some("probe") => probe(),
        Some("label") => label(&args[1..]),
        Some("once") => once_cmd(&args[1..]),
        _ => err("usage: confetto-runner run [--dry] | probe | label <in> <out> | once <templateId> <photosDir> <out.mp4> [--dry]"),
    };
    if let Err(e) = result {
        eprintln!("error: {e}");
        std::process::exit(1);
    }
}
