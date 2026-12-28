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

	"github.com/jech/galene/group"
)

func setupBugfixMgr(t *testing.T) (*Manager, string) {
	t.Helper()
	mgr, _, groupsDir := newTestManager(t, "super", "SuperSecret123")
	return mgr, groupsDir
}

func TestValidateUsernameUTF8Runes(t *testing.T) {
	if err := ValidateUsername("آ"); err == nil {
		t.Fatalf("expected 1-rune Persian username to be rejected (2 bytes must not pass)")
	}
	longValid := strings.Repeat("ب", 40) // 40 runes, 80 bytes
	if err := ValidateUsername(longValid); err != nil {
		t.Fatalf("expected 40-rune Persian username to be valid, got: %v", err)
	}
	tooLong := strings.Repeat("ب", 65)
	if err := ValidateUsername(tooLong); err == nil {
		t.Fatalf("expected 65-rune Persian username to be rejected")
	}
}

func TestValidatePublicBaseURL(t *testing.T) {
	bad := []string{
		"javascript:alert(1)",
		"JAVASCRIPT:alert(1)",
		"data:text/html,<script>",
		"ftp://example.com",
		"meet.example.com",
		"https://",
		"https://user:pass@meet.example.com",
	}
	for _, u := range bad {
		if _, err := ValidatePublicBaseURL(u); err == nil {
			t.Errorf("expected ValidatePublicBaseURL(%q) to fail", u)
		}
	}
	good := map[string]string{
		"":                          "",
		"  ":                        "",
		"https://meet.example.com/": "https://meet.example.com",
		"http://127.0.0.1:8443":     "http://127.0.0.1:8443",
	}
	for in, want := range good {
		got, err := ValidatePublicBaseURL(in)
		if err != nil || got != want {
			t.Errorf("ValidatePublicBaseURL(%q) = (%q, %v), want (%q, nil)", in, got, err, want)
		}
	}
}

func TestCloseClassOnEmptyRoom(t *testing.T) {
	mgr, _ := setupBugfixMgr(t)
	slug := "empty-lock-test"
	defer group.Delete(slug)

	req := httptest.NewRequest(http.MethodPost, "/admin/api/classes", nil)
	if _, err := mgr.SaveClass(slug, classWriteReq{
		Slug: slug, DisplayName: "Empty", AccessMode: "open", GuestChat: true,
	}, true, req); err != nil {
		t.Fatalf("SaveClass failed: %v", err)
	}
	// Evict from memory so room is empty/unloaded
	group.Delete(slug)
	if group.Get(slug) != nil {
		t.Fatalf("expected room to be unloaded before CloseClass")
	}
	if err := mgr.CloseClass(slug, false, "بسته شد"); err != nil {
		t.Fatalf("CloseClass failed on empty room: %v", err)
	}
	g := group.Get(slug)
	if g == nil {
		t.Fatalf("expected CloseClass to load room and lock it")
	}
	locked, _ := g.Locked()
	if !locked {
		t.Fatalf("expected empty room to be locked after CloseClass")
	}
}

func TestListUsersCombinedClassAndRoleFilter(t *testing.T) {
	mgr, _ := setupBugfixMgr(t)
	if _, err := mgr.CreateUser(userWriteReq{
		Username: "alice", DisplayName: "Alice", Password: "Password1",
		DefaultRole: "op",
		Classes:     map[string]string{"math": "message"},
	}); err != nil {
		t.Fatalf("CreateUser failed: %v", err)
	}
	if got := mgr.ListUsers("", "op", "math"); len(got) != 0 {
		t.Fatalf("expected alice (default op, math message) excluded for role=op&class=math, got %d", len(got))
	}
	if got := mgr.ListUsers("", "message", "math"); len(got) != 1 || got[0].Username != "alice" {
		t.Fatalf("expected alice returned for role=message&class=math, got %+v", got)
	}
	if got := mgr.ListUsers("", "op", ""); len(got) != 1 || got[0].Username != "alice" {
		t.Fatalf("expected alice returned for role=op without class filter, got %+v", got)
	}
}

func TestWildcardArrayPermissions(t *testing.T) {
	mgr, groupsDir := setupBugfixMgr(t)
	raw1 := `{"displayName":"ArrMsg","wildcard-user":{"password":{"type":"wildcard"},"permissions":["message"]}}`
	raw2 := `{"displayName":"ArrObs","wildcard-user":{"password":{"type":"wildcard"},"permissions":[]}}`
	if err := os.WriteFile(filepath.Join(groupsDir, "arr-msg.json"), []byte(raw1), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(groupsDir, "arr-obs.json"), []byte(raw2), 0644); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodGet, "/admin/api/classes", nil)
	list, err := mgr.ListClasses(req)
	if err != nil {
		t.Fatal(err)
	}
	bySlug := map[string]ClassDTO{}
	for _, c := range list {
		bySlug[c.Slug] = c
	}
	if !bySlug["arr-msg"].GuestChat {
		t.Fatalf("expected arr-msg wildcard array [\"message\"] to have GuestChat=true")
	}
	if bySlug["arr-obs"].GuestChat {
		t.Fatalf("expected arr-obs wildcard array [] to have GuestChat=false")
	}
}

func TestProxyHeadersLoopbackOnly(t *testing.T) {
	// Non-loopback must NOT trust X-Forwarded-Proto or X-Forwarded-For
	ext := httptest.NewRequest(http.MethodPost, "/admin/api/login", nil)
	ext.RemoteAddr = "203.0.113.10:12345"
	ext.Header.Set("X-Forwarded-Proto", "https")
	ext.Header.Set("X-Forwarded-For", "198.51.100.7")
	if isHTTPS(ext) {
		t.Fatalf("must not trust X-Forwarded-Proto from non-loopback peer")
	}
	if got := clientIP(ext); got != "203.0.113.10" {
		t.Fatalf("expected clientIP 203.0.113.10, got %q", got)
	}

	// Loopback trusts both X-Forwarded-Proto and X-Forwarded-For
	local := httptest.NewRequest(http.MethodPost, "/admin/api/login", nil)
	local.RemoteAddr = "127.0.0.1:4444"
	local.Header.Set("X-Forwarded-Proto", "https")
	local.Header.Set("X-Forwarded-For", "198.51.100.7, 10.0.0.1")
	if !isHTTPS(local) {
		t.Fatalf("expected loopback X-Forwarded-Proto: https to be trusted")
	}
	if got := clientIP(local); got != "198.51.100.7" {
		t.Fatalf("expected clientIP 198.51.100.7, got %q", got)
	}
}

func TestSettingsUnlimitedAndBaseURLValidation(t *testing.T) {
	mgr, _ := setupBugfixMgr(t)
	h := mgr.Handler()
	sess, err := mgr.createSession("super")
	if err != nil {
		t.Fatal(err)
	}
	doPut := func(body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodPut, "/admin/api/settings", bytes.NewBufferString(body))
		r.AddCookie(&http.Cookie{Name: sessionCookieName, Value: sess.id})
		r.Header.Set("X-Requested-With", "FastRoomAdmin")
		r.Header.Set("X-CSRF-Token", sess.csrfToken)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}

	// Reject javascript: PublicBaseURL
	if w := doPut(`{"globalMaxClients":200,"safePublisherLimit":4,"publicBaseURL":"javascript:alert(1)"}`); w.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for javascript: publicBaseURL, got %d (%s)", w.Code, w.Body.String())
	}

	// Allow 0 (unlimited)
	if w := doPut(`{"globalMaxClients":0,"safePublisherLimit":4,"publicBaseURL":"https://meet.example.com/"}`); w.Code != http.StatusOK {
		t.Fatalf("expected 200 for globalMaxClients=0, got %d (%s)", w.Code, w.Body.String())
	}
	if group.GlobalMaxClients() != 0 {
		t.Fatalf("expected group.GlobalMaxClients() == 0, got %d", group.GlobalMaxClients())
	}
	var got Settings
	if err := json.Unmarshal(doPut(`{"globalMaxClients":0,"safePublisherLimit":4,"publicBaseURL":"https://meet.example.com/"}`).Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.PublicBaseURL != "https://meet.example.com" {
		t.Fatalf("expected trimmed publicBaseURL, got %q", got.PublicBaseURL)
	}
}

func TestSyncUserPasswordAcrossClasses(t *testing.T) {
	mgr, groupsDir := setupBugfixMgr(t)
	defer group.Delete("class-a")
	defer group.Delete("class-b")
	req := httptest.NewRequest(http.MethodPost, "/admin/api/classes", nil)
	for _, s := range []string{"class-a", "class-b"} {
		if _, err := mgr.SaveClass(s, classWriteReq{Slug: s, DisplayName: s, AccessMode: "private"}, true, req); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := mgr.CreateUser(userWriteReq{
		Username: "student1", DisplayName: "Student 1", Password: "OldPassword1",
		DefaultRole: "message",
		Classes:     map[string]string{"class-a": "message", "class-b": "present"},
	}); err != nil {
		t.Fatal(err)
	}

	newPW, err := hashPassword("NewPassword2", bcryptCostUser)
	if err != nil {
		t.Fatal(err)
	}
	// Unrelated group must NOT overwrite managed user
	mgr.SyncUserPassword("other-legacy-group", "student1", newPW)
	if ok, _ := mgr.users["student1"].Password.Match("OldPassword1"); !ok {
		t.Fatalf("unrelated group must not overwrite managed user password")
	}

	// Assigned group syncs data/users.json and class-b.json
	mgr.SyncUserPassword("class-a", "student1", newPW)
	if ok, _ := mgr.users["student1"].Password.Match("NewPassword2"); !ok {
		t.Fatalf("expected data/users.json password updated")
	}
	b, err := os.ReadFile(filepath.Join(groupsDir, "class-b.json"))
	if err != nil {
		t.Fatal(err)
	}
	var desc group.Description
	if err := json.Unmarshal(b, &desc); err != nil {
		t.Fatal(err)
	}
	if ok, _ := desc.Users["student1"].Password.Match("NewPassword2"); !ok {
		t.Fatalf("expected class-b.json password synced")
	}
}
