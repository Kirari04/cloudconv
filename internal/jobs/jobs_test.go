package jobs

import (
	"context"
	"errors"
	"image"
	_ "image/jpeg"
	_ "image/png"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/kirari04/cloudconv/internal/config"
	"github.com/kirari04/cloudconv/internal/media"
	"github.com/kirari04/cloudconv/internal/store"
)

func TestVideoCodecCommandArgs(t *testing.T) {
	restore := media.SetAvailableEncodersForTest(map[string]bool{
		"libx264":    true,
		"libx265":    true,
		"libvpx-vp9": true,
		"libvpx":     true,
		"mpeg4":      true,
		"aac":        true,
		"libmp3lame": true,
		"libopus":    true,
		"libsvtav1":  true,
		"librav1e":   true,
		"libaom-av1": true,
		"pcm_s16le":  true,
		"flac":       true,
		"libvorbis":  true,
	})
	defer restore()

	tests := []struct {
		name        string
		format      string
		opts        media.Options
		want        []string
		doesNotWant []string
	}{
		{name: "mp4 auto", format: "mp4", want: []string{"-c:v", "libx264", "-c:a", "aac", "-movflags", "+faststart"}},
		{name: "mp4 h265", format: "mp4", opts: media.Options{VideoCodec: "h265"}, want: []string{"-c:v", "libx265", "-tag:v", "hvc1"}},
		{name: "webm vp8", format: "webm", opts: media.Options{VideoCodec: "vp8"}, want: []string{"-c:v", "libvpx"}},
		{name: "webm vp9", format: "webm", opts: media.Options{VideoCodec: "vp9"}, want: []string{"-c:v", "libvpx-vp9"}},
		{name: "avi auto", format: "avi", want: []string{"-c:v", "mpeg4", "-c:a", "libmp3lame"}},
		{name: "mkv opus", format: "mkv", opts: media.Options{AudioCodec: "opus"}, want: []string{"-c:a", "libopus"}},
		{name: "gif skips codec args", format: "gif", want: []string{"-loop"}, doesNotWant: []string{"-c:v", "-c:a"}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			job := &store.Job{ID: "job-id", TargetFormat: tt.format, Preset: "balanced"}
			cmd := buildFFmpegCommand(context.Background(), job, tt.opts, "video", "in.mp4", "out."+tt.format)
			for _, value := range tt.want {
				if !containsArg(cmd.Args, value) {
					t.Fatalf("expected args to contain %q: %#v", value, cmd.Args)
				}
			}
			for _, value := range tt.doesNotWant {
				if containsArg(cmd.Args, value) {
					t.Fatalf("expected args not to contain %q: %#v", value, cmd.Args)
				}
			}
		})
	}
}

func TestAV1CommandArgs(t *testing.T) {
	tests := []struct {
		name        string
		format      string
		preset      string
		opts        media.Options
		encoders    map[string]bool
		want        []string
		doesNotWant []string
	}{
		{
			name:   "mp4 svt balanced",
			format: "mp4",
			preset: "balanced",
			opts: media.Options{
				VideoCodec:            "av1",
				AudioCodec:            "aac",
				EffectiveVideoEncoder: "libsvtav1",
				EffectiveAudioEncoder: "aac",
			},
			want: []string{"-c:v", "libsvtav1", "-preset", "8", "-crf", "34", "-pix_fmt", "yuv420p", "-movflags", "+faststart"},
		},
		{
			name:   "webm rav1e small",
			format: "webm",
			preset: "small",
			opts: media.Options{
				VideoCodec:            "av1",
				AudioCodec:            "opus",
				EffectiveVideoEncoder: "librav1e",
				EffectiveAudioEncoder: "libopus",
			},
			want: []string{"-c:v", "librav1e", "-speed", "10", "-qp", "140"},
		},
		{
			name:   "mkv aom high",
			format: "mkv",
			preset: "high",
			opts: media.Options{
				VideoCodec:            "av1",
				AudioCodec:            "aac",
				EffectiveVideoEncoder: "libaom-av1",
				EffectiveAudioEncoder: "aac",
			},
			want: []string{"-c:v", "libaom-av1", "-cpu-used", "4", "-row-mt", "1", "-threads", "0", "-crf", "32"},
		},
		{
			name:   "bitrate omits quality flags",
			format: "mp4",
			preset: "balanced",
			opts: media.Options{
				VideoCodec:            "av1",
				AudioCodec:            "aac",
				VideoBitrate:          2500,
				EffectiveVideoEncoder: "libsvtav1",
				EffectiveAudioEncoder: "aac",
			},
			want:        []string{"-c:v", "libsvtav1", "-preset", "8", "-b:v", "2500k"},
			doesNotWant: []string{"-crf", "-qp"},
		},
		{
			name:   "old queued job falls back to svt",
			format: "mp4",
			preset: "balanced",
			opts: media.Options{
				VideoCodec: "av1",
				AudioCodec: "aac",
			},
			encoders: map[string]bool{
				"libsvtav1": true,
				"aac":       true,
			},
			want: []string{"-c:v", "libsvtav1"},
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var restore func()
			if tt.encoders != nil {
				restore = media.SetAvailableEncodersForTest(tt.encoders)
			} else {
				restore = media.SetAvailableEncodersForTest(map[string]bool{
					"libsvtav1":  true,
					"librav1e":   true,
					"libaom-av1": true,
					"aac":        true,
					"libopus":    true,
				})
			}
			defer restore()

			job := &store.Job{ID: "job-id", TargetFormat: tt.format, Preset: tt.preset}
			cmd := buildFFmpegCommand(context.Background(), job, tt.opts, "video", "in.mp4", "out."+tt.format)
			for _, value := range tt.want {
				if !containsArg(cmd.Args, value) {
					t.Fatalf("expected args to contain %q: %#v", value, cmd.Args)
				}
			}
			for _, value := range tt.doesNotWant {
				if containsArg(cmd.Args, value) {
					t.Fatalf("expected args not to contain %q: %#v", value, cmd.Args)
				}
			}
		})
	}
}

func containsArg(args []string, value string) bool {
	for _, arg := range args {
		if arg == value {
			return true
		}
	}
	return false
}

func newJobService(t *testing.T) (*Service, *store.Upload) {
	t.Helper()
	ctx := context.Background()
	root := t.TempDir()
	st, err := store.Open(ctx, filepath.Join(root, "store.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	source := filepath.Join(root, "source.png")
	data, err := os.ReadFile("../../testdata/test5.png")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(source, data, 0600); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	mediaType := "image"
	upload := &store.Upload{
		ID: "source", OriginalFilename: "source.png", SourcePath: &source,
		MediaType: &mediaType, Status: "complete", IPAddress: "127.0.0.1",
		CreatedAt: now, UpdatedAt: now, ExpiresAt: now.Add(time.Hour),
	}
	if err := st.CreateUpload(ctx, *upload); err != nil {
		t.Fatal(err)
	}
	return New(config.Config{ConvertedDir: filepath.Join(root, "converted")}, st), upload
}

func TestEnqueueConcurrentCompleteRetries(t *testing.T) {
	s, upload := newJobService(t)
	ctx := context.Background()
	if err := s.store.UpdateSettings(ctx, map[string]string{
		"max_queue_depth": "1", "max_jobs_per_ip_per_day": "2",
	}); err != nil {
		t.Fatal(err)
	}

	const attempts = 8
	type result struct {
		job *store.Job
		err error
	}
	results := make(chan result, attempts)
	for i := 0; i < attempts; i++ {
		go func() {
			job, _, err := s.Create(ctx, upload, "jpg", "balanced", media.Options{})
			results <- result{job, err}
		}()
	}
	var id string
	for i := 0; i < attempts; i++ {
		reply := <-results
		if reply.err != nil {
			t.Fatal(reply.err)
		}
		if id == "" {
			id = reply.job.ID
		}
		if reply.job.ID != id {
			t.Fatalf("retry returned a different job: %s vs %s", reply.job.ID, id)
		}
	}
	if _, _, err := s.Create(ctx, upload, "png", "balanced", media.Options{}); !errors.Is(err, store.ErrQueueFull) {
		t.Fatalf("queue limit error = %v", err)
	}
	if err := s.Cancel(ctx, id); err != nil {
		t.Fatal(err)
	}
	job, _, err := s.Create(ctx, upload, "jpg", "balanced", media.Options{})
	if err != nil || job.ID == id {
		t.Fatalf("canceled job should be retryable: %+v, %v", job, err)
	}
	if err := s.Cancel(ctx, job.ID); err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.Create(ctx, upload, "png", "balanced", media.Options{}); !errors.Is(err, store.ErrDailyJobLimit) {
		t.Fatalf("conversion limit error = %v", err)
	}
	if _, err := s.store.DB().ExecContext(ctx, `UPDATE uploads SET status = 'canceled' WHERE id = ?`, upload.ID); err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.Create(ctx, upload, "png", "balanced", media.Options{}); !errors.Is(err, store.ErrUploadUnavailable) {
		t.Fatalf("stale upload error = %v", err)
	}
}

func TestWorkerRecoversAndConvertsSharedSource(t *testing.T) {
	for _, binary := range []string{"ffmpeg", "ffprobe"} {
		if _, err := exec.LookPath(binary); err != nil {
			t.Skipf("%s is required", binary)
		}
	}
	s, upload := newJobService(t)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	t.Cleanup(func() {
		cancel()
		s.Wait()
	})
	jpg, _, err := s.Create(ctx, upload, "jpg", "balanced", media.Options{MaxWidth: 10000})
	if err != nil {
		t.Fatal(err)
	}
	claimed, err := s.store.ClaimNextJob(ctx, 1)
	if err != nil || claimed.ID != jpg.ID {
		t.Fatalf("claim interrupted job: %+v, %v", claimed, err)
	}
	gif, _, err := s.Create(ctx, upload, "gif", "small", media.Options{Loop: true})
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Start(ctx); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{jpg.ID, gif.ID} {
		for {
			job, err := s.store.JobByID(ctx, id)
			if err != nil {
				t.Fatal(err)
			}
			if job.Status == "error" {
				t.Fatalf("%s failed: %s", job.TargetFormat, *job.ErrorMessage)
			}
			if job.Status == "finished" {
				if output, err := os.Stat(*job.OutputPath); err != nil || output.Size() == 0 {
					t.Fatalf("%s output is missing or empty: %v", job.TargetFormat, err)
				}
				if id == jpg.ID {
					compareImageDimensions(t, *upload.SourcePath, *job.OutputPath)
				}
				break
			}
			select {
			case <-ctx.Done():
				t.Fatalf("job %s did not finish: %s", id, job.Status)
			case <-time.After(20 * time.Millisecond):
			}
		}
	}
	if _, err := os.Stat(*upload.SourcePath); err != nil {
		t.Fatal(err)
	}
}

func compareImageDimensions(t *testing.T, paths ...string) {
	t.Helper()
	var dimensions []image.Point
	for _, path := range paths {
		file, err := os.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		info, _, err := image.DecodeConfig(file)
		file.Close()
		if err != nil {
			t.Fatal(err)
		}
		dimensions = append(dimensions, image.Pt(info.Width, info.Height))
	}
	if dimensions[0] != dimensions[1] {
		t.Fatalf("image was upscaled: %v", dimensions)
	}
}

func TestExpiredOutputPreservesJobHistory(t *testing.T) {
	s, upload := newJobService(t)
	ctx := context.Background()
	if err := os.MkdirAll(s.cfg.ConvertedDir, 0755); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(s.cfg.ConvertedDir, "expired.png")
	if err := os.WriteFile(path, []byte("output"), 0600); err != nil {
		t.Fatal(err)
	}
	size := int64(6)
	expired := time.Now().UTC().Add(-48 * time.Hour)
	job := store.Job{
		ID: "expired", UploadID: upload.ID, Status: "finished", TargetFormat: "png",
		Preset: "balanced", OptionsJSON: media.EncodeOptions(media.ApplyPreset("image", "png", "balanced", media.Options{})),
		OutputPath: &path, OutputSizeBytes: &size,
		CreatedAt: expired, UpdatedAt: expired, FinishedAt: &expired,
	}
	if err := s.store.CreateJob(ctx, job); err != nil {
		t.Fatal(err)
	}
	if err := s.cleanupOutputs(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("expected expired artifact removed: %v", err)
	}
	kept, err := s.store.JobByID(ctx, job.ID)
	if err != nil || kept.Status != "finished" || kept.OutputPath != nil || kept.ArtifactsDeletedAt == nil ||
		kept.OutputSizeBytes == nil || *kept.OutputSizeBytes != size {
		t.Fatalf("job history was not preserved: %+v, %v", kept, err)
	}
	if response := s.JobResponse(ctx, kept, ""); response["downloadUrl"] != nil || response["expired"] != true || response["expiresAt"] != nil {
		t.Fatalf("expired download is still advertised: %+v", response)
	}
	retry, _, err := s.Create(ctx, upload, "png", "balanced", media.Options{})
	if err != nil || retry.Status != "queued" || retry.ID == kept.ID {
		t.Fatalf("expired conversion should be retryable: %+v, %v", retry, err)
	}
}

func TestCancelActiveJobKeepsCanceledStateAndDeletesPartialOutput(t *testing.T) {
	s, upload := newJobService(t)
	binaries := t.TempDir()
	ffmpeg := "#!/bin/sh\nfor output do :; done\nprintf partial > \"$output\"\nexec /bin/sleep 30\n"
	if err := os.WriteFile(filepath.Join(binaries, "ffmpeg"), []byte(ffmpeg), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", binaries+string(os.PathListSeparator)+os.Getenv("PATH"))
	ctx, stop := context.WithTimeout(context.Background(), 5*time.Second)
	t.Cleanup(func() {
		stop()
		s.Wait()
	})
	job, _, err := s.Create(ctx, upload, "jpg", "balanced", media.Options{})
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Start(ctx); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(s.cfg.ConvertedDir, job.ID+".jpg")
	for {
		if _, err := os.Stat(path); err == nil {
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal("converter did not create its partial output")
		case <-time.After(20 * time.Millisecond):
		}
	}
	if err := s.Cancel(ctx, job.ID); err != nil {
		t.Fatal(err)
	}
	stop()
	s.Wait()
	updated, err := s.store.JobByID(context.Background(), job.ID)
	if err != nil || updated.Status != "canceled" {
		t.Fatalf("canceled job changed state: %+v, %v", updated, err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("partial output remains: %v", err)
	}
}
