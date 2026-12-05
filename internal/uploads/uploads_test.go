package uploads

import (
	"bytes"
	"context"
	"fmt"
	"image"
	"image/png"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/kirari04/cloudconv/internal/config"
	"github.com/kirari04/cloudconv/internal/store"
)

func newUploadService(t *testing.T, chunkSize string) *Service {
	t.Helper()
	root := t.TempDir()
	st, err := store.Open(context.Background(), filepath.Join(root, "store.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.UpdateSettings(context.Background(), map[string]string{
		"chunk_size_bytes":    chunkSize,
		"min_free_disk_bytes": "0",
	}); err != nil {
		t.Fatal(err)
	}
	return New(config.Config{UploadDir: filepath.Join(root, "uploads")}, st)
}

func initiate(t *testing.T, service *Service, name string, size int64) InitiateResponse {
	t.Helper()
	resp, err := service.Initiate(context.Background(), InitiateRequest{Filename: name, Size: size}, nil, "127.0.0.1", "test")
	if err != nil {
		t.Fatal(err)
	}
	return resp
}

func TestChunkReplacementPreservesCommittedFileOnWriteFailure(t *testing.T) {
	service := newUploadService(t, "4")
	ctx := context.Background()
	session := initiate(t, service, "audio.wav", 8)
	save := func(text string) error {
		return service.SaveChunk(ctx, session.UploadID, 0, strings.NewReader(text), -1, "bytes 0-3/8", "", nil, session.Token)
	}
	if err := save("abcd"); err != nil {
		t.Fatal(err)
	}
	if err := save("abcde"); err == nil {
		t.Fatal("overlong chunk was accepted")
	}
	if _, err := service.store.DB().ExecContext(ctx, `CREATE TRIGGER reject_chunk_replacement BEFORE UPDATE ON upload_chunks BEGIN SELECT RAISE(FAIL, 'test write failure'); END`); err != nil {
		t.Fatal(err)
	}
	if err := save("efgh"); err == nil {
		t.Fatal("chunk replacement did not report database error")
	}
	chunks, err := service.store.Chunks(ctx, session.UploadID)
	if err != nil || len(chunks) != 1 {
		t.Fatalf("committed chunks = %v, error = %v", chunks, err)
	}
	body, err := os.ReadFile(chunks[0].Path)
	if err != nil || string(body) != "abcd" {
		t.Fatalf("committed data = %q, error = %v", body, err)
	}
	files, err := os.ReadDir(filepath.Dir(chunks[0].Path))
	if err != nil || len(files) != 1 {
		t.Fatalf("chunk directory = %v, error = %v", files, err)
	}
	if err := os.Truncate(chunks[0].Path, 2); err != nil {
		t.Fatal(err)
	}
	upload, missing, err := service.Status(ctx, session.UploadID, nil, session.Token)
	if err != nil || !reflect.DeepEqual(missing, []int{0, 1}) || upload.BytesReceived != 0 {
		t.Fatalf("upload = %+v, missing chunks = %v, error = %v", upload, missing, err)
	}
}

func TestConcurrentRetriesForSameChunk(t *testing.T) {
	service := newUploadService(t, "4")
	ctx := context.Background()
	session := initiate(t, service, "audio.wav", 4)
	save := func(reader io.Reader) error {
		return service.SaveChunk(ctx, session.UploadID, 0, reader, -1, "bytes 0-3/4", "", nil, session.Token)
	}
	reader, writer := io.Pipe()
	defer writer.Close()
	done := make(chan error, 1)
	go func() {
		defer reader.Close()
		done <- save(reader)
	}()
	if _, err := io.WriteString(writer, "ab"); err != nil {
		t.Fatal(err)
	}
	if err := save(strings.NewReader("efgh")); err != nil {
		t.Fatal(err)
	}
	if _, err := io.WriteString(writer, "cd"); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	chunks, err := service.store.Chunks(ctx, session.UploadID)
	if err != nil || len(chunks) != 1 {
		t.Fatalf("committed chunks = %v, error = %v", chunks, err)
	}
	body, err := os.ReadFile(chunks[0].Path)
	if err != nil || string(body) != "abcd" {
		t.Fatalf("committed data = %q, error = %v", body, err)
	}
	files, err := os.ReadDir(filepath.Dir(chunks[0].Path))
	if err != nil || len(files) != 1 {
		t.Fatalf("chunk directory = %v, error = %v", files, err)
	}
}

func TestCancelUploadWhileChunkIsStreaming(t *testing.T) {
	service := newUploadService(t, "4")
	ctx := context.Background()
	session := initiate(t, service, "audio.wav", 4)
	reader, writer := io.Pipe()
	defer writer.Close()
	done := make(chan error, 1)
	go func() {
		defer reader.Close()
		done <- service.SaveChunk(ctx, session.UploadID, 0, reader, -1, "bytes 0-3/4", "", nil, session.Token)
	}()
	if _, err := io.WriteString(writer, "ab"); err != nil {
		t.Fatal(err)
	}
	result, err := service.AdminCancel(ctx, session.UploadID, "admin", "", nil)
	if err != nil || !result.ArtifactsDeleted {
		t.Fatalf("cancel = %+v, error = %v", result, err)
	}
	if _, err := io.WriteString(writer, "cd"); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err == nil {
		t.Fatal("chunk committed after cancel")
	}
	upload, missing, err := service.Status(ctx, session.UploadID, nil, session.Token)
	if err != nil || upload.Status != "canceled" || upload.BytesReceived != 0 || !reflect.DeepEqual(missing, []int{0}) {
		t.Fatalf("upload = %+v, missing = %v, error = %v", upload, missing, err)
	}
	if _, _, err := service.Assemble(ctx, session.UploadID, nil, session.Token); err == nil {
		t.Fatal("canceled upload was assembled")
	}
	if _, err := os.Stat(filepath.Join(service.cfg.UploadDir, session.UploadID)); !os.IsNotExist(err) {
		t.Fatalf("canceled upload directory survived or was recreated: %v", err)
	}
}

func TestAssembleRetryUsesCommittedSource(t *testing.T) {
	if _, err := exec.LookPath("ffprobe"); err != nil {
		t.Skip("ffprobe is unavailable")
	}
	service := newUploadService(t, "65536")
	ctx := context.Background()
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, image.NewRGBA(image.Rect(0, 0, 1, 1))); err != nil {
		t.Fatal(err)
	}
	data := encoded.Bytes()
	session := initiate(t, service, "image.png", int64(len(data)))
	save := func(body []byte) {
		t.Helper()
		contentRange := fmt.Sprintf("bytes 0-%d/%d", len(body)-1, len(body))
		if err := service.SaveChunk(ctx, session.UploadID, 0, bytes.NewReader(body), int64(len(body)), contentRange, "", nil, session.Token); err != nil {
			t.Fatal(err)
		}
	}
	save(data)
	if _, err := service.store.DB().ExecContext(ctx, `CREATE TRIGGER reject_upload_completion BEFORE UPDATE ON uploads WHEN NEW.status = 'complete' BEGIN SELECT RAISE(FAIL, 'test write failure'); END`); err != nil {
		t.Fatal(err)
	}
	if _, _, err := service.Assemble(ctx, session.UploadID, nil, session.Token); err == nil {
		t.Fatal("assembly did not report database error")
	}
	upload, err := service.store.UploadByID(ctx, session.UploadID)
	if err != nil || upload.Status != "uploading" {
		t.Fatalf("failed assembly left upload = %+v, error = %v", upload, err)
	}
	files, err := os.ReadDir(filepath.Join(service.cfg.UploadDir, session.UploadID))
	if err != nil || len(files) != 1 || files[0].Name() != "chunks" {
		t.Fatalf("failed assembly left files = %v, error = %v", files, err)
	}
	if _, err := service.store.DB().ExecContext(ctx, `DROP TRIGGER reject_upload_completion`); err != nil {
		t.Fatal(err)
	}
	first, _, err := service.Assemble(ctx, session.UploadID, nil, session.Token)
	if err != nil {
		t.Fatal(err)
	}
	second, _, err := service.Assemble(ctx, session.UploadID, nil, session.Token)
	if err != nil {
		t.Fatal(err)
	}
	if *first.SourcePath != *second.SourcePath {
		t.Fatalf("retry replaced source %q with %q", *first.SourcePath, *second.SourcePath)
	}
	if _, err := os.Stat(filepath.Join(service.cfg.UploadDir, session.UploadID, "chunks")); !os.IsNotExist(err) {
		t.Fatalf("completed upload retained its chunks: %v", err)
	}
}

func TestCleanupExpiredPreservesJobHistoryAndActiveInput(t *testing.T) {
	service := newUploadService(t, "4")
	ctx := context.Background()
	now := time.Now().UTC()
	expiry := now.Add(-time.Hour)

	for _, status := range []string{"queued", "finished"} {
		id := "upload-" + status
		dir := filepath.Join(service.cfg.UploadDir, "legacy", id)
		path := filepath.Join(dir, "source.wav")
		if err := os.MkdirAll(dir, 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("data"), 0600); err != nil {
			t.Fatal(err)
		}
		if err := service.store.CreateUpload(ctx, store.Upload{
			ID: id, SourcePath: &path, OriginalFilename: "source.wav", Status: "complete",
			SizeBytes: 4, ChunkSizeBytes: 4, ChunkCount: 1, CreatedAt: expiry, UpdatedAt: expiry, ExpiresAt: expiry,
		}); err != nil {
			t.Fatal(err)
		}
		if err := service.store.CreateJob(ctx, store.Job{
			ID: "job-" + status, UploadID: id, Status: status, TargetFormat: "mp3", Preset: "balanced",
			OptionsJSON: "{}", CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			t.Fatal(err)
		}
	}

	if err := service.cleanupExpiredUploads(ctx, now); err != nil {
		t.Fatal(err)
	}
	for _, status := range []string{"queued", "finished"} {
		id := "upload-" + status
		upload, err := service.store.UploadByID(ctx, id)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := service.store.JobByID(ctx, "job-"+status); err != nil {
			t.Fatalf("expired upload lost its %s job: %v", status, err)
		}
		dir := filepath.Join(service.cfg.UploadDir, "legacy", id)
		_, err = os.Stat(dir)
		if status == "queued" && (err != nil || upload.Status != "complete") {
			t.Fatalf("active input was expired: upload status = %s, stat error = %v", upload.Status, err)
		}
		if status == "finished" && (!os.IsNotExist(err) || upload.Status != "expired" || upload.ArtifactsDeletedAt == nil) {
			t.Fatalf("finished input was retained: upload = %+v, stat error = %v", upload, err)
		}
	}
}
