package admin

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"
)

// S3Config holds optional S3 / MinIO / Arvan / ParsPack object storage settings
// loaded strictly from environment variables (zero external SDK dependencies).
type S3Config struct {
	Endpoint  string
	Bucket    string
	Region    string
	AccessKey string
	SecretKey string
	Prefix    string
}

func loadS3Config() S3Config {
	cfg := S3Config{
		Endpoint:  strings.TrimRight(strings.TrimSpace(os.Getenv("GALENE_S3_ENDPOINT")), "/"),
		Bucket:    strings.TrimSpace(os.Getenv("GALENE_S3_BUCKET")),
		Region:    strings.TrimSpace(os.Getenv("GALENE_S3_REGION")),
		AccessKey: strings.TrimSpace(os.Getenv("GALENE_S3_ACCESS_KEY")),
		SecretKey: strings.TrimSpace(os.Getenv("GALENE_S3_SECRET_KEY")),
		Prefix:    strings.Trim(strings.TrimSpace(os.Getenv("GALENE_S3_PREFIX")), "/"),
	}
	if cfg.Region == "" {
		cfg.Region = "us-east-1"
	}
	return cfg
}

func (c S3Config) enabled() bool {
	return c.Endpoint != "" && c.Bucket != "" && c.AccessKey != "" && c.SecretKey != ""
}

func hmacSHA256(key []byte, data string) []byte {
	h := hmac.New(sha256.New, key)
	_, _ = h.Write([]byte(data))
	return h.Sum(nil)
}

func sigV4EncodePath(p string) string {
	var b strings.Builder
	for i := 0; i < len(p); i++ {
		ch := p[i]
		if (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') ||
			(ch >= '0' && ch <= '9') || ch == '-' || ch == '_' ||
			ch == '.' || ch == '~' || ch == '/' {
			b.WriteByte(ch)
		} else {
			fmt.Fprintf(&b, "%%%02X", ch)
		}
	}
	return b.String()
}

// signS3Put signs an HTTP PUT request using AWS Signature Version 4.
func signS3Put(req *http.Request, cfg S3Config, payloadHash string, now time.Time) {
	amzDate := now.UTC().Format("20060102T150405Z")
	dateStamp := now.UTC().Format("20060102")
	req.Header.Set("x-amz-date", amzDate)
	req.Header.Set("x-amz-content-sha256", payloadHash)

	canonicalURI := sigV4EncodePath(req.URL.Path)
	if canonicalURI == "" {
		canonicalURI = "/"
	}
	// Ensure net/http transmits the exact percent-encoded path signed by SigV4 (e.g. ':' -> '%3A').
	req.URL.RawPath = canonicalURI
	canonicalHeaders := fmt.Sprintf("host:%s\nx-amz-content-sha256:%s\nx-amz-date:%s\n",
		req.Host, payloadHash, amzDate)
	signedHeaders := "host;x-amz-content-sha256;x-amz-date"
	canonicalRequest := strings.Join([]string{
		req.Method,
		canonicalURI,
		req.URL.RawQuery,
		canonicalHeaders,
		signedHeaders,
		payloadHash,
	}, "\n")

	sum := sha256.Sum256([]byte(canonicalRequest))
	scope := fmt.Sprintf("%s/%s/s3/aws4_request", dateStamp, cfg.Region)
	stringToSign := strings.Join([]string{
		"AWS4-HMAC-SHA256",
		amzDate,
		scope,
		hex.EncodeToString(sum[:]),
	}, "\n")

	kDate := hmacSHA256([]byte("AWS4"+cfg.SecretKey), dateStamp)
	kRegion := hmacSHA256(kDate, cfg.Region)
	kService := hmacSHA256(kRegion, "s3")
	kSigning := hmacSHA256(kService, "aws4_request")
	signature := hex.EncodeToString(hmacSHA256(kSigning, stringToSign))

	auth := fmt.Sprintf("AWS4-HMAC-SHA256 Credential=%s/%s, SignedHeaders=%s, Signature=%s",
		cfg.AccessKey, scope, signedHeaders, signature)
	req.Header.Set("Authorization", auth)
}

func s3ContentTypeForFilename(filename string) string {
	switch strings.ToLower(filepath.Ext(filename)) {
	case ".mp4":
		return "video/mp4"
	case ".mkv":
		return "video/x-matroska"
	default:
		return "video/webm"
	}
}

// OffloadRecordingToS3 uploads a completed recording file to configured S3/MinIO storage.
func (m *Manager) OffloadRecordingToS3(slug, filename string) (string, error) {
	cfg := loadS3Config()
	if !cfg.enabled() {
		return "", errors.New("ذخیره‌سازی S3/MinIO پیکربندی نشده است")
	}
	p, err := m.SafeRecordingPath(slug, filename)
	if err != nil {
		return "", err
	}
	if isRoomActivelyRecording(slug) {
		return "", fmt.Errorf("%w: ضبط این کلاس هنوز در حال انجام است", ErrConflict)
	}
	baseURL, err := url.Parse(cfg.Endpoint)
	if err != nil || (baseURL.Scheme != "http" && baseURL.Scheme != "https") {
		return "", errors.New("آدرس S3 نامعتبر است")
	}
	f, err := os.Open(p)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", ErrNotFound
		}
		return "", err
	}
	defer f.Close()

	h := sha256.New()
	size, err := io.Copy(h, f)
	if err != nil {
		return "", err
	}
	payloadHash := hex.EncodeToString(h.Sum(nil))
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return "", err
	}

	objectKey := path.Join(cfg.Prefix, slug, filename)
	baseURL.Path = path.Join(baseURL.Path, cfg.Bucket, objectKey)
	baseURL.RawPath = sigV4EncodePath(baseURL.Path)
	req, err := http.NewRequest(http.MethodPut, baseURL.String(), f)
	if err != nil {
		return "", err
	}
	req.ContentLength = size
	req.Host = baseURL.Host
	req.Header.Set("Content-Type", s3ContentTypeForFilename(filename))
	signS3Put(req, cfg, payloadHash, time.Now())

	client := &http.Client{
		Timeout: 10 * time.Minute,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return "", fmt.Errorf("آپلود S3 ناموفق بود (%d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	return baseURL.String(), nil
}
