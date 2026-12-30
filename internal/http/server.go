package http

import (
	"bytes"
	"context"
	"crypto/subtle"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"math"
	"mime"
	"mime/multipart"
	stdhttp "net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"
	"github.com/google/uuid"

	"github.com/kirari04/cloudconv/internal/auth"
	"github.com/kirari04/cloudconv/internal/config"
	"github.com/kirari04/cloudconv/internal/jobs"
	"github.com/kirari04/cloudconv/internal/media"
	"github.com/kirari04/cloudconv/internal/store"
	"github.com/kirari04/cloudconv/internal/uploads"
)

type Server struct {
	cfg           config.Config
	store         *store.Store
	auth          *auth.Service
	uploads       *uploads.Service
	jobs          *jobs.Service
	legacyMu      sync.Mutex
	legacyJobs    map[string]legacyJob
	legacySweepAt time.Time
	usersMu       sync.Mutex
}

type legacyJob struct {
	jobID     string
	token     string
	ownerID   string
	expiresAt time.Time
	busy      bool
}

type contextKey string

const sessionKey contextKey = "session"

func New(cfg config.Config, st *store.Store, authSvc *auth.Service, uploadSvc *uploads.Service, jobSvc *jobs.Service) *Server {
	return &Server{
		cfg:        cfg,
		store:      st,
		auth:       authSvc,
		uploads:    uploadSvc,
		jobs:       jobSvc,
		legacyJobs: make(map[string]legacyJob),
	}
}

func (s *Server) Routes() stdhttp.Handler {
	r := chi.NewRouter()
	r.Use(middleware.RequestID)
	r.Use(middleware.Recoverer)
	r.Use(s.sessionMiddleware)
	r.Use(s.csrfMiddleware)

	r.Get("/api/config", s.configHandler)
	r.Post("/api/setup", s.setupHandler)
	r.Post("/api/auth/login", s.loginHandler)
	r.Post("/api/auth/logout", s.logoutHandler)
	r.Get("/api/auth/session", s.sessionHandler)

	r.Post("/api/uploads", s.initiateUploadHandler)
	r.Get("/api/uploads/{uploadId}", s.uploadStatusHandler)
	r.Put("/api/uploads/{uploadId}/chunks/{chunkIndex}", s.chunkUploadHandler)
	r.Post("/api/uploads/{uploadId}/complete", s.completeUploadHandler)
	r.Get("/api/jobs/{jobId}", s.jobStatusHandler)
	r.Post("/api/jobs/{jobId}/cancel", s.cancelJobHandler)
	r.Get("/download/{jobId}", s.downloadHandler)

	r.Post("/api/uploads/initiate", s.legacyInitiateHandler)
	r.Post("/api/uploads/{uploadId}", s.legacyUploadHandler)
	r.Get("/api/uploads/{uploadId}/status", s.legacyStatusHandler)

	r.Route("/api/admin", func(r chi.Router) {
		r.Use(s.adminOnly)
		r.Get("/summary", s.adminSummaryHandler)
		r.Get("/jobs", s.adminJobsHandler)
		r.Post("/jobs/{jobId}/cancel", s.adminCancelJobHandler)
		r.Delete("/jobs/{jobId}", s.adminRemoveJobHandler)
		r.Get("/uploads", s.adminUploadsHandler)
		r.Post("/uploads/{uploadId}/cancel", s.adminCancelUploadHandler)
		r.Get("/events", s.adminEventsHandler)
		r.Get("/settings", s.adminSettingsHandler)
		r.Patch("/settings", s.adminPatchSettingsHandler)
		r.Get("/users", s.adminUsersHandler)
		r.Post("/users", s.adminCreateUserHandler)
		r.Patch("/users/{userId}", s.adminPatchUserHandler)
		r.Post("/users/{userId}/reset-password", s.adminResetPasswordHandler)
		r.Delete("/users/{userId}", s.adminDeleteUserHandler)
	})

	r.Get("/audio", redirectHome)
	r.Get("/image", redirectHome)
	r.Get("/*", s.spaHandler)
	return r
}

func redirectHome(w stdhttp.ResponseWriter, r *stdhttp.Request) {
	stdhttp.Redirect(w, r, "/", stdhttp.StatusFound)
}

func (s *Server) sessionMiddleware(next stdhttp.Handler) stdhttp.Handler {
	return stdhttp.HandlerFunc(func(w stdhttp.ResponseWriter, r *stdhttp.Request) {
		current, err := s.auth.Current(r.Context(), r)
		if err != nil {
			writeError(w, 500, "could not load session")
			return
		}
		ctx := context.WithValue(r.Context(), sessionKey, current)
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

func (s *Server) csrfMiddleware(next stdhttp.Handler) stdhttp.Handler {
	return stdhttp.HandlerFunc(func(w stdhttp.ResponseWriter, r *stdhttp.Request) {
		if r.Method == stdhttp.MethodGet || r.Method == stdhttp.MethodHead || r.Method == stdhttp.MethodOptions {
			next.ServeHTTP(w, r)
			return
		}
		if r.URL.Path == "/api/auth/login" || r.URL.Path == "/api/setup" {
			next.ServeHTTP(w, r)
			return
		}
		current := currentSession(r)
		if current.User != nil {
			if r.Header.Get("X-CSRF-Token") != current.CSRF {
				writeError(w, stdhttp.StatusForbidden, "invalid CSRF token")
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) adminOnly(next stdhttp.Handler) stdhttp.Handler {
	return stdhttp.HandlerFunc(func(w stdhttp.ResponseWriter, r *stdhttp.Request) {
		current := currentSession(r)
		if current.User == nil || current.User.Role != "admin" {
			writeError(w, stdhttp.StatusForbidden, "admin access required")
			return
		}
		next.ServeHTTP(w, r)
	})
}

func currentSession(r *stdhttp.Request) *auth.SessionUser {
	current, ok := r.Context().Value(sessionKey).(*auth.SessionUser)
	if !ok || current == nil {
		return &auth.SessionUser{}
	}
	return current
}

func (s *Server) configHandler(w stdhttp.ResponseWriter, r *stdhttp.Request) {
	settings, err := s.store.Settings(r.Context())
	if err != nil {
		writeError(w, 500, "could not load settings")
		return
	}
	setupNeeded, err := s.auth.SetupNeeded(r.Context())
	if err != nil {
		writeError(w, 500, "could not check setup state")
		return
	}
	public := map[string]string{
		"public_uploads_enabled": settings["public_uploads_enabled"],
		"max_upload_bytes":       settings["max_upload_bytes"],
		"chunk_size_bytes":       settings["chunk_size_bytes"],
		// The converter paces itself to these instead of discovering limits by failing.
		"max_active_uploads_per_ip":     settings["max_active_uploads_per_ip"],
		"finished_file_retention_hours": settings["finished_file_retention_hours"],
	}
	writeJSON(w, 200, map[string]any{
		"catalog":     media.RuntimeCatalog(r.Context()),
		"settings":    public,
		"setupNeeded": setupNeeded,
		"auth":        currentSession(r),
	})
}

func (s *Server) setupHandler(w stdhttp.ResponseWriter, r *stdhttp.Request) {
	needed, err := s.auth.SetupNeeded(r.Context())
	if err != nil {
		writeError(w, 500, "could not check setup state")
		return
	}
	if !needed {
		writeError(w, 409, "setup has already been completed")
		return
	}
	var body struct {
		Email      string `json:"email"`
		Password   string `json:"password"`
		SetupToken string `json:"setupToken"`
	}
	if err := readJSON(r, &body); err != nil {
		writeError(w, 400, err.Error())
		return
	}
	if body.SetupToken == "" {
		body.SetupToken = r.Header.Get("X-Setup-Token")
	}
	if s.cfg.SetupToken == "" || subtle.ConstantTimeCompare([]byte(body.SetupToken), []byte(s.cfg.SetupToken)) != 1 {
		writeError(w, 403, "invalid setup token")
		return
	}
	user, err := s.auth.CreateFirstAdmin(r.Context(), body.Email, body.Password)
	if errors.Is(err, store.ErrSetupCompleted) {
		writeError(w, 409, "setup has already been completed")
		return
	}
	if err != nil {
		writeError(w, 400, err.Error())
		return
	}
	_ = s.store.AddEvent(r.Context(), store.Event{Level: "info", Kind: "setup.completed", ActorUserID: &user.ID, Message: "first admin created", CreatedAt: time.Now().UTC()})
	writeJSON(w, 201, map[string]any{"user": user})
}

func (s *Server) loginHandler(w stdhttp.ResponseWriter, r *stdhttp.Request) {
	var body struct {
		Email    string `json:"email"`
		Password string `json:"password"`
	}
	if err := readJSON(r, &body); err != nil {
		writeError(w, 400, err.Error())
		return
	}
	session, err := s.auth.Login(r.Context(), w, r, body.Email, body.Password, auth.ClientIP(r, s.cfg.TrustProxy))
	if err != nil {
		writeError(w, 401, err.Error())
		return
	}
	_ = s.store.AddEvent(r.Context(), store.Event{Level: "info", Kind: "auth.login", ActorUserID: &session.User.ID, Message: "user logged in", CreatedAt: time.Now().UTC()})
	writeJSON(w, 200, session)
}

func (s *Server) logoutHandler(w stdhttp.ResponseWriter, r *stdhttp.Request) {
	if err := s.auth.Logout(r.Context(), w, r); err != nil {
		writeError(w, 500, "could not end session")
		return
	}
	writeJSON(w, 200, map[string]string{"status": "ok"})
}

func (s *Server) sessionHandler(w stdhttp.ResponseWriter, r *stdhttp.Request) {
	writeJSON(w, 200, currentSession(r))
}

func (s *Server) initiateUploadHandler(w stdhttp.ResponseWriter, r *stdhttp.Request) {
	var body uploads.InitiateRequest
	if err := readJSON(r, &body); err != nil {
		writeError(w, 400, err.Error())
		return
	}
	current := currentSession(r)
	resp, err := s.uploads.Initiate(r.Context(), body, current.User, auth.ClientIP(r, s.cfg.TrustProxy), r.UserAgent())
	if err != nil {
		writeError(w, statusForError(err), err.Error())
		return
	}
	writeJSON(w, 201, resp)
}

func (s *Server) chunkUploadHandler(w stdhttp.ResponseWriter, r *stdhttp.Request) {
	uploadID := chi.URLParam(r, "uploadId")
	index, err := strconv.Atoi(chi.URLParam(r, "chunkIndex"))
	if err != nil {
		writeError(w, 400, "invalid chunk index")
		return
	}
	current := currentSession(r)
	err = s.uploads.SaveChunk(r.Context(), uploadID, index, r.Body, r.ContentLength, r.Header.Get("Content-Range"), r.Header.Get("X-Chunk-SHA256"), current.User, uploads.TokenFromRequest(r))
	if err != nil {
		drainChunkBody(r)
		writeError(w, statusForError(err), err.Error())
		return
	}
	writeJSON(w, 200, map[string]string{"status": "ok"})
}

func (s *Server) uploadStatusHandler(w stdhttp.ResponseWriter, r *stdhttp.Request) {
	current := currentSession(r)
	upload, missing, err := s.uploads.Status(r.Context(), chi.URLParam(r, "uploadId"), current.User, uploads.TokenFromRequest(r))
	if err != nil {
		writeError(w, statusForError(err), err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"upload": upload, "missingChunks": missing})
}

func (s *Server) completeUploadHandler(w stdhttp.ResponseWriter, r *stdhttp.Request) {
	var body uploads.CompleteRequest
	if err := readJSON(r, &body); err != nil {
		writeError(w, 400, err.Error())
		return
	}
	current := currentSession(r)
	token := uploads.TokenFromRequest(r)
	upload, info, err := s.uploads.Assemble(r.Context(), chi.URLParam(r, "uploadId"), current.User, token)
	if err != nil {
		writeError(w, statusForError(err), err.Error())
		return
	}
	if err := media.ValidateSource(info, body.TargetFormat); err != nil {
		writeError(w, 400, err.Error())
		return
	}
	job, _, err := s.jobs.Create(r.Context(), upload, body.TargetFormat, body.Preset, body.Options)
	if err != nil {
		writeError(w, statusForError(err), err.Error())
		return
	}
	writeJSON(w, 201, map[string]any{"job": s.jobs.JobResponse(r.Context(), job, token)})
}

func (s *Server) jobStatusHandler(w stdhttp.ResponseWriter, r *stdhttp.Request) {
	job, token, ok := s.authorizeJobRequest(w, r)
	if !ok {
		return
	}
	writeJSON(w, 200, s.jobs.JobResponse(r.Context(), job, token))
}

func (s *Server) cancelJobHandler(w stdhttp.ResponseWriter, r *stdhttp.Request) {
	job, _, ok := s.authorizeJobRequest(w, r)
	if !ok {
		return
	}
	if err := s.jobs.Cancel(r.Context(), job.ID); err != nil {
		writeError(w, statusForError(err), err.Error())
		return
	}
	writeJSON(w, 200, map[string]string{"status": "canceled"})
}

func (s *Server) downloadHandler(w stdhttp.ResponseWriter, r *stdhttp.Request) {
	job, _, ok := s.authorizeJobRequest(w, r)
	if !ok {
		return
	}
	if job.Status != "finished" || job.OutputPath == nil {
		writeError(w, 404, "download is not available")
		return
	}
	upload, err := s.store.UploadByID(r.Context(), job.UploadID)
	if err != nil {
		writeError(w, 404, "upload not found")
		return
	}
	downloadName := strings.TrimSuffix(filepath.Base(upload.OriginalFilename), filepath.Ext(upload.OriginalFilename)) + "." + media.ExtensionFor(job.TargetFormat)
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": sanitizeDownloadName(downloadName)}))
	stdhttp.ServeFile(w, r, *job.OutputPath)
}

func (s *Server) authorizeJobRequest(w stdhttp.ResponseWriter, r *stdhttp.Request) (*store.Job, string, bool) {
	job, err := s.store.JobByID(r.Context(), chi.URLParam(r, "jobId"))
	if err != nil {
		writeError(w, 404, "job not found")
		return nil, "", false
	}
	current := currentSession(r)
	token := uploads.TokenFromRequest(r)
	if job.OwnerUserID != nil {
		if current.User == nil {
			writeError(w, 401, "login is required")
			return nil, "", false
		}
		if current.User.Role != "admin" && current.User.ID != *job.OwnerUserID {
			writeError(w, 403, "job is not accessible")
			return nil, "", false
		}
		return job, token, true
	}
	if job.AnonymousTokenHash == nil {
		writeError(w, 403, "job is not accessible")
		return nil, "", false
	}
	if token == "" {
		writeError(w, 401, "job token is required")
		return nil, "", false
	}
	if subtle.ConstantTimeCompare([]byte(auth.HashToken(token)), []byte(*job.AnonymousTokenHash)) != 1 {
		writeError(w, 403, "invalid job token")
		return nil, "", false
	}
	return job, token, true
}

func (s *Server) legacyInitiateHandler(w stdhttp.ResponseWriter, r *stdhttp.Request) {
	user := currentSession(r).User
	if !s.canStartLegacyUpload(w, r, user) {
		return
	}
	id := uuid.NewString()
	now := time.Now()
	s.legacyMu.Lock()
	if !now.Before(s.legacySweepAt) {
		for id, session := range s.legacyJobs {
			if !session.busy && now.After(session.expiresAt) {
				delete(s.legacyJobs, id)
			}
		}
		s.legacySweepAt = now.Add(time.Minute)
	}
	s.legacyJobs[id] = legacyJob{ownerID: userID(user), expiresAt: now.Add(24 * time.Hour)}
	s.legacyMu.Unlock()
	writeJSON(w, 201, map[string]string{"uploadId": id})
}

func userID(user *store.User) string {
	if user != nil {
		return user.ID
	}
	return ""
}

func (s *Server) canStartLegacyUpload(w stdhttp.ResponseWriter, r *stdhttp.Request, user *store.User) bool {
	if user != nil {
		return true
	}
	enabled, err := s.store.SettingBool(r.Context(), "public_uploads_enabled")
	if err != nil {
		writeError(w, 500, "could not check upload access")
		return false
	}
	if !enabled {
		writeError(w, 401, "login is required to upload files")
		return false
	}
	return true
}

func (s *Server) legacyUploadHandler(w stdhttp.ResponseWriter, r *stdhttp.Request) {
	legacyID := chi.URLParam(r, "uploadId")
	user := currentSession(r).User
	if !s.canStartLegacyUpload(w, r, user) {
		return
	}
	s.legacyMu.Lock()
	session, ok := s.legacyJobs[legacyID]
	switch {
	case !ok || (!session.busy && time.Now().After(session.expiresAt)):
		s.legacyMu.Unlock()
		writeError(w, 404, "invalid upload session")
		return
	case session.ownerID != userID(user):
		s.legacyMu.Unlock()
		writeError(w, 403, "upload is not accessible")
		return
	case session.busy || session.jobID != "":
		s.legacyMu.Unlock()
		writeError(w, 409, "upload session has already been submitted")
		return
	}
	session.busy = true
	s.legacyJobs[legacyID] = session
	s.legacyMu.Unlock()
	defer func() {
		s.legacyMu.Lock()
		session.busy = false
		s.legacyJobs[legacyID] = session
		s.legacyMu.Unlock()
	}()

	maxUpload, err := s.store.SettingInt64(r.Context(), "max_upload_bytes")
	if err != nil || maxUpload < 1 {
		writeError(w, 500, "could not load the upload size limit")
		return
	}
	const formOverhead = 1 << 20
	requestLimit := min(maxUpload, math.MaxInt64-formOverhead) + formOverhead
	r.Body = stdhttp.MaxBytesReader(w, r.Body, requestLimit)
	if err := r.ParseMultipartForm(8 << 20); err != nil {
		var tooLarge *stdhttp.MaxBytesError
		if errors.As(err, &tooLarge) {
			writeError(w, 413, "file exceeds the upload size limit")
			return
		}
		writeError(w, 400, "could not parse multipart form")
		return
	}
	defer r.MultipartForm.RemoveAll()
	formValues := make(map[string]string)
	for key, values := range r.MultipartForm.Value {
		if len(values) > 0 {
			formValues[key] = values[0]
		}
	}
	format, preset, opts, err := media.LegacyOptions(formValues)
	if err != nil {
		writeError(w, 400, err.Error())
		return
	}
	file, header, err := legacyFile(r)
	if err != nil {
		writeError(w, 400, "could not retrieve file")
		return
	}
	defer file.Close()
	if header.Size < 1 {
		writeError(w, 400, "file is empty")
		return
	}
	if header.Size > maxUpload {
		writeError(w, 413, "file exceeds the upload size limit")
		return
	}
	var tokenHash *string
	var plain string
	if user == nil {
		token, hash := auth.NewAnonymousToken()
		plain, tokenHash = token, &hash
	}
	legacyRoot := filepath.Join(s.cfg.UploadDir, "legacy")
	if err := os.MkdirAll(legacyRoot, 0755); err != nil {
		writeError(w, 500, "could not prepare upload directory")
		return
	}
	legacyDir, err := os.MkdirTemp(legacyRoot, legacyID+"-")
	if err != nil {
		writeError(w, 500, "could not prepare upload directory")
		return
	}
	recorded := false
	defer func() {
		if !recorded {
			_ = os.RemoveAll(legacyDir)
		}
	}()
	sourcePath := filepath.Join(legacyDir, "source"+filepath.Ext(header.Filename))
	dst, err := os.Create(sourcePath)
	if err != nil {
		writeError(w, 500, "could not save file")
		return
	}
	size, copyErr := io.Copy(dst, file)
	closeErr := dst.Close()
	if copyErr != nil || closeErr != nil {
		writeError(w, 500, "could not save file")
		return
	}
	info, err := media.Probe(r.Context(), sourcePath)
	if err != nil {
		writeError(w, 400, "unsupported media file")
		return
	}
	if err := media.ValidateSource(info, format); err != nil {
		writeError(w, 400, err.Error())
		return
	}
	if err := media.ValidateContext(r.Context(), info.MediaType, format, preset, media.ApplyPreset(info.MediaType, format, preset, opts)); err != nil {
		writeError(w, 400, err.Error())
		return
	}
	upload, err := s.uploads.CreateCompletedUpload(r.Context(), header.Filename, sourcePath, size, user, tokenHash, auth.ClientIP(r, s.cfg.TrustProxy), r.UserAgent(), info)
	if err != nil {
		writeError(w, statusForError(err), err.Error())
		return
	}
	recorded = true
	job, _, err := s.jobs.Create(r.Context(), upload, format, preset, opts)
	if err != nil {
		writeError(w, statusForError(err), err.Error())
		return
	}
	session.jobID, session.token = job.ID, plain
	retention, err := s.store.SettingInt64(r.Context(), "finished_file_retention_hours")
	if err != nil || retention < 1 || retention > math.MaxInt64/int64(time.Hour) {
		retention = 24
	}
	session.expiresAt = time.Now().Add(max(24*time.Hour, time.Duration(retention)*time.Hour))
	writeJSON(w, 200, map[string]string{"message": "Upload complete, conversion is queued."})
}

func (s *Server) legacyStatusHandler(w stdhttp.ResponseWriter, r *stdhttp.Request) {
	s.legacyMu.Lock()
	legacy, ok := s.legacyJobs[chi.URLParam(r, "uploadId")]
	s.legacyMu.Unlock()
	if !ok || legacy.jobID == "" || time.Now().After(legacy.expiresAt) {
		writeError(w, 404, "job not found")
		return
	}
	current := currentSession(r)
	if legacy.ownerID != "" && legacy.ownerID != userID(current.User) {
		writeError(w, 403, "job is not accessible")
		return
	}
	job, err := s.store.JobByID(r.Context(), legacy.jobID)
	if err != nil {
		writeError(w, 404, "job not found")
		return
	}
	resp := s.jobs.JobResponse(r.Context(), job, legacy.token)
	resp["originalFilename"] = ""
	resp["targetFormat"] = job.TargetFormat
	writeJSON(w, 200, resp)
}

func legacyFile(r *stdhttp.Request) (multipart.File, *multipart.FileHeader, error) {
	for _, field := range []string{"imageFile", "videoFile", "audioFile"} {
		file, header, err := r.FormFile(field)
		if err == nil {
			return file, header, nil
		}
	}
	return nil, nil, errors.New("missing file")
}

func (s *Server) adminSummaryHandler(w stdhttp.ResponseWriter, r *stdhttp.Request) {
	summary, err := s.store.Summary(r.Context())
	if err != nil {
		writeError(w, 500, "could not load summary")
		return
	}
	summary["disk"] = diskSummary(s.cfg.UploadDir, s.cfg.ConvertedDir)
	writeJSON(w, 200, summary)
}

func (s *Server) adminJobsHandler(w stdhttp.ResponseWriter, r *stdhttp.Request) {
	filter := store.AdminJobFilter{
		Limit:          queryLimit(r, 50),
		Offset:         queryOffset(r),
		Status:         r.URL.Query().Get("status"),
		TargetFormat:   r.URL.Query().Get("targetFormat"),
		UploadID:       r.URL.Query().Get("uploadId"),
		UserID:         r.URL.Query().Get("userId"),
		Query:          r.URL.Query().Get("q"),
		IncludeRemoved: queryBool(r, "includeRemoved"),
	}
	jobs, total, err := s.store.ListJobsFiltered(r.Context(), filter)
	if err != nil {
		writeError(w, 500, "could not load jobs")
		return
	}
	writeJSON(w, 200, map[string]any{"jobs": jobs, "total": total, "limit": filter.Limit, "offset": filter.Offset})
}

func (s *Server) adminCancelJobHandler(w stdhttp.ResponseWriter, r *stdhttp.Request) {
	current := currentSession(r)
	var body struct {
		Note string `json:"note"`
	}
	if err := readOptionalJSON(r, &body); err != nil {
		writeError(w, 400, err.Error())
		return
	}
	job, err := s.jobs.CancelForAdmin(r.Context(), chi.URLParam(r, "jobId"), current.User.ID, body.Note)
	if err != nil {
		writeError(w, adminActionStatus(err), err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"job": job})
}

func (s *Server) adminRemoveJobHandler(w stdhttp.ResponseWriter, r *stdhttp.Request) {
	current := currentSession(r)
	var body struct {
		Note string `json:"note"`
	}
	if err := readOptionalJSON(r, &body); err != nil {
		writeError(w, 400, err.Error())
		return
	}
	job, deleted, artifactError, err := s.jobs.Remove(r.Context(), chi.URLParam(r, "jobId"), current.User.ID, body.Note)
	if err != nil {
		writeError(w, adminActionStatus(err), err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"job": job, "artifactsDeleted": deleted, "artifactError": artifactError})
}

func (s *Server) adminUploadsHandler(w stdhttp.ResponseWriter, r *stdhttp.Request) {
	filter := store.AdminUploadFilter{
		Limit:     queryLimit(r, 50),
		Offset:    queryOffset(r),
		Status:    r.URL.Query().Get("status"),
		MediaType: r.URL.Query().Get("mediaType"),
		UserID:    r.URL.Query().Get("userId"),
		Query:     r.URL.Query().Get("q"),
	}
	uploads, total, err := s.store.ListUploadsFiltered(r.Context(), filter)
	if err != nil {
		writeError(w, 500, "could not load uploads")
		return
	}
	writeJSON(w, 200, map[string]any{"uploads": uploads, "total": total, "limit": filter.Limit, "offset": filter.Offset})
}

func (s *Server) adminCancelUploadHandler(w stdhttp.ResponseWriter, r *stdhttp.Request) {
	current := currentSession(r)
	var body struct {
		Note string `json:"note"`
	}
	if err := readOptionalJSON(r, &body); err != nil {
		writeError(w, 400, err.Error())
		return
	}
	result, err := s.uploads.AdminCancel(r.Context(), chi.URLParam(r, "uploadId"), current.User.ID, body.Note, s.jobs.CancelForAdmin)
	if err != nil {
		writeError(w, adminActionStatus(err), err.Error())
		return
	}
	writeJSON(w, 200, result)
}

func (s *Server) adminEventsHandler(w stdhttp.ResponseWriter, r *stdhttp.Request) {
	filter := store.AdminEventFilter{
		Limit:    queryLimit(r, 100),
		Offset:   queryOffset(r),
		Level:    r.URL.Query().Get("level"),
		Kind:     r.URL.Query().Get("kind"),
		JobID:    r.URL.Query().Get("jobId"),
		UploadID: r.URL.Query().Get("uploadId"),
		UserID:   r.URL.Query().Get("userId"),
		Query:    r.URL.Query().Get("q"),
	}
	events, total, err := s.store.ListEventsFiltered(r.Context(), filter)
	if err != nil {
		writeError(w, 500, "could not load events")
		return
	}
	writeJSON(w, 200, map[string]any{"events": events, "total": total, "limit": filter.Limit, "offset": filter.Offset})
}

func (s *Server) adminSettingsHandler(w stdhttp.ResponseWriter, r *stdhttp.Request) {
	settings, err := s.store.Settings(r.Context())
	if err != nil {
		writeError(w, 500, "could not load settings")
		return
	}
	writeJSON(w, 200, map[string]any{"settings": settings})
}

func (s *Server) adminPatchSettingsHandler(w stdhttp.ResponseWriter, r *stdhttp.Request) {
	var body struct {
		Settings map[string]string `json:"settings"`
	}
	if err := readJSON(r, &body); err != nil {
		writeError(w, 400, err.Error())
		return
	}
	if err := s.store.UpdateSettings(r.Context(), body.Settings); err != nil {
		writeError(w, 400, err.Error())
		return
	}
	s.adminSettingsHandler(w, r)
}

func (s *Server) adminUsersHandler(w stdhttp.ResponseWriter, r *stdhttp.Request) {
	var disabled *bool
	if raw := r.URL.Query().Get("disabled"); raw != "" {
		value, err := strconv.ParseBool(raw)
		if err != nil {
			writeError(w, 400, "invalid disabled filter")
			return
		}
		disabled = &value
	}
	filter := store.AdminUserFilter{
		Limit:    queryLimit(r, 50),
		Offset:   queryOffset(r),
		Role:     r.URL.Query().Get("role"),
		Disabled: disabled,
		Query:    r.URL.Query().Get("q"),
	}
	users, total, err := s.store.ListUsersFiltered(r.Context(), filter)
	if err != nil {
		writeError(w, 500, "could not load users")
		return
	}
	writeJSON(w, 200, map[string]any{"users": users, "total": total, "limit": filter.Limit, "offset": filter.Offset})
}

func (s *Server) adminCreateUserHandler(w stdhttp.ResponseWriter, r *stdhttp.Request) {
	var body struct {
		Email    string `json:"email"`
		Password string `json:"password"`
		Role     string `json:"role"`
	}
	if err := readJSON(r, &body); err != nil {
		writeError(w, 400, err.Error())
		return
	}
	user, err := s.auth.CreateUser(r.Context(), body.Email, body.Password, body.Role)
	if err != nil {
		writeError(w, 400, err.Error())
		return
	}
	current := currentSession(r)
	_ = s.store.AddEvent(r.Context(), store.Event{Level: "info", Kind: "user.created", ActorUserID: &current.User.ID, Message: "user created", MetadataJSON: metadataJSON(map[string]any{"userId": user.ID, "email": user.Email, "role": user.Role}), CreatedAt: time.Now().UTC()})
	writeJSON(w, 201, map[string]any{"user": user})
}

func (s *Server) adminPatchUserHandler(w stdhttp.ResponseWriter, r *stdhttp.Request) {
	var body struct {
		Email    *string `json:"email"`
		Role     *string `json:"role"`
		Disabled *bool   `json:"disabled"`
	}
	if err := readJSON(r, &body); err != nil {
		writeError(w, 400, err.Error())
		return
	}
	fields := map[string]any{}
	if body.Email != nil {
		email, err := auth.NormalizeEmail(*body.Email)
		if err != nil {
			writeError(w, 400, err.Error())
			return
		}
		fields["email"] = email
	}
	if body.Role != nil {
		fields["role"] = *body.Role
	}
	if body.Disabled != nil {
		fields["disabled"] = *body.Disabled
	}
	targetID := chi.URLParam(r, "userId")
	current := currentSession(r)
	s.usersMu.Lock()
	defer s.usersMu.Unlock()
	if err := s.validateUserChange(r.Context(), current.User.ID, targetID, body.Role, body.Disabled, false); err != nil {
		writeError(w, statusForError(err), err.Error())
		return
	}
	if err := s.store.UpdateUser(r.Context(), targetID, fields); err != nil {
		writeError(w, 400, err.Error())
		return
	}
	if body.Disabled != nil {
		kind := "user.enabled"
		message := "user enabled"
		if *body.Disabled {
			kind = "user.disabled"
			message = "user disabled"
		}
		_ = s.store.AddEvent(r.Context(), store.Event{Level: "info", Kind: kind, ActorUserID: &current.User.ID, Message: message, MetadataJSON: metadataJSON(map[string]any{"userId": targetID}), CreatedAt: time.Now().UTC()})
	}
	if body.Role != nil {
		_ = s.store.AddEvent(r.Context(), store.Event{Level: "info", Kind: "user.role_changed", ActorUserID: &current.User.ID, Message: "user role changed", MetadataJSON: metadataJSON(map[string]any{"userId": targetID, "role": *body.Role}), CreatedAt: time.Now().UTC()})
	}
	s.adminUsersHandler(w, r)
}

func (s *Server) adminResetPasswordHandler(w stdhttp.ResponseWriter, r *stdhttp.Request) {
	var body struct {
		Password string `json:"password"`
	}
	if err := readOptionalJSON(r, &body); err != nil {
		writeError(w, 400, err.Error())
		return
	}
	s.usersMu.Lock()
	defer s.usersMu.Unlock()
	current := currentSession(r)
	if err := s.validateAdmin(r.Context(), current.User.ID); err != nil {
		writeError(w, statusForError(err), err.Error())
		return
	}
	targetID := chi.URLParam(r, "userId")
	if _, err := s.store.UserByID(r.Context(), targetID); err != nil {
		writeError(w, 404, "user not found")
		return
	}
	generated := body.Password == ""
	if body.Password == "" {
		body.Password, _ = auth.NewAnonymousToken()
	}
	hash, err := auth.HashPassword(body.Password)
	if err != nil {
		writeError(w, 400, err.Error())
		return
	}
	if err := s.store.ResetUserPassword(r.Context(), targetID, hash); err != nil {
		writeError(w, 500, "could not reset password")
		return
	}
	_ = s.store.AddEvent(r.Context(), store.Event{Level: "info", Kind: "user.password_reset", ActorUserID: &current.User.ID, Message: "user password reset", MetadataJSON: metadataJSON(map[string]any{"userId": targetID, "generated": generated}), CreatedAt: time.Now().UTC()})
	writeJSON(w, 200, map[string]string{"password": body.Password})
}

func (s *Server) adminDeleteUserHandler(w stdhttp.ResponseWriter, r *stdhttp.Request) {
	targetID := chi.URLParam(r, "userId")
	current := currentSession(r)
	s.usersMu.Lock()
	defer s.usersMu.Unlock()
	target, err := s.store.UserByID(r.Context(), targetID)
	if err != nil {
		writeError(w, 404, "user not found")
		return
	}
	if err := s.validateUserChange(r.Context(), current.User.ID, targetID, nil, nil, true); err != nil {
		writeError(w, statusForError(err), err.Error())
		return
	}
	if err := s.store.DeleteUser(r.Context(), targetID); err != nil {
		writeError(w, 500, "could not delete user")
		return
	}
	_ = s.store.AddEvent(r.Context(), store.Event{Level: "info", Kind: "user.deleted", ActorUserID: &current.User.ID, Message: "user deleted", MetadataJSON: metadataJSON(map[string]any{"userId": targetID, "email": target.Email}), CreatedAt: time.Now().UTC()})
	writeJSON(w, 200, map[string]string{"status": "deleted"})
}

func (s *Server) spaHandler(w stdhttp.ResponseWriter, r *stdhttp.Request) {
	if r.URL.Path == "/api" || strings.HasPrefix(r.URL.Path, "/api/") {
		writeError(w, 404, "API endpoint not found")
		return
	}
	path := filepath.Join("web", "dist", strings.TrimPrefix(filepath.Clean(r.URL.Path), "/"))
	if info, err := os.Stat(path); err == nil && !info.IsDir() {
		stdhttp.ServeFile(w, r, path)
		return
	}
	if strings.HasPrefix(r.URL.Path, "/assets/") {
		stdhttp.NotFound(w, r)
		return
	}
	indexPath := filepath.Join("web", "dist", "index.html")
	if _, err := os.Stat(indexPath); err == nil {
		stdhttp.ServeFile(w, r, indexPath)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(200)
	_, _ = w.Write([]byte(`<div id="app">CloudConv frontend has not been built. Run npm install && npm run build.</div>`))
}

func (s *Server) validateUserChange(ctx context.Context, actorID, targetID string, nextRole *string, nextDisabled *bool, deleting bool) error {
	if err := s.validateAdmin(ctx, actorID); err != nil {
		return err
	}
	target, err := s.store.UserByID(ctx, targetID)
	if err != nil {
		return err
	}
	if nextRole != nil && *nextRole != "admin" && *nextRole != "user" {
		return errors.New("role must be admin or user")
	}
	if actorID == targetID {
		if deleting {
			return errors.New("you cannot delete your own account")
		}
		if nextDisabled != nil && *nextDisabled {
			return errors.New("you cannot disable your own account")
		}
		if nextRole != nil && *nextRole != "admin" {
			return errors.New("you cannot demote your own account")
		}
	}
	removesEnabledAdmin := target.Role == "admin" && !target.Disabled && (deleting || (nextDisabled != nil && *nextDisabled) || (nextRole != nil && *nextRole != "admin"))
	if removesEnabledAdmin {
		count, err := s.store.ActiveEnabledAdminCount(ctx)
		if err != nil {
			return err
		}
		if count <= 1 {
			return errors.New("at least one enabled admin account is required")
		}
	}
	return nil
}

var errAdminRequired = errors.New("admin access required")

func (s *Server) validateAdmin(ctx context.Context, actorID string) error {
	actor, err := s.store.UserByID(ctx, actorID)
	if errors.Is(err, sql.ErrNoRows) || (err == nil && (actor.Disabled || actor.Role != "admin")) {
		return errAdminRequired
	}
	return err
}

func readJSON(r *stdhttp.Request, dest any) error {
	return decodeJSONBody(r, dest, false)
}

func readOptionalJSON(r *stdhttp.Request, dest any) error {
	return decodeJSONBody(r, dest, true)
}

func decodeJSONBody(r *stdhttp.Request, dest any, optional bool) error {
	defer r.Body.Close()
	const limit = 2 << 20
	data, err := io.ReadAll(io.LimitReader(r.Body, limit+1))
	if err != nil {
		return err
	}
	if len(data) > limit {
		return errors.New("JSON body is too large")
	}
	data = bytes.TrimSpace(data)
	if optional && len(data) == 0 {
		return nil
	}
	if len(data) == 0 || data[0] != '{' {
		return errors.New("expected a JSON object")
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(dest); err != nil {
		return err
	}
	if err := decoder.Decode(new(json.RawMessage)); err != io.EOF {
		return errors.New("expected a single JSON object")
	}
	return nil
}

func writeJSON(w stdhttp.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeError(w stdhttp.ResponseWriter, status int, message string) {
	writeJSON(w, status, map[string]string{"error": message})
}

func drainChunkBody(r *stdhttp.Request) {
	if r.Body == nil {
		return
	}
	const maxDrain = 64 << 20
	_, _ = io.Copy(io.Discard, io.LimitReader(r.Body, maxDrain))
}

func statusForError(err error) int {
	if err == nil {
		return 200
	}
	msg := strings.ToLower(err.Error())
	switch {
	case strings.Contains(msg, "login is required") || strings.Contains(msg, "token is required"):
		return 401
	case errors.Is(err, errAdminRequired) || strings.Contains(msg, "not accessible") || strings.Contains(msg, "invalid upload token") || strings.Contains(msg, "invalid job token"):
		return 403
	case errors.Is(err, store.ErrTerminalState) || errors.Is(err, store.ErrUploadUnavailable) || strings.Contains(msg, "already terminal"):
		return 409
	case errors.Is(err, store.ErrQueueFull):
		return 503
	case errors.Is(err, store.ErrDailyJobLimit):
		return 429
	case errors.Is(err, sql.ErrNoRows):
		return 404
	default:
		return 400
	}
}

func adminActionStatus(err error) int {
	if errors.Is(err, sql.ErrNoRows) {
		return 404
	}
	if errors.Is(err, store.ErrTerminalState) {
		return 409
	}
	return 500
}

func queryLimit(r *stdhttp.Request, fallback int) int {
	limit, err := strconv.Atoi(r.URL.Query().Get("limit"))
	if err != nil || limit <= 0 || limit > 1000 {
		return fallback
	}
	return limit
}

func queryOffset(r *stdhttp.Request) int {
	offset, err := strconv.Atoi(r.URL.Query().Get("offset"))
	if err != nil || offset < 0 {
		return 0
	}
	return offset
}

func queryBool(r *stdhttp.Request, key string) bool {
	value, err := strconv.ParseBool(r.URL.Query().Get(key))
	return err == nil && value
}

func metadataJSON(payload map[string]any) *string {
	data, err := json.Marshal(payload)
	if err != nil {
		return nil
	}
	out := string(data)
	return &out
}

func sanitizeDownloadName(name string) string {
	name = filepath.Base(name)
	name = strings.ReplaceAll(name, "\x00", "")
	if strings.TrimSpace(name) == "" {
		return "converted-file"
	}
	return name
}

func diskSummary(paths ...string) map[string]any {
	out := map[string]any{}
	for _, path := range paths {
		if err := os.MkdirAll(path, 0755); err != nil {
			continue
		}
		var size int64
		_ = filepath.WalkDir(path, func(_ string, d os.DirEntry, err error) error {
			if err != nil || d.IsDir() {
				return nil
			}
			if info, err := d.Info(); err == nil {
				size += info.Size()
			}
			return nil
		})
		out[path] = size
	}
	return out
}
