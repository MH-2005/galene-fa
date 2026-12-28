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

func newTestManager(t *testing.T, initUser, initPass string) (*Manager, string, string) {
	t.Helper()
	base := t.TempDir()
	dataDir := filepath.Join(base, "data")
	groupsDir := filepath.Join(base, "groups")
	staticDir := filepath.Join(base, "static")
	for _, d := range []string{dataDir, groupsDir, staticDir, filepath.Join(staticDir, "admin")} {
		if err := os.MkdirAll(d, 0755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(staticDir, "admin", "index.html"), []byte("<html lang=\"fa\" dir=\"rtl\">admin</html>"), 0644); err != nil {
		t.Fatal(err)
	}

	oldDir := group.Directory
	oldData := group.DataDirectory
	group.Directory = groupsDir
	group.DataDirectory = dataDir
	t.Cleanup(func() {
		group.Directory = oldDir
		group.DataDirectory = oldData
		group.SetGlobalMaxClients(0)
		group.Delete("class-a")
		group.Delete("class-b")
		group.Delete("class-c")
	})

	mgr, err := New(dataDir, groupsDir, staticDir, initUser, initPass)
	if err != nil {
		t.Fatalf("admin.New failed: %v", err)
	}
	t.Cleanup(mgr.Close)
	return mgr, dataDir, groupsDir
}

func doJSON(h http.Handler, method, target string, body any, cookie *http.Cookie, csrf string, withHeader bool) *httptest.ResponseRecorder {
	var buf bytes.Buffer
	if body != nil {
		_ = json.NewEncoder(&buf).Encode(body)
	}
	req := httptest.NewRequest(method, target, &buf)
	req.RemoteAddr = "198.51.100.10:12345"
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if withHeader {
		req.Header.Set("X-Requested-With", "FastRoomAdmin")
	}
	if csrf != "" {
		req.Header.Set("X-CSRF-Token", csrf)
	}
	if cookie != nil {
		req.AddCookie(cookie)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestSlugAndUsernameValidation(t *testing.T) {
	badSlugs := []string{"", "a", "../evil", "foo/bar", "class.json", "admin", "ws", "bad slug", strings.Repeat("x", 60)}
	for _, s := range badSlugs {
		if err := ValidateSlug(s); err == nil {
			t.Fatalf("expected invalid slug %q to fail", s)
		}
	}
	for _, s := range []string{"class-a", "math_101", "room2", "seminar"} {
		if err := ValidateSlug(s); err != nil {
			t.Fatalf("expected valid slug %q to pass: %v", s, err)
		}
	}
	for _, u := range []string{"", "a/b", "a\\b", ".hidden", "x"} {
		if err := ValidateUsername(u); err == nil {
			t.Fatalf("expected invalid username %q to fail", u)
		}
	}
	for _, u := range []string{"s.rezayi", "ali_12", "student-1"} {
		if err := ValidateUsername(u); err != nil {
			t.Fatalf("expected valid username %q to pass: %v", u, err)
		}
	}
}

func TestSetupAuthCSRFAndRateLimit(t *testing.T) {
	mgr, _, _ := newTestManager(t, "", "")
	h := mgr.Handler()

	// 1. Uninitialized status
	rec := doJSON(h, http.MethodGet, "/admin/api/status", nil, nil, "", false)
	if rec.Code != http.StatusOK {
		t.Fatalf("status code=%d", rec.Code)
	}
	var st map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &st)
	if st["initialized"] != false {
		t.Fatalf("expected initialized=false, got %v", st)
	}

	// 2. Setup without CSRF header must fail 403
	rec = doJSON(h, http.MethodPost, "/admin/api/setup", map[string]string{
		"username": "boss", "password": "strongpassword123",
	}, nil, "", false)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("setup without X-Requested-With expected 403, got %d", rec.Code)
	}

	// 3. First-run setup succeeds
	rec = doJSON(h, http.MethodPost, "/admin/api/setup", map[string]string{
		"username": "boss", "password": "strongpassword123",
	}, nil, "", true)
	if rec.Code != http.StatusCreated {
		t.Fatalf("setup expected 201, got %d: %s", rec.Code, rec.Body.String())
	}

	// 4. Second setup MUST return 409 Conflict
	rec = doJSON(h, http.MethodPost, "/admin/api/setup", map[string]string{
		"username": "hacker", "password": "strongpassword123",
	}, nil, "", true)
	if rec.Code != http.StatusConflict {
		t.Fatalf("second setup expected 409, got %d", rec.Code)
	}

	// 5. Rate-limit brute force (5 fails -> 6th returns 429)
	for i := 0; i < 5; i++ {
		rec = doJSON(h, http.MethodPost, "/admin/api/login", map[string]string{
			"username": "boss", "password": "wrongpassword",
		}, nil, "", true)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("fail #%d expected 401, got %d", i+1, rec.Code)
		}
	}
	rec = doJSON(h, http.MethodPost, "/admin/api/login", map[string]string{
		"username": "boss", "password": "wrongpassword",
	}, nil, "", true)
	if rec.Code != http.StatusTooManyRequests {
		t.Fatalf("6th fail expected 429, got %d", rec.Code)
	}
}

func TestClassesUsersBulkImportAndAtomicSync(t *testing.T) {
	mgr, _, groupsDir := newTestManager(t, "admin", "secretpass123")
	h := mgr.Handler()

	// Login
	rec := doJSON(h, http.MethodPost, "/admin/api/login", map[string]string{
		"username": "admin", "password": "secretpass123",
	}, nil, "", true)
	if rec.Code != http.StatusOK {
		t.Fatalf("login failed: %d %s", rec.Code, rec.Body.String())
	}
	var loginResp struct {
		Username  string `json:"username"`
		CSRFToken string `json:"csrfToken"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &loginResp)
	cookies := rec.Result().Cookies()
	if len(cookies) == 0 {
		t.Fatal("expected session cookie")
	}
	sessCookie := cookies[0]
	if !sessCookie.HttpOnly || sessCookie.SameSite != http.SameSiteStrictMode {
		t.Fatalf("cookie security flags missing: %+v", sessCookie)
	}

	// Mutating request without CSRF token must fail 403
	rec = doJSON(h, http.MethodPut, "/admin/api/settings", map[string]any{
		"globalMaxClients": 150,
	}, sessCookie, "", true)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("missing CSRF token expected 403, got %d", rec.Code)
	}

	// Update settings -> updates group.GlobalMaxClients immediately
	rec = doJSON(h, http.MethodPut, "/admin/api/settings", map[string]any{
		"globalMaxClients":   150,
		"safePublisherLimit": 4,
	}, sessCookie, loginResp.CSRFToken, true)
	if rec.Code != http.StatusOK {
		t.Fatalf("settings update failed: %d %s", rec.Code, rec.Body.String())
	}
	if group.GlobalMaxClients() != 150 {
		t.Fatalf("expected GlobalMaxClients=150, got %d", group.GlobalMaxClients())
	}

	// Pre-populate legacy unmanaged user in class-a.json to ensure preservation
	legacy := `{"displayName":"Legacy","users":{"legacy_op":{"password":{"type":"plain","key":"abc"},"permissions":"op"}}}`
	if err := os.WriteFile(filepath.Join(groupsDir, "class-a.json"), []byte(legacy), 0644); err != nil {
		t.Fatal(err)
	}

	// Update class-a with open guest & create class-b private
	rec = doJSON(h, http.MethodPut, "/admin/api/classes/class-a", map[string]any{
		"displayName":    "کلاس الف",
		"maxClients":     100,
		"accessMode":     "open",
		"guestChat":      true,
		"allowRecording": true,
		"public":         true,
	}, sessCookie, loginResp.CSRFToken, true)
	if rec.Code != http.StatusOK {
		t.Fatalf("put class-a failed: %d %s", rec.Code, rec.Body.String())
	}

	rec = doJSON(h, http.MethodPost, "/admin/api/classes", map[string]any{
		"slug":           "class-b",
		"displayName":    "کلاس ب",
		"maxClients":     100,
		"accessMode":     "private",
		"guestChat":      false,
		"allowRecording": false,
		"public":         false,
	}, sessCookie, loginResp.CSRFToken, true)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create class-b failed: %d %s", rec.Code, rec.Body.String())
	}

	// Bulk CSV preview & import into both classes
	csvData := "sara.a,Pass1234,سارا احمدی,present\nali.r,Pass5678,علی رضایی,message\nbad/name,Pass0000,نام نامعتبر,message\nsara.a,DupPass,تکراری,message"
	rec = doJSON(h, http.MethodPost, "/admin/api/users/bulk-preview", map[string]any{
		"csv": csvData,
	}, sessCookie, loginResp.CSRFToken, true)
	if rec.Code != http.StatusOK {
		t.Fatalf("bulk-preview failed: %d %s", rec.Code, rec.Body.String())
	}
	var prev struct {
		ValidCount   int `json:"validCount"`
		InvalidCount int `json:"invalidCount"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &prev)
	if prev.ValidCount != 2 || prev.InvalidCount != 2 {
		t.Fatalf("unexpected preview counts: %+v", prev)
	}

	rec = doJSON(h, http.MethodPost, "/admin/api/users/bulk-import", map[string]any{
		"csv":     csvData,
		"classes": []string{"class-a", "class-b"},
	}, sessCookie, loginResp.CSRFToken, true)
	if rec.Code != http.StatusOK {
		t.Fatalf("bulk-import failed: %d %s", rec.Code, rec.Body.String())
	}

	// Verify Galene reads both JSON files cleanly with DisallowUnknownFields
	descA, err := group.GetDescription("class-a")
	if err != nil {
		t.Fatalf("GetDescription(class-a) failed: %v", err)
	}
	if _, ok := descA.Users["legacy_op"]; !ok {
		t.Fatal("legacy unmanaged user must be preserved")
	}
	if _, ok := descA.Users["sara.a"]; !ok {
		t.Fatal("bulk imported user sara.a missing in class-a")
	}
	if descA.Users["sara.a"].Password.Type != "bcrypt" {
		t.Fatalf("expected bcrypt hash, got %q", descA.Users["sara.a"].Password.Type)
	}
	if descA.WildcardUser == nil {
		t.Fatal("open class-a must have wildcard-user")
	}

	descB, err := group.GetDescription("class-b")
	if err != nil {
		t.Fatalf("GetDescription(class-b) failed: %v", err)
	}
	if descB.WildcardUser != nil {
		t.Fatal("private class-b must not have wildcard-user")
	}

	// Ensure password hashes never leak in GET /admin/api/users
	rec = doJSON(h, http.MethodGet, "/admin/api/users", nil, sessCookie, "", false)
	if rec.Code != http.StatusOK {
		t.Fatalf("get users failed: %d", rec.Code)
	}
	if strings.Contains(rec.Body.String(), "$2a$") || strings.Contains(rec.Body.String(), "Pass1234") {
		t.Fatal("password hash or plaintext leaked in API response!")
	}

	// Updating user password syncs immediately into class-a and class-b
	oldHash := *descA.Users["sara.a"].Password.Key
	rec = doJSON(h, http.MethodPut, "/admin/api/users/sara.a", map[string]any{
		"displayName": "سارا احمدی",
		"password":    "NewSecret999",
		"defaultRole": "op",
		"classes":     map[string]string{"class-a": "op"},
	}, sessCookie, loginResp.CSRFToken, true)
	if rec.Code != http.StatusOK {
		t.Fatalf("update user failed: %d %s", rec.Code, rec.Body.String())
	}
	descA2, _ := group.GetDescription("class-a")
	if *descA2.Users["sara.a"].Password.Key == oldHash {
		t.Fatal("expected class-a bcrypt hash to update")
	}
	descB2, _ := group.GetDescription("class-b")
	if _, stillThere := descB2.Users["sara.a"]; stillThere {
		t.Fatal("expected removed class-b membership to be synced out")
	}

	// Dashboard payload must stay tiny (< 3 KB)
	rec = doJSON(h, http.MethodGet, "/admin/api/dashboard", nil, sessCookie, "", false)
	if rec.Code != http.StatusOK {
		t.Fatalf("dashboard failed: %d", rec.Code)
	}
	if len(rec.Body.Bytes()) >= 3072 {
		t.Fatalf("dashboard JSON too large: %d bytes", len(rec.Body.Bytes()))
	}
}
