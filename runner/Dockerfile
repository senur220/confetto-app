# Confetto runner: build with `docker build -t confetto-runner runner/` (context = this folder).
FROM rust:1-bookworm AS build
RUN apt-get update && apt-get install -y --no-install-recommends cmake && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY src ./src
RUN cargo build --release --locked

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=build /src/target/release/confetto-runner /usr/local/bin/confetto-runner
COPY assets/ai-mark.png /opt/confetto/ai-mark.png
# No key is baked in. Every setting comes from the environment at `docker run`:
#   CONFETTO_API, CONFETTO_RUNNER_KEY, HIGGSFIELD_API_KEY (id:secret), CONFETTO_CAP_USD (default 15),
#   CONFETTO_RESOLUTION (optional, replaces the recipe's resolution), CONFETTO_POLL_TIMEOUT_SECS (default 6300).
# /data/work holds the spend ledger and the saved request ids: mount a volume, or the cap starts again at every start.
# /data/materiale holds templates/{id}/ (prompt.txt, recipe.json, source.mp4, ...): mount it, the films are not in git.
ENV CONFETTO_MARK=/opt/confetto/ai-mark.png \
    CONFETTO_WORK=/data/work \
    CONFETTO_MATERIALE=/data/materiale
VOLUME ["/data/work"]
ENTRYPOINT ["confetto-runner"]
CMD ["run"]
