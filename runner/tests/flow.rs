//! End-to-end tests against a local HTTP stub of the Confetto API and of the provider. They need ffmpeg and ffprobe.
use confetto_runner::api::Api;
use confetto_runner::config::{Config, Model, Recipe, Tools};
use confetto_runner::job::{step, Ctx, Outcome};
use confetto_runner::ledger::Ledger;
use confetto_runner::provider::{Fake, GenRequest, Higgsfield, Poll, Provider, SubmitError};
use confetto_runner::video;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[derive(Clone)]
struct Rec {
    method: String,
    path: String,
    body: Vec<u8>,
    headers: Vec<(String, String)>,
}

impl Rec {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
    }
}

type Log = Arc<Mutex<Vec<Rec>>>;

fn spawn(handler: impl Fn(&Rec) -> (u16, Vec<u8>) + Send + 'static) -> (String, Log) {
    let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
    let base = format!("http://{}", server.server_addr().to_ip().unwrap());
    let log: Log = Arc::new(Mutex::new(vec![]));
    let l2 = log.clone();
    std::thread::spawn(move || {
        for mut req in server.incoming_requests() {
            let mut body = vec![];
            std::io::Read::read_to_end(req.as_reader(), &mut body).unwrap();
            let rec = Rec {
                method: req.method().to_string(),
                path: req.url().to_string(),
                body,
                headers: req.headers().iter().map(|h| (h.field.to_string(), h.value.to_string())).collect(),
            };
            let (code, out) = handler(&rec);
            l2.lock().unwrap().push(rec);
            let _ = req.respond(tiny_http::Response::from_data(out).with_status_code(code));
        }
    });
    (base, log)
}

fn json(v: serde_json::Value) -> Vec<u8> {
    v.to_string().into_bytes()
}

fn claim_json(request_id: Option<&str>) -> serde_json::Value {
    serde_json::json!({
        "jobId": "job1", "sessionId": "s1", "templateId": "t1", "outfit": "a red jacket",
        "photos": {
            "faceFront": "/api/media/tok/face-front.jpg", "faceLeft": "/api/media/tok/face-left.jpg",
            "faceRight": "/api/media/tok/face-right.jpg", "body": "/api/media/tok/body.jpg"
        },
        "providerRequestId": request_id,
    })
}

/// A stub of the runner API that hands out `claim` once.
fn api_stub(claim: serde_json::Value) -> (String, Log) {
    spawn(move |r| {
        let p = r.path.as_str();
        if p.ends_with("/heartbeat") {
            (200, json(serde_json::json!({ "paused": false })))
        } else if p.ends_with("/claim") {
            (200, json(claim.clone()))
        } else if p.starts_with("/api/media/") {
            let mut jpg = vec![0xFF, 0xD8];
            jpg.extend([7u8; 300]);
            (200, jpg)
        } else if p.ends_with("/clip") {
            (200, json(serde_json::json!({ "clipId": "c1" })))
        } else {
            (200, json(serde_json::json!({ "ok": true })))
        }
    })
}

struct Fx {
    cfg: Config,
    ledger: Ledger,
    root: PathBuf,
}

fn fixture(name: &str, base: &str, cap: f64) -> Fx {
    let root = std::env::temp_dir().join(format!("confetto-t-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let tpl = root.join("materiale/templates/t1");
    std::fs::create_dir_all(&tpl).unwrap();
    std::fs::write(tpl.join("prompt.txt"), "The person wears {outfit}.").unwrap();
    std::fs::write(tpl.join("recipe.json"), r#"{"model":"wan-3.0","mode":"reference","resolution":"720p","aspect":"9:16","duration":5}"#).unwrap();
    let cfg = Config {
        api: base.into(),
        runner_key: "k".into(),
        work: root.join("work"),
        materiale: root.join("materiale"),
        cap_usd: cap,
        resolution_override: None,
        poll_min: Duration::from_millis(5),
        poll_max: Duration::from_millis(10),
        poll_timeout: Duration::from_secs(30),
        tools: Tools::from_env(),
    };
    let ledger = Ledger::new(cfg.work.join("ledger.jsonl"));
    Fx { cfg, ledger, root }
}

fn calls(log: &Log, suffix: &str) -> Vec<Rec> {
    log.lock().unwrap().iter().filter(|r| r.path.ends_with(suffix)).cloned().collect()
}

fn pos(log: &Log, suffix: &str) -> usize {
    log.lock().unwrap().iter().position(|r| r.path.ends_with(suffix)).unwrap_or_else(|| panic!("no call {suffix}"))
}

fn run_step(fx: &Fx, base: &str, p: &dyn Provider) -> Option<Outcome> {
    let api = Api::new(base, "k");
    step(&Ctx { cfg: &fx.cfg, api: &api, provider: p, ledger: &fx.ledger }).unwrap()
}

#[test]
fn claim_fake_label_upload() {
    let (base, log) = api_stub(claim_json(None));
    let fx = fixture("happy", &base, 15.0);
    let fake = Fake::new(&fx.cfg.tools.ffmpeg, 0.4, 2);
    assert_eq!(run_step(&fx, &base, &fake), Some(Outcome::Delivered));

    assert_eq!(fake.submits.load(Ordering::SeqCst), 1);
    // the id is saved before the clip goes up, and before polling began
    assert!(pos(&log, "/submitted") < pos(&log, "/clip"));
    let saved: serde_json::Value = serde_json::from_slice(&calls(&log, "/submitted")[0].body).unwrap();
    assert_eq!(saved["providerRequestId"], "fake-0");
    // the clip that arrived is a real video with sound, and its cost came from the ledger
    let clip = &calls(&log, "/clip")[0];
    assert_eq!(clip.method, "PUT");
    assert_eq!(clip.header("X-Cost-Usd"), Some("0.4000"));
    assert!(clip.body.len() > 1000);
    let f = fx.root.join("uploaded.mp4");
    std::fs::write(&f, &clip.body).unwrap();
    let info = video::probe(&fx.cfg.tools, &f).unwrap();
    assert_eq!((info.width, info.height, info.has_audio), (360, 640, true));
    assert!(calls(&log, "/fail").is_empty());
    assert!(!fx.cfg.work.join("jobs/job1").exists(), "job folder must be gone");
    assert!((fx.ledger.total() - 0.4).abs() < 1e-9);
}

#[test]
fn restart_with_saved_id_only_polls() {
    let (base, log) = api_stub(claim_json(Some("req-77")));
    let fx = fixture("resume", &base, 15.0);
    let fake = Fake::new(&fx.cfg.tools.ffmpeg, 0.4, 1);
    assert_eq!(run_step(&fx, &base, &fake), Some(Outcome::Delivered));
    assert_eq!(fake.submits.load(Ordering::SeqCst), 0, "must not submit again");
    assert!(fake.polls.load(Ordering::SeqCst) >= 2);
    assert!(calls(&log, "/submitted").is_empty(), "the API already has the id");
    assert_eq!(calls(&log, "/clip").len(), 1);
}

#[test]
fn restart_without_saved_id_is_reported_failed() {
    let (base, log) = api_stub(claim_json(None));
    let fx = fixture("noid", &base, 15.0);
    // a previous run got as far as the submit and died
    let dir = fx.cfg.work.join("jobs/job1");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("submit-started"), "1").unwrap();
    let fake = Fake::new(&fx.cfg.tools.ffmpeg, 0.4, 0);
    assert_eq!(run_step(&fx, &base, &fake), Some(Outcome::Failed));
    assert_eq!(fake.submits.load(Ordering::SeqCst), 0);
    assert!(calls(&log, "/clip").is_empty());
    let f: serde_json::Value = serde_json::from_slice(&calls(&log, "/fail")[0].body).unwrap();
    assert_eq!((f["reason"].as_str(), f["final"].as_bool()), (Some("RESTART_NO_ID"), Some(true)));
    assert!(!dir.exists());
}

#[test]
fn cap_refuses_to_submit() {
    let (base, log) = api_stub(claim_json(None));
    let fx = fixture("cap", &base, 15.0);
    fx.ledger.record("older", "submit", 8.0).unwrap();
    let fake = Fake::new(&fx.cfg.tools.ffmpeg, 7.5, 0); // 8.0 + 7.5 > 15
    assert_eq!(run_step(&fx, &base, &fake), Some(Outcome::CapReached));
    assert_eq!(fake.submits.load(Ordering::SeqCst), 0);
    assert!(calls(&log, "/submitted").is_empty() && calls(&log, "/clip").is_empty());
    let f: serde_json::Value = serde_json::from_slice(&calls(&log, "/fail")[0].body).unwrap();
    assert_eq!((f["reason"].as_str(), f["final"].as_bool()), (Some("SPEND_CAP"), Some(false)));
    assert_eq!(fx.ledger.total(), 8.0);
    // exactly at the cap is allowed
    let fake = Fake::new(&fx.cfg.tools.ffmpeg, 7.0, 0);
    assert_eq!(run_step(&fx, &base, &fake), Some(Outcome::Delivered));
}

#[test]
fn no_label_no_upload() {
    let (base, log) = api_stub(claim_json(None));
    let mut fx = fixture("nolabel", &base, 15.0);
    let fake = Fake::new(&fx.cfg.tools.ffmpeg, 0.4, 0); // the fake clip is made with the real ffmpeg...
    fx.cfg.tools.ffmpeg = "ffmpeg-that-does-not-exist".into(); // ...but the label step cannot run
    assert_eq!(run_step(&fx, &base, &fake), Some(Outcome::Failed));
    assert!(calls(&log, "/clip").is_empty(), "an unlabelled clip must never be uploaded");
    let fails = calls(&log, "/fail");
    assert_eq!(fails.len(), 1);
    let f: serde_json::Value = serde_json::from_slice(&fails[0].body).unwrap();
    assert_eq!(f["reason"], "NO_LABEL");
    assert!(!fx.cfg.work.join("jobs/job1").exists());
}

#[test]
fn missing_mark_image_means_no_clip() {
    let mut tools = Tools::from_env();
    let root = std::env::temp_dir().join(format!("confetto-t-nomark-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();
    testclip(&tools, &root.join("in.mp4"), "360x640", 1, "1M");
    tools.mark = root.join("nope.png");
    assert!(video::finalize(&tools, &[root.join("in.mp4")], 0, &root.join("out.mp4")).is_err());
    assert!(!root.join("out.mp4").exists());
}

#[test]
fn intro_and_outro_are_joined_and_labelled() {
    let root = std::env::temp_dir().join(format!("confetto-t-join-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();
    let tools = Tools::from_env();
    let make = |name: &str, size: &str, secs: u32, audio: bool| {
        let f = root.join(name);
        let mut a = vec!["-v".to_string(), "error".into(), "-y".into(), "-f".into(), "lavfi".into(), "-i".into(), format!("testsrc2=size={size}:rate=30:duration={secs}")];
        if audio {
            a.extend(["-f", "lavfi", "-i", &format!("sine=duration={secs}")].map(String::from));
        }
        a.extend(["-c:v", "libx264", "-pix_fmt", "yuv420p"].map(String::from));
        a.push(f.to_string_lossy().into());
        assert!(std::process::Command::new(&tools.ffmpeg).args(&a).status().unwrap().success());
        f
    };
    // intro without sound at another size and fps: it must be scaled, padded with silence and joined
    let (intro, mid, outro) = (make("intro.mp4", "640x360", 1, false), make("mid.mp4", "360x640", 2, true), make("outro.mp4", "320x240", 1, false));
    let out = root.join("out.mp4");
    let clip = video::finalize(&tools, &[intro, mid, outro], 1, &out).unwrap();
    let info = video::probe(&tools, clip.path()).unwrap();
    assert_eq!((info.width, info.height, info.has_audio), (360, 640, true));
    assert!((info.duration - 4.0).abs() < 0.3, "duration {}", info.duration);

    // the AI mark is on all three parts: each frame differs from the unmarked source in the mark corner only
    let gray = |file: &std::path::Path, t: f64, vf: &str| -> Vec<u8> {
        let o = std::process::Command::new(&tools.ffmpeg)
            .args(["-v", "error", "-ss", &t.to_string(), "-i"]).arg(file)
            .args(["-frames:v", "1", "-vf", &format!("{vf}format=gray"), "-f", "rawvideo", "-"])
            .output().unwrap();
        assert_eq!(o.stdout.len(), 360 * 640, "frame at {t}");
        o.stdout
    };
    let fit = "scale=360:640:force_original_aspect_ratio=decrease,pad=360:640:(ow-iw)/2:(oh-ih)/2,setsar=1,";
    for (src, t_out, t_src) in [("intro.mp4", 0.5, 0.5), ("mid.mp4", 2.0, 1.0), ("outro.mp4", 3.5, 0.5)] {
        let (got, want) = (gray(&out, t_out, ""), gray(&root.join(src), t_src, fit));
        let changed = |x: std::ops::Range<usize>, y: std::ops::Range<usize>, min: u8| {
            y.flat_map(|y| x.clone().map(move |x| (x, y))).filter(|&(x, y)| got[y * 360 + x].abs_diff(want[y * 360 + x]) > min).count()
        };
        let (corner, elsewhere) = (changed(0..120, 570..640, 40), changed(0..360, 0..400, 100));
        assert!(corner > 60, "{src}: mark missing, only {corner} changed pixels");
        // the outro lands about one frame off the source, so moving test pattern pixels may differ a little
        assert!(elsewhere < 1500, "{src}: {elsewhere} changed pixels away from the mark");
    }
}

#[test]
fn higgsfield_client_against_stub() {
    let (base, log) = spawn(|r| {
        let host = r.header("Host").unwrap().to_string();
        match (r.method.as_str(), r.path.as_str()) {
            ("POST", "/estimate/alibaba/wan-3.0/reference-to-video") => (200, json(serde_json::json!({ "type": "description",
                "pricing_description": "Per second. Without video input: 480p: $0.0375; 720p: $0.0750; 1080p: $0.1500." }))),
            ("POST", "/estimate/sand/magi-2/reference-to-video") => (403, json(serde_json::json!({ "detail": "model_unavailable" }))),
            ("POST", "/alibaba/wan-3.0/reference-to-video") => (200, json(serde_json::json!({ "status": "queued", "request_id": "r-1" }))),
            ("POST", "/sand/magi-2/reference-to-video") => (404, json(serde_json::json!({ "detail": "x" }))),
            ("GET", "/requests/r-1/status") => (200, json(serde_json::json!({ "status": "completed", "video": { "url": format!("http://{host}/files/out.mp4") } }))),
            ("GET", "/requests/r-2/status") => (200, json(serde_json::json!({ "status": "in_progress" }))),
            ("GET", "/requests/r-3/status") => (200, json(serde_json::json!({ "status": "nsfw" }))),
            ("GET", "/files/out.mp4") => (200, b"VIDEO".to_vec()),
            ("POST", "/files/generate-upload-url") => (200, json(serde_json::json!({
                "public_url": "https://cdn.example/ref.jpg", "upload_url": format!("http://{host}/storage/put"),
                "upload_headers": { "Content-Type": "image/jpeg" } }))),
            ("PUT", "/storage/put") => (200, vec![]),
            _ => (500, vec![]),
        }
    });
    let hf = Higgsfield::new(&base, "kid", "sec");
    let req = GenRequest { model: Model::Wan, prompt: "p".into(), image_urls: vec!["https://x/a.jpg".into()], duration: 5, resolution: "720p".into(), aspect: "9:16".into(), audio: true, video_url: None };

    assert!((hf.estimate(&req).unwrap() - 0.375).abs() < 1e-9); // 5 s at $0.075 per second
    let id = hf.submit("confetto-job1", &req).ok().unwrap();
    assert_eq!(id, "r-1");
    let sub = log.lock().unwrap().iter().find(|r| r.path == "/alibaba/wan-3.0/reference-to-video").cloned().unwrap();
    assert_eq!(sub.header("Authorization"), Some("Key kid:sec"));
    assert_eq!(sub.header("Idempotency-Key"), Some("confetto-job1"));
    let body: serde_json::Value = serde_json::from_slice(&sub.body).unwrap();
    assert_eq!((body["duration"].as_u64(), body["aspect_ratio"].as_str()), (Some(5), Some("9:16")));
    assert_eq!(body["image_urls"][0], "https://x/a.jpg");

    let Poll::Done(url) = hf.poll("r-1").unwrap() else { panic!("expected done") };
    assert!(matches!(hf.poll("r-2").unwrap(), Poll::Pending));
    assert!(matches!(hf.poll("r-3").unwrap(), Poll::Nsfw));
    let dest = std::env::temp_dir().join(format!("confetto-dl-{}.bin", std::process::id()));
    hf.download(&url, &dest).unwrap();
    assert_eq!(std::fs::read(&dest).unwrap(), b"VIDEO");
    assert!(calls(&log, "/files/out.mp4")[0].header("Authorization").is_none(), "no key to the file host");

    // reference upload: key to the API, none to the storage address
    let jpg = std::env::temp_dir().join(format!("confetto-ref-{}.jpg", std::process::id()));
    std::fs::write(&jpg, [0xFFu8, 0xD8, 1, 2, 3]).unwrap();
    assert_eq!(hf.upload(&jpg).unwrap(), "https://cdn.example/ref.jpg");
    assert!(calls(&log, "/storage/put")[0].header("Authorization").is_none());

    // a model the key cannot use
    let magi = Higgsfield::new(&base, "kid", "sec");
    let magi_req = GenRequest { model: Model::Magi, resolution: "1080p".into(), ..req };
    assert!(matches!(magi.submit("k2", &magi_req), Err(SubmitError::Rejected(m)) if m.contains("model unavailable")));
    assert!(magi.probe_model(&magi_req).contains("model unavailable"));
    assert!(hf.probe_model(&GenRequest { model: Model::Wan, prompt: "p".into(), image_urls: vec![], duration: 5, resolution: "720p".into(), aspect: "9:16".into(), audio: true, video_url: None }).starts_with("ok"));
}

/// Wraps the fake but never finishes polling, so a job ends `Stuck`.
struct Flaky(Fake);
impl Provider for Flaky {
    fn upload(&self, p: &std::path::Path) -> confetto_runner::Result<String> { self.0.upload(p) }
    fn estimate(&self, r: &GenRequest) -> confetto_runner::Result<f64> { self.0.estimate(r) }
    fn submit(&self, k: &str, r: &GenRequest) -> Result<String, SubmitError> { self.0.submit(k, r) }
    fn poll(&self, _: &str) -> confetto_runner::Result<Poll> { confetto_runner::err("provider unreachable") }
    fn download(&self, u: &str, d: &std::path::Path) -> confetto_runner::Result<()> { self.0.download(u, d) }
}

#[test]
fn stuck_job_keeps_no_scan() {
    let (base, log) = api_stub(claim_json(None));
    let fx = fixture("stuck", &base, 15.0);
    let p = Flaky(Fake::new(&fx.cfg.tools.ffmpeg, 0.4, 0));
    assert_eq!(run_step(&fx, &base, &p), Some(Outcome::Stuck));
    let dir = fx.cfg.work.join("jobs/job1");
    let mut names: Vec<String> = std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into()).collect();
    names.sort();
    assert_eq!(names, ["model", "request-id", "submit-started"], "only the saved id, its model name and the marker may stay");
    assert!(calls(&log, "/clip").is_empty() && calls(&log, "/fail").is_empty());
}

/// Never finishes: the provider keeps answering "in progress".
struct Endless(Fake);
impl Provider for Endless {
    fn upload(&self, p: &std::path::Path) -> confetto_runner::Result<String> { self.0.upload(p) }
    fn estimate(&self, r: &GenRequest) -> confetto_runner::Result<f64> { self.0.estimate(r) }
    fn submit(&self, k: &str, r: &GenRequest) -> Result<String, SubmitError> { self.0.submit(k, r) }
    fn poll(&self, _: &str) -> confetto_runner::Result<Poll> { Ok(Poll::Pending) }
    fn download(&self, u: &str, d: &std::path::Path) -> confetto_runner::Result<()> { self.0.download(u, d) }
}

#[test]
fn provider_timeout_is_final_keeps_the_spend_and_the_request_id() {
    let (base, log) = api_stub(claim_json(None));
    let mut fx = fixture("timeout", &base, 15.0);
    fx.cfg.poll_timeout = Duration::from_millis(300); // what CONFETTO_POLL_TIMEOUT_SECS sets
    let p = Endless(Fake::new(&fx.cfg.tools.ffmpeg, 0.4, 0));
    assert_eq!(run_step(&fx, &base, &p), Some(Outcome::Failed));
    let f: serde_json::Value = serde_json::from_slice(&calls(&log, "/fail")[0].body).unwrap();
    assert_eq!((f["reason"].as_str(), f["final"].as_bool()), (Some("PROVIDER_TIMEOUT"), Some(true)));
    assert!((fx.ledger.total() - 0.4).abs() < 1e-9, "a timed out job may still be charged: no refund");
    assert!(!fx.cfg.work.join("jobs/job1").exists(), "the job folder goes away");
    // ...but the request id outlives it, so the paid clip can be fetched later
    assert_eq!(std::fs::read_to_string(fx.cfg.work.join("timeouts/job1")).unwrap(), "fake-0");
    assert!(calls(&log, "/clip").is_empty());
}

#[test]
fn once_submits_once_and_a_rerun_only_polls() {
    let fx = fixture("once", "http://unused.invalid", 15.0);
    let photos = fx.root.join("photos");
    std::fs::create_dir_all(&photos).unwrap();
    for n in ["body", "face-front", "face-left", "face-right"] {
        std::fs::write(photos.join(format!("{n}.jpg")), [0xFFu8, 0xD8, 1]).unwrap();
    }
    let out = fx.root.join("out.mp4");
    let fake = Fake::new(&fx.cfg.tools.ffmpeg, 0.4, 0);
    let cost = confetto_runner::once::once(&fx.cfg, &fake, &fx.ledger, "t1", &photos, &out).unwrap();
    assert!((cost - 0.4).abs() < 1e-9);
    let info = video::probe(&fx.cfg.tools, &out).unwrap();
    assert_eq!((info.width, info.height), (360, 640));
    assert_eq!(fake.submits.load(Ordering::SeqCst), 1);
    let state = fx.cfg.work.join("once");
    assert_eq!(std::fs::read_to_string(state.join("request-id")).unwrap(), "fake-0");
    assert!(!state.join("raw.mp4").exists());

    // rerun: no second submit, no second charge, the clip is fetched and labelled again
    std::fs::remove_file(&out).unwrap();
    let cost = confetto_runner::once::once(&fx.cfg, &fake, &fx.ledger, "t1", &photos, &out).unwrap();
    assert_eq!((fake.submits.load(Ordering::SeqCst), out.is_file()), (1, true));
    assert!((cost - 0.4).abs() < 1e-9 && (fx.ledger.total() - 0.4).abs() < 1e-9);
    // another template must not pick up this run
    assert!(confetto_runner::once::once(&fx.cfg, &fake, &fx.ledger, "t2", &photos, &out).is_err());

    // the cap applies here too
    let capped = fixture("once-cap", "http://unused.invalid", 0.1);
    let fake2 = Fake::new(&capped.cfg.tools.ffmpeg, 0.4, 0);
    assert!(confetto_runner::once::once(&capped.cfg, &fake2, &capped.ledger, "t1", &photos, &out).is_err());
    assert_eq!(fake2.submits.load(Ordering::SeqCst), 0);
}

// ---------- slow, dropping link ----------

fn testclip(tools: &Tools, path: &std::path::Path, size: &str, secs: u32, rate: &str) {
    let st = std::process::Command::new(&tools.ffmpeg)
        .args(["-v", "error", "-y", "-f", "lavfi", "-i", &format!("testsrc2=size={size}:rate=30:duration={secs}")])
        .args(["-f", "lavfi", "-i", &format!("sine=duration={secs}"), "-c:v", "libx264", "-b:v", rate, "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest"])
        .arg(path)
        .status()
        .unwrap();
    assert!(st.success());
}

/// Body that sends `limit` bytes, then goes quiet and breaks.
struct Stall {
    data: Vec<u8>,
    pos: usize,
    limit: usize,
}
impl std::io::Read for Stall {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.pos >= self.limit {
            std::thread::sleep(Duration::from_secs(2));
            return Err(std::io::Error::other("stalled"));
        }
        let n = buf.len().min(self.limit - self.pos).min(8192);
        buf[..n].copy_from_slice(&self.data[self.pos..self.pos + n]);
        self.pos += n;
        Ok(n)
    }
}

#[test]
fn download_stalls_then_resumes_with_range() {
    use confetto_runner::net::{download, download_agent, Retry};
    let data: Vec<u8> = (0..300_000u32).map(|i| (i % 251) as u8).collect();
    let server = Arc::new(tiny_http::Server::http("127.0.0.1:0").unwrap());
    let url = format!("http://{}/clip.mp4", server.server_addr().to_ip().unwrap());
    let ranges: Arc<Mutex<Vec<Option<String>>>> = Arc::new(Mutex::new(vec![]));
    let (srv, seen, body) = (server.clone(), ranges.clone(), data.clone());
    std::thread::spawn(move || {
        for req in srv.incoming_requests() {
            let range = req.headers().iter().find(|h| h.field.equiv("Range")).map(|h| h.value.to_string());
            seen.lock().unwrap().push(range.clone());
            let body = body.clone();
            std::thread::spawn(move || match range.and_then(|r| r.strip_prefix("bytes=")?.strip_suffix('-')?.parse::<usize>().ok()) {
                None => {
                    let r = tiny_http::Response::new(tiny_http::StatusCode(200), vec![], Stall { data: body.clone(), pos: 0, limit: 100_000 }, Some(body.len()), None);
                    let _ = req.respond(r);
                }
                Some(start) => {
                    let cr = tiny_http::Header::from_bytes("Content-Range", format!("bytes {start}-{}/{}", body.len() - 1, body.len())).unwrap();
                    let r = tiny_http::Response::from_data(body[start..].to_vec()).with_status_code(206).with_header(cr);
                    let _ = req.respond(r);
                }
            });
        }
    });
    let dest = std::env::temp_dir().join(format!("confetto-resume-{}.mp4", std::process::id()));
    let _ = std::fs::remove_file(&dest);
    let retry = Retry { idle: Duration::from_millis(400), attempts: 4, pause: Duration::from_millis(10) };
    download(&download_agent(), &url, &dest, &retry).unwrap();
    assert_eq!(std::fs::read(&dest).unwrap(), data);
    assert!(!dest.with_extension("mp4.part").exists());
    let seen = ranges.lock().unwrap().clone();
    assert_eq!(seen.len(), 2, "{seen:?}");
    assert!(seen[0].is_none());
    let start: usize = seen[1].as_ref().unwrap().trim_start_matches("bytes=").trim_end_matches('-').parse().unwrap();
    assert!(start >= 50_000, "resumed from {start}, the bytes already received must be kept");
}

#[test]
fn upload_fails_twice_then_succeeds() {
    let tools = Tools::from_env();
    let root = std::env::temp_dir().join(format!("confetto-t-up-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();
    testclip(&tools, &root.join("in.mp4"), "360x640", 2, "1M");
    let clip = video::finalize(&tools, &[root.join("in.mp4")], 0, &root.join("final.mp4")).unwrap();

    let tries = Arc::new(Mutex::new(0));
    let t2 = tries.clone();
    let (base, log) = spawn(move |_| {
        let mut n = t2.lock().unwrap();
        *n += 1;
        if *n <= 2 { (503, vec![]) } else { (200, json(serde_json::json!({ "clipId": "c9" }))) }
    });
    let api = Api::new(&base, "k").with_pause(Duration::from_millis(5));
    assert_eq!(api.put_clip("job1", &clip, 0.4).unwrap(), "c9");
    assert_eq!(log.lock().unwrap().len(), 3);
    assert!(log.lock().unwrap().iter().all(|r| r.body.len() as u64 == std::fs::metadata(clip.path()).unwrap().len()), "every attempt sends the whole file");
    assert!(clip.path().exists(), "the file stays until the caller is done");

    // a final answer is not retried
    let (base, log) = spawn(|_| (409, json(serde_json::json!({ "error": "JOB_NOT_YOURS" }))));
    let api = Api::new(&base, "k").with_pause(Duration::from_millis(5));
    assert!(api.put_clip("job1", &clip, 0.4).is_err());
    assert_eq!(log.lock().unwrap().len(), 1);
    // and a dead server is tried five times, then given up
    let api = Api::new("http://127.0.0.1:1", "k").with_pause(Duration::from_millis(5));
    assert!(api.put_clip("job1", &clip, 0.4).is_err());
}

#[test]
fn final_clip_is_small_and_720x1280() {
    let tools = Tools::from_env();
    let root = std::env::temp_dir().join(format!("confetto-t-size-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();
    // a heavy 8 s source, as a provider might return it
    testclip(&tools, &root.join("big.mp4"), "720x1280", 8, "12M");
    let src = std::fs::metadata(root.join("big.mp4")).unwrap().len();
    let clip = video::finalize(&tools, &[root.join("big.mp4")], 0, &root.join("out.mp4")).unwrap();
    let size = std::fs::metadata(clip.path()).unwrap().len();
    let info = video::probe(&tools, clip.path()).unwrap();
    assert_eq!((info.width, info.height, info.has_audio), (720, 1280, true));
    assert!((1_800_000..=3_600_000).contains(&size), "8 s clip is {size} bytes (source {src})");
    assert!(size < src);
    // a larger source is shrunk to fit, never enlarged
    assert_eq!(video::fit(1080, 1920), (720, 1280));
    assert_eq!(video::fit(1920, 1080), (1280, 720));
    assert_eq!(video::fit(360, 640), (360, 640));
}

#[test]
fn heartbeats_go_on_during_work_and_failures_do_not_abort() {
    use confetto_runner::job::with_heartbeats;
    let (base, log) = api_stub(serde_json::json!({}));
    let out = with_heartbeats(&Api::new(&base, "k"), Duration::from_millis(50), || {
        std::thread::sleep(Duration::from_millis(500));
        42
    });
    assert_eq!(out, 42);
    assert!(calls(&log, "/heartbeat").len() >= 4, "got {}", calls(&log, "/heartbeat").len());

    let (base, log) = spawn(|_| (500, vec![]));
    let out = with_heartbeats(&Api::new(&base, "k"), Duration::from_millis(50), || {
        std::thread::sleep(Duration::from_millis(300));
        "done"
    });
    assert_eq!(out, "done");
    assert!(log.lock().unwrap().len() >= 2);
}

fn names(urls: &[String]) -> Vec<String> {
    urls.iter().map(|u| u.rsplit('/').next().unwrap().to_string()).collect()
}

#[test]
fn references_follow_the_priority_order_and_the_model_limit() {
    // with a smile photo, and 7 template references: 5 photos + 5 references fill the 10 places
    let mut claim = claim_json(None);
    claim["photos"]["faceSmile"] = "/api/media/tok/face-smile.jpg".into();
    let (base, _log) = api_stub(claim);
    let fx = fixture("refs", &base, 15.0);
    let refs = fx.root.join("materiale/templates/t1/refs");
    std::fs::create_dir_all(&refs).unwrap();
    for i in (1..=7).rev() {
        std::fs::write(refs.join(format!("r{i}.jpg")), [0xFFu8, 0xD8]).unwrap();
    }
    let fake = Fake::new(&fx.cfg.tools.ffmpeg, 0.0, 0);
    assert_eq!(run_step(&fx, &base, &fake), Some(Outcome::Delivered));
    let seen = fake.seen.lock().unwrap()[0].clone();
    assert_eq!(
        names(&seen),
        ["body.jpg", "face-front.jpg", "face-smile.jpg", "face-left.jpg", "face-right.jpg", "r1.jpg", "r2.jpg", "r3.jpg", "r4.jpg", "r5.jpg"]
    );
}

#[test]
fn claim_without_smile_still_works() {
    let (base, _log) = api_stub(claim_json(None)); // an older server: no faceSmile
    let fx = fixture("nosmile", &base, 15.0);
    let fake = Fake::new(&fx.cfg.tools.ffmpeg, 0.0, 0);
    assert_eq!(run_step(&fx, &base, &fake), Some(Outcome::Delivered));
    assert_eq!(names(&fake.seen.lock().unwrap()[0]), ["body.jpg", "face-front.jpg", "face-left.jpg", "face-right.jpg"]);
}

#[test]
fn once_takes_the_smile_photo_when_present() {
    let fx = fixture("once-smile", "http://unused.invalid", 15.0);
    let photos = fx.root.join("photos");
    std::fs::create_dir_all(&photos).unwrap();
    for n in ["body", "face-front", "face-smile", "face-left", "face-right"] {
        std::fs::write(photos.join(format!("{n}.jpg")), [0xFFu8, 0xD8, 1]).unwrap();
    }
    let fake = Fake::new(&fx.cfg.tools.ffmpeg, 0.0, 0);
    confetto_runner::once::once(&fx.cfg, &fake, &fx.ledger, "t1", &photos, &fx.root.join("o.mp4")).unwrap();
    assert_eq!(names(&fake.seen.lock().unwrap()[0]), ["body.jpg", "face-front.jpg", "face-smile.jpg", "face-left.jpg", "face-right.jpg"]);
}

// ---------- per-template recipes and the Happy Wan edit ----------

const EDIT_PRICES: &str = "USD per second by resolution: 480p $0.05; 720p $0.10; 1080p $0.20. Price = (total measured input video seconds + output seconds) × rate. Output seconds equal the measured source video duration.";

/// A template `e1` that edits its own film: recipe, prompt and a 2 s source film.
fn edit_template(fx: &Fx, recipe: &str) -> PathBuf {
    let tpl = fx.root.join("materiale/templates/e1");
    std::fs::create_dir_all(&tpl).unwrap();
    std::fs::write(tpl.join("prompt.txt"), "Replace the mannequin; the person wears {outfit}.").unwrap();
    std::fs::write(tpl.join("recipe.json"), recipe).unwrap();
    testclip(&fx.cfg.tools, &tpl.join("source.mp4"), "360x640", 2, "500k");
    tpl
}

const EDIT_RECIPE: &str = r#"{"model":"happy-wan-edit","mode":"video_edit","resolution":"720p","aspect":"9:16","audio":false}"#;

fn edit_claim(smile: bool) -> serde_json::Value {
    let mut c = claim_json(None);
    c["templateId"] = "e1".into();
    if smile {
        c["photos"]["faceSmile"] = "/api/media/tok/face-smile.jpg".into();
    }
    c
}

#[test]
fn recipe_loads_and_refuses() {
    let (base, _log) = api_stub(claim_json(None));
    let fx = fixture("recipe", &base, 15.0);
    let tools = &fx.cfg.tools;
    let tpl = edit_template(&fx, EDIT_RECIPE);

    let r = Recipe::load(&tpl, tools, None).unwrap();
    assert_eq!((r.model, r.resolution.as_str(), r.aspect.as_str(), r.audio), (Model::HappyWanEdit, "720p", "9:16", false));
    assert!((2..=3).contains(&r.duration), "the 2 s film rounds up to {}", r.duration);
    assert!(r.source.unwrap().ends_with("source.mp4"));
    // CONFETTO_RESOLUTION wins for one run
    assert_eq!(Recipe::load(&tpl, tools, Some("480p")).unwrap().resolution, "480p");
    assert_eq!(Recipe::load(&tpl, tools, Some("4k")).unwrap_err().0, "BAD_RECIPE");
    // the reference recipe of the plain fixture has no source and takes its duration from the file
    let plain = Recipe::load(&fx.root.join("materiale/templates/t1"), tools, None).unwrap();
    assert_eq!((plain.model, plain.duration, plain.source.is_none(), plain.audio), (Model::Wan, 5, true, true));

    let code = |t: &std::path::Path| Recipe::load(t, tools, None).unwrap_err().0;
    assert_eq!(code(&fx.root.join("materiale/templates/nope")), "UNKNOWN_TEMPLATE");
    std::fs::write(tpl.join("recipe.json"), r#"{"model":"happy-wan-edit","mode":"generate"}"#).unwrap();
    assert_eq!(code(&tpl), "BAD_RECIPE");
    std::fs::write(tpl.join("recipe.json"), r#"{"model":"sora"}"#).unwrap();
    assert_eq!(code(&tpl), "BAD_RECIPE");
    std::fs::write(tpl.join("recipe.json"), "{").unwrap();
    assert_eq!(code(&tpl), "BAD_RECIPE");
    std::fs::remove_file(tpl.join("recipe.json")).unwrap();
    assert_eq!(code(&tpl), "NO_RECIPE");
    std::fs::write(tpl.join("recipe.json"), EDIT_RECIPE).unwrap();
    std::fs::remove_file(tpl.join("source.mp4")).unwrap();
    assert_eq!(code(&tpl), "NO_SOURCE");
}

#[test]
fn unknown_template_or_missing_recipe_fails_the_job_without_a_fallback() {
    for (name, tpl_id, make_dir) in [("unk", "ghost", false), ("norec", "bare", true)] {
        let mut claim = claim_json(None);
        claim["templateId"] = tpl_id.into();
        let (base, log) = api_stub(claim);
        let fx = fixture(name, &base, 15.0);
        if make_dir {
            let t = fx.root.join("materiale/templates/bare");
            std::fs::create_dir_all(&t).unwrap();
            std::fs::write(t.join("prompt.txt"), "x").unwrap(); // a prompt alone is not a recipe
        }
        let fake = Fake::new(&fx.cfg.tools.ffmpeg, 0.4, 0);
        assert_eq!(run_step(&fx, &base, &fake), Some(Outcome::Failed));
        let f: serde_json::Value = serde_json::from_slice(&calls(&log, "/fail")[0].body).unwrap();
        assert_eq!((f["reason"].as_str(), f["final"].as_bool()), (Some(if make_dir { "NO_RECIPE" } else { "UNKNOWN_TEMPLATE" }), Some(true)));
        assert!(fake.uploads.lock().unwrap().is_empty() && fake.submits.load(Ordering::SeqCst) == 0, "nothing uploaded or submitted");
        assert!(calls(&log, "/clip").is_empty() && fx.ledger.total() == 0.0);
    }
}

#[test]
fn edit_job_sends_faces_first_and_uploads_the_film_once() {
    let (base, log) = api_stub(edit_claim(true));
    let fx = fixture("edit-order", &base, 15.0);
    edit_template(&fx, EDIT_RECIPE);
    let fake = Fake::new(&fx.cfg.tools.ffmpeg, 0.4, 0);
    // two jobs in a row: the film goes up once
    assert_eq!(run_step(&fx, &base, &fake), Some(Outcome::Delivered));
    assert_eq!(run_step(&fx, &base, &fake), Some(Outcome::Delivered));
    let films = fake.uploads.lock().unwrap().iter().filter(|p| p.ends_with("source.mp4")).count();
    assert_eq!(films, 1, "the source film is uploaded once per run");
    let seen = fake.seen.lock().unwrap();
    assert_eq!(names(&seen[0]), ["face-front.jpg", "face-smile.jpg", "face-left.jpg", "face-right.jpg", "body.jpg"]);
    let reqs = fake.requests.lock().unwrap();
    assert_eq!(reqs.len(), 2);
    assert_eq!((reqs[0].0, reqs[0].1.as_deref(), reqs[0].2.as_str()), (Model::HappyWanEdit, Some("https://fake.invalid/source.mp4"), "720p"));
    // the model that ran goes to the API with the request id
    let saved: serde_json::Value = serde_json::from_slice(&calls(&log, "/submitted")[0].body).unwrap();
    assert_eq!(saved["model"], "happy-wan-edit");
}

#[test]
fn edit_job_without_smile_sends_four_and_resolution_override_wins() {
    let (base, _log) = api_stub(edit_claim(false));
    let mut fx = fixture("edit-nosmile", &base, 15.0);
    fx.cfg.resolution_override = Some("480p".into());
    edit_template(&fx, EDIT_RECIPE);
    let fake = Fake::new(&fx.cfg.tools.ffmpeg, 0.4, 0);
    assert_eq!(run_step(&fx, &base, &fake), Some(Outcome::Delivered));
    assert_eq!(names(&fake.seen.lock().unwrap()[0]), ["face-front.jpg", "face-left.jpg", "face-right.jpg", "body.jpg"]);
    assert_eq!(fake.requests.lock().unwrap()[0].2, "480p");
}

/// The provider stub for an edit: the real price text, a finished film to download, every call logged.
fn edit_provider_stub(clip: Vec<u8>) -> (String, Log) {
    spawn(move |r| {
        let host = r.header("Host").unwrap().to_string();
        match (r.method.as_str(), r.path.as_str()) {
            ("POST", "/estimate/alibaba/happy-wan/video-edit") => (200, json(serde_json::json!({ "type": "description", "pricing_description": EDIT_PRICES }))),
            ("POST", "/alibaba/happy-wan/video-edit") => (200, json(serde_json::json!({ "status": "queued", "request_id": "r-9" }))),
            ("GET", "/requests/r-9/status") => (200, json(serde_json::json!({ "status": "completed", "video": { "url": format!("http://{host}/files/out.mp4") } }))),
            ("GET", "/files/out.mp4") => (200, clip.clone()),
            ("POST", "/files/generate-upload-url") => (200, json(serde_json::json!({
                "public_url": "https://cdn.example/source.mp4", "upload_url": format!("http://{host}/storage/put"), "upload_headers": {} }))),
            ("PUT", "/storage/put") => (200, vec![]),
            _ => (500, vec![]),
        }
    })
}

#[test]
fn edit_estimate_counts_input_and_output_seconds_and_the_cap_uses_it() {
    let (api, _alog) = api_stub(edit_claim(true));
    let fx = fixture("edit-cap", &api, 15.0);
    let tpl = edit_template(&fx, EDIT_RECIPE);
    let secs = Recipe::load(&tpl, &fx.cfg.tools, None).unwrap().duration;
    let want = 2.0 * f64::from(secs) * 0.10; // 720p: input plus output seconds at $0.10

    let clip = fx.root.join("provider-clip.mp4");
    testclip(&fx.cfg.tools, &clip, "360x640", 2, "500k");
    let (prov, plog) = edit_provider_stub(std::fs::read(&clip).unwrap());
    let hf = Higgsfield::new(&prov, "kid", "sec");

    // spent + the edit estimate passes the $15 cap: refused, nothing sent but the free estimate and the film upload
    let spent = 15.0 - want + 0.5;
    fx.ledger.record("older", "submit", spent).unwrap();
    assert_eq!(run_step(&fx, &api, &hf), Some(Outcome::CapReached));
    assert!(!plog.lock().unwrap().iter().any(|r| r.path == "/alibaba/happy-wan/video-edit"), "no submit when the estimate passes the cap");
    assert!((fx.ledger.total() - spent).abs() < 1e-9);

    // room for exactly that estimate: it goes through, the ledger holds the video-input estimate, the body is the edit body
    let fx2 = fixture("edit-ok", &api, spent + want + 1e-9);
    edit_template(&fx2, EDIT_RECIPE);
    fx2.ledger.record("older", "submit", spent).unwrap();
    assert_eq!(run_step(&fx2, &api, &hf), Some(Outcome::Delivered));
    assert!((fx2.ledger.total() - (spent + want)).abs() < 1e-9, "ledger {}", fx2.ledger.total());
    let sub = plog.lock().unwrap().iter().find(|r| r.path == "/alibaba/happy-wan/video-edit").cloned().unwrap();
    let body: serde_json::Value = serde_json::from_slice(&sub.body).unwrap();
    assert_eq!((body["mode"].as_str(), body["duration"].as_i64(), body["resolution"].as_str()), (Some("video_edit"), Some(-1), Some("720p")));
    assert_eq!((body["video_url"].as_str(), body["generate_audio"].as_bool()), (Some("https://cdn.example/source.mp4"), Some(false)));
    assert!(body.get("aspect_ratio").is_none(), "the edit endpoint has no aspect");
    assert_eq!(body["image_urls"].as_array().unwrap().len(), 5);
    assert!(body["image_urls"][0].as_str().unwrap().ends_with("face-front.jpg") && body["image_urls"][4].as_str().unwrap().ends_with("body.jpg"));
    assert!(body["prompt"].as_str().unwrap().contains("a red jacket"));
}
