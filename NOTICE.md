# Third-party notices

This product includes the following third-party material. Full licence texts are in the paths shown.

## Google MediaPipe

Files in `web/public/mediapipe/`: `face_landmarker.task`, `pose_landmarker_lite.task`, `vision_wasm_internal.js`, `vision_wasm_internal.wasm`, and the npm package `@mediapipe/tasks-vision` 1.4.0.
Copyright Google LLC. Licensed under the Apache License, Version 2.0 (http://www.apache.org/licenses/LICENSE-2.0). Source: https://github.com/google-ai-edge/mediapipe

## jsQR

npm package `jsqr` 1.4.0, used in `web/`. Licensed under the Apache License, Version 2.0. Source: https://github.com/cozmo/jsQR

## QR Code Generator for JavaScript

`admin/vendor/qrcode.js`. Copyright (c) 2009 Kazuhiko Arase, http://www.d-project.com/. Licensed under the MIT license (licence header kept at the top of the file). "QR Code" is a registered trademark of DENSO WAVE INCORPORATED.

## Fonts (SIL Open Font License 1.1)

- Bricolage Grotesque: `web/public/fonts/OFL-BricolageGrotesque.txt`, `admin/fonts/OFL-BricolageGrotesque.txt`
- Onest: `web/public/fonts/OFL-Onest.txt`, `admin/fonts/OFL-Onest.txt`

Source font files are in `web/assets-src/fonts/`.

## ffmpeg (external tool)

The runner calls `ffmpeg` and `ffprobe` as separate programs, found on the PATH or set with `CONFETTO_FFMPEG` and `CONFETTO_FFPROBE`. They are not included in this repository. See https://ffmpeg.org/legal.html.

## npm and Rust dependencies

All other dependencies are listed with versions and licences in `docs/DECLARATIE.md`, and pinned in `web/package-lock.json`, `api/package-lock.json` and `runner/Cargo.lock`.
