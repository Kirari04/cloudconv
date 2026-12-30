CloudConv
=========

CloudConv is a self-hosted media converter built with Go, SQLite, FFmpeg, and a Vite/TypeScript frontend. It supports public anonymous conversion by default, optional account-gated uploads, resumable chunked uploads, persistent jobs, and an admin panel for settings, users, logs, and stats.

Features
--------

- Smart single-page converter for video, audio, and image files.
- Batch defaults by media type, individual overrides, and multiple outputs from one upload.
- Resumable chunked uploads, defaulting to a configurable 10 GiB max file size.
- SQLite persistence for settings, users, sessions, uploads, jobs, and events.
- Optional login/account management with first-run admin setup.
- Admin panel at `/admin` for queue stats, logs, users, and runtime settings.
- FFmpeg-backed conversion progress and persistent downloads by job ID.
- Legacy multipart upload endpoints kept for compatibility.

Supported Outputs
-----------------

- Video: MP4, WebM, MOV, AVI, MKV
- Animation: GIF, WebP
- Audio: MP3, WAV, OGG, FLAC
- Image: JPG, PNG, WebP, BMP, TIFF

Planning a conversion
---------------------

Add files and choose a format in **Output**. The settings apply to all ready files of that media type. Choose **Customize** on a row to give it independent settings. **Batch settings** returns to the shared controls. **Reset to batch settings** removes that row's override.

Use **Add output** to make another version of the same file. For example, export a muted MP4, a square PNG cover, and a WAV soundtrack together. CloudConv uploads the original once and queues separate conversions. Each row keeps its own trim or frame selection.

**Fine-tune** shows controls that apply to the selected output.

- Images, animations, and video support rotation, horizontal mirroring, and center cropping before resizing. **Preview** shows the framing locally for browser-readable images and video frames. Encoding quality is applied on the server.
- Video supports the original resolution or a height limit, codecs, frame rate, bitrates, and muting.
- Audio supports original channels, mono, or stereo, plus gain from −24 to +24 dB. Audio-only exports also offer sample rate selection. WAV and FLAC omit bitrate controls.

Choosing a frame or clip
------------------------

For a video or GIF, select **WebP** and choose **Animated** or **Still frame**. Animated output is silent and loops by default in the web app. Image uploads produce a single-frame WebP.

- **Choose frame** appears next to each file for still WebP, JPG, JPEG, and PNG. Scrub or pause the preview, jump to the first, middle, or last frame, or type a timestamp. The default is the first frame.
- **Trim** sets the start and end of an animation, video, or audio clip. Leave the end blank to keep the rest of the file. The frame position and clip range are separate for each file.
- **Fine-tune** adjusts animation width, frame rate, playback speed, and looping. WebP also supports a quality setting or lossless encoding.

Previews use the local file. If the browser cannot play it, enter seconds or a time such as `01:23.450`. Use the pencil next to a completed file to make another conversion while keeping the previous download.

The upload completion API accepts `startMs` and `endMs` in the job options, measured from the beginning of the source. For a still WebP from video, set `stillFrame` to `true` and supply only `startMs`. For animations, set `loop` to `true` for continuous playback and use `speedPercent` from 25 to 400 (100 is normal speed). Set `lossless` to `true` for lossless WebP encoding.

Development
-----------

Prerequisites:

- Go 1.25+
- Node 24+
- FFmpeg and FFprobe in `PATH`. Animated WebP output uses the `libwebp_anim` encoder.
- For SVG input, install `rsvg-convert` (librsvg) and `prlimit` (util-linux). The Docker image includes both. SVGs are rendered from standard input without a base directory for external files.

Install frontend dependencies and build assets:

```bash
npm install
npm run build
```

Run the server:

```bash
go run main.go
```

Open `http://localhost:3000`.

On first run, create the first admin at `/setup`. Set `CLOUDCONV_SETUP_TOKEN` yourself in production; if it is missing, the server prints a one-time generated setup token to logs.

Configuration
-------------

Environment variables:

- `CLOUDCONV_ADDR=:3000`
- `CLOUDCONV_DB_PATH=/app/data/cloudconv.db`
- `CLOUDCONV_UPLOAD_DIR=/app/uploads`
- `CLOUDCONV_CONVERTED_DIR=/app/converted`
- `CLOUDCONV_SETUP_TOKEN`
- `CLOUDCONV_COOKIE_SECURE`
- `CLOUDCONV_TRUST_PROXY`

Runtime settings such as public uploads, upload size, queue depth, rate limits, worker count, conversion timeout, and retention are editable in the admin panel.

Docker
------

```bash
docker compose up --build
```

Persistent data is stored in:

- `./data`
- `./uploads`
- `./converted`

Tests
-----

```bash
npm test
npm run build
go test ./...
```

The Go tests include real FFmpeg conversions through both upload APIs. The job tests also cover every advertised output from its supported media types, all container and codec combinations available on the installed FFmpeg build, and the SVT-AV1, rav1e, and libaom encoder paths when installed. FFprobe verifies the output containers, codecs, and decodable streams.

Run the expanded matrix to use each generated file format as a source for every compatible output format:

```bash
CLOUDCONV_FULL_FORMAT_MATRIX=1 go test ./internal/jobs -count=1
```
