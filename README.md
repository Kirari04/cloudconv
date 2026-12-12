CloudConv
=========

CloudConv is a self-hosted media converter built with Go, SQLite, FFmpeg, and a Vite/TypeScript frontend. It supports public anonymous conversion by default, optional account-gated uploads, resumable chunked uploads, persistent jobs, and an admin panel for settings, users, logs, and stats.

Features
--------

- Smart single-page converter for video, audio, and image files.
- Batch uploads with shared settings per media type.
- Resumable chunked uploads, defaulting to a configurable 10 GiB max file size.
- SQLite persistence for settings, users, sessions, uploads, jobs, and events.
- Optional login/account management with first-run admin setup.
- Admin panel at `/admin` for queue stats, logs, users, and runtime settings.
- FFmpeg-backed conversion progress and persistent downloads by job ID.
- Legacy multipart upload endpoints kept for compatibility.

Supported Outputs
-----------------

- Video: MP4, WebM, MOV, AVI, MKV, GIF
- Audio: MP3, WAV, OGG, FLAC
- Image: JPG, PNG, WebP, BMP, TIFF

Development
-----------

Prerequisites:

- Go 1.25+
- Node 24+
- FFmpeg and FFprobe in `PATH`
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
