package jobs

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/kirari04/cloudconv/internal/config"
	"github.com/kirari04/cloudconv/internal/media"
	"github.com/kirari04/cloudconv/internal/store"
)

type probedOutput struct {
	Streams []struct {
		Type     string `json:"codec_type"`
		Codec    string `json:"codec_name"`
		Tag      string `json:"codec_tag_string"`
		Frames   string `json:"nb_read_frames"`
		Width    int    `json:"width"`
		Height   int    `json:"height"`
		Channels int    `json:"channels"`
		Layout   string `json:"channel_layout"`
		Pixels   string `json:"pix_fmt"`
	} `json:"streams"`
	Format struct {
		Name string `json:"format_name"`
		Tags struct {
			Brand string `json:"major_brand"`
		} `json:"tags"`
	} `json:"format"`
}

type expectedOutput struct {
	container string
	video     string
	audio     string
	brand     string
	docType   string
	width     int
	height    int
	channels  int
	layout    string
	pixels    string
}

var formatExpectations = map[string]expectedOutput{
	"mp4":  {container: "mp4", video: "h264", audio: "aac", brand: "isom"},
	"webm": {container: "webm", video: "vp9", audio: "opus", docType: "webm"},
	"mov":  {container: "mov", video: "h264", audio: "aac", brand: "qt"},
	"avi":  {container: "avi", video: "mpeg4", audio: "mp3"},
	"mkv":  {container: "matroska", video: "h264", audio: "aac", docType: "matroska"},
	"gif":  {container: "gif", video: "gif"},
	"mp3":  {container: "mp3", audio: "mp3"},
	"wav":  {container: "wav", audio: "pcm_s16le"},
	"ogg":  {container: "ogg", audio: "vorbis"},
	"flac": {container: "flac", audio: "flac"},
	"jpg":  {container: "jpeg_pipe", video: "mjpeg"},
	"jpeg": {container: "jpeg_pipe", video: "mjpeg"},
	"png":  {container: "png_pipe", video: "png"},
	"webp": {container: "webp_pipe", video: "webp"},
	"bmp":  {container: "bmp_pipe", video: "bmp"},
	"tiff": {container: "tiff_pipe", video: "tiff"},
}

func TestAdvertisedFormatConversions(t *testing.T) {
	s, dir := newMediaTestService(t)
	sources := map[string]*store.Upload{
		"video": createVideoFixture(t, s, dir),
		"audio": createMediaFixture(t, s, dir, "wave.wav", "audio",
			"-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=0.5", "-c:a", "pcm_s16le"),
		"image": createMediaFixture(t, s, dir, "picture.png", "image",
			"-f", "lavfi", "-i", "testsrc=size=128x96", "-frames:v", "1", "-threads", "1", "-c:v", "png"),
	}

	catalog := media.DefaultCatalog()
	created := make(map[string]string, len(catalog.Formats))
	for _, format := range catalog.Formats {
		for _, kind := range format.Inputs {
			t.Run(kind+"_to_"+format.ID, func(t *testing.T) {
				want, ok := formatExpectations[format.ID]
				if !ok {
					t.Fatalf("no output expectation for advertised format %q", format.ID)
				}
				source := sources[kind]
				if source == nil {
					t.Fatalf("no fixture for advertised source type %q", kind)
				}
				output := convertFixture(t, s, source, format.ID, media.Options{})
				audioStreams := 1
				if format.MediaType == "video" && kind == "video" {
					audioStreams = 2
				}
				assertFormatConversion(t, output, kind, want, audioStreams)
				if kind == format.MediaType && !t.Failed() {
					created[format.ID] = output
				}
			})
		}
	}
	if os.Getenv("CLOUDCONV_FULL_FORMAT_MATRIX") == "1" {
		t.Run("source_formats", func(t *testing.T) {
			for _, input := range catalog.Formats {
				t.Run(input.ID, func(t *testing.T) {
					path := created[input.ID]
					if path == "" {
						t.Skip("could not create the input format in the first pass")
					}
					source := registerMediaFixture(t, s, path, input.MediaType)
					for _, output := range catalog.Formats {
						if !slices.Contains(output.Inputs, input.MediaType) || (input.ID == "gif" && output.MediaType == "audio") {
							continue
						}
						t.Run("to_"+output.ID, func(t *testing.T) {
							audioStreams := 1
							if input.ID == "gif" {
								audioStreams = 0
							} else if input.MediaType == "video" && output.MediaType == "video" {
								audioStreams = 2
							}
							path := convertFixture(t, s, source, output.ID, media.Options{})
							assertFormatConversion(t, path, input.MediaType, formatExpectations[output.ID], audioStreams)
						})
					}
				})
			}
		})
	}
}

func assertFormatConversion(t *testing.T, path, sourceType string, want expectedOutput, audioStreams int) {
	t.Helper()
	if sourceType == "video" && want.video == "webp" {
		assertAnimatedWebP(t, path, 1)
		return
	}
	assertConvertedOutput(t, path, want, audioStreams)
}

func TestMP4ToAnimatedWebP(t *testing.T) {
	s, dir := newMediaTestService(t)
	source := createMediaFixture(t, s, dir, "clip.mp4", "video",
		"-f", "lavfi", "-i", "testsrc2=size=128x96:rate=24:duration=1", "-c:v", "libx264")
	path := convertFixture(t, s, source, "webp", media.Options{Loop: true, Framerate: 5, MaxWidth: 80, Quality: 75})
	width, frames := assertAnimatedWebP(t, path, 0)
	if width != 80 || frames != 5 {
		t.Fatalf("got width %d with %d frames, want width 80 with 5 frames", width, frames)
	}
}

func TestVideoFrameSelection(t *testing.T) {
	s, dir := newMediaTestService(t)
	// Red, green, blue and white each last 500 ms. A seek between frames must
	// return the displayed color even when there is no later frame.
	source := createMediaFixture(t, s, dir, "colors.mp4", "video",
		"-f", "lavfi", "-i", "color=red:s=64x64:r=4:d=0.5[r];color=lime:s=64x64:r=4:d=0.5[g];color=blue:s=64x64:r=4:d=0.5[b];color=white:s=64x64:r=4:d=0.5[w];[r][g][b][w]concat=n=4:v=1:a=0",
		"-f", "lavfi", "-i", "sine=duration=2.1", "-c:v", "libx264", "-sc_threshold", "0")
	for _, tc := range []struct {
		format string
		ms     int64
		want   [3]byte
	}{
		{"webp", 0, [3]byte{255, 0, 0}},
		{"png", 499, [3]byte{255, 0, 0}},
		{"webp", 500, [3]byte{0, 255, 0}},
		{"jpg", 1150, [3]byte{0, 0, 255}},
		{"webp", 1999, [3]byte{255, 255, 255}},
		{"png", 2099, [3]byte{255, 255, 255}},
	} {
		t.Run(fmt.Sprintf("%s_%d", tc.format, tc.ms), func(t *testing.T) {
			webp := tc.format == "webp"
			path := convertFixture(t, s, source, tc.format, media.Options{StillFrame: webp, StartMS: tc.ms, Lossless: webp})
			assertConvertedOutput(t, path, formatExpectations[tc.format], 0)
			got, err := exec.CommandContext(t.Context(), "ffmpeg", "-v", "error", "-i", path, "-vf", "scale=1:1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-").Output()
			if err != nil || len(got) != 3 {
				t.Fatalf("read pixel: %v, %v", got, err)
			}
			for i, v := range tc.want {
				if diff := int(v) - int(got[i]); diff < -10 || diff > 10 {
					t.Fatalf("got %v at %dms, want %v", got, tc.ms, tc.want)
				}
			}
		})
	}
	job := runConversionFixture(t, s, source, "png", media.Options{StartMS: 2200})
	if job.Status != "error" || s.JobResponse(t.Context(), job, "")["error"] != invalidTimeSelection {
		t.Fatalf("expected a time selection error, got %+v", job)
	}
}

func TestTrimAndSpeed(t *testing.T) {
	s, dir := newMediaTestService(t)
	source := createMediaFixture(t, s, dir, "clip.mp4", "video",
		"-f", "lavfi", "-i", "testsrc2=size=128x96:rate=30:duration=3",
		"-f", "lavfi", "-i", "sine=duration=3", "-c:v", "libx264", "-c:a", "aac")
	opts := media.Options{StartMS: 500, EndMS: 1500}
	for _, format := range []string{"mp4", "wav", "gif"} {
		path := convertFixture(t, s, source, format, opts)
		file, err := os.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		duration := getFileDuration(t.Context(), file)
		file.Close()
		if duration < 0.95 || duration > 1.05 {
			t.Errorf("%s clip duration = %fs, want 1s", format, duration)
		}
	}
	opts.SpeedPercent, opts.Framerate, opts.Lossless = 200, 10, true
	path := convertFixture(t, s, source, "webp", opts)
	_, frames := assertAnimatedWebP(t, path, 1)
	if frames != 5 {
		t.Fatalf("got %d frames, want 5 at double speed", frames)
	}
}

// FFprobe versions without animated WebP decoding report zero frames. Inspect
// the RIFF chunks so a single-frame WebP cannot pass as an animation.
func assertAnimatedWebP(t *testing.T, path string, wantLoop uint16) (width, frames int) {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(data) < 12 || string(data[:4]) != "RIFF" || string(data[8:12]) != "WEBP" {
		t.Fatal("invalid WebP header")
	}
	hasAnimation := false
	for data = data[12:]; len(data) >= 8; {
		size := int(binary.LittleEndian.Uint32(data[4:8]))
		next := 8 + size + size%2
		if next > len(data) {
			t.Fatal("truncated WebP chunk")
		}
		chunk := data[8 : 8+size]
		switch string(data[:4]) {
		case "VP8X":
			if size != 10 || chunk[0]&2 == 0 {
				t.Fatal("missing WebP animation flag")
			}
			width = 1 + int(binary.LittleEndian.Uint32(chunk[4:8])&0xffffff)
		case "ANIM":
			if size != 6 || binary.LittleEndian.Uint16(chunk[4:]) != wantLoop {
				t.Fatalf("expected WebP loop count %d", wantLoop)
			}
			hasAnimation = true
		case "ANMF":
			if size <= 16 || binary.LittleEndian.Uint32(chunk[12:16])&0xffffff == 0 {
				t.Fatal("empty WebP frame or zero duration")
			}
			frames++
		}
		data = data[next:]
	}
	if !hasAnimation || width == 0 || frames < 2 {
		t.Fatalf("expected animated WebP, got width %d and %d frames", width, frames)
	}
	return width, frames
}

func TestGIFConvertsToVP9(t *testing.T) {
	s, dir := newMediaTestService(t)
	source := createMediaFixture(t, s, dir, "animation.gif", "video",
		"-f", "lavfi", "-i", "testsrc2=size=128x96:rate=12:duration=0.5",
		"-vf", "split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse", "-c:v", "gif")
	path := convertFixture(t, s, source, "webm", media.Options{})
	assertConvertedOutput(t, path, formatExpectations["webm"], 0)
}

func TestAdvertisedContainerCodecs(t *testing.T) {
	s, dir := newMediaTestService(t)
	source := createVideoFixture(t, s, dir)
	for _, format := range media.RuntimeCatalog(t.Context()).Formats {
		for _, video := range format.VideoCodecs {
			for _, audio := range format.AudioCodecs {
				t.Run(format.ID+"/"+video.ID+"_"+audio.ID, func(t *testing.T) {
					if !video.Available || !audio.Available {
						t.Skipf("FFmpeg encoder unavailable (video %s: %t, audio %s: %t)", video.ID, video.Available, audio.ID, audio.Available)
					}
					opts := media.Options{VideoCodec: video.ID, AudioCodec: audio.ID}
					if audio.SupportsBitrate {
						opts.AudioBitrate = 96
					}
					path := convertFixture(t, s, source, format.ID, opts)
					want := formatExpectations[format.ID]
					want.video = ffprobeVideoCodec(video.ID)
					want.audio = audio.ID
					assertConvertedOutput(t, path, want, 2)
				})
			}
		}
	}
}

func TestAV1EncoderVariants(t *testing.T) {
	s, dir := newMediaTestService(t)
	source := createVideoFixture(t, s, dir)
	encoders, err := media.AvailableEncoders(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	for _, encoder := range []string{"libsvtav1", "librav1e", "libaom-av1"} {
		t.Run(encoder, func(t *testing.T) {
			if !encoders[encoder] {
				t.Skipf("%s is unavailable in this FFmpeg build", encoder)
			}
			choices := make(map[string]bool, len(encoders))
			for name, available := range encoders {
				choices[name] = available
			}
			for _, alternative := range []string{"libsvtav1", "librav1e", "libaom-av1"} {
				choices[alternative] = alternative == encoder
			}
			t.Cleanup(media.SetAvailableEncodersForTest(choices))
			for _, bitrate := range []int{0, 250} {
				t.Run(fmt.Sprintf("bitrate_%d", bitrate), func(t *testing.T) {
					path := convertFixture(t, s, source, "webm", media.Options{VideoCodec: "av1", VideoBitrate: bitrate})
					want := formatExpectations["webm"]
					want.video = "av1"
					assertConvertedOutput(t, path, want, 2)

					// Feed the encoded AV1 file back into the worker to exercise decoding too.
					av1 := registerMediaFixture(t, s, path, "video")
					still := convertFixture(t, s, av1, "png", media.Options{})
					assertConvertedOutput(t, still, formatExpectations["png"], 0)
				})
			}
		})
	}
}

func TestSmallAV1InputUsesCompatibleEncoder(t *testing.T) {
	s, dir := newMediaTestService(t)
	encoders, err := media.AvailableEncoders(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if !encoders["libsvtav1"] || !encoders["libopus"] {
		t.Skip("SVT-AV1 and Opus are required")
	}
	source := createMediaFixture(t, s, dir, "tiny.mkv", "video",
		"-f", "lavfi", "-i", "testsrc2=size=48x48:rate=12:duration=0.5",
		"-c:v", "ffv1")
	if !encoders["librav1e"] && !encoders["libaom-av1"] {
		_, _, err := s.Create(t.Context(), source, "webm", "small", media.Options{VideoCodec: "av1"})
		if err == nil || !strings.Contains(err.Error(), "below 64 pixels") {
			t.Fatalf("want a dimension error without another AV1 encoder, got %v", err)
		}
		return
	}
	path := convertFixture(t, s, source, "webm", media.Options{VideoCodec: "av1"})
	want := formatExpectations["webm"]
	want.video, want.width, want.height = "av1", 48, 48
	assertConvertedOutput(t, path, want, 0)
}

func TestOpusPreservesSurroundChannelsFromHEVCInput(t *testing.T) {
	s, dir := newMediaTestService(t)
	encoders, err := media.AvailableEncoders(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	for _, encoder := range []string{"libx265", "ac3", "libvpx-vp9", "libopus"} {
		if !encoders[encoder] {
			t.Skipf("%s is unavailable in this FFmpeg build", encoder)
		}
	}
	source := createMediaFixture(t, s, dir, "surround.mkv", "video",
		"-f", "lavfi", "-i", "testsrc2=size=128x96:rate=12:duration=0.5",
		"-f", "lavfi", "-i", "anullsrc=r=48000:cl=5.1(side)", "-t", "0.5",
		"-c:v", "libx265", "-pix_fmt", "yuv420p10le", "-preset", "ultrafast",
		"-x265-params", "pools=none:frame-threads=1:log-level=error", "-c:a", "ac3")
	assertConvertedOutput(t, *source.SourcePath, expectedOutput{
		container: "matroska", video: "hevc", audio: "ac3", channels: 6, layout: "5.1(side)", pixels: "yuv420p10le",
	}, 1)
	path := convertFixture(t, s, source, "webm", media.Options{VideoCodec: "vp9", AudioCodec: "opus", AudioBitrate: 128})
	want := formatExpectations["webm"]
	want.channels, want.layout, want.pixels = 6, "5.1", "yuv420p10le"
	assertConvertedOutput(t, path, want, 1)
}

func TestVorbisBitrateCanBeRetriedWithAuto(t *testing.T) {
	s, dir := newMediaTestService(t)
	encoders, err := media.AvailableEncoders(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if !encoders["libvorbis"] {
		t.Skip("libvorbis is unavailable in this FFmpeg build")
	}
	source := createMediaFixture(t, s, dir, "mono.wav", "audio",
		"-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=0.5", "-c:a", "pcm_s16le")
	job := runConversionFixture(t, s, source, "ogg", media.Options{AudioBitrate: 320})
	if job.Status == "finished" && job.OutputPath != nil {
		// If another libvorbis version supports this bitrate, the result must still decode.
		assertConvertedOutput(t, *job.OutputPath, formatExpectations["ogg"], 1)
		return
	}
	if job.Status != "error" || job.OutputPath != nil || job.ErrorMessage == nil {
		t.Fatalf("want a terminal error with no published output, got %s", job.Status)
	}
	if msg := s.JobResponse(t.Context(), job, "")["error"]; msg != "Vorbis could not use this bitrate for your audio. Try Auto or a different bitrate." {
		t.Fatalf("expected a safe, actionable error, got %q; diagnostic: %s", msg, *job.ErrorMessage)
	}
	path := convertFixture(t, s, source, "ogg", media.Options{})
	assertConvertedOutput(t, path, formatExpectations["ogg"], 1)
}

func newMediaTestService(t *testing.T) (*Service, string) {
	t.Helper()
	if testing.Short() {
		t.Skip("real FFmpeg integration tests")
	}
	for _, binary := range []string{"ffmpeg", "ffprobe"} {
		if _, err := exec.LookPath(binary); err != nil {
			t.Skipf("%s is required", binary)
		}
	}
	dir := t.TempDir()
	st, err := store.Open(t.Context(), filepath.Join(dir, "test.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.UpdateSettings(t.Context(), map[string]string{
		"max_jobs_per_ip_per_day":    "1000",
		"conversion_timeout_minutes": "1",
	}); err != nil {
		t.Fatal(err)
	}
	return New(config.Config{ConvertedDir: filepath.Join(dir, "converted")}, st), dir
}

func createVideoFixture(t *testing.T, s *Service, dir string) *store.Upload {
	t.Helper()
	return createMediaFixture(t, s, dir, "clip.mkv", "video",
		"-f", "lavfi", "-i", "testsrc2=size=128x96:rate=12:duration=0.5",
		"-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=0.5",
		"-f", "lavfi", "-i", "sine=frequency=660:sample_rate=48000:duration=0.5",
		"-map", "0:v:0", "-map", "1:a:0", "-map", "2:a:0", "-c:v", "ffv1", "-c:a", "pcm_s16le")
}

func createMediaFixture(t *testing.T, s *Service, dir, filename, kind string, args ...string) *store.Upload {
	t.Helper()
	path := filepath.Join(dir, filename)
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "ffmpeg", append(append([]string{"-v", "error", "-nostdin"}, args...), path)...)
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("generate %s fixture: %v\n%s", filename, err, output)
	}
	return registerMediaFixture(t, s, path, kind)
}

func registerMediaFixture(t *testing.T, s *Service, path, kind string) *store.Upload {
	t.Helper()
	info, err := media.Probe(t.Context(), path)
	if err != nil || info.MediaType != kind {
		t.Fatalf("probe input %s: got %+v, want %s: %v", filepath.Base(path), info, kind, err)
	}
	now := time.Now().UTC()
	upload := &store.Upload{
		ID: filepath.Base(path), OriginalFilename: filepath.Base(path), SourcePath: &path,
		MediaType: &kind, Status: "complete", IPAddress: "127.0.0.1",
		CreatedAt: now, UpdatedAt: now, ExpiresAt: now.Add(time.Hour),
	}
	if err := s.store.CreateUpload(t.Context(), *upload); err != nil {
		t.Fatal(err)
	}
	return upload
}

func convertFixture(t *testing.T, s *Service, source *store.Upload, format string, opts media.Options) string {
	t.Helper()
	converted := runConversionFixture(t, s, source, format, opts)
	if converted.Status != "finished" || converted.OutputPath == nil {
		message := ""
		if converted.ErrorMessage != nil {
			message = *converted.ErrorMessage
		}
		t.Fatalf("conversion %s to %s ended as %s: %s", source.OriginalFilename, format, converted.Status, message)
	}
	return *converted.OutputPath
}

func runConversionFixture(t *testing.T, s *Service, source *store.Upload, format string, opts media.Options) *store.Job {
	t.Helper()
	ctx := t.Context()
	job, _, err := s.Create(ctx, source, format, "small", opts)
	if err != nil {
		t.Fatalf("queue conversion: %v", err)
	}
	claimed, err := s.store.ClaimNextJob(ctx, 1)
	if err != nil || claimed.ID != job.ID {
		t.Fatalf("claim conversion %s: got %+v, %v", job.ID, claimed, err)
	}
	s.convert(ctx, claimed)
	converted, err := s.store.JobByID(ctx, job.ID)
	if err != nil {
		t.Fatal(err)
	}
	return converted
}

func ffprobeVideoCodec(id string) string {
	if id == "h265" {
		return "hevc"
	}
	return id
}

func assertConvertedOutput(t *testing.T, path string, want expectedOutput, audioStreams int) {
	t.Helper()
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()

	if want.docType != "" {
		// FFprobe shares one demuxer name for Matroska and WebM, so verify the EBML DocType separately.
		header, err := io.ReadAll(io.LimitReader(file, 128))
		if err != nil {
			t.Fatal(err)
		}
		docType := append([]byte{0x42, 0x82, 0x80 | byte(len(want.docType))}, want.docType...)
		if !bytes.Contains(header, docType) {
			t.Fatalf("output does not declare EBML DocType %q", want.docType)
		}
		if _, err := file.Seek(0, io.SeekStart); err != nil {
			t.Fatal(err)
		}
	}
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "ffprobe", "-v", "error", "-count_frames", "-of", "json",
		"-show_entries", "stream=codec_type,codec_name,codec_tag_string,nb_read_frames,width,height,channels,channel_layout,pix_fmt:format=format_name:format_tags=major_brand", media.InputDescriptor)
	cmd.Stdin = file
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil || stderr.Len() > 0 {
		t.Fatalf("decode output with FFprobe: %v\n%s", err, stderr.String())
	}
	var result probedOutput
	if err := json.Unmarshal(out, &result); err != nil {
		t.Fatalf("decode FFprobe report: %v", err)
	}
	if !slices.Contains(strings.Split(result.Format.Name, ","), want.container) {
		t.Errorf("container = %q, want %q", result.Format.Name, want.container)
	}
	if got := strings.TrimSpace(result.Format.Tags.Brand); want.brand != "" && got != want.brand {
		t.Errorf("container brand = %q, want %q", got, want.brand)
	}
	videoCount, audioCount := 0, 0
	for _, stream := range result.Streams {
		frames, err := strconv.Atoi(stream.Frames)
		if err != nil || frames < 1 {
			t.Errorf("%s stream %q has no decodable frames (%q)", stream.Type, stream.Codec, stream.Frames)
		}
		switch stream.Type {
		case "video":
			videoCount++
			if stream.Codec != want.video {
				t.Errorf("video codec = %q, want %q", stream.Codec, want.video)
			}
			if want.width > 0 && (stream.Width != want.width || stream.Height != want.height) {
				t.Errorf("video size = %dx%d, want %dx%d", stream.Width, stream.Height, want.width, want.height)
			}
			if want.pixels != "" && stream.Pixels != want.pixels {
				t.Errorf("pixel format = %q, want %q", stream.Pixels, want.pixels)
			}
			if want.video == "hevc" && want.brand != "" && stream.Tag != "hvc1" {
				t.Errorf("HEVC codec tag = %q, want hvc1 for %s playback", stream.Tag, want.container)
			}
			if strings.HasSuffix(want.container, "_pipe") && frames != 1 {
				t.Errorf("still image contains %d frames, want 1", frames)
			}
		case "audio":
			audioCount++
			if stream.Codec != want.audio {
				t.Errorf("audio codec = %q, want %q", stream.Codec, want.audio)
			}
			if want.channels > 0 && stream.Channels != want.channels {
				t.Errorf("audio channels = %d, want %d", stream.Channels, want.channels)
			}
			if want.layout != "" && stream.Layout != want.layout {
				t.Errorf("audio layout = %q, want %q", stream.Layout, want.layout)
			}
		default:
			t.Errorf("unexpected stream type %q", stream.Type)
		}
	}
	wantVideoCount := 0
	if want.video != "" {
		wantVideoCount = 1
	}
	if want.audio == "" {
		audioStreams = 0
	}
	if videoCount != wantVideoCount || audioCount != audioStreams {
		t.Errorf("decoded %d video and %d audio streams, want %d video and %d audio", videoCount, audioCount, wantVideoCount, audioStreams)
	}
}

func TestSharedMediaEdits(t *testing.T) {
	s, dir := newMediaTestService(t)
	video := createVideoFixture(t, s, dir)
	photo := createMediaFixture(t, s, dir, "photo.png", "image",
		"-f", "lavfi", "-i", "testsrc=size=128x96", "-frames:v", "1", "-threads", "1", "-c:v", "png")
	edits := media.Options{Rotation: 90, Mirror: true, Crop: "4:5"}
	for _, format := range []string{"png", "gif", "mp4"} {
		t.Run(format, func(t *testing.T) {
			source, opts := video, edits
			if format == "png" {
				source = photo
			} else if format == "mp4" {
				opts.Mute, opts.OriginalSize = true, true
			}
			output := convertFixture(t, s, source, format, opts)
			want := formatExpectations[format]
			want.width, want.height, want.audio = 96, 120, ""
			assertConvertedOutput(t, output, want, 0)
		})
	}
	webp := convertFixture(t, s, video, "webp", edits)
	if width, _ := assertAnimatedWebP(t, webp, 1); width != 96 {
		t.Fatalf("WebP crop width = %d", width)
	}
	audioEdits := media.Options{Channels: 2, GainDB: -6}
	path := convertFixture(t, s, video, "webm", audioEdits)
	want := formatExpectations["webm"]
	want.channels = 2
	assertConvertedOutput(t, path, want, 2)
	audioEdits.SampleRate = 22050
	wav := convertFixture(t, s, video, "wav", audioEdits)
	want = formatExpectations["wav"]
	want.channels = 2
	assertConvertedOutput(t, wav, want, 1)
	raw, err := os.ReadFile(wav)
	if err != nil || len(raw) < 28 || binary.LittleEndian.Uint32(raw[24:28]) != 22050 {
		t.Fatalf("unexpected WAV sample rate or invalid header: %v", err)
	}
}
