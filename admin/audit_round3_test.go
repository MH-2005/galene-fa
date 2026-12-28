package admin

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"sync"
	"testing"
)

func TestMetricsRejectsLoopbackWithProxyHeaders(t *testing.T) {
	mgr, _ := setupBugfixMgr(t)
	defer mgr.Close()
	mh := mgr.MetricsHandler()

	for _, hdr := range []struct{ k, v string }{
		{"X-Forwarded-For", "203.0.113.10"},
		{"X-Real-IP", "203.0.113.10"},
		{"X-Forwarded-Proto", "https"},
	} {
		r := httptest.NewRequest(http.MethodGet, "/metrics", nil)
		r.RemoteAddr = "127.0.0.1:54321"
		r.Header.Set(hdr.k, hdr.v)
		w := httptest.NewRecorder()
		mh.ServeHTTP(w, r)
		if w.Code != http.StatusUnauthorized {
			t.Fatalf("expected 401 for loopback request with %s header, got %d", hdr.k, w.Code)
		}
	}

	// Direct loopback without proxy headers -> 200
	rDirect := httptest.NewRequest(http.MethodGet, "/metrics", nil)
	rDirect.RemoteAddr = "127.0.0.1:54321"
	wDirect := httptest.NewRecorder()
	mh.ServeHTTP(wDirect, rDirect)
	if wDirect.Code != http.StatusOK {
		t.Fatalf("expected 200 for direct loopback /metrics, got %d", wDirect.Code)
	}
}

func TestSigV4EncodePathEncodesColons(t *testing.T) {
	got := sigV4EncodePath("/bucket/prod/room/2026-12-28T15:04:05.000.webm")
	want := "/bucket/prod/room/2026-12-28T15%3A04%3A05.000.webm"
	if got != want {
		t.Fatalf("sigV4EncodePath mismatch: got %q, want %q", got, want)
	}
}

func TestAttendanceWALConcurrentFlushNoLoss(t *testing.T) {
	mgr, _ := setupBugfixMgr(t)
	defer mgr.Close()

	const n = 60
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			id := fmt.Sprintf("cid-%d", idx)
			mgr.RecordClientEvent("join", "race-room", id, id, []string{"message"})
			mgr.RecordClientEvent("leave", "race-room", id, id, []string{"message"})
			if idx%3 == 0 {
				_ = mgr.FlushAttendanceWAL(true)
			} else {
				_ = mgr.FlushAttendanceWAL(false)
			}
		}(i)
	}
	wg.Wait()
	if err := mgr.FlushAttendanceWAL(true); err != nil {
		t.Fatal(err)
	}

	mgr2, err := New(mgr.dataDir, mgr.groupsDir, "", "", "")
	if err != nil {
		t.Fatal(err)
	}
	defer mgr2.Close()
	rows := mgr2.ListAttendance("race-room", "")
	if len(rows) != n {
		t.Fatalf("expected all %d attendance records preserved, got %d", n, len(rows))
	}
}

func TestCorruptAttendanceJSONBackedUp(t *testing.T) {
	dir := t.TempDir()
	groupsDir := t.TempDir()
	if err := os.WriteFile(dir+string(os.PathSeparator)+"attendance.json", []byte("{broken-json"), 0600); err != nil {
		t.Fatal(err)
	}
	mgr, err := New(dir, groupsDir, "", "", "")
	if err != nil {
		t.Fatal(err)
	}
	defer mgr.Close()
	if _, err := os.Stat(dir + string(os.PathSeparator) + "attendance.json.corrupt"); err != nil {
		t.Fatalf("expected corrupt attendance.json backed up to .corrupt: %v", err)
	}
}
