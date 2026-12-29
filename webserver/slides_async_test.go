package webserver

import (
	"bytes"
	"context"
	"encoding/json"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/jech/galene/group"
)

func setupAsyncSlideGroup(t *testing.T, groupName string) (*fakeSlideClient, string, func()) {
	t.Helper()
	prevDir := group.Directory
	prevData := group.DataDirectory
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
	desc := `{"public":false,"users":{"teacher":{"password":"pw","permissions":["present","message"]}}}`
	if err := os.WriteFile(filepath.Join(group.Directory, groupName+".json"), []byte(desc), 0o600); err != nil {
		t.Fatal(err)
	}
	teacher := "teacher"
	c := &fakeSlideClient{id: "sc-" + groupName, name: teacher, perms: []string{"present", "message"}}
	g, err := group.AddClient(groupName, c, group.ClientCredentials{Username: &teacher, Password: "pw"})
	if err != nil {
		t.Fatalf("AddClient failed: %v", err)
	}
	c.g = g
	tok := group.IssueSlidesToken(groupName, c.id)
	cleanup := func() {
		group.DelClient(c)
		group.Delete(groupName)
		group.Directory = prevDir
		group.DataDirectory = prevData
	}
	return c, tok, cleanup
}

func TestSlidesImagesUploadAndSHA256Cache(t *testing.T) {
	_, tok, cleanup := setupAsyncSlideGroup(t, "slides-img-test")
	defer cleanup()

	pngBytes := makeTestPNGBytes(t)
	fakeHash := "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	_ = mw.WriteField("sha256", fakeHash)
	_ = mw.WriteField("name", "lesson.pdf")
	fw, _ := mw.CreateFormFile("page", "slide-001.png")
	_, _ = fw.Write(pngBytes)
	_ = mw.Close()

	req := httptest.NewRequest(http.MethodPost, "/slides-images/slides-img-test", &body)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	req.Header.Set("X-Slides-Token", tok)
	w := httptest.NewRecorder()
	slidesImagesHandler(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", w.Code, w.Body.String())
	}

	var resp map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if resp["ok"] != true {
		t.Fatalf("unexpected upload response: %v", resp)
	}

	// Cache lookup must return cached=true
	creq := httptest.NewRequest(http.MethodGet, "/slides-images/slides-img-test?sha256="+fakeHash, nil)
	creq.Header.Set("X-Slides-Token", tok)
	cw := httptest.NewRecorder()
	slidesImagesHandler(cw, creq)
	if cw.Code != http.StatusOK {
		t.Fatalf("expected 200 on cache check, got %d", cw.Code)
	}
	var cresp map[string]any
	_ = json.Unmarshal(cw.Body.Bytes(), &cresp)
	if cresp["cached"] != true {
		t.Fatalf("expected cached=true, got %v", cresp)
	}

	// Reject fake/invalid image bytes
	var bad bytes.Buffer
	bmw := multipart.NewWriter(&bad)
	bfw, _ := bmw.CreateFormFile("page", "evil.png")
	_, _ = bfw.Write([]byte("not-an-image"))
	_ = bmw.Close()
	breq := httptest.NewRequest(http.MethodPost, "/slides-images/slides-img-test", &bad)
	breq.Header.Set("Content-Type", bmw.FormDataContentType())
	breq.Header.Set("X-Slides-Token", tok)
	bw := httptest.NewRecorder()
	slidesImagesHandler(bw, breq)
	if bw.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid image magic bytes, got %d", bw.Code)
	}
}

func TestSlidesAsyncPPTXJobQueue(t *testing.T) {
	_, tok, cleanup := setupAsyncSlideGroup(t, "slides-async-test")
	defer cleanup()

	prevOffice := convertOfficeToPDF
	prevPDF := convertPDFToPNG
	defer func() {
		convertOfficeToPDF = prevOffice
		convertPDFToPNG = prevPDF
	}()

	convertOfficeToPDF = func(ctx context.Context, srcPath, outDir string) (string, error) {
		p := filepath.Join(outDir, "converted.pdf")
		_ = os.WriteFile(p, []byte("%PDF-1.4"), 0o600)
		return p, nil
	}
	convertPDFToPNG = func(ctx context.Context, pdfPath, outDir string) ([]string, error) {
		p := filepath.Join(outDir, "page-1.png")
		_ = os.WriteFile(p, makeTestPNGBytes(t), 0o600)
		return []string{p}, nil
	}

	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	fw, _ := mw.CreateFormFile("file", "deck.pptx")
	_, _ = fw.Write([]byte{'P', 'K', 0x03, 0x04, 0, 0, 0, 0, 1, 2, 3, 4})
	_ = mw.Close()

	req := httptest.NewRequest(http.MethodPost, "/slides/slides-async-test", &body)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	req.Header.Set("X-Slides-Token", tok)
	w := httptest.NewRecorder()
	slidesHandler(w, req)
	if w.Code != http.StatusAccepted {
		t.Fatalf("expected 202 Accepted for async pptx, got %d: %s", w.Code, w.Body.String())
	}
	var start map[string]any
	_ = json.Unmarshal(w.Body.Bytes(), &start)
	jobID, _ := start["jobId"].(string)
	if jobID == "" {
		t.Fatalf("expected jobId in response, got %v", start)
	}

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		jreq := httptest.NewRequest(http.MethodGet, "/slides/job/"+jobID, nil)
		jreq.Header.Set("X-Slides-Token", tok)
		jw := httptest.NewRecorder()
		slidesHandler(jw, jreq)
		if jw.Code != http.StatusOK {
			t.Fatalf("expected 200 polling job, got %d: %s", jw.Code, jw.Body.String())
		}
		var jresp map[string]any
		_ = json.Unmarshal(jw.Body.Bytes(), &jresp)
		if jresp["status"] == "done" {
			return
		}
		if jresp["status"] == "error" {
			t.Fatalf("job failed: %v", jresp)
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("async pptx job %s did not finish in time", jobID)
}
