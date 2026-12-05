package uploads

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/google/uuid"

	"github.com/kirari04/cloudconv/internal/artifacts"
	"github.com/kirari04/cloudconv/internal/auth"
	"github.com/kirari04/cloudconv/internal/config"
	"github.com/kirari04/cloudconv/internal/media"
	"github.com/kirari04/cloudconv/internal/store"
)

type Service struct {
	cfg   config.Config
	store *store.Store

	admission sync.Mutex
	locksMu   sync.Mutex
	locks     map[string]*uploadLock
}

type uploadLock struct {
	mu   sync.Mutex
	refs int
}

type InitiateRequest struct {
	Filename string `json:"filename"`
	Size     int64  `json:"size"`
	MIME     string `json:"mime"`
}

type InitiateResponse struct {
	UploadID       string `json:"uploadId"`
	ChunkSizeBytes int64  `json:"chunkSizeBytes"`
	ChunkCount     int    `json:"chunkCount"`
	MissingChunks  []int  `json:"missingChunks"`
	Token          string `json:"token,omitempty"`
}

type CompleteRequest struct {
	TargetFormat string        `json:"targetFormat"`
	Preset       string        `json:"preset"`
	Options      media.Options `json:"options"`
}

type AdminCancelResult struct {
	Upload           *store.Upload `json:"upload"`
	CanceledJobIDs   []string      `json:"canceledJobIds"`
	ArtifactsDeleted bool          `json:"artifactsDeleted"`
	ArtifactError    *string       `json:"artifactError"`
}

type AdminJobCancelFunc func(ctx context.Context, jobID, adminUserID, note string) (*store.Job, error)

func New(cfg config.Config, s *store.Store) *Service {
	return &Service{cfg: cfg, store: s, locks: make(map[string]*uploadLock)}
}

func (u *Service) lockUpload(id string) func() {
	u.locksMu.Lock()
	lock := u.locks[id]
	if lock == nil {
		lock = &uploadLock{}
		u.locks[id] = lock
	}
	lock.refs++
	u.locksMu.Unlock()
	lock.mu.Lock()
	return func() {
		lock.mu.Unlock()
		u.locksMu.Lock()
		lock.refs--
		if lock.refs == 0 {
			delete(u.locks, id)
		}
		u.locksMu.Unlock()
	}
}

func (u *Service) Initiate(ctx context.Context, req InitiateRequest, user *store.User, ip, userAgent string) (InitiateResponse, error) {
	req.Filename = sanitizeFilename(req.Filename)
	if req.Filename == "" {
		return InitiateResponse{}, errors.New("filename is required")
	}
	u.admission.Lock()
	defer u.admission.Unlock()
	if err := u.checkAdmission(ctx, req.Size, user, ip); err != nil {
		return InitiateResponse{}, err
	}
	chunkSize, err := u.store.SettingInt64(ctx, "chunk_size_bytes")
	if err != nil {
		return InitiateResponse{}, err
	}
	if chunkSize <= 0 {
		chunkSize = 16 * 1024 * 1024
	}
	chunkCount := 1 + (req.Size-1)/chunkSize
	// Both upload responses enumerate missing chunks. Bound the allocation even
	// when an administrator configures very small chunks.
	if chunkCount > 1_000_000 {
		return InitiateResponse{}, errors.New("file requires too many upload chunks")
	}
	var owner *string
	var tokenPlain string
	var tokenHash *string
	if user != nil {
		owner = &user.ID
	} else {
		plain, hash := auth.NewAnonymousToken()
		tokenPlain = plain
		tokenHash = &hash
	}
	now := time.Now().UTC()
	upload := store.Upload{
		ID:                 uuid.NewString(),
		OwnerUserID:        owner,
		AnonymousTokenHash: tokenHash,
		OriginalFilename:   req.Filename,
		SizeBytes:          req.Size,
		BytesReceived:      0,
		ChunkSizeBytes:     chunkSize,
		ChunkCount:         int(chunkCount),
		Status:             "uploading",
		IPAddress:          ip,
		UserAgent:          userAgent,
		CreatedAt:          now,
		UpdatedAt:          now,
		ExpiresAt:          now.Add(24 * time.Hour),
	}
	uploadPath := filepath.Join(u.cfg.UploadDir, upload.ID)
	if err := os.MkdirAll(filepath.Join(uploadPath, "chunks"), 0755); err != nil {
		return InitiateResponse{}, err
	}
	if err := u.store.CreateUpload(ctx, upload); err != nil {
		_ = os.RemoveAll(uploadPath)
		return InitiateResponse{}, err
	}
	_ = u.event(ctx, "info", "upload.created", nil, &upload.ID, nil, "upload session created", ip, userAgent)
	return InitiateResponse{
		UploadID:       upload.ID,
		ChunkSizeBytes: chunkSize,
		ChunkCount:     int(chunkCount),
		MissingChunks:  rangeInts(int(chunkCount)),
		Token:          tokenPlain,
	}, nil
}

func (u *Service) SaveChunk(ctx context.Context, uploadID string, index int, body io.Reader, contentLength int64, contentRange, shaHeader string, user *store.User, token string) error {
	dst, expectedSize, err := u.prepareChunk(ctx, uploadID, index, contentLength, contentRange, user, token)
	if err != nil {
		return err
	}
	path := dst.Name()
	committed := false
	defer func() {
		if !committed {
			_ = os.Remove(path)
		}
	}()

	hasher := sha256.New()
	reader := &activityReader{
		r:        body,
		interval: 30 * time.Second,
		touch: func() {
			_ = u.store.TouchUpload(ctx, uploadID)
		},
	}
	written, copyErr := io.CopyN(io.MultiWriter(dst, hasher), reader, expectedSize)
	if copyErr == nil {
		// Check for overlong requests without overflowing when expectedSize is MaxInt64.
		var extra [1]byte
		if _, err := io.ReadFull(reader, extra[:]); !errors.Is(err, io.EOF) {
			if err == nil {
				copyErr = errors.New("chunk body size did not match expected size")
			} else {
				copyErr = err
			}
		}
	}
	closeErr := dst.Close()
	if copyErr != nil && !errors.Is(copyErr, io.EOF) {
		return copyErr
	}
	if written != expectedSize {
		return errors.New("chunk body size did not match expected size")
	}
	if closeErr != nil {
		return closeErr
	}
	sum := base64.RawURLEncoding.EncodeToString(hasher.Sum(nil))
	if shaHeader != "" && !equalHash(shaHeader, sum) {
		return errors.New("chunk checksum mismatch")
	}

	unlock := u.lockUpload(uploadID)
	defer unlock()
	previous, err := u.store.UpdateUploadChunk(ctx, uploadID, store.UploadChunk{
		UploadID:   uploadID,
		Index:      index,
		SizeBytes:  expectedSize,
		SHA256:     &sum,
		Path:       path,
		ReceivedAt: time.Now().UTC(),
	})
	if errors.Is(err, store.ErrTerminalState) {
		return errors.New("upload is not accepting chunks")
	}
	if err != nil {
		return err
	}
	committed = true
	if previous != "" && previous != path && filepath.Dir(previous) == filepath.Dir(path) {
		_ = os.Remove(previous)
	}
	return nil
}

func (u *Service) prepareChunk(ctx context.Context, uploadID string, index int, contentLength int64, contentRange string, user *store.User, token string) (*os.File, int64, error) {
	unlock := u.lockUpload(uploadID)
	defer unlock()
	upload, err := u.store.UploadByID(ctx, uploadID)
	if err != nil {
		return nil, 0, err
	}
	if err := AuthorizeUpload(upload, user, token); err != nil {
		return nil, 0, err
	}
	if upload.Status != "uploading" {
		return nil, 0, errors.New("upload is not accepting chunks")
	}
	if err := u.expireIfInactive(ctx, upload); err != nil {
		return nil, 0, err
	}
	if upload.Status == "canceled" {
		return nil, 0, errors.New("upload session expired due to inactivity")
	}
	if index < 0 || index >= upload.ChunkCount {
		return nil, 0, errors.New("chunk index out of range")
	}
	if contentRange == "" {
		return nil, 0, errors.New("Content-Range is required")
	}
	start, end, total, err := parseContentRange(contentRange)
	if err != nil {
		return nil, 0, err
	}
	if total != upload.SizeBytes {
		return nil, 0, errors.New("Content-Range total does not match upload size")
	}
	expectedStart := int64(index) * upload.ChunkSizeBytes
	expectedSize := min(upload.ChunkSizeBytes, upload.SizeBytes-expectedStart)
	if start != expectedStart || end-start+1 != expectedSize {
		return nil, 0, errors.New("Content-Range does not match chunk index")
	}
	if contentLength >= 0 && contentLength != expectedSize {
		return nil, 0, errors.New("chunk size does not match Content-Range")
	}
	if err := u.store.TouchUpload(ctx, uploadID); err != nil {
		return nil, 0, err
	}
	chunkDir := filepath.Join(u.cfg.UploadDir, upload.ID, "chunks")
	if err := os.MkdirAll(chunkDir, 0755); err != nil {
		return nil, 0, err
	}
	dst, err := os.CreateTemp(chunkDir, fmt.Sprintf("%06d-*.part", index))
	return dst, expectedSize, err
}

func (u *Service) Status(ctx context.Context, uploadID string, user *store.User, token string) (*store.Upload, []int, error) {
	unlock := u.lockUpload(uploadID)
	defer unlock()
	upload, err := u.store.UploadByID(ctx, uploadID)
	if err != nil {
		return nil, nil, err
	}
	if err := AuthorizeUpload(upload, user, token); err != nil {
		return nil, nil, err
	}
	if err := u.expireIfInactive(ctx, upload); err != nil {
		return nil, nil, err
	}
	if upload.Status == "complete" || upload.Status == "expired" {
		return upload, []int{}, nil
	}
	if upload.Status == "assembling" || upload.Status == "error" {
		if err := u.store.ResetUploadAssembly(ctx, upload.ID); err != nil {
			return nil, nil, err
		}
		upload, err = u.store.UploadByID(ctx, uploadID)
		if err != nil {
			return nil, nil, err
		}
	}
	chunks, missing, err := u.availableChunks(ctx, upload)
	if err == nil && upload.Status == "uploading" {
		upload.BytesReceived = 0
		for _, chunk := range chunks {
			upload.BytesReceived += chunk.SizeBytes
		}
	}
	return upload, missing, err
}

// availableChunks checks both the metadata and the files so interrupted writes
// and lost or truncated files can be repaired through the resumable upload API.
func (u *Service) availableChunks(ctx context.Context, upload *store.Upload) ([]store.UploadChunk, []int, error) {
	chunks, err := u.store.Chunks(ctx, upload.ID)
	if err != nil {
		return nil, nil, err
	}
	available := make([]store.UploadChunk, 0, len(chunks))
	missing := make([]int, 0)
	pos := 0
	for index := 0; index < upload.ChunkCount; index++ {
		for pos < len(chunks) && chunks[pos].Index < index {
			pos++
		}
		if pos >= len(chunks) || chunks[pos].Index != index {
			missing = append(missing, index)
			continue
		}
		chunk := chunks[pos]
		stat, err := os.Stat(chunk.Path)
		expectedSize := min(upload.ChunkSizeBytes, upload.SizeBytes-int64(index)*upload.ChunkSizeBytes)
		switch {
		case errors.Is(err, os.ErrNotExist), err == nil && (!stat.Mode().IsRegular() || stat.Size() != expectedSize || chunk.SizeBytes != expectedSize):
			missing = append(missing, index)
		case err != nil:
			return nil, nil, err
		default:
			available = append(available, chunk)
		}
	}
	return available, missing, nil
}

func (u *Service) Assemble(ctx context.Context, uploadID string, user *store.User, token string) (*store.Upload, media.ProbeInfo, error) {
	unlock := u.lockUpload(uploadID)
	defer unlock()
	upload, err := u.store.UploadByID(ctx, uploadID)
	if err != nil {
		return nil, media.ProbeInfo{}, err
	}
	if err := AuthorizeUpload(upload, user, token); err != nil {
		return nil, media.ProbeInfo{}, err
	}
	if err := u.expireIfInactive(ctx, upload); err != nil {
		return nil, media.ProbeInfo{}, err
	}
	switch upload.Status {
	case "complete":
		if upload.SourcePath == nil {
			return nil, media.ProbeInfo{}, errors.New("upload source is unavailable")
		}
		if _, err := os.Stat(*upload.SourcePath); err == nil {
			info, err := media.Probe(ctx, *upload.SourcePath)
			if err != nil {
				return nil, info, err
			}
			return upload, info, nil
		} else if !errors.Is(err, os.ErrNotExist) {
			return nil, media.ProbeInfo{}, err
		}
		// Older converters deleted the source after a job finished. Recover the
		// source from retained chunks when possible.
	case "uploading", "assembling", "error":
		// Older versions could leave interrupted uploads in assembling or error.
	default:
		return nil, media.ProbeInfo{}, errors.New("upload is not available for completion")
	}

	chunks, missing, err := u.availableChunks(ctx, upload)
	if err != nil {
		return nil, media.ProbeInfo{}, err
	}
	if len(missing) > 0 {
		if upload.Status == "assembling" || upload.Status == "error" {
			if err := u.store.ResetUploadAssembly(ctx, uploadID); err != nil {
				return nil, media.ProbeInfo{}, err
			}
		}
		return nil, media.ProbeInfo{}, fmt.Errorf("upload has %d missing chunks", len(missing))
	}
	if err := u.store.BeginUploadAssembly(ctx, uploadID); err != nil {
		return nil, media.ProbeInfo{}, err
	}
	complete := false
	defer func() {
		if !complete {
			_ = u.store.ResetUploadAssembly(context.WithoutCancel(ctx), uploadID)
		}
	}()

	uploadDir := filepath.Join(u.cfg.UploadDir, uploadID)
	assembledPath := filepath.Join(uploadDir, "source-"+uuid.NewString()+filepath.Ext(upload.OriginalFilename))
	out, err := os.OpenFile(assembledPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return nil, media.ProbeInfo{}, err
	}
	defer func() {
		if !complete {
			_ = os.Remove(assembledPath)
		}
	}()
	copyErr := copyChunks(ctx, out, chunks)
	closeErr := out.Close()
	if copyErr != nil {
		return nil, media.ProbeInfo{}, copyErr
	}
	if closeErr != nil {
		return nil, media.ProbeInfo{}, closeErr
	}
	info, err := media.Probe(ctx, assembledPath)
	if err != nil {
		return nil, info, err
	}
	if err := u.store.CompleteUpload(ctx, uploadID, assembledPath, info.MediaType, info.DetectedMIME); err != nil {
		return nil, info, err
	}
	complete = true
	_ = os.RemoveAll(filepath.Join(uploadDir, "chunks"))
	fresh, err := u.store.UploadByID(ctx, uploadID)
	if err != nil {
		return nil, info, err
	}
	_ = u.event(ctx, "info", "upload.completed", nil, &upload.ID, nil, "upload assembled and probed", upload.IPAddress, upload.UserAgent)
	return fresh, info, nil
}

func copyChunks(ctx context.Context, out io.Writer, chunks []store.UploadChunk) error {
	for _, chunk := range chunks {
		if err := ctx.Err(); err != nil {
			return err
		}
		in, err := os.Open(chunk.Path)
		if err != nil {
			return err
		}
		written, copyErr := io.Copy(out, in)
		closeErr := in.Close()
		if copyErr != nil {
			return copyErr
		}
		if closeErr != nil {
			return closeErr
		}
		if written != chunk.SizeBytes {
			return fmt.Errorf("chunk %d body size did not match expected size", chunk.Index)
		}
	}
	return nil
}

func (u *Service) CreateCompletedUpload(ctx context.Context, filename, path string, size int64, user *store.User, tokenHash *string, ip, userAgent string, info media.ProbeInfo) (*store.Upload, error) {
	u.admission.Lock()
	defer u.admission.Unlock()
	if err := u.checkAdmission(ctx, size, user, ip); err != nil {
		return nil, err
	}

	var owner *string
	if user != nil {
		owner = &user.ID
	}
	now := time.Now().UTC()
	upload := store.Upload{
		ID:                 uuid.NewString(),
		OwnerUserID:        owner,
		AnonymousTokenHash: tokenHash,
		OriginalFilename:   sanitizeFilename(filename),
		SourcePath:         &path,
		MediaType:          &info.MediaType,
		DetectedMIME:       &info.DetectedMIME,
		SizeBytes:          size,
		BytesReceived:      size,
		ChunkSizeBytes:     size,
		ChunkCount:         1,
		Status:             "complete",
		IPAddress:          ip,
		UserAgent:          userAgent,
		CreatedAt:          now,
		UpdatedAt:          now,
		ExpiresAt:          now.Add(24 * time.Hour),
	}
	if err := u.store.CreateUpload(ctx, upload); err != nil {
		return nil, err
	}
	return &upload, nil
}

func (u *Service) AdminCancel(ctx context.Context, uploadID, adminUserID, note string, cancelJob AdminJobCancelFunc) (AdminCancelResult, error) {
	unlock := u.lockUpload(uploadID)
	defer unlock()
	upload, err := u.store.BeginAdminUploadCancel(ctx, uploadID, adminUserID, note)
	if err != nil {
		return AdminCancelResult{}, err
	}
	jobs, err := u.store.JobsByUploadID(ctx, uploadID)
	if err != nil {
		return AdminCancelResult{}, err
	}
	canceledJobIDs := make([]string, 0)
	for _, job := range jobs {
		if job.Status != "queued" && job.Status != "converting" {
			continue
		}
		if cancelJob == nil {
			return AdminCancelResult{}, errors.New("cannot clean up an upload with active jobs")
		}
		if _, err := cancelJob(ctx, job.ID, adminUserID, note); err != nil {
			if errors.Is(err, store.ErrTerminalState) {
				continue
			}
			return AdminCancelResult{}, err
		}
		canceledJobIDs = append(canceledJobIDs, job.ID)
	}
	cleanup := artifacts.DeleteUploadArtifacts(upload, u.cfg.UploadDir)
	artifactError := cleanup.ErrorString()
	if err := u.store.RecordUploadArtifactCleanup(context.WithoutCancel(ctx), uploadID, artifactError); err != nil {
		return AdminCancelResult{}, err
	}
	updated, err := u.store.UploadByID(ctx, uploadID)
	if err != nil {
		return AdminCancelResult{}, err
	}
	metadata := uploadEventMetadata(map[string]any{
		"adminUserId":    adminUserID,
		"note":           note,
		"canceledJobIds": canceledJobIDs,
		"deleted":        cleanup.Deleted,
		"errors":         cleanup.Errors,
	})
	_ = u.store.AddEvent(ctx, store.Event{
		Level:        "info",
		Kind:         "upload.canceled",
		ActorUserID:  &adminUserID,
		UploadID:     &upload.ID,
		Message:      "upload canceled by admin",
		MetadataJSON: metadata,
		IPAddress:    &upload.IPAddress,
		UserAgent:    &upload.UserAgent,
		CreatedAt:    time.Now().UTC(),
	})
	return AdminCancelResult{
		Upload:           updated,
		CanceledJobIDs:   canceledJobIDs,
		ArtifactsDeleted: artifactError == nil,
		ArtifactError:    artifactError,
	}, nil
}

func AuthorizeUpload(upload *store.Upload, user *store.User, token string) error {
	if upload.OwnerUserID != nil {
		if user == nil {
			return errors.New("login is required")
		}
		if user.Role == "admin" || *upload.OwnerUserID == user.ID {
			return nil
		}
		return errors.New("upload is not accessible")
	}
	if upload.AnonymousTokenHash == nil {
		return errors.New("upload is not accessible")
	}
	if token == "" {
		return errors.New("upload token is required")
	}
	if auth.HashToken(token) != *upload.AnonymousTokenHash {
		return errors.New("invalid upload token")
	}
	return nil
}

func TokenFromRequest(r *http.Request) string {
	if token := r.Header.Get("X-CloudConv-Token"); token != "" {
		return token
	}
	if token := r.URL.Query().Get("token"); token != "" {
		return token
	}
	return ""
}

func (u *Service) checkAdmission(ctx context.Context, size int64, user *store.User, ip string) error {
	if size <= 0 {
		return errors.New("file size must be greater than zero")
	}
	publicEnabled, err := u.store.SettingBool(ctx, "public_uploads_enabled")
	if err != nil {
		return err
	}
	if !publicEnabled && user == nil {
		return errors.New("login is required before uploading")
	}
	maxUpload, err := u.store.SettingInt64(ctx, "max_upload_bytes")
	if err != nil {
		return err
	}
	if size > maxUpload {
		return fmt.Errorf("file exceeds maximum upload size of %d bytes", maxUpload)
	}
	return u.checkLimits(ctx, ip)
}

func (u *Service) checkLimits(ctx context.Context, ip string) error {
	if err := u.cancelInactiveUploads(ctx); err != nil {
		return err
	}
	queueDepth, err := u.store.CountJobsByStatus(ctx, "queued", "converting")
	if err != nil {
		return err
	}
	maxQueue, err := u.store.SettingInt64(ctx, "max_queue_depth")
	if err != nil {
		return err
	}
	if int64(queueDepth) >= maxQueue {
		return errors.New("conversion queue is currently full")
	}
	maxActive, err := u.store.SettingInt64(ctx, "max_active_uploads_per_ip")
	if err != nil {
		return err
	}
	cutoff, err := u.inactivityCutoff(ctx)
	if err != nil {
		return err
	}
	active, err := u.store.CountActiveUploadsByIP(ctx, ip, cutoff)
	if err != nil {
		return err
	}
	if int64(active) >= maxActive {
		return errors.New("too many active uploads from this IP")
	}
	maxStarts, err := u.store.SettingInt64(ctx, "max_upload_starts_per_ip_per_hour")
	if err != nil {
		return err
	}
	starts, err := u.store.CountUploadsByIPSince(ctx, ip, time.Now().UTC().Add(-time.Hour))
	if err != nil {
		return err
	}
	if int64(starts) >= maxStarts {
		return errors.New("too many upload starts from this IP")
	}
	maxJobs, err := u.store.SettingInt64(ctx, "max_jobs_per_ip_per_day")
	if err != nil {
		return err
	}
	jobs, err := u.store.CountJobsByIPSince(ctx, ip, time.Now().UTC().Add(-24*time.Hour))
	if err != nil {
		return err
	}
	if int64(jobs) >= maxJobs {
		return errors.New("daily conversion limit reached for this IP")
	}
	minFree, err := u.store.SettingInt64(ctx, "min_free_disk_bytes")
	if err != nil {
		return err
	}
	free, err := freeBytes(u.cfg.UploadDir)
	if err != nil {
		return err
	}
	if free < minFree {
		return errors.New("server is low on available disk space")
	}
	return nil
}

func (u *Service) RunCleanup(ctx context.Context) {
	ticker := time.NewTicker(10 * time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if err := u.cancelInactiveUploads(ctx); err != nil {
				log.Printf("cancel inactive uploads: %v", err)
			}
			if err := u.cleanupExpiredUploads(ctx, time.Now().UTC()); err != nil {
				log.Printf("clean up expired uploads: %v", err)
			}
			if err := u.store.CleanupSessions(ctx); err != nil {
				log.Printf("clean up expired sessions: %v", err)
			}
		}
	}
}

func (u *Service) cancelInactiveUploads(ctx context.Context) error {
	cutoff, err := u.inactivityCutoff(ctx)
	if err != nil {
		return err
	}
	ids, err := u.store.InactiveUploadIDs(ctx, cutoff)
	if err != nil {
		return err
	}
	for _, id := range ids {
		unlock := u.lockUpload(id)
		_, err := u.cancelInactiveUpload(ctx, id, cutoff)
		unlock()
		if err != nil {
			return err
		}
	}
	return nil
}

func (u *Service) expireIfInactive(ctx context.Context, upload *store.Upload) error {
	if upload.Status != "uploading" {
		return nil
	}
	cutoff, err := u.inactivityCutoff(ctx)
	if err != nil {
		return err
	}
	if !upload.UpdatedAt.Before(cutoff) {
		return nil
	}

	canceled, err := u.cancelInactiveUpload(ctx, upload.ID, cutoff)
	if err != nil {
		return err
	}
	if canceled != nil {
		*upload = *canceled
	} else {
		// A parallel chunk's heartbeat may have refreshed the session.
		fresh, err := u.store.UploadByID(ctx, upload.ID)
		if err != nil {
			return err
		}
		*upload = *fresh
	}
	return nil
}

func (u *Service) cancelInactiveUpload(ctx context.Context, uploadID string, cutoff time.Time) (*store.Upload, error) {
	upload, err := u.store.CancelInactiveUpload(ctx, uploadID, cutoff)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	updated, err := u.cleanUploadArtifacts(ctx, upload)
	if err != nil {
		return nil, err
	}
	_ = u.event(ctx, "info", "upload.canceled", upload.OwnerUserID, &upload.ID, nil, "upload canceled after inactivity", upload.IPAddress, upload.UserAgent)
	return updated, nil
}

func (u *Service) cleanupExpiredUploads(ctx context.Context, now time.Time) error {
	retentionHours, err := u.store.SettingInt64(ctx, "failed_upload_retention_hours")
	if err != nil {
		return err
	}
	if retentionHours < 1 {
		retentionHours = 24
	}
	failedBefore := now.Add(-boundedDuration(retentionHours, time.Hour))
	ids, err := u.store.ExpirableUploadIDs(ctx, now, failedBefore)
	if err != nil {
		return err
	}
	var cleanupErr error
	for _, id := range ids {
		unlock := u.lockUpload(id)
		err := u.cleanupExpiredUpload(ctx, id, now, failedBefore)
		unlock()
		cleanupErr = errors.Join(cleanupErr, err)
	}
	return cleanupErr
}

func (u *Service) cleanupExpiredUpload(ctx context.Context, id string, now, failedBefore time.Time) error {
	upload, err := u.store.ExpireUpload(ctx, id, now, failedBefore)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if upload.ArtifactsDeletedAt == nil {
		upload, err = u.cleanUploadArtifacts(ctx, upload)
		if err != nil {
			return err
		}
		if upload.ArtifactError != nil {
			return fmt.Errorf("upload %s: %s", id, *upload.ArtifactError)
		}
	}
	return u.store.DeleteExpiredUploadWithoutJobs(ctx, id)
}

func (u *Service) cleanUploadArtifacts(ctx context.Context, upload *store.Upload) (*store.Upload, error) {
	cleanup := artifacts.DeleteUploadArtifacts(upload, u.cfg.UploadDir)
	if err := u.store.RecordUploadArtifactCleanup(context.WithoutCancel(ctx), upload.ID, cleanup.ErrorString()); err != nil {
		return nil, err
	}
	return u.store.UploadByID(ctx, upload.ID)
}

func (u *Service) inactivityCutoff(ctx context.Context) (time.Time, error) {
	minutes, err := u.store.SettingInt64(ctx, "upload_inactivity_timeout_minutes")
	if err != nil {
		return time.Time{}, err
	}
	if minutes < 1 {
		minutes = 30
	}
	return time.Now().UTC().Add(-boundedDuration(minutes, time.Minute)), nil
}

func boundedDuration(value int64, unit time.Duration) time.Duration {
	return time.Duration(min(value, math.MaxInt64/int64(unit))) * unit
}

func (u *Service) event(ctx context.Context, level, kind string, actor, uploadID, jobID *string, message, ip, ua string) error {
	return u.store.AddEvent(ctx, store.Event{
		Level:       level,
		Kind:        kind,
		ActorUserID: actor,
		UploadID:    uploadID,
		JobID:       jobID,
		Message:     message,
		IPAddress:   &ip,
		UserAgent:   &ua,
		CreatedAt:   time.Now().UTC(),
	})
}

func uploadEventMetadata(value map[string]any) *string {
	data, err := json.Marshal(value)
	if err != nil {
		return nil
	}
	out := string(data)
	return &out
}

var contentRangeRE = regexp.MustCompile(`^bytes (\d+)-(\d+)/(\d+)$`)

func parseContentRange(value string) (int64, int64, int64, error) {
	matches := contentRangeRE.FindStringSubmatch(value)
	if len(matches) != 4 {
		return 0, 0, 0, errors.New("invalid Content-Range")
	}
	start, startErr := strconv.ParseInt(matches[1], 10, 64)
	end, endErr := strconv.ParseInt(matches[2], 10, 64)
	total, totalErr := strconv.ParseInt(matches[3], 10, 64)
	if startErr != nil || endErr != nil || totalErr != nil || end < start || total <= end {
		return 0, 0, 0, errors.New("invalid Content-Range bounds")
	}
	return start, end, total, nil
}

func equalHash(header, rawURLEncoded string) bool {
	normalized := strings.TrimSpace(header)
	if normalized == rawURLEncoded {
		return true
	}
	if strings.HasPrefix(normalized, "sha256=") {
		normalized = strings.TrimPrefix(normalized, "sha256=")
	}
	if normalized == rawURLEncoded {
		return true
	}
	decoded, err := base64.StdEncoding.DecodeString(normalized)
	if err == nil {
		return base64.RawURLEncoding.EncodeToString(decoded) == rawURLEncoded
	}
	return false
}

func rangeInts(n int) []int {
	out := make([]int, n)
	for i := range out {
		out[i] = i
	}
	return out
}

func sanitizeFilename(name string) string {
	name = filepath.Base(name)
	name = strings.TrimSpace(name)
	if name == "." || name == "/" {
		return ""
	}
	name = strings.Map(func(r rune) rune {
		if r == '/' || r == '\\' || r == 0 {
			return -1
		}
		return r
	}, name)
	return name
}

func freeBytes(path string) (int64, error) {
	if err := os.MkdirAll(path, 0755); err != nil {
		return 0, err
	}
	var stat syscall.Statfs_t
	if err := syscall.Statfs(path, &stat); err != nil {
		return 0, err
	}
	return int64(stat.Bavail) * int64(stat.Bsize), nil
}

type activityReader struct {
	r        io.Reader
	interval time.Duration
	last     time.Time
	touch    func()
}

func (r *activityReader) Read(p []byte) (int, error) {
	n, err := r.r.Read(p)
	if n > 0 && (r.last.IsZero() || time.Since(r.last) >= r.interval) {
		r.last = time.Now()
		r.touch()
	}
	return n, err
}
