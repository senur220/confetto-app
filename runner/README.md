# confetto-runner
Build: `docker build -t confetto-runner runner/`. Run: `docker run --rm -v confetto-work:/data/work -v "$PWD/materiale:/data/materiale:ro" -e CONFETTO_API -e CONFETTO_RUNNER_KEY -e HIGGSFIELD_API_KEY -e CONFETTO_CAP_USD confetto-runner` (keys come from your shell, none are in the image).
Without Docker: `cargo build --release`, then `confetto-runner run` with the same variables (needs ffmpeg and ffprobe; `probe` checks the key with free estimates, `run --dry` uses a fake provider).
The work volume keeps the spend ledger and request ids, so keep it between runs; each template folder needs `prompt.txt`, `recipe.json` and, for an edit, `source.mp4`.
A job the provider did not finish in time (`PROVIDER_TIMEOUT`) keeps its request id in `work/timeouts/<jobId>`, so the paid result can still be fetched.
