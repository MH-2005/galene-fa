package webserver

import (
	"bytes"
	"context"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"mime/multipart"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/jech/galene/conn"
	"github.com/jech/galene/group"
)

type fakeSlideClient struct {
	id    string
	name  string
	perms []string
	g     *group.Group
}

func (f *fakeSlideClient) Group() *group.Group     { return f.g }
func (f *fakeSlideClient) Addr() net.Addr          { return nil }
func (f *fakeSlideClient) Id() string              { return f.id }
func (f *fakeSlideClient) Username() string        { return f.name }
func (f *fakeSlideClient) Init(u string, p []string) { f.name = u; f.perms = p }
func (f *fakeSlideClient) Permissions() []string   { return f.perms }
func (f *fakeSlideClient) Data() map[string]any    { return nil }
func (f *fakeSlideClient) PushConn(g *group.Group, id string, c conn.Up, tracks []conn.UpTrack, replace string) error {
	return nil
}
func (f *fakeSlideClient) RequestConns(target group.Client, g *group.Group, id string) error { return nil }
func (f *fakeSlideClient) Joined(group, kind string) error                                   { return nil }
func (f *fakeSlideClient) PushClient(g, k, i, u string, p []string, d map[string]any) error  { return nil }
func (f *fakeSlideClient) Kick(id string, user *string, msg string) error                    { return nil }

func makeTestPNGBytes(t *testing.T) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 16, 9))
	img.Set(0, 0, color.RGBA{R: 59, G: 130, B: 246, A: 255})
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func buildMultipartUpload(t *testing.T, filename string, payload []byte) (*bytes.Buffer, string) {
	t.Helper()
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	fw, err := mw.CreateFormFile("file", filename)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fw.Write(payload); err != nil {
		t.Fatal(err)
	}
	if err := mw.Close(); err != nil {
		t.Fatal(err)
	}
	return &buf, mw.FormDataContentType()
}

func TestSlidesUploadServeAndAuth(t *testing.T) {
	origDir := group.Directory
	origData := group.DataDirectory
	origSlides := slidesDir
	origPDF := convertPDFToPNG
	origOffice := convertOfficeToPDF
	defer func() {
		group.Directory = origDir
		group.DataDirectory = origData
		slidesDir = origSlides
		convertPDFToPNG = origPDF
		convertOfficeToPDF = origOffice
	}()

	tmp := t.TempDir()
	group.Directory = filepath.Join(tmp, "groups")
	group.DataDirectory = filepath.Join(tmp, "data")
	if err := os.MkdirAll(group.Directory, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(group.DataDirectory, 0o750); err != nil {
		t.Fatal(err)
	}
	initSlidesDir(group.DataDirectory)

	// Create a minimal group config with wildcard present so fake client joins easily.
	desc := `{
		"public": false,
		"users": {
			"presenter": {"password": "pw", "permissions": ["present", "message"]}
		}
	}`
	if err := os.WriteFile(filepath.Join(group.Directory, "slides-test.json"), []byte(desc), 0o600); err != nil {
		t.Fatal(err)
	}
	defer group.Delete("slides-test")

	u := "presenter"
	client := &fakeSlideClient{id: "slide-client-1", perms: []string{"present", "message"}}
	g, err := group.AddClient("slides-test", client, group.ClientCredentials{Username: &u, Password: "pw"})
	if err != nil {
		// Fallback if TestBase format differs: verify token check directly via ValidateSlidesToken
		t.Fatalf("AddClient failed: %v", err)
	}
	client.g = g
	defer group.DelClient(client)

	tok := group.IssueSlidesToken("slides-test", client.id)
	if tok == "" {
		t.Fatal("expected non-empty slides token")
	}

	pngBytes := makeTestPNGBytes(t)
	convertPDFToPNG = func(ctx context.Context, pdfPath, outDir string) ([]string, error) {
		p1 := filepath.Join(outDir, "page-1.png")
		p2 := filepath.Join(outDir, "page-2.png")
		if err := os.WriteFile(p1, pngBytes, 0o600); err != nil {
			return nil, err
		}
		if err := os.WriteFile(p2, pngBytes, 0o600); err != nil {
			return nil, err
		}
		return []string{p1, p2}, nil
	}
	convertOfficeToPDF = func(ctx context.Context, srcPath, outDir string) (string, error) {
		return filepath.Join(outDir, "converted.pdf"), nil
	}

	// 1. Unauthorized upload rejected
	body, ct := buildMultipartUpload(t, "deck.pdf", []byte("%PDF-1.4\n%fake"))
	req := httptest.NewRequest(http.MethodPost, "/slides/slides-test", body)
	req.Header.Set("Content-Type", ct)
	rec := httptest.NewRecorder()
	slidesHandler(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 without token, got %d: %s", rec.Code, rec.Body.String())
	}

	// 2. Bad magic rejected
	body, ct = buildMultipartUpload(t, "bad.pdf", []byte("NOT_A_PDF"))
	req = httptest.NewRequest(http.MethodPost, "/slides/slides-test", body)
	req.Header.Set("Content-Type", ct)
	req.Header.Set("X-Slides-Token", tok)
	rec = httptest.NewRecorder()
	slidesHandler(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 on bad PDF magic, got %d: %s", rec.Code, rec.Body.String())
	}

	// 3. Valid PDF upload succeeds
	body, ct = buildMultipartUpload(t, "lecture.pdf", []byte("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n"))
	req = httptest.NewRequest(http.MethodPost, "/slides/slides-test", body)
	req.Header.Set("Content-Type", ct)
	req.Header.Set("X-Slides-Token", tok)
	rec = httptest.NewRecorder()
	slidesHandler(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 on valid PDF upload, got %d: %s", rec.Code, rec.Body.String())
	}
	var res struct {
		OK     bool     `json:"ok"`
		DeckID string   `json:"deckId"`
		Count  int      `json:"count"`
		Slides []string `json:"slides"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &res); err != nil {
		t.Fatal(err)
	}
	if !res.OK || res.Count != 2 || len(res.Slides) != 2 {
		t.Fatalf("unexpected upload payload: %+v", res)
	}

	// 4a. GET slide PNG without room session cookie rejected
	unauthGet := httptest.NewRecorder()
	slidesHandler(unauthGet, httptest.NewRequest(http.MethodGet, res.Slides[0], nil))
	if unauthGet.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 without room view cookie, got %d", unauthGet.Code)
	}

	// 4b. Exchange view token for HttpOnly cookie scoped to room slides path
	viewTok := group.IssueSlidesViewToken("slides-test", client.id)
	sessReq := httptest.NewRequest(http.MethodPost, "/slides-session/slides-test", nil)
	sessReq.Header.Set("X-Slides-View-Token", viewTok)
	sessRec := httptest.NewRecorder()
	slidesSessionHandler(sessRec, sessReq)
	if sessRec.Code != http.StatusNoContent {
		t.Fatalf("expected 204 from slides-session, got %d: %s", sessRec.Code, sessRec.Body.String())
	}
	cookies := sessRec.Result().Cookies()
	if len(cookies) != 1 || cookies[0].Name != slidesViewCookieName || !cookies[0].HttpOnly {
		t.Fatalf("expected HttpOnly %s cookie, got %+v", slidesViewCookieName, cookies)
	}

	// 4c. Valid PNG GET with room cookie succeeds with nosniff, private cache, and image/png
	getReq := httptest.NewRequest(http.MethodGet, res.Slides[0], nil)
	getReq.AddCookie(cookies[0])
	getRec := httptest.NewRecorder()
	slidesHandler(getRec, getReq)
	if getRec.Code != http.StatusOK {
		t.Fatalf("expected 200 serving slide PNG with cookie, got %d", getRec.Code)
	}
	if getRec.Header().Get("Content-Type") != "image/png" || getRec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("unexpected PNG headers: %v", getRec.Header())
	}
	if getRec.Header().Get("Cache-Control") != "private, max-age=3600" {
		t.Fatalf("expected private cache-control, got %q", getRec.Header().Get("Cache-Control"))
	}

	// 4d. After leaving room (token revoked), copied slide URL immediately returns 401
	group.RevokeSlidesToken(client.id)
	revokedGet := httptest.NewRequest(http.MethodGet, res.Slides[0], nil)
	revokedGet.AddCookie(cookies[0])
	revokedRec := httptest.NewRecorder()
	slidesHandler(revokedRec, revokedGet)
	if revokedRec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 after token revocation, got %d", revokedRec.Code)
	}
	// Re-issue tokens for remaining assertions
	tok = group.IssueSlidesToken("slides-test", client.id)
	viewTok2 := group.IssueSlidesViewToken("slides-test", client.id)
	validCookie := &http.Cookie{Name: slidesViewCookieName, Value: viewTok2}

	// 5. Path traversal rejected
	travReq := httptest.NewRequest(http.MethodGet, "/slides/slides-test/"+res.DeckID+"/..%2f..%2fsecret.png", nil)
	travRec := httptest.NewRecorder()
	slidesHandler(travRec, travReq)
	if travRec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 on traversal attempt, got %d", travRec.Code)
	}

	// 6. Valid PPTX upload queues async job (202 Accepted) routing through office converter -> PDF -> PNG
	pptxMagic := []byte{'P', 'K', 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x00}
	body, ct = buildMultipartUpload(t, "slides.pptx", pptxMagic)
	req = httptest.NewRequest(http.MethodPost, "/slides/slides-test", body)
	req.Header.Set("Content-Type", ct)
	req.Header.Set("X-Slides-Token", tok)
	rec = httptest.NewRecorder()
	slidesHandler(rec, req)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("expected 202 on valid async PPTX upload, got %d: %s", rec.Code, rec.Body.String())
	}
	var jobStart struct {
		JobID string `json:"jobId"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &jobStart); err != nil || jobStart.JobID == "" {
		t.Fatalf("expected jobId in 202 response, got %s", rec.Body.String())
	}
	for i := 0; i < 200; i++ {
		jreq := httptest.NewRequest(http.MethodGet, "/slides/job/"+jobStart.JobID, nil)
		jreq.Header.Set("X-Slides-Token", tok)
		jrec := httptest.NewRecorder()
		slidesHandler(jrec, jreq)
		var jr struct {
			Status string `json:"status"`
		}
		_ = json.Unmarshal(jrec.Body.Bytes(), &jr)
		if jr.Status == "done" {
			break
		}
		if jr.Status == "error" {
			t.Fatalf("async PPTX job failed: %s", jrec.Body.String())
		}
		time.Sleep(10 * time.Millisecond)
	}

	// 7. DELETE removes deck
	delReq := httptest.NewRequest(http.MethodDelete, "/slides/slides-test/"+res.DeckID, nil)
	delReq.Header.Set("X-Slides-Token", tok)
	delRec := httptest.NewRecorder()
	slidesHandler(delRec, delReq)
	if delRec.Code != http.StatusOK {
		t.Fatalf("expected 200 on deck delete, got %d: %s", delRec.Code, delRec.Body.String())
	}
	getAfterReq := httptest.NewRequest(http.MethodGet, res.Slides[0], nil)
	getAfterReq.AddCookie(validCookie)
	getAfter := httptest.NewRecorder()
	slidesHandler(getAfter, getAfterReq)
	if getAfter.Code != http.StatusNotFound {
		t.Fatalf("expected 404 after delete, got %d", getAfter.Code)
	}
}
