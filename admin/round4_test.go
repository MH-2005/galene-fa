package admin

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestBulkCSVBlankLinesAndTruncation(t *testing.T) {
	mgr, _, _ := newTestManager(t, "admin", "secretpass123")
	defer mgr.Close()
	var sb strings.Builder
	sb.WriteString("username,password,display_name,role\n\n")
	for i := 1; i <= 500; i++ {
		fmt.Fprintf(&sb, "usr%03d,pass1234,کاربر %d,message\n", i, i)
		if i%50 == 0 {
			sb.WriteString("\n")
		}
	}
	res := mgr.ParseBulkCSV(sb.String())
	if res.Truncated {
		t.Fatalf("expected exactly 500 users with blank lines not to truncate")
	}
	if res.ValidCount != 500 || res.InvalidCount != 0 {
		t.Fatalf("expected 500 valid / 0 invalid, got %d / %d", res.ValidCount, res.InvalidCount)
	}

	// Now add 501st user -> must flag Truncated and BulkImport must reject it
	sb.WriteString("usr501,pass1234,کاربر اضافی,message\n")
	res2 := mgr.ParseBulkCSV(sb.String())
	if !res2.Truncated {
		t.Fatalf("expected 501 users to set Truncated=true")
	}
	if _, err := mgr.BulkImport(sb.String(), nil); err == nil {
		t.Fatalf("expected BulkImport to reject truncated CSV")
	}
}

func TestClassMetaCorruptBackup(t *testing.T) {
	dir := t.TempDir()
	metaPath := filepath.Join(dir, "class_meta.json")
	if err := os.WriteFile(metaPath, []byte("{broken json"), 0600); err != nil {
		t.Fatal(err)
	}
	m := &Manager{dataDir: dir, classMeta: make(map[string]time.Time)}
	if err := m.loadClassMeta(); err != nil {
		t.Fatalf("expected graceful recovery, got %v", err)
	}
	matches, _ := filepath.Glob(filepath.Join(dir, "class_meta.json.corrupt.*"))
	if len(matches) != 1 {
		t.Fatalf("expected corrupt backup file, found %v", matches)
	}
}

func TestCreateSessionEvictsIdleExpiredSessions(t *testing.T) {
	mgr, _, _ := newTestManager(t, "admin", "secretpass123")
	defer mgr.Close()
	now := time.Now()
	mgr.authMu.Lock()
	for i := 0; i < maxSessions; i++ {
		id := fmt.Sprintf("sess-%02d", i)
		lastSeen := now
		if i == 0 {
			lastSeen = now.Add(-sessionIdleTTL - time.Minute)
		}
		mgr.sessions[id] = &session{
			id:         id,
			username:   "admin",
			expiresAt:  now.Add(time.Hour),
			lastSeenAt: lastSeen,
		}
	}
	mgr.authMu.Unlock()

	s, err := mgr.createSession("admin")
	if err != nil {
		t.Fatal(err)
	}
	mgr.authMu.Lock()
	defer mgr.authMu.Unlock()
	if _, ok := mgr.sessions["sess-00"]; ok {
		t.Fatalf("expected idle-expired sess-00 to be evicted")
	}
	if _, ok := mgr.sessions["sess-01"]; !ok {
		t.Fatalf("expected active sess-01 to be kept")
	}
	if _, ok := mgr.sessions[s.id]; !ok {
		t.Fatalf("expected new session to exist")
	}
}

func TestBulkPreviewBodyCap(t *testing.T) {
	mgr, _, _ := newTestManager(t, "admin", "secretpass123")
	defer mgr.Close()
	s, err := mgr.createSession("admin")
	if err != nil {
		t.Fatal(err)
	}
	oversized := `{"csv":"` + strings.Repeat("a", maxBulkImportBody+1024) + `"}`
	req := httptest.NewRequest(http.MethodPost, "/admin/api/users/bulk-preview", strings.NewReader(oversized))
	req.AddCookie(&http.Cookie{Name: sessionCookieName, Value: s.id})
	req.Header.Set("X-Requested-With", "FastRoomAdmin")
	req.Header.Set("X-CSRF-Token", s.csrfToken)
	w := httptest.NewRecorder()
	mgr.Handler().ServeHTTP(w, req)
	if w.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413 for oversized bulk-preview, got %d", w.Code)
	}
}

func TestAttendanceAnalyticsAndXLSX(t *testing.T) {
	mgr, _, _ := newTestManager(t, "admin", "secretpass123")
	defer mgr.Close()
	mgr.mu.Lock()
	mgr.users["001234"] = UserRecord{
		Username:    "001234",
		DisplayName: "سارا محمدی",
		DefaultRole: "message",
		Classes:     map[string]string{"cls-a": "message"},
	}
	mgr.users["absent1"] = UserRecord{
		Username:    "absent1",
		DisplayName: "علی غایب",
		DefaultRole: "message",
		Classes:     map[string]string{"cls-a": "message"},
	}
	mgr.mu.Unlock()

	t0 := time.Now().UTC().Add(-40 * time.Minute)
	t1 := t0.Add(25 * time.Minute)
	tLate := t0.Add(20 * time.Minute)
	tLateEnd := tLate.Add(15 * time.Minute)
	mgr.attMu.Lock()
	mgr.attendance = []AttendanceRecord{
		{ClientID: "c1", Group: "cls-a", Username: "001234", Role: "message", JoinedAt: t0, LeftAt: &t1, DurationSec: 1500, Active: false},
		{ClientID: "c2", Group: "cls-a", Username: "=1+1", Role: "message", JoinedAt: tLate, LeftAt: &tLateEnd, DurationSec: 900, Active: false},
	}
	mgr.attMu.Unlock()

	summary := mgr.SummarizeAttendance("cls-a", "", 10)
	if len(summary) != 3 {
		t.Fatalf("expected 3 summary rows (present, late, absent), got %d", len(summary))
	}
	byUser := map[string]AttendanceSummary{}
	for _, s := range summary {
		byUser[s.Username] = s
	}
	if byUser["001234"].Status != "present" || byUser["001234"].TotalMinutes != 25 {
		t.Fatalf("unexpected present row: %+v", byUser["001234"])
	}
	if byUser["=1+1"].Status != "late" {
		t.Fatalf("expected late status for =1+1, got %+v", byUser["=1+1"])
	}
	if byUser["absent1"].Status != "absent" {
		t.Fatalf("expected absent status for absent1, got %+v", byUser["absent1"])
	}

	xlsxBytes, err := mgr.ExportAttendanceXLSX("cls-a", "", 10)
	if err != nil {
		t.Fatalf("ExportAttendanceXLSX failed: %v", err)
	}
	zr, err := zip.NewReader(bytes.NewReader(xlsxBytes), int64(len(xlsxBytes)))
	if err != nil {
		t.Fatalf("invalid xlsx zip: %v", err)
	}
	files := map[string]string{}
	for _, f := range zr.File {
		rc, err := f.Open()
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(rc)
		rc.Close()
		files[f.Name] = string(b)
	}
	if _, ok := files["xl/worksheets/sheet1.xml"]; !ok {
		t.Fatal("missing sheet1.xml")
	}
	sheet2, ok := files["xl/worksheets/sheet2.xml"]
	if !ok {
		t.Fatal("missing sheet2.xml")
	}
	if !strings.Contains(sheet2, `rightToLeft="1"`) {
		t.Fatal("expected RTL sheetView in sheet2.xml")
	}
	if !strings.Contains(sheet2, "&#39;=1+1") && !strings.Contains(sheet2, "'=1+1") {
		t.Fatal("expected formula prefix neutralized in sheet2.xml")
	}
	if !strings.Contains(sheet2, "001234") || !strings.Contains(sheet2, `s="2" t="inlineStr"`) {
		t.Fatal("expected text-formatted leading zero preservation in sheet2.xml")
	}
	if !strings.Contains(sheet2, "غایب") || !strings.Contains(sheet2, "با تأخیر") {
		t.Fatal("expected Persian attendance status labels in sheet2.xml")
	}
}

func TestAttendancePagination(t *testing.T) {
	mgr, _, _ := newTestManager(t, "admin", "secretpass123")
	defer mgr.Close()
	s, err := mgr.createSession("admin")
	if err != nil {
		t.Fatal(err)
	}
	base := time.Now().UTC().Add(-time.Hour)
	mgr.attMu.Lock()
	for i := 0; i < 5; i++ {
		j := base.Add(time.Duration(i) * time.Minute)
		l := j.Add(5 * time.Minute)
		mgr.attendance = append(mgr.attendance, AttendanceRecord{
			ClientID: fmt.Sprintf("p%d", i), Group: "cls-p", Username: fmt.Sprintf("user%d", i),
			Role: "message", JoinedAt: j, LeftAt: &l, DurationSec: 300, Active: false,
		})
	}
	mgr.attMu.Unlock()

	h := mgr.Handler()
	get := func(path string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req.AddCookie(&http.Cookie{Name: sessionCookieName, Value: s.id})
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		return w
	}

	// Backward-compatible unpaged array
	wRaw := get("/admin/api/attendance?group=cls-p")
	if wRaw.Code != http.StatusOK {
		t.Fatalf("expected 200 raw, got %d", wRaw.Code)
	}
	var raw []AttendanceRecord
	if err := json.Unmarshal(wRaw.Body.Bytes(), &raw); err != nil || len(raw) != 5 {
		t.Fatalf("expected 5 raw records, err=%v len=%d", err, len(raw))
	}

	// Paged slice: page 2, size 2 -> items 2, total 5, totalPages 3
	wPage := get("/admin/api/attendance?group=cls-p&paged=1&page=2&pageSize=2")
	if wPage.Code != http.StatusOK {
		t.Fatalf("expected 200 paged, got %d", wPage.Code)
	}
	var pg pagedResponse[AttendanceRecord]
	if err := json.Unmarshal(wPage.Body.Bytes(), &pg); err != nil {
		t.Fatal(err)
	}
	if pg.Total != 5 || pg.TotalPages != 3 || pg.Page != 2 || len(pg.Items) != 2 {
		t.Fatalf("unexpected page response: %+v", pg)
	}

	// Out-of-range page clamps to last page (page 3, 1 item)
	wClamp := get("/admin/api/attendance/summary?group=cls-p&paged=1&page=99&pageSize=2")
	if wClamp.Code != http.StatusOK {
		t.Fatalf("expected 200 summary paged, got %d", wClamp.Code)
	}
	var spg pagedResponse[AttendanceSummary]
	if err := json.Unmarshal(wClamp.Body.Bytes(), &spg); err != nil {
		t.Fatal(err)
	}
	if spg.Page != 3 || spg.Total != 5 || spg.TotalPages != 3 || len(spg.Items) != 1 {
		t.Fatalf("unexpected clamped summary page: %+v", spg)
	}
}
