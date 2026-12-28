package webserver

import (
	"bytes"
	"compress/gzip"
	"io"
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

func TestGzipRejectsQ0ZeroByteAndSetsWeakETag(t *testing.T) {
	payload := strings.Repeat("fastroom-etag-payload\n", 40)
	modTime := time.Now().Truncate(time.Second)

	// q=0 must NOT be compressed
	reqQ0 := httptest.NewRequest(http.MethodGet, "/common.css", nil)
	reqQ0.Header.Set("Accept-Encoding", "gzip;q=0, br")
	wQ0 := httptest.NewRecorder()
	serveCompressedContent(wQ0, reqQ0, "common.css", modTime, strings.NewReader(payload))
	if wQ0.Header().Get("Content-Encoding") != "" {
		t.Fatalf("expected no gzip when gzip;q=0, got %q", wQ0.Header().Get("Content-Encoding"))
	}

	// 0-byte file must NOT emit Content-Encoding: gzip
	reqEmpty := httptest.NewRequest(http.MethodGet, "/empty.js", nil)
	reqEmpty.Header.Set("Accept-Encoding", "gzip")
	wEmpty := httptest.NewRecorder()
	serveCompressedContent(wEmpty, reqEmpty, "empty.js", modTime, bytes.NewReader(nil))
	if wEmpty.Header().Get("Content-Encoding") != "" {
		t.Fatalf("expected no gzip for 0-byte file, got %q", wEmpty.Header().Get("Content-Encoding"))
	}

	// Strong ETag must be weakened per RFC 9110 when gzipped
	req := httptest.NewRequest(http.MethodGet, "/common.css", nil)
	req.Header.Set("Accept-Encoding", "gzip;q=0.8")
	w := httptest.NewRecorder()
	w.Header().Set("ETag", `"abc123"`)
	serveCompressedContent(w, req, "common.css", modTime, strings.NewReader(payload))
	res := w.Result()
	defer res.Body.Close()
	if got := res.Header.Get("ETag"); got != `W/"abc123"` {
		t.Fatalf("expected weak ETag W/\"abc123\", got %q", got)
	}
	gz, err := gzip.NewReader(res.Body)
	if err != nil {
		t.Fatalf("gzip reader failed: %v", err)
	}
	defer gz.Close()
	b, _ := io.ReadAll(gz)
	if string(b) != payload {
		t.Fatalf("payload mismatch")
	}
}

func TestTokensHandlerPutNewTokenNoNilPanic(t *testing.T) {
	oldGroupDir := group.Directory
	oldDataDir := group.DataDirectory
	group.Directory = t.TempDir()
	group.DataDirectory = t.TempDir()
	defer func() {
		group.Directory = oldGroupDir
		group.DataDirectory = oldDataDir
		token.SetStatefulFilename("")
	}()

	cfg := `{"writableGroups":true,"users":{"root":{"password":"pw","permissions":"admin"}}}`
	if err := os.WriteFile(filepath.Join(group.DataDirectory, "config.json"), []byte(cfg), 0644); err != nil {
		t.Fatal(err)
	}
	if err := writeTestGroup(group.Directory, "room-a", `{"public":true}`); err != nil {
		t.Fatal(err)
	}
	token.SetStatefulFilename(filepath.Join(group.DataDirectory, "tokens.jsonl"))

	body := `{"permissions":["message"],"expires":"2035-01-01T00:00:00Z"}`
	req := httptest.NewRequest(http.MethodPut, "/galene-api/v0/.groups/room-a/.tokens/newtok123", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.SetBasicAuth("root", "pw")
	w := httptest.NewRecorder()
	tokensHandler(w, req, "room-a", "/newtok123")
	if w.Code != http.StatusCreated && w.Code != http.StatusNoContent {
		t.Fatalf("expected 201 or 204 creating new token via PUT, got %d: %s", w.Code, w.Body.String())
	}
}

func TestCSPHeaderEmitsHSTSBypassedOnlyOnNonHTTPSInsecure(t *testing.T) {
	oldInsecure := Insecure
	Insecure = true
	defer func() { Insecure = oldInsecure }()

	// Direct insecure HTTP peer: no HSTS
	rHTTP := httptest.NewRequest(http.MethodGet, "/", nil)
	rHTTP.RemoteAddr = "127.0.0.1:5555"
	wHTTP := httptest.NewRecorder()
	cspHeader(wHTTP, rHTTP, "")
	if wHTTP.Header().Get("Strict-Transport-Security") != "" {
		t.Fatalf("must not emit HSTS on plain HTTP with Insecure=true")
	}

	// Loopback reverse proxy signaling HTTPS: emit HSTS
	rProxy := httptest.NewRequest(http.MethodGet, "/", nil)
	rProxy.RemoteAddr = "127.0.0.1:5555"
	rProxy.Header.Set("X-Forwarded-Proto", "https")
	wProxy := httptest.NewRecorder()
	cspHeader(wProxy, rProxy, "")
	if wProxy.Header().Get("Strict-Transport-Security") == "" {
		t.Fatalf("expected HSTS for loopback X-Forwarded-Proto: https")
	}

	// Non-loopback peer spoofing X-Forwarded-Proto: no HSTS
	rRemote := httptest.NewRequest(http.MethodGet, "/", nil)
	rRemote.RemoteAddr = "203.0.113.10:5555"
	rRemote.Header.Set("X-Forwarded-Proto", "https")
	wRemote := httptest.NewRecorder()
	cspHeader(wRemote, rRemote, "")
	if wRemote.Header().Get("Strict-Transport-Security") != "" {
		t.Fatalf("must not trust X-Forwarded-Proto from non-loopback peer")
	}
}

func TestRedirectAndRecordingsCSRFAndQueryPreservation(t *testing.T) {
	oldDir := group.Directory
	group.Directory = t.TempDir()
	defer func() { group.Directory = oldDir }()

	// Group handler missing trailing slash must preserve query string (?token=abc)
	// Write a minimal valid group JSON
	if err := writeTestGroup(group.Directory, "math", `{"public":true}`); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodGet, "/group/math?token=secret123", nil)
	w := httptest.NewRecorder()
	groupHandler(w, req)
	if w.Code != http.StatusPermanentRedirect {
		t.Fatalf("expected 308 redirect, got %d", w.Code)
	}
	if loc := w.Header().Get("Location"); !strings.Contains(loc, "token=secret123") {
		t.Fatalf("expected Location to preserve query string, got %q", loc)
	}

	// POST /recordings/<group>/ with cross-site Origin must be rejected
	rRec := httptest.NewRequest(http.MethodPost, "/recordings/math/", strings.NewReader("q=delete&filename=a.webm"))
	rRec.Host = "meet.example.com"
	rRec.RemoteAddr = "127.0.0.1:4444"
	rRec.Header.Set("Origin", "https://evil.example")
	rRec.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	wRec := httptest.NewRecorder()
	handleGroupAction(wRec, rRec, "math")
	if wRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 CSRF rejection on cross-origin recordings POST, got %d", wRec.Code)
	}
}

func writeTestGroup(dir, name, content string) error {
	return os.WriteFile(dir+"/"+name+".json", []byte(content), 0644)
}
