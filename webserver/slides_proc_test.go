package webserver

import (
	"net/url"
	"path/filepath"
	"strings"
	"testing"
)

func TestBuildOfficeFileURIUsesAbsolutePath(t *testing.T) {
	rel := filepath.Join("data", "slides", ".tmp", "fastroom-slide-123", "lo-profile")
	uri, absDir, err := buildOfficeProfileURI(rel)
	if err != nil {
		t.Fatalf("buildOfficeProfileURI failed: %v", err)
	}
	if !filepath.IsAbs(absDir) {
		t.Fatalf("expected absolute path, got %q", absDir)
	}
	parsed, err := url.Parse(uri)
	if err != nil {
		t.Fatalf("invalid URI %q: %v", uri, err)
	}
	if parsed.Scheme != "file" {
		t.Fatalf("expected file scheme, got %q", parsed.Scheme)
	}
	if parsed.Host != "" {
		t.Fatalf("expected empty URI host (got %q) in %q", parsed.Host, uri)
	}
	if !strings.HasPrefix(uri, "file:///") {
		t.Fatalf("expected URI starting with file:///, got %q", uri)
	}
}
