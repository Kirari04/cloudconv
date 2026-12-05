package artifacts

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/kirari04/cloudconv/internal/store"
)

func TestDeleteUploadArtifactsRemovesDanglingDirectoryEntry(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "upload-id")
	if err := os.Symlink(filepath.Join(root, "missing-directory"), path); err != nil {
		t.Fatal(err)
	}
	result := DeleteUploadArtifacts(&store.Upload{ID: "upload-id"}, root)
	if len(result.Errors) != 0 || len(result.Deleted) != 1 {
		t.Fatalf("cleanup result = %+v", result)
	}
	if _, err := os.Lstat(path); !os.IsNotExist(err) {
		t.Fatalf("upload directory entry remains: %v", err)
	}
}
