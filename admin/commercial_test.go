package admin

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/jech/galene/group"
	"github.com/jech/galene/token"
)

func TestBrandingDefaultsValidationAndEndpoint(t *testing.T) {
	mgr, _ := setupBugfixMgr(t)
	h := mgr.Handler()
	bh := mgr.BrandingHandler()

	// Public /branding.json works without auth
	bw := httptest.NewRecorder()
	bh.ServeHTTP(bw, httptest.NewRequest(http.MethodGet, "/branding.json", nil))
	if bw.Code != http.StatusOK {
		t.Fatalf("expected 200 from /branding.json, got %d", bw.Code)
	}
	var b Branding
	if err := json.Unmarshal(bw.Body.Bytes(), &b); err != nil {
		t.Fatal(err)
	}
	if b.BrandName != "فَست‌روم" || !ValidateHexColor(b.PrimaryColor) {
		t.Fatalf("unexpected default branding: %+v", b)
	}

	// Reject invalid primary color via PUT /admin/api/settings
	sess, err := mgr.createSession("super")
	if err != nil {
		t.Fatal(err)
	}
	putSettings := func(payload string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodPut, "/admin/api/settings", bytes.NewBufferString(payload))
		r.AddCookie(&http.Cookie{Name: sessionCookieName, Value: sess.id})
		r.Header.Set("X-Requested-With", "FastRoomAdmin")
		r.Header.Set("X-CSRF-Token", sess.csrfToken)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	if w := putSettings(`{"globalMaxClients":0,"safePublisherLimit":4,"branding":{"brandName":"Brand","primaryColor":"not-a-hex"}}`); w.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid primaryColor, got %d", w.Code)
	}
	if w := putSettings(`{"globalMaxClients":0,"safePublisherLimit":4,"branding":{"brandName":"آکادمی تست","homeTitle":"خوش آمدید","welcomeText":"ورود به کلاس‌ها","primaryColor":"#e11d48"}}`); w.Code != http.StatusOK {
		t.Fatalf("expected 200 for valid branding, got %d: %s", w.Code, w.Body.String())
	}

	bw2 := httptest.NewRecorder()
	bh.ServeHTTP(bw2, httptest.NewRequest(http.MethodGet, "/branding.json", nil))
	if err := json.Unmarshal(bw2.Body.Bytes(), &b); err != nil {
		t.Fatal(err)
	}
	if b.BrandName != "آکادمی تست" || b.PrimaryColor != "#e11d48" {
		t.Fatalf("expected updated branding, got %+v", b)
	}
}

func TestAttendanceTrackingAndSafeCSVExport(t *testing.T) {
	mgr, _ := setupBugfixMgr(t)
	mgr.RecordClientEvent("join", "math", "cid-1", "=HYPERLINK(\"http://evil\")", []string{"message"})
	time.Sleep(15 * time.Millisecond)
	mgr.RecordClientEvent("leave", "math", "cid-1", "=HYPERLINK(\"http://evil\")", []string{"message"})

	mgr.RecordClientEvent("join", "math", "cid-2", "سارا", []string{"present"})
	list := mgr.ListAttendance("math", "")
	if len(list) != 2 {
		t.Fatalf("expected 2 attendance records, got %d", len(list))
	}
	csvBytes := mgr.ExportAttendanceCSV("math", "")
	if !bytes.HasPrefix(csvBytes, []byte{0xEF, 0xBB, 0xBF}) {
		t.Fatalf("expected UTF-8 BOM prefix in attendance CSV")
	}
	csvStr := string(csvBytes)
	if !strings.Contains(csvStr, "'=HYPERLINK") {
		t.Fatalf("expected formula-injection neutralization prefix on username, got: %s", csvStr)
	}
	if !strings.Contains(csvStr, "سارا") {
		t.Fatalf("expected Persian attendee name in CSV")
	}
}

func TestRecordingsListTraversalAndDelete(t *testing.T) {
	mgr, _ := setupBugfixMgr(t)
	recDir := t.TempDir()
	mgr.SetRecordingsDir(recDir)

	classDir := filepath.Join(recDir, "class-a")
	if err := os.MkdirAll(classDir, 0755); err != nil {
		t.Fatal(err)
	}
	recFile := filepath.Join(classDir, "2026-12-28.webm")
	if err := os.WriteFile(recFile, []byte("fake-webm-bytes"), 0644); err != nil {
		t.Fatal(err)
	}

	sum, err := mgr.ListRecordings("")
	if err != nil {
		t.Fatal(err)
	}
	if sum.TotalFiles != 1 || sum.TotalBytes != int64(len("fake-webm-bytes")) {
		t.Fatalf("unexpected recordings summary: %+v", sum)
	}
	if _, err := mgr.SafeRecordingPath("class-a", "../secret.txt"); err == nil {
		t.Fatalf("expected path traversal blocked for recording filename")
	}
	if _, err := mgr.SafeRecordingPath("../etc", "passwd"); err == nil {
		t.Fatalf("expected path traversal blocked for recording slug")
	}
	if err := mgr.DeleteRecording("class-a", "2026-12-28.webm"); err != nil {
		t.Fatalf("DeleteRecording failed: %v", err)
	}
	if _, err := os.Stat(recFile); !os.IsNotExist(err) {
		t.Fatalf("expected recording file removed")
	}
}

func TestInvitesCreateListAndDelete(t *testing.T) {
	mgr, _ := setupBugfixMgr(t)
	tokFile := filepath.Join(t.TempDir(), "tokens.jsonl")
	token.SetStatefulFilename(tokFile)
	t.Cleanup(func() { token.SetStatefulFilename("") })

	req := httptest.NewRequest(http.MethodPost, "/admin/api/classes", nil)
	if _, err := mgr.SaveClass("class-a", classWriteReq{Slug: "class-a", DisplayName: "A", AccessMode: "private"}, true, req); err != nil {
		t.Fatal(err)
	}
	defer group.Delete("class-a")

	inv, err := mgr.CreateInvite(inviteCreateReq{
		Group:        "class-a",
		Username:     "guest-vip",
		Role:         "present",
		ExpiresHours: 12,
	}, req)
	if err != nil {
		t.Fatalf("CreateInvite failed: %v", err)
	}
	if inv.Token == "" || !strings.Contains(inv.JoinURL, "?token="+inv.Token) {
		t.Fatalf("unexpected invite DTO: %+v", inv)
	}
	list, err := mgr.ListInvites("class-a", req)
	if err != nil || len(list) != 1 {
		t.Fatalf("expected 1 invite, got %d (err=%v)", len(list), err)
	}
	if err := mgr.DeleteInvite(inv.Token); err != nil {
		t.Fatalf("DeleteInvite failed: %v", err)
	}
	list2, err := mgr.ListInvites("class-a", req)
	if err != nil || len(list2) != 0 {
		t.Fatalf("expected 0 invites after delete, got %d (err=%v)", len(list2), err)
	}
}

func TestAdminHSTSHeaderWhenHTTPS(t *testing.T) {
	mgr, _ := setupBugfixMgr(t)
	h := mgr.Handler()
	r := httptest.NewRequest(http.MethodGet, "/admin/api/status", nil)
	r.RemoteAddr = "127.0.0.1:9999"
	r.Header.Set("X-Forwarded-Proto", "https")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Header().Get("Strict-Transport-Security") == "" {
		t.Fatalf("expected HSTS header on HTTPS /admin/ response")
	}
}
