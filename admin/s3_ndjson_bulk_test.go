package admin

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestBulkImportRowsFromClientJSON(t *testing.T) {
	mgr, _, _ := newTestManager(t, "admin", "secretpass123")
	defer mgr.Close()
	req := httptest.NewRequest(http.MethodPost, "/admin/api/classes", nil)
	if _, err := mgr.SaveClass("cls-json", classWriteReq{Slug: "cls-json", DisplayName: "JSON", AccessMode: "private"}, true, req); err != nil {
		t.Fatal(err)
	}
	res, err := mgr.BulkImportRows([]BulkJSONRow{
		{Username: "ali01", Password: "Password1", DisplayName: "علی", Role: "message"},
		{Username: "sara02", Password: "Password2", DisplayName: "سارا", Role: "present"},
		{Username: "bad:user", Password: "Password3", DisplayName: "بد", Role: "message"},
	}, []string{"cls-json"})
	if err != nil {
		t.Fatalf("BulkImportRows failed: %v", err)
	}
	if res.Imported != 2 || res.InvalidCount != 1 {
		t.Fatalf("expected 2 imported and 1 invalid, got %+v", res)
	}
}

func TestAttendanceWALAppendReplayAndCompact(t *testing.T) {
	mgr, _ := setupBugfixMgr(t)
	mgr.RecordClientEvent("join", "wal-room", "u1", "مریم", []string{"message"})
	mgr.RecordClientEvent("leave", "wal-room", "u1", "مریم", []string{"message"})

	// Non-compact flush appends to attendance.ndjson without writing attendance.json yet
	if err := mgr.FlushAttendanceWAL(false); err != nil {
		t.Fatalf("WAL flush failed: %v", err)
	}
	if _, err := os.Stat(mgr.attendanceWALPath()); err != nil {
		t.Fatalf("expected attendance.ndjson after WAL flush, got %v", err)
	}

	// Replay from WAL in a fresh Manager instance
	mgr2, err := New(mgr.dataDir, mgr.groupsDir, "", "", "")
	if err != nil {
		t.Fatal(err)
	}
	defer mgr2.Close()
	rows := mgr2.ListAttendance("wal-room", "")
	if len(rows) != 1 || rows[0].Username != "مریم" {
		t.Fatalf("expected replayed WAL record for مریم, got %+v", rows)
	}

	// Compact flush writes attendance.json and cleans attendance.ndjson
	if err := mgr.FlushAttendanceWAL(true); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(mgr.attendancePath()); err != nil {
		t.Fatalf("expected attendance.json after compaction, got %v", err)
	}
	if _, err := os.Stat(mgr.attendanceWALPath()); !os.IsNotExist(err) {
		t.Fatalf("expected attendance.ndjson removed after compaction")
	}
	mgr.Close()
}

func TestOffloadRecordingToS3Mock(t *testing.T) {
	mgr, _ := setupBugfixMgr(t)
	defer mgr.Close()
	recDir := t.TempDir()
	mgr.SetRecordingsDir(recDir)
	sub := filepath.Join(recDir, "s3-room")
	if err := os.MkdirAll(sub, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sub, "class.webm"), []byte("webm-bytes"), 0644); err != nil {
		t.Fatal(err)
	}

	// Unconfigured must fail cleanly
	if _, err := mgr.OffloadRecordingToS3("s3-room", "class.webm"); err == nil {
		t.Fatal("expected error when S3 env vars are missing")
	}

	var gotAuth, gotPath string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		gotPath = r.URL.Path
		if r.Method != http.MethodPut {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	t.Setenv("GALENE_S3_ENDPOINT", srv.URL)
	t.Setenv("GALENE_S3_BUCKET", "fastroom-recs")
	t.Setenv("GALENE_S3_ACCESS_KEY", "testkey")
	t.Setenv("GALENE_S3_SECRET_KEY", "testsecret")
	t.Setenv("GALENE_S3_PREFIX", "prod")

	url, err := mgr.OffloadRecordingToS3("s3-room", "class.webm")
	if err != nil {
		t.Fatalf("OffloadRecordingToS3 failed: %v", err)
	}
	if !strings.HasPrefix(gotAuth, "AWS4-HMAC-SHA256 Credential=testkey/") {
		t.Fatalf("unexpected SigV4 Authorization header: %q", gotAuth)
	}
	if gotPath != "/fastroom-recs/prod/s3-room/class.webm" {
		t.Fatalf("unexpected S3 PUT path: %q", gotPath)
	}
	if !strings.Contains(url, gotPath) {
		t.Fatalf("returned url %q missing path %q", url, gotPath)
	}
}
