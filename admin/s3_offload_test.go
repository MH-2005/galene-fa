package admin

import (
	"net/http"
	"net/url"
	"testing"
	"time"
)

func TestSignS3PutEncodesWireRawPath(t *testing.T) {
	u, err := url.Parse("https://s3.example.com/my-bucket/class-a/2026-12-28T15:04:05.000.webm")
	if err != nil {
		t.Fatal(err)
	}
	u.RawPath = sigV4EncodePath(u.Path)
	req, err := http.NewRequest(http.MethodPut, u.String(), nil)
	if err != nil {
		t.Fatal(err)
	}
	cfg := S3Config{
		Endpoint:  "https://s3.example.com",
		Bucket:    "my-bucket",
		Region:    "us-east-1",
		AccessKey: "test-key",
		SecretKey: "test-secret",
	}
	signS3Put(req, cfg, "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", time.Unix(1700000000, 0))
	expected := "/my-bucket/class-a/2026-12-28T15%3A04%3A05.000.webm"
	if req.URL.EscapedPath() != expected {
		t.Fatalf("expected EscapedPath %q, got %q", expected, req.URL.EscapedPath())
	}
	if req.URL.RawPath != expected {
		t.Fatalf("expected RawPath %q, got %q", expected, req.URL.RawPath)
	}
}
