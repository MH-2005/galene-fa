package webserver

import (
	"bytes"
	"compress/gzip"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestServeCompressedContent200And304(t *testing.T) {
	payload := strings.Repeat("fastroom-gzip-test-line\n", 120)
	modTime := time.Now().Truncate(time.Second)

	// 1. 200 OK with Accept-Encoding: gzip must decompress cleanly and NOT carry uncompressed Content-Length
	req := httptest.NewRequest(http.MethodGet, "/common.css", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	w := httptest.NewRecorder()
	serveCompressedContent(w, req, "common.css", modTime, strings.NewReader(payload))
	res := w.Result()
	defer res.Body.Close()

	if res.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d", res.StatusCode)
	}
	if res.Header.Get("Content-Encoding") != "gzip" {
		t.Fatalf("expected Content-Encoding: gzip, got %q", res.Header.Get("Content-Encoding"))
	}
	if cl := res.Header.Get("Content-Length"); cl != "" {
		t.Fatalf("must not leak uncompressed Content-Length=%q on gzipped 200 response", cl)
	}
	gz, err := gzip.NewReader(res.Body)
	if err != nil {
		t.Fatalf("invalid gzip body: %v", err)
	}
	defer gz.Close()
	got, err := io.ReadAll(gz)
	if err != nil {
		t.Fatalf("gzip read failed: %v", err)
	}
	if string(got) != payload {
		t.Fatalf("decompressed payload mismatch (got %d bytes, want %d bytes)", len(got), len(payload))
	}

	// 2. 304 Not Modified with Accept-Encoding: gzip must NOT set Content-Encoding or write any gzip bytes
	req304 := httptest.NewRequest(http.MethodGet, "/common.css", nil)
	req304.Header.Set("Accept-Encoding", "gzip")
	req304.Header.Set("If-None-Match", `"test-etag"`)
	w304 := httptest.NewRecorder()
	w304.Header().Set("ETag", `"test-etag"`)
	serveCompressedContent(w304, req304, "common.css", modTime, bytes.NewReader([]byte(payload)))
	res304 := w304.Result()
	defer res304.Body.Close()

	if res304.StatusCode != http.StatusNotModified {
		t.Fatalf("expected 304, got %d", res304.StatusCode)
	}
	if res304.Header.Get("Content-Encoding") != "" {
		t.Fatalf("must not set Content-Encoding on 304 response, got %q", res304.Header.Get("Content-Encoding"))
	}
	body304, _ := io.ReadAll(res304.Body)
	if len(body304) != 0 {
		t.Fatalf("expected empty body on 304 response, got %d bytes", len(body304))
	}
}
