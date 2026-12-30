package admin

import (
	"os"
	"path/filepath"
	"testing"
)

func TestValidatePublicBaseURLRejectsQueryAndFragment(t *testing.T) {
	bad := []string{
		"https://autmeet.ir?foo=1",
		"https://autmeet.ir/?foo=1",
		"https://autmeet.ir#frag",
		"https://autmeet.ir/sub?",
	}
	for _, raw := range bad {
		if got, err := ValidatePublicBaseURL(raw); err == nil {
			t.Errorf("ValidatePublicBaseURL(%q) = %q, want error", raw, got)
		}
	}
	okCases := []string{
		"https://autmeet.ir",
		"https://autmeet.ir/",
		"http://localhost:8444/meet/",
	}
	for _, raw := range okCases {
		if _, err := ValidatePublicBaseURL(raw); err != nil {
			t.Errorf("ValidatePublicBaseURL(%q) unexpected err: %v", raw, err)
		}
	}
}

func TestS3ContentTypeForFilename(t *testing.T) {
	if got := s3ContentTypeForFilename("clip.mp4"); got != "video/mp4" {
		t.Errorf("mp4 mime = %q, want video/mp4", got)
	}
	if got := s3ContentTypeForFilename("clip.MKV"); got != "video/x-matroska" {
		t.Errorf("mkv mime = %q, want video/x-matroska", got)
	}
	if got := s3ContentTypeForFilename("clip.webm"); got != "video/webm" {
		t.Errorf("webm mime = %q, want video/webm", got)
	}
}

func TestRemoveOrTruncateWAL(t *testing.T) {
	p := filepath.Join(t.TempDir(), "attendance.ndjson")
	if err := os.WriteFile(p, []byte("{\"x\":1}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	removeOrTruncateWAL(p)
	if _, err := os.Stat(p); !os.IsNotExist(err) {
		t.Fatalf("expected WAL removed, err=%v", err)
	}
}
