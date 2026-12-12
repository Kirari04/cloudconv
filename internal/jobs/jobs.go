package jobs

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/kirari04/cloudconv/internal/artifacts"
	"github.com/kirari04/cloudconv/internal/config"
	"github.com/kirari04/cloudconv/internal/media"
	"github.com/kirari04/cloudconv/internal/store"
)

type Service struct {
	cfg       config.Config
	store     *store.Store
	cancelMu  sync.Mutex
	cancelers map[string]context.CancelFunc
	done      chan struct{}
}

const vorbisBitrateFailure = "unsupported Vorbis bitrate"

func New(cfg config.Config, s *store.Store) *Service {
	return &Service{
		cfg:       cfg,
		store:     s,
		cancelers: make(map[string]context.CancelFunc),
	}
}

func (s *Service) Start(ctx context.Context) error {
	if err := s.store.RequeueInterruptedJobs(ctx); err != nil {
		return err
	}
	s.done = make(chan struct{})
	go s.run(ctx)
	return nil
}

func (s *Service) Wait() {
	if s.done != nil {
		<-s.done
	}
}

func (s *Service) run(ctx context.Context) {
	defer close(s.done)
	var workers sync.WaitGroup
	defer workers.Wait()
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	workers.Add(1)
	go func() {
		defer workers.Done()
		s.cleanupWorker(ctx)
	}()
	finished := make(chan struct{})
	var running int64
	for ctx.Err() == nil {
		limit, err := s.store.SettingInt64(ctx, "max_concurrent_jobs")
		if err != nil || limit < 1 {
			limit = 1
		}
		for running < limit && ctx.Err() == nil {
			job, err := s.store.ClaimNextJob(ctx, limit)
			if err != nil {
				break
			}
			running++
			workers.Add(1)
			go func() {
				defer workers.Done()
				s.convert(ctx, job)
				select {
				case finished <- struct{}{}:
				case <-ctx.Done():
				}
			}()
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		case <-finished:
			running--
		}
	}
}

func (s *Service) Create(ctx context.Context, upload *store.Upload, targetFormat, preset string, opts media.Options) (*store.Job, string, error) {
	if upload.MediaType == nil || upload.SourcePath == nil {
		return nil, "", errors.New("upload has not been completed")
	}
	targetFormat = strings.ToLower(strings.TrimSpace(targetFormat))
	if preset == "" {
		preset = "balanced"
	}
	opts = media.ApplyPreset(targetFormat, preset, opts)
	opts.EffectiveVideoEncoder = ""
	opts.EffectiveAudioEncoder = ""
	if err := media.ValidateContext(ctx, *upload.MediaType, targetFormat, preset, opts); err != nil {
		return nil, "", err
	}
	opts, err := media.ResolveEffectiveCodecs(ctx, targetFormat, opts)
	if err != nil {
		return nil, "", err
	}
	if opts.EffectiveVideoEncoder == "libsvtav1" {
		opts.EffectiveVideoEncoder, err = svtEncoderForSource(ctx, *upload.SourcePath, targetFormat, opts)
		if err != nil {
			return nil, "", err
		}
	}
	maxQueue, err := s.store.SettingInt64(ctx, "max_queue_depth")
	if err != nil {
		return nil, "", err
	}
	maxDaily, err := s.store.SettingInt64(ctx, "max_jobs_per_ip_per_day")
	if err != nil {
		return nil, "", err
	}
	now := time.Now().UTC()
	job := store.Job{
		ID:                 uuid.NewString(),
		UploadID:           upload.ID,
		OwnerUserID:        upload.OwnerUserID,
		AnonymousTokenHash: upload.AnonymousTokenHash,
		Status:             "queued",
		TargetFormat:       targetFormat,
		Preset:             preset,
		OptionsJSON:        media.EncodeOptions(opts),
		CreatedAt:          now,
		UpdatedAt:          now,
	}
	queued, created, err := s.store.EnqueueJob(ctx, job, maxQueue, maxDaily)
	if err != nil {
		return nil, "", err
	}
	if queued.Status == "finished" && queued.OutputPath != nil {
		if _, err := os.Stat(*queued.OutputPath); errors.Is(err, os.ErrNotExist) {
			if err := s.store.ClearExpiredJobOutput(ctx, queued.ID); err != nil {
				return nil, "", err
			}
			queued, created, err = s.store.EnqueueJob(ctx, job, maxQueue, maxDaily)
			if err != nil {
				return nil, "", err
			}
		}
	}
	if created {
		_ = s.event(ctx, "info", "job.queued", upload.OwnerUserID, &upload.ID, &job.ID, "job queued", upload.IPAddress, upload.UserAgent, nil)
	}
	return queued, "", nil
}

func (s *Service) stopConversion(jobID string) {
	s.cancelMu.Lock()
	defer s.cancelMu.Unlock()
	if cancel := s.cancelers[jobID]; cancel != nil {
		cancel()
	}
}

func (s *Service) Cancel(ctx context.Context, jobID string) error {
	if err := s.store.CancelJob(ctx, jobID); err != nil {
		return err
	}
	s.stopConversion(jobID)
	job, err := s.store.JobByID(ctx, jobID)
	if err != nil {
		return err
	}
	result := artifacts.DeleteJobArtifacts(job, s.cfg.ConvertedDir)
	if message := result.ErrorString(); message != nil {
		_ = s.store.RecordCanceledJobArtifactError(ctx, jobID, *message)
	}
	upload, err := s.store.UploadByID(ctx, job.UploadID)
	if err == nil {
		_ = s.event(ctx, "info", "job.canceled", upload.OwnerUserID, &upload.ID, &job.ID, "job canceled", upload.IPAddress, upload.UserAgent, nil)
	}
	return nil
}

func (s *Service) CancelForAdmin(ctx context.Context, jobID, adminUserID, note string) (*store.Job, error) {
	job, err := s.store.CancelJobForAdmin(ctx, jobID, adminUserID, note, nil)
	if err != nil {
		return nil, err
	}
	s.stopConversion(jobID)
	cleanup := artifacts.DeleteJobArtifacts(job, s.cfg.ConvertedDir)
	if message := cleanup.ErrorString(); message != nil {
		if err := s.store.RecordCanceledJobArtifactError(ctx, jobID, *message); err != nil {
			return nil, err
		}
		job.ArtifactError = message
	}
	upload, _ := s.store.UploadByID(ctx, job.UploadID)
	var ip, ua string
	if upload != nil {
		ip = upload.IPAddress
		ua = upload.UserAgent
	}
	metadata := eventMetadata(map[string]any{
		"adminUserId": adminUserID,
		"note":        note,
		"deleted":     cleanup.Deleted,
		"errors":      cleanup.Errors,
	})
	_ = s.event(ctx, "info", "job.canceled", &adminUserID, &job.UploadID, &job.ID, "job canceled by admin", ip, ua, metadata)
	return job, nil
}

func (s *Service) Remove(ctx context.Context, jobID, adminUserID, note string) (*store.Job, bool, *string, error) {
	job, err := s.store.JobByID(ctx, jobID)
	if err != nil {
		return nil, false, nil, err
	}
	if job.Status == "removed" {
		return nil, false, nil, store.ErrTerminalState
	}
	if job.Status == "queued" || job.Status == "converting" {
		if _, err := s.CancelForAdmin(ctx, jobID, adminUserID, note); err != nil && !errors.Is(err, store.ErrTerminalState) {
			return nil, false, nil, err
		}
		job, err = s.store.JobByID(ctx, jobID)
		if err != nil {
			return nil, false, nil, err
		}
	}
	cleanup := artifacts.DeleteJobArtifacts(job, s.cfg.ConvertedDir)
	artifactError := cleanup.ErrorString()
	updated, err := s.store.MarkJobRemoved(ctx, jobID, adminUserID, note, artifactError)
	if err != nil {
		return nil, false, nil, err
	}
	metadata := eventMetadata(map[string]any{
		"adminUserId": adminUserID,
		"uploadId":    job.UploadID,
		"note":        note,
		"deleted":     cleanup.Deleted,
		"errors":      cleanup.Errors,
	})
	upload, _ := s.store.UploadByID(ctx, job.UploadID)
	var ip, ua string
	if upload != nil {
		ip = upload.IPAddress
		ua = upload.UserAgent
	}
	_ = s.event(ctx, "info", "job.removed", &adminUserID, &job.UploadID, &job.ID, "job removed by admin", ip, ua, metadata)
	return updated, artifactError == nil, artifactError, nil
}

func (s *Service) JobResponse(ctx context.Context, job *store.Job, token string) map[string]any {
	out := map[string]any{
		"id":                 job.ID,
		"uploadId":           job.UploadID,
		"status":             job.Status,
		"targetFormat":       job.TargetFormat,
		"preset":             job.Preset,
		"progressPercentage": job.ProgressPercentage,
		"createdAt":          job.CreatedAt,
		"updatedAt":          job.UpdatedAt,
	}
	if job.Status == "queued" {
		if pos, err := s.store.QueuePosition(ctx, job.ID); err == nil {
			out["queuePosition"] = pos
		}
	}
	if job.Status == "error" {
		out["error"] = "Conversion failed."
		if job.ErrorMessage != nil && strings.HasPrefix(*job.ErrorMessage, vorbisBitrateFailure+":") {
			out["error"] = "Vorbis could not use this bitrate for your audio. Try Auto or a different bitrate."
		}
	}
	if job.Status == "finished" {
		if job.OutputPath != nil {
			url := "/download/" + job.ID
			if token != "" {
				url += "?token=" + token
			}
			out["downloadUrl"] = url
			if job.FinishedAt != nil {
				if retention, err := s.store.SettingInt64(ctx, "finished_file_retention_hours"); err == nil && retention > 0 {
					out["expiresAt"] = job.FinishedAt.Add(time.Duration(retention) * time.Hour).UTC()
				}
			}
		} else {
			// Retention removed the converted file; the job itself stays visible.
			out["expired"] = true
		}
		if job.OutputSizeBytes != nil {
			out["outputSizeBytes"] = *job.OutputSizeBytes
		}
	}
	return out
}

func (s *Service) convert(parent context.Context, job *store.Job) {
	timeoutMinutes, err := s.store.SettingInt64(parent, "conversion_timeout_minutes")
	if err != nil || timeoutMinutes < 1 {
		timeoutMinutes = 240
	}
	ctx, cancel := context.WithTimeout(parent, time.Duration(timeoutMinutes)*time.Minute)
	defer cancel()
	s.cancelMu.Lock()
	s.cancelers[job.ID] = cancel
	s.cancelMu.Unlock()
	defer func() {
		s.cancelMu.Lock()
		delete(s.cancelers, job.ID)
		s.cancelMu.Unlock()
	}()

	outputPath := filepath.Join(s.cfg.ConvertedDir, job.ID+"."+media.ExtensionFor(job.TargetFormat))
	published := false
	defer func() {
		if !published {
			_ = os.Remove(outputPath)
		}
	}()
	current, err := s.store.JobByID(ctx, job.ID)
	if err != nil || current.Status != "converting" {
		return
	}

	upload, err := s.store.UploadByID(ctx, job.UploadID)
	fail := func(message string) {
		if parent.Err() != nil {
			return
		}
		if err := s.store.FailJob(parent, job.ID, message); err == nil && upload != nil {
			_ = s.event(parent, "error", "job.failed", upload.OwnerUserID, &upload.ID, &job.ID, message, upload.IPAddress, upload.UserAgent, nil)
		}
	}
	if err != nil || upload.Status != "complete" || upload.SourcePath == nil {
		fail("upload source file is missing")
		return
	}
	source, err := os.Open(*upload.SourcePath)
	if err != nil {
		fail("upload source file is missing")
		return
	}
	defer source.Close()
	if upload.DetectedMIME != nil && *upload.DetectedMIME == media.SVGMIME {
		source, err = media.RasterizeSVG(ctx, source)
		if err != nil {
			fail("could not render SVG image")
			return
		}
		defer source.Close()
	}
	opts, err := resolveMissingEffectiveCodecs(ctx, job.TargetFormat, media.DecodeOptions(job.OptionsJSON))
	if err != nil {
		fail("conversion failed: " + err.Error())
		return
	}
	if err := os.MkdirAll(s.cfg.ConvertedDir, 0755); err != nil {
		fail("could not prepare output directory")
		return
	}
	totalDuration := getFileDuration(ctx, source)
	cmd := buildFFmpegCommand(ctx, job, opts, media.InputDescriptor, outputPath)
	cmd.Stdin = source
	var capped cappedBuffer
	cmd.Stderr = &capped
	progress, err := cmd.StdoutPipe()
	if err != nil {
		fail("failed to capture converter progress")
		return
	}
	if err := cmd.Start(); err != nil {
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			fail("conversion timed out")
		} else {
			fail("failed to start converter: " + truncate(err.Error(), 1200))
		}
		return
	}
	monitorProgress(ctx, progress, s.store, job.ID, totalDuration)
	if err := cmd.Wait(); err != nil {
		message := "conversion failed"
		details := strings.TrimSpace(capped.String())
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			message = "conversion timed out"
		} else if opts.AudioBitrate != 0 && (job.TargetFormat == "ogg" || opts.EffectiveAudioEncoder == "libvorbis") &&
			strings.Contains(details, "[libvorbis") && strings.Contains(details, "encoder setup failed") {
			message = vorbisBitrateFailure
		}
		if details != "" {
			message += ": " + truncate(details, 1200)
		}
		fail(message)
		return
	}
	info, err := os.Stat(outputPath)
	if err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
		fail("conversion finished without a usable output file")
		return
	}
	if err := s.store.FinishJob(parent, job.ID, outputPath, info.Size()); err != nil {
		if !errors.Is(err, store.ErrTerminalState) && parent.Err() == nil {
			fail("could not record conversion output")
		}
		return
	}
	published = true
	_ = s.event(parent, "info", "job.finished", upload.OwnerUserID, &upload.ID, &job.ID, "job finished", upload.IPAddress, upload.UserAgent, nil)
}

func buildFFmpegCommand(ctx context.Context, job *store.Job, opts media.Options, inputPath, outputPath string) *exec.Cmd {
	args := []string{"-nostdin", "-hide_banner", "-i", inputPath, "-progress", "pipe:1"}
	format := job.TargetFormat
	switch media.OutputKind(format) {
	case "video":
		if format == "gif" {
			args = append(args, "-map", "0:V:0", "-an")
			loop := "0"
			if !opts.Loop {
				loop = "-1"
			}
			fps := defaultInt(opts.Framerate, 15)
			width := defaultInt(opts.MaxWidth, 480)
			filter := fmt.Sprintf("fps=%d,scale='min(iw,%d)':-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse", fps, width)
			args = append(args, "-loop", loop, "-vf", filter)
		} else {
			args = append(args, "-map", "0:V:0", "-map", "0:a?")
			videoCodec := resolveVideoCodec(ctx, format, opts)
			audioCodec := resolveAudioCodec(ctx, format, opts)
			args = appendVideoCodecArgs(args, format, job.Preset, videoCodec, opts)
			var vf []string
			if opts.MaxHeight != 0 {
				vf = append(vf, fmt.Sprintf("scale=-2:'max(2,trunc(min(ih,%d)/2)*2)'", opts.MaxHeight))
			}
			if videoCodec.ID == "vp9" {
				// Newer FFmpeg builds can negotiate experimental gbrap for GIF input,
				// which libvpx rejects. Keep its nonexperimental formats, including alpha and high bit depths.
				vf = append(vf, "format=pix_fmts=yuv420p|yuva420p|yuv422p|yuv440p|yuv444p|gbrp"+
					"|yuv420p10le|yuv422p10le|yuv440p10le|yuv444p10le|gbrp10le"+
					"|yuv420p12le|yuv422p12le|yuv440p12le|yuv444p12le|gbrp12le")
			}
			if len(vf) > 0 {
				args = append(args, "-vf", strings.Join(vf, ","))
			}
			if opts.Framerate != 0 {
				args = append(args, "-r", strconv.Itoa(opts.Framerate))
			}
			if opts.VideoBitrate != 0 && videoCodec.ID != "av1" {
				args = append(args, "-b:v", fmt.Sprintf("%dk", opts.VideoBitrate))
			}
			args = appendAudioCodecArgs(args, audioCodec)
			if opts.AudioBitrate != 0 && audioCodec.SupportsBitrate {
				args = append(args, "-b:a", fmt.Sprintf("%dk", opts.AudioBitrate))
			}
			if format == "mp4" {
				args = append(args, "-movflags", "+faststart")
			}
		}
	case "audio":
		args = append(args, "-map", "0:a:0")
		switch format {
		case "mp3":
			args = append(args, "-c:a", "libmp3lame")
		case "wav":
			args = append(args, "-c:a", "pcm_s16le")
		case "ogg":
			args = append(args, "-c:a", "libvorbis")
		case "flac":
			args = append(args, "-c:a", "flac")
		}
		if opts.AudioBitrate != 0 && format != "wav" && format != "flac" {
			args = append(args, "-b:a", fmt.Sprintf("%dk", opts.AudioBitrate))
		}
	case "image":
		args = append(args, "-map", "0:V:0", "-frames:v", "1")
		var vf []string
		if opts.MaxWidth != 0 {
			vf = append(vf, fmt.Sprintf("scale='min(iw,%d)':-1'", opts.MaxWidth))
		}
		if len(vf) > 0 {
			args = append(args, "-vf", strings.Join(vf, ","))
		}
		if opts.Quality != 0 {
			switch format {
			case "jpg", "jpeg":
				q := 31 - ((opts.Quality * 29) / 100)
				if q < 2 {
					q = 2
				}
				args = append(args, "-q:v", strconv.Itoa(q))
			case "webp":
				args = append(args, "-quality", strconv.Itoa(opts.Quality))
			}
		}
	}
	args = append(args, "-y", outputPath)
	return exec.CommandContext(ctx, "ffmpeg", args...)
}

func resolveMissingEffectiveCodecs(ctx context.Context, format string, opts media.Options) (media.Options, error) {
	if media.OutputKind(format) != "video" || format == "gif" {
		return opts, nil
	}
	if opts.EffectiveVideoEncoder != "" && opts.EffectiveAudioEncoder != "" {
		return opts, nil
	}
	resolved, err := media.ResolveEffectiveCodecs(ctx, format, opts)
	if err != nil {
		return opts, err
	}
	if opts.EffectiveVideoEncoder == "" {
		opts.VideoCodec = resolved.VideoCodec
		opts.EffectiveVideoEncoder = resolved.EffectiveVideoEncoder
	}
	if opts.EffectiveAudioEncoder == "" {
		opts.AudioCodec = resolved.AudioCodec
		opts.EffectiveAudioEncoder = resolved.EffectiveAudioEncoder
	}
	return opts, nil
}

func resolveVideoCodec(ctx context.Context, format string, opts media.Options) media.CodecChoice {
	codec := media.ResolveVideoCodec(format, opts)
	if opts.EffectiveVideoEncoder != "" {
		codec.Encoder = opts.EffectiveVideoEncoder
	} else if encoder, ok := media.ResolveRuntimeCodecEncoder(ctx, codec); ok {
		codec.Encoder = encoder
	}
	return codec
}

func resolveAudioCodec(ctx context.Context, format string, opts media.Options) media.CodecChoice {
	codec := media.ResolveAudioCodec(format, opts)
	if opts.EffectiveAudioEncoder != "" {
		codec.Encoder = opts.EffectiveAudioEncoder
	} else if encoder, ok := media.ResolveRuntimeCodecEncoder(ctx, codec); ok {
		codec.Encoder = encoder
	}
	return codec
}

func appendVideoCodecArgs(args []string, format, preset string, codec media.CodecChoice, opts media.Options) []string {
	switch codec.ID {
	case "h264":
		args = append(args, "-c:v", codec.Encoder, "-profile:v", "baseline", "-pix_fmt", "yuv420p")
	case "h265":
		args = append(args, "-c:v", codec.Encoder, "-pix_fmt", "yuv420p")
		if format == "mp4" || format == "mov" {
			args = append(args, "-tag:v", "hvc1")
		}
	case "av1":
		args = appendAV1CodecArgs(args, preset, codec.Encoder, opts.VideoBitrate)
	case "vp9", "vp8", "mpeg4":
		args = append(args, "-c:v", codec.Encoder)
	}
	return args
}

func appendAV1CodecArgs(args []string, preset, encoder string, videoBitrate int) []string {
	args = append(args, "-c:v", encoder)
	switch encoder {
	case "libsvtav1":
		args = append(args, "-preset", av1PresetValue(preset, "10", "8", "6"))
		if videoBitrate != 0 {
			args = append(args, "-b:v", fmt.Sprintf("%dk", videoBitrate))
		} else {
			args = append(args, "-crf", av1PresetValue(preset, "38", "34", "30"))
		}
		args = append(args, "-pix_fmt", "yuv420p")
	case "librav1e":
		args = append(args, "-speed", av1PresetValue(preset, "10", "8", "6"))
		if videoBitrate != 0 {
			args = append(args, "-b:v", fmt.Sprintf("%dk", videoBitrate))
		} else {
			args = append(args, "-qp", av1PresetValue(preset, "140", "120", "100"))
		}
		args = append(args, "-pix_fmt", "yuv420p")
	case "libaom-av1":
		args = append(args, "-cpu-used", av1PresetValue(preset, "8", "6", "4"), "-row-mt", "1", "-threads", "0")
		if videoBitrate != 0 {
			args = append(args, "-b:v", fmt.Sprintf("%dk", videoBitrate))
		} else {
			args = append(args, "-crf", av1PresetValue(preset, "40", "36", "32"))
		}
		args = append(args, "-pix_fmt", "yuv420p")
	}
	return args
}

func av1PresetValue(preset, small, balanced, high string) string {
	switch preset {
	case "small":
		return small
	case "high":
		return high
	default:
		return balanced
	}
}

func appendAudioCodecArgs(args []string, codec media.CodecChoice) []string {
	if codec.ID == "" {
		return args
	}
	args = append(args, "-c:a", codec.Encoder)
	if codec.ID == "opus" {
		// libopus rejects layouts such as 5.1(side). Let FFmpeg remap them
		// to an Opus speaker layout before encoding.
		args = append(args, "-af", "aformat=channel_layouts=mono|stereo|3.0|quad|5.0|5.1|6.1|7.1")
	}
	return args
}

func svtEncoderForSource(ctx context.Context, path, format string, opts media.Options) (string, error) {
	info, err := media.Probe(ctx, path)
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	if err != nil || !info.HasVideo {
		// The worker will report an unreadable input as a conversion failure.
		return opts.EffectiveVideoEncoder, nil
	}
	width, height := info.VideoWidth, info.VideoHeight
	if opts.MaxHeight != 0 {
		height = max(2, min(height, opts.MaxHeight)/2*2)
		// The scale filter rounds its proportional width to an even number.
		width = int(math.Round(float64(width)*float64(height)/(2*float64(info.VideoHeight)))) * 2
	}
	const minSVTDimension = 64
	if width >= minSVTDimension && height >= minSVTDimension {
		return opts.EffectiveVideoEncoder, nil
	}
	encoders, err := media.AvailableEncoders(ctx)
	if err != nil {
		return "", err
	}
	delete(encoders, "libsvtav1")
	if alternate, ok := media.ResolveCodecEncoder(media.ResolveVideoCodec(format, opts), encoders); ok {
		return alternate, nil
	}
	return "", errors.New("AV1 output below 64 pixels in either dimension requires another AV1 encoder. Choose a different video codec")
}

func getFileDuration(ctx context.Context, source *os.File) float64 {
	cmd := exec.CommandContext(ctx, "ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", media.InputDescriptor)
	cmd.Stdin = source
	output, err := cmd.Output()
	if err != nil {
		return 0
	}
	durationStr := strings.TrimSpace(string(output))
	if durationStr == "" || durationStr == "N/A" {
		return 0
	}
	duration, _ := strconv.ParseFloat(durationStr, 64)
	return duration
}

func monitorProgress(ctx context.Context, reader io.Reader, st *store.Store, jobID string, totalDuration float64) {
	scanner := bufio.NewScanner(reader)
	for scanner.Scan() {
		key, value, ok := strings.Cut(scanner.Text(), "=")
		if !ok || (key != "out_time_us" && key != "out_time_ms") || totalDuration <= 0 {
			continue
		}
		elapsed, err := strconv.ParseInt(value, 10, 64)
		if err == nil && elapsed > 0 {
			percentage := min(99, float64(elapsed)/1_000_000/totalDuration*100)
			_ = st.UpdateJobProgress(ctx, jobID, int(percentage))
		}
	}
}

func (s *Service) cleanupWorker(ctx context.Context) {
	ticker := time.NewTicker(10 * time.Minute)
	defer ticker.Stop()
	for ctx.Err() == nil {
		if err := s.cleanupOutputs(ctx); err != nil && ctx.Err() == nil {
			log.Printf("clean up converted files: %v", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (s *Service) cleanupOutputs(ctx context.Context) error {
	retention, err := s.store.SettingInt64(ctx, "finished_file_retention_hours")
	if err != nil {
		return err
	}
	cutoff := time.Now().UTC().Add(-time.Duration(retention) * time.Hour)
	expired, err := s.store.ExpiredJobOutputs(ctx, cutoff)
	if err != nil {
		return err
	}
	for _, job := range expired {
		cleanup := artifacts.DeleteJobArtifacts(&job, s.cfg.ConvertedDir)
		if message := cleanup.ErrorString(); message != nil {
			log.Printf("clean up converted file for job %s: %s", job.ID, *message)
			continue
		}
		if err := s.store.ClearExpiredJobOutput(ctx, job.ID); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) event(ctx context.Context, level, kind string, actor, uploadID, jobID *string, message, ip, ua string, metadata *string) error {
	return s.store.AddEvent(ctx, store.Event{
		Level:        level,
		Kind:         kind,
		ActorUserID:  actor,
		UploadID:     uploadID,
		JobID:        jobID,
		Message:      message,
		MetadataJSON: metadata,
		IPAddress:    &ip,
		UserAgent:    &ua,
		CreatedAt:    time.Now().UTC(),
	})
}

func eventMetadata(value map[string]any) *string {
	data, err := json.Marshal(value)
	if err != nil {
		return nil
	}
	out := string(data)
	return &out
}

type cappedBuffer struct {
	buf bytes.Buffer
}

func (b *cappedBuffer) Write(p []byte) (int, error) {
	const max = 8192
	if b.buf.Len()+len(p) <= max {
		return b.buf.Write(p)
	}
	remaining := max - b.buf.Len()
	if remaining > 0 {
		_, _ = b.buf.Write(p[:remaining])
	}
	return len(p), nil
}

func (b *cappedBuffer) String() string {
	return b.buf.String()
}

func defaultInt(value, fallback int) int {
	if value == 0 {
		return fallback
	}
	return value
}

func truncate(value string, max int) string {
	if len(value) <= max {
		return value
	}
	return value[:max]
}
