package media

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestDefaultCatalogPresetDetails(t *testing.T) {
	catalog := DefaultCatalog()
	if !reflect.DeepEqual(catalog.Presets, []string{"small", "balanced", "high"}) {
		t.Fatalf("expected stable preset IDs, got %#v", catalog.Presets)
	}
	if len(catalog.PresetDetails) != len(catalog.Presets) {
		t.Fatalf("expected preset details for every preset, got %#v", catalog.PresetDetails)
	}
	for _, preset := range catalog.Presets {
		detail := presetDetailByID(catalog.PresetDetails, preset)
		if detail.ID == "" {
			t.Fatalf("missing preset detail for %s", preset)
		}
		for _, key := range []string{"video", "gif", "image", "audio"} {
			effect, ok := detail.Effects[key]
			if !ok {
				t.Fatalf("missing %s effect for %s", key, preset)
			}
			if effect.Summary == "" || len(effect.Details) == 0 {
				t.Fatalf("expected useful %s effect for %s, got %#v", key, preset, effect)
			}
		}
	}
}

func TestPresetDetailsMatchApplyPreset(t *testing.T) {
	for _, preset := range []string{"small", "balanced", "high"} {
		detail := presetDetailByID(DefaultPresetDetails(), preset)
		if detail.ID == "" {
			t.Fatalf("missing detail for %s", preset)
		}

		videoApplied := ApplyPreset("video", "mp4", preset, Options{})
		if detail.Effects["video"].Values.MaxHeight != videoApplied.MaxHeight {
			t.Fatalf("%s video detail max height does not match ApplyPreset: %#v vs %#v", preset, detail.Effects["video"].Values, videoApplied)
		}

		gifApplied := ApplyPreset("video", "gif", preset, Options{})
		if detail.Effects["gif"].Values.MaxWidth != gifApplied.MaxWidth || detail.Effects["gif"].Values.Framerate != gifApplied.Framerate {
			t.Fatalf("%s GIF detail values do not match ApplyPreset: %#v vs %#v", preset, detail.Effects["gif"].Values, gifApplied)
		}

		animated := ApplyPreset("video", "webp", preset, Options{Loop: true})
		if animated != detail.Effects["animatedWebp"].Values {
			t.Fatalf("%s animated WebP values do not match preset: %+v", preset, animated)
		}
		still := ApplyPreset("image", "webp", preset, Options{})
		if still != detail.Effects["image"].Values {
			t.Fatalf("%s still WebP values do not match preset: %+v", preset, still)
		}

		imageApplied := ApplyPreset("image", "jpg", preset, Options{})
		if detail.Effects["image"].Values.Quality != imageApplied.Quality {
			t.Fatalf("%s image detail quality does not match ApplyPreset: %#v vs %#v", preset, detail.Effects["image"].Values, imageApplied)
		}

		audioApplied := ApplyPreset("audio", "mp3", preset, Options{})
		if detail.Effects["audio"].Values != (Options{}) || audioApplied != (Options{}) {
			t.Fatalf("%s audio preset should not change options, detail=%#v applied=%#v", preset, detail.Effects["audio"].Values, audioApplied)
		}
	}
}

func presetDetailByID(details []PresetDetail, id string) PresetDetail {
	for _, detail := range details {
		if detail.ID == id {
			return detail
		}
	}
	return PresetDetail{}
}

func TestCodecValidationMatrix(t *testing.T) {
	restore := SetAvailableEncodersForTest(map[string]bool{
		"libsvtav1":  true,
		"librav1e":   true,
		"libx264":    true,
		"libx265":    true,
		"libaom-av1": true,
		"libvpx-vp9": true,
		"libvpx":     true,
		"mpeg4":      true,
		"aac":        true,
		"libmp3lame": true,
		"libopus":    true,
		"libvorbis":  true,
		"flac":       true,
		"pcm_s16le":  true,
	})
	defer restore()

	tests := []struct {
		name    string
		format  string
		opts    Options
		wantErr string
	}{
		{name: "mp4 h264 aac", format: "mp4", opts: Options{VideoCodec: "h264", AudioCodec: "aac"}},
		{name: "mp4 rejects vp9", format: "mp4", opts: Options{VideoCodec: "vp9"}, wantErr: "video codec vp9 is not supported for mp4"},
		{name: "webm vp9 opus", format: "webm", opts: Options{VideoCodec: "vp9", AudioCodec: "opus"}},
		{name: "webm rejects h264", format: "webm", opts: Options{VideoCodec: "h264"}, wantErr: "video codec h264 is not supported for webm"},
		{name: "avi mpeg4 mp3", format: "avi", opts: Options{VideoCodec: "mpeg4", AudioCodec: "mp3"}},
		{name: "avi rejects h265", format: "avi", opts: Options{VideoCodec: "h265"}, wantErr: "video codec h265 is not supported for avi"},
		{name: "mkv av1 flac", format: "mkv", opts: Options{VideoCodec: "av1", AudioCodec: "flac"}},
		{name: "mp4 av1", format: "mp4", opts: Options{VideoCodec: "av1"}},
		{name: "webm av1", format: "webm", opts: Options{VideoCodec: "av1"}},
		{name: "mp4 rejects encoder name", format: "mp4", opts: Options{VideoCodec: "libsvtav1"}, wantErr: "video codec libsvtav1 is not supported for mp4"},
		{name: "mov rejects av1", format: "mov", opts: Options{VideoCodec: "av1"}, wantErr: "video codec av1 is not supported for mov"},
		{name: "avi rejects av1", format: "avi", opts: Options{VideoCodec: "av1"}, wantErr: "video codec av1 is not supported for avi"},
		{name: "gif rejects codec", format: "gif", opts: Options{VideoCodec: "h264"}, wantErr: "codec options are not valid for GIF output"},
		{name: "gif rejects av1", format: "gif", opts: Options{VideoCodec: "av1"}, wantErr: "codec options are not valid for GIF output"},
		{name: "gif rejects video bitrate", format: "gif", opts: Options{VideoBitrate: 2500}, wantErr: "videoBitrate is not valid for GIF output"},
		{name: "jpg rejects codec", format: "jpg", opts: Options{VideoCodec: "h264"}, wantErr: "codec options are not valid for image outputs"},
		{name: "pcm rejects bitrate", format: "mov", opts: Options{AudioCodec: "pcm_s16le", AudioBitrate: 128}, wantErr: "audioBitrate is not valid for pcm_s16le"},
		{name: "unknown codec rejected", format: "mp4", opts: Options{VideoCodec: "not-real"}, wantErr: "video codec not-real is not supported for mp4"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			err := Validate("video", tt.format, "balanced", tt.opts)
			if tt.wantErr == "" && err != nil {
				t.Fatalf("expected valid options, got %v", err)
			}
			if tt.wantErr != "" {
				if err == nil {
					t.Fatalf("expected error containing %q", tt.wantErr)
				}
				if !strings.Contains(err.Error(), tt.wantErr) {
					t.Fatalf("expected error containing %q, got %q", tt.wantErr, err.Error())
				}
			}
		})
	}
}

func TestVideoSelectionOptions(t *testing.T) {
	_, preset, opts, err := LegacyOptions(map[string]string{"format": "webp", "stillFrame": "true", "startMs": "2350", "lossless": "true"})
	if err != nil || opts.StartMS != 2350 || !opts.StillFrame || !opts.Lossless {
		t.Fatalf("parse still frame options: %+v, %v", opts, err)
	}
	still := ApplyPreset("video", "webp", preset, opts)
	if still.MaxWidth != 0 || still.Framerate != 0 || Validate("video", "webp", preset, still) != nil {
		t.Fatalf("unexpected still frame preset: %+v", still)
	}
	for _, tc := range []struct {
		source, format string
		opts           Options
	}{
		{"video", "webp", Options{StartMS: -1}},
		{"video", "gif", Options{StartMS: 1000, EndMS: 1000}},
		{"video", "webp", Options{StillFrame: true, EndMS: 500}},
		{"video", "webp", Options{StillFrame: true, Framerate: 10}},
		{"video", "webp", Options{StillFrame: true, SpeedPercent: 200}},
		{"video", "webp", Options{SpeedPercent: 401}},
		{"video", "jpg", Options{Lossless: true}},
		{"image", "webp", Options{StartMS: 100}},
		{"audio", "mp3", Options{EndMS: -1}},
	} {
		if Validate(tc.source, tc.format, "balanced", tc.opts) == nil {
			t.Errorf("accepted invalid %s to %s options %+v", tc.source, tc.format, tc.opts)
		}
	}
}

func TestWebPFramerateRequiresVideoInput(t *testing.T) {
	opts := Options{Framerate: 15}
	if err := Validate("video", "webp", "balanced", opts); err != nil {
		t.Fatal(err)
	}
	if err := Validate("image", "webp", "balanced", opts); err == nil {
		t.Fatal("still WebP accepted a frame rate")
	}
	if err := Validate("video", "png", "balanced", opts); err == nil {
		t.Fatal("still PNG accepted a frame rate")
	}
}

func TestLogicalAV1RuntimeResolution(t *testing.T) {
	tests := []struct {
		name     string
		encoders map[string]bool
		want     string
	}{
		{
			name: "prefers svt",
			encoders: map[string]bool{
				"libsvtav1":  true,
				"librav1e":   true,
				"libaom-av1": true,
			},
			want: "libsvtav1",
		},
		{
			name: "falls back to rav1e",
			encoders: map[string]bool{
				"librav1e":   true,
				"libaom-av1": true,
			},
			want: "librav1e",
		},
		{
			name: "falls back to aom",
			encoders: map[string]bool{
				"libaom-av1": true,
			},
			want: "libaom-av1",
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			restore := SetAvailableEncodersForTest(tt.encoders)
			defer restore()

			choice := ResolveVideoCodec("mp4", Options{VideoCodec: "av1"})
			got, ok := ResolveRuntimeCodecEncoder(context.Background(), choice)
			if !ok || got != tt.want {
				t.Fatalf("expected AV1 to resolve to %s, got %q ok=%v", tt.want, got, ok)
			}

			catalog := RuntimeCatalog(context.Background())
			var av1 CodecChoice
			for _, format := range catalog.Formats {
				if format.ID != "mp4" {
					continue
				}
				for _, codec := range format.VideoCodecs {
					if codec.ID == "av1" {
						av1 = codec
					}
				}
			}
			if av1.ID != "av1" || av1.Encoder != tt.want {
				t.Fatalf("expected catalog AV1 encoder %s, got %#v", tt.want, av1)
			}
		})
	}
}

func TestLogicalAV1HiddenWhenUnavailable(t *testing.T) {
	restore := SetAvailableEncodersForTest(map[string]bool{
		"libx264": true,
		"aac":     true,
	})
	defer restore()

	err := Validate("video", "mp4", "balanced", Options{VideoCodec: "av1"})
	if err == nil || !strings.Contains(err.Error(), "video codec av1 is not available on this server") {
		t.Fatalf("expected unavailable av1 error, got %v", err)
	}

	catalog := RuntimeCatalog(context.Background())
	for _, format := range catalog.Formats {
		if format.ID != "mp4" {
			continue
		}
		for _, codec := range format.VideoCodecs {
			if codec.ID == "av1" {
				t.Fatalf("expected AV1 to be hidden when no AV1 encoder is available: %#v", format.VideoCodecs)
			}
		}
	}
}

func TestUnavailableCodecValidationAndRuntimeCatalog(t *testing.T) {
	restore := SetAvailableEncodersForTest(map[string]bool{
		"libx264": true,
		"aac":     true,
	})
	defer restore()

	err := Validate("video", "mp4", "balanced", Options{VideoCodec: "h265"})
	if err == nil || !strings.Contains(err.Error(), "video codec h265 is not available on this server") {
		t.Fatalf("expected unavailable h265 error, got %v", err)
	}

	catalog := RuntimeCatalog(context.Background())
	var mp4 Format
	var gif Format
	for _, format := range catalog.Formats {
		if format.ID == "mp4" {
			mp4 = format
		}
		if format.ID == "gif" {
			gif = format
		}
	}
	if len(mp4.VideoCodecs) != 1 || mp4.VideoCodecs[0].ID != "h264" {
		t.Fatalf("expected only h264 in mp4 video codecs, got %#v", mp4.VideoCodecs)
	}
	if len(mp4.AudioCodecs) != 1 || mp4.AudioCodecs[0].ID != "aac" {
		t.Fatalf("expected only aac in mp4 audio codecs, got %#v", mp4.AudioCodecs)
	}
	if len(gif.VideoCodecs) != 0 || len(gif.AudioCodecs) != 0 {
		t.Fatalf("expected no GIF codec choices, got %#v %#v", gif.VideoCodecs, gif.AudioCodecs)
	}
}

func TestProbeUsesMediaContents(t *testing.T) {
	if _, err := exec.LookPath("ffprobe"); err != nil {
		t.Skip("ffprobe is required")
	}
	cases := []struct {
		fixture string
		name    string
		want    string
	}{
		{"test5.png", "photo.bin", "image"},
		{"logo.svg", "logo.bin", "image"},
		{"test5.mp3", "audio.svg", "audio"},
		{"test5.mp3", "audio.png", "audio"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			data, err := os.ReadFile(filepath.Join("../../testdata", tc.fixture))
			if err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(t.TempDir(), tc.name)
			if err := os.WriteFile(path, data, 0600); err != nil {
				t.Fatal(err)
			}
			info, err := Probe(context.Background(), path)
			if err != nil || info.MediaType != tc.want {
				t.Fatalf("wanted %s, got %+v: %v", tc.want, info, err)
			}
		})
	}
}

func TestProbeIgnoresAudioCoverArt(t *testing.T) {
	for _, binary := range []string{"ffmpeg", "ffprobe"} {
		if _, err := exec.LookPath(binary); err != nil {
			t.Skipf("%s is required", binary)
		}
	}
	path := filepath.Join(t.TempDir(), "with-cover.mp3")
	cmd := exec.Command("ffmpeg", "-v", "error", "-i", "../../testdata/test5.mp3", "-i", "../../testdata/test5.jpg",
		"-map", "0:a:0", "-map", "1:v:0", "-c", "copy", "-disposition:v", "attached_pic", "-t", "1", path)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("add cover art: %v: %s", err, out)
	}
	info, err := Probe(context.Background(), path)
	if err != nil || info.MediaType != "audio" || !info.HasAudio || info.HasVideo {
		t.Fatalf("expected audio without a video stream, got %+v: %v", info, err)
	}
}

func TestAutoSelectsSupportedCodecWhenPreferredEncoderIsMissing(t *testing.T) {
	restore := SetAvailableEncodersForTest(map[string]bool{"libx265": true, "libmp3lame": true})
	defer restore()
	opts, err := ResolveEffectiveCodecs(context.Background(), "mp4", Options{})
	if err != nil || opts.VideoCodec != "h265" || opts.EffectiveVideoEncoder != "libx265" ||
		opts.AudioCodec != "mp3" || opts.EffectiveAudioEncoder != "libmp3lame" {
		t.Fatalf("unexpected auto codecs: %+v, %v", opts, err)
	}
}

func TestEditValidation(t *testing.T) {
	for _, tc := range []struct {
		format string
		opts   Options
	}{
		{"webp", Options{Crop: "5:0"}},
		{"jpg", Options{Rotation: 45}},
		{"gif", Options{Channels: 1}},
		{"mp4", Options{Mute: true, AudioBitrate: 128}},
		{"mp4", Options{OriginalSize: true, MaxHeight: 720}},
		{"wav", Options{GainDB: 25}},
		{"wav", Options{Mirror: true}},
		{"mp3", Options{SampleRate: 12345}},
		{"mp3", Options{Channels: 5}},
	} {
		if Validate("video", tc.format, "balanced", tc.opts) == nil {
			t.Errorf("accepted incompatible edits for %s: %+v", tc.format, tc.opts)
		}
	}
	if err := ValidateSource(ProbeInfo{HasVideo: true}, "mp3"); err == nil {
		t.Error("accepted a silent video for audio extraction")
	}
	if err := ValidateSource(ProbeInfo{HasVideo: true}, "mp4"); err != nil {
		t.Error(err)
	}
}
