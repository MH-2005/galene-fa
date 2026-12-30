package webserver

import (
	"bytes"
	"context"
	crand "crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jech/galene/group"
)

const (
	maxSlidesUploadBytes = 25 << 20 // 25 MiB
	maxSlidesPages       = 60
	maxDecksPerGroup     = 5
	slidesMaxAge         = 12 * time.Hour
	slidesConvertTimeout = 90 * time.Second
	pdftoppmMemLimitKB   = 786432 // 768 MiB virtual memory cap for PDF rasterization
)

var (
	slidesDir       string
	slidesTmpDir    string
	slidesConvertMu sync.Mutex

	activeSlideTmpMu sync.Mutex
	activeSlideTmp   = make(map[string]bool)

	slideJobsMu sync.Mutex
	slideJobs   = make(map[string]*slideJob)

	safeGroupKeyRe = regexp.MustCompile(`^[a-zA-Z0-9_-]{2,48}$`)
	deckIDRe       = regexp.MustCompile(`^[a-f0-9]{32}$`)
	sha256HexRe    = regexp.MustCompile(`^[a-f0-9]{64}$`)
	slideFileRe    = regexp.MustCompile(`^slide-[0-9]{3}\.(png|webp|jpg)$`)

	errOfficeUnavailable = errors.New("libreoffice not installed")

	convertPDFToPNG    = defaultConvertPDFToPNG
	convertOfficeToPDF = defaultConvertOfficeToPDF
)

const (
	maxSlideJobs     = 64
	slideJobMaxAge   = 30 * time.Minute
	slidesCacheDir   = ".cache"
)

type slideCacheEntry struct {
	DeckID string   `json:"deckId"`
	Name   string   `json:"name"`
	Slides []string `json:"slides"`
}

type slideJob struct {
	ID        string    `json:"jobId"`
	GroupName string    `json:"-"`
	GroupKey  string    `json:"groupKey"`
	Name      string    `json:"name"`
	Status    string    `json:"status"`
	Progress  int       `json:"progress"`
	Stage     string    `json:"stage"`
	Error     string    `json:"error,omitempty"`
	DeckID    string    `json:"deckId,omitempty"`
	Count     int       `json:"count,omitempty"`
	Slides    []string  `json:"slides,omitempty"`
	Cached    bool      `json:"cached,omitempty"`
	CreatedAt time.Time `json:"-"`
	UpdatedAt time.Time `json:"-"`
}

func getSlidesTmpRoot() string {
	if slidesTmpDir != "" {
		return slidesTmpDir
	}
	return filepath.Join(slidesDir, ".tmp")
}

func markSlideTmpActive(dir string, active bool) {
	activeSlideTmpMu.Lock()
	if active {
		activeSlideTmp[dir] = true
	} else {
		delete(activeSlideTmp, dir)
	}
	activeSlideTmpMu.Unlock()
}

func isSlideTmpActive(dir string) bool {
	activeSlideTmpMu.Lock()
	v := activeSlideTmp[dir]
	activeSlideTmpMu.Unlock()
	return v
}

func storeSlideJob(j *slideJob) {
	now := time.Now()
	slideJobsMu.Lock()
	defer slideJobsMu.Unlock()
	for id, old := range slideJobs {
		if now.Sub(old.UpdatedAt) > slideJobMaxAge && old.Status != "queued" && old.Status != "processing" {
			delete(slideJobs, id)
		}
	}
	if len(slideJobs) >= maxSlideJobs {
		var oldestID string
		var oldestTime time.Time
		for id, old := range slideJobs {
			if old.Status == "queued" || old.Status == "processing" {
				continue
			}
			if oldestID == "" || old.UpdatedAt.Before(oldestTime) {
				oldestID = id
				oldestTime = old.UpdatedAt
			}
		}
		if oldestID != "" {
			delete(slideJobs, oldestID)
		}
	}
	j.CreatedAt = now
	j.UpdatedAt = now
	slideJobs[j.ID] = j
}

func updateSlideJob(id string, fn func(j *slideJob)) {
	slideJobsMu.Lock()
	if j, ok := slideJobs[id]; ok {
		fn(j)
		j.UpdatedAt = time.Now()
	}
	slideJobsMu.Unlock()
}

func getSlideJobSnapshot(id string) (slideJob, bool) {
	slideJobsMu.Lock()
	defer slideJobsMu.Unlock()
	j, ok := slideJobs[id]
	if !ok {
		return slideJob{}, false
	}
	cp := *j
	if len(j.Slides) > 0 {
		cp.Slides = append([]string(nil), j.Slides...)
	}
	return cp, true
}

func loadSlideCache(gk, hashHex string) (slideCacheEntry, bool) {
	if !safeGroupKeyRe.MatchString(gk) || !sha256HexRe.MatchString(hashHex) {
		return slideCacheEntry{}, false
	}
	p := filepath.Join(slidesDir, gk, slidesCacheDir, hashHex+".json")
	b, err := os.ReadFile(p)
	if err != nil {
		return slideCacheEntry{}, false
	}
	var entry slideCacheEntry
	if err := json.Unmarshal(b, &entry); err != nil || !deckIDRe.MatchString(entry.DeckID) || len(entry.Slides) == 0 {
		return slideCacheEntry{}, false
	}
	// Verify every referenced slide file still exists on disk
	for _, u := range entry.Slides {
		parts := strings.Split(strings.TrimPrefix(u, "/slides/"), "/")
		if len(parts) != 3 || parts[0] != gk || parts[1] != entry.DeckID || !slideFileRe.MatchString(parts[2]) {
			return slideCacheEntry{}, false
		}
		if _, err := os.Stat(filepath.Join(slidesDir, gk, entry.DeckID, parts[2])); err != nil {
			return slideCacheEntry{}, false
		}
	}
	return entry, true
}

func saveSlideCache(gk, hashHex string, entry slideCacheEntry) {
	if !safeGroupKeyRe.MatchString(gk) || !sha256HexRe.MatchString(hashHex) || !deckIDRe.MatchString(entry.DeckID) {
		return
	}
	cacheDir := filepath.Join(slidesDir, gk, slidesCacheDir)
	if err := os.MkdirAll(cacheDir, 0o750); err != nil {
		return
	}
	b, err := json.Marshal(entry)
	if err != nil {
		return
	}
	_ = os.WriteFile(filepath.Join(cacheDir, hashHex+".json"), b, 0o640)
}

func removeSlideCacheForDeck(gk, deckID string) {
	cacheDir := filepath.Join(slidesDir, gk, slidesCacheDir)
	entries, err := os.ReadDir(cacheDir)
	if err != nil {
		return
	}
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		p := filepath.Join(cacheDir, e.Name())
		b, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		var entry slideCacheEntry
		if json.Unmarshal(b, &entry) == nil && entry.DeckID == deckID {
			_ = os.Remove(p)
		}
	}
}

func detectImageFormat(magic []byte) (string, string, bool) {
	if len(magic) >= 8 && bytes.Equal(magic[:8], []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A}) {
		return ".png", "image/png", true
	}
	if len(magic) >= 3 && magic[0] == 0xFF && magic[1] == 0xD8 && magic[2] == 0xFF {
		return ".jpg", "image/jpeg", true
	}
	if len(magic) >= 12 && bytes.Equal(magic[:4], []byte("RIFF")) && bytes.Equal(magic[8:12], []byte("WEBP")) {
		return ".webp", "image/webp", true
	}
	return "", "", false
}

const slidesViewCookieName = "fr_slides"

func initSlidesDir(dataDir string) {
	slidesDir = filepath.Join(dataDir, "slides")
	slidesTmpDir = filepath.Join(slidesDir, ".tmp")
	if err := os.MkdirAll(slidesTmpDir, 0o750); err != nil {
		log.Printf("slides: mkdir %s: %v", slidesTmpDir, err)
	}
}

func safeGroupKey(groupName string) string {
	return group.SafeGroupKey(groupName)
}

func slidesSessionHandler(w http.ResponseWriter, r *http.Request) {
	groupName := parseGroupName("/slides-session/", r.URL.Path)
	if groupName == "" || strings.Contains(groupName, "..") {
		writeSlidesJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "نام اتاق معتبر نیست."})
		return
	}
	gk := safeGroupKey(groupName)
	cookiePath := "/slides/" + gk + "/"

	switch r.Method {
	case http.MethodPost:
		tok := r.Header.Get("X-Slides-View-Token")
		if !group.ValidateSlidesViewToken(groupName, tok) {
			writeSlidesJSON(w, http.StatusUnauthorized, map[string]any{"ok": false, "error": "نشست اتاق معتبر نیست."})
			return
		}
		http.SetCookie(w, &http.Cookie{
			Name:     slidesViewCookieName,
			Value:    tok,
			Path:     cookiePath,
			HttpOnly: true,
			SameSite: http.SameSiteStrictMode,
			Secure:   isHTTPSRequest(r),
			MaxAge:   int(slidesMaxAge.Seconds()),
		})
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusNoContent)
	case http.MethodDelete:
		http.SetCookie(w, &http.Cookie{
			Name:     slidesViewCookieName,
			Value:    "",
			Path:     cookiePath,
			HttpOnly: true,
			SameSite: http.SameSiteStrictMode,
			Secure:   isHTTPSRequest(r),
			MaxAge:   -1,
		})
		w.WriteHeader(http.StatusNoContent)
	default:
		methodNotAllowed(w, "POST, DELETE")
	}
}

func writeSlidesJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func detectSlideFormat(ext string, magic []byte) (string, bool) {
	switch ext {
	case ".pdf":
		if bytes.HasPrefix(magic, []byte("%PDF-")) {
			return ".pdf", true
		}
	case ".pptx":
		if len(magic) >= 4 && magic[0] == 'P' && magic[1] == 'K' && magic[2] == 0x03 && magic[3] == 0x04 {
			return ".pptx", true
		}
	case ".ppt":
		oleMagic := []byte{0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1}
		if len(magic) >= 8 && bytes.Equal(magic[:8], oleMagic) {
			return ".ppt", true
		}
	}
	return "", false
}

func buildOfficeProfileURI(profileDir string) (string, string, error) {
	absProfile, err := filepath.Abs(profileDir)
	if err != nil {
		return "", "", err
	}
	slashPath := filepath.ToSlash(absProfile)
	if !strings.HasPrefix(slashPath, "/") {
		slashPath = "/" + slashPath
	}
	uri := (&url.URL{Scheme: "file", Path: slashPath}).String()
	return uri, absProfile, nil
}

func runLowPriority(ctx context.Context, env []string, memLimitKB int, bin string, args ...string) ([]byte, error) {
	cmdBin := bin
	cmdArgs := args
	if nicePath, err := exec.LookPath("nice"); err == nil {
		cmdArgs = append([]string{"-n", "19", cmdBin}, cmdArgs...)
		cmdBin = nicePath
	}
	if memLimitKB > 0 {
		if shPath, err := exec.LookPath("sh"); err == nil {
			// Cap pdftoppm virtual memory on POSIX hosts to prevent OOM-killing the server on malformed PDFs.
			wrapped := append([]string{"-c", `ulimit -v "$1" && shift && exec "$@"`, "_", strconv.Itoa(memLimitKB), cmdBin}, cmdArgs...)
			cmdBin = shPath
			cmdArgs = wrapped
		}
	}
	cmd := exec.CommandContext(ctx, cmdBin, cmdArgs...)
	configureSlideCmd(cmd)
	if len(env) > 0 {
		cmd.Env = env
	}
	return cmd.CombinedOutput()
}

func defaultConvertOfficeToPDF(ctx context.Context, srcPath, outDir string) (string, error) {
	bin, err := exec.LookPath("soffice")
	if err != nil {
		bin, err = exec.LookPath("libreoffice")
		if err != nil {
			return "", errOfficeUnavailable
		}
	}
	absSrc, err := filepath.Abs(srcPath)
	if err != nil {
		return "", err
	}
	absOutDir, err := filepath.Abs(outDir)
	if err != nil {
		return "", err
	}
	profileURI, profileDir, err := buildOfficeProfileURI(filepath.Join(absOutDir, "lo-profile"))
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(profileDir, 0o700); err != nil {
		return "", err
	}
	// Service accounts like fastroom often have no writable $HOME; redirect LibreOffice state into tmpDir.
	env := append(os.Environ(),
		"HOME="+profileDir,
		"XDG_CONFIG_HOME="+profileDir,
		"XDG_CACHE_HOME="+profileDir,
	)
	out, err := runLowPriority(ctx, env, 0, bin,
		"--headless",
		"--nologo",
		"--nofirststartwizard",
		"-env:UserInstallation="+profileURI,
		"--convert-to", "pdf",
		"--outdir", absOutDir,
		absSrc,
	)
	if err != nil {
		log.Printf("slides: office convert failed: %v (%s)", err, string(out))
		return "", fmt.Errorf("تبدیل فایل PowerPoint ناموفق بود.")
	}
	base := strings.TrimSuffix(filepath.Base(absSrc), filepath.Ext(absSrc))
	pdfPath := filepath.Join(absOutDir, base+".pdf")
	if st, err := os.Stat(pdfPath); err != nil || st.Size() == 0 {
		matches, _ := filepath.Glob(filepath.Join(absOutDir, "*.pdf"))
		if len(matches) == 0 {
			return "", fmt.Errorf("خروجی PDF از فایل PowerPoint ساخته نشد.")
		}
		pdfPath = matches[0]
	}
	return pdfPath, nil
}

func defaultConvertPDFToPNG(ctx context.Context, pdfPath, outDir string) ([]string, error) {
	bin, err := exec.LookPath("pdftoppm")
	if err != nil {
		return nil, fmt.Errorf("ابزار تبدیل PDF (poppler-utils) روی سرور نصب نیست.")
	}
	prefix := filepath.Join(outDir, "page")
	out, err := runLowPriority(ctx, nil, pdftoppmMemLimitKB, bin,
		"-png",
		"-r", "130",
		"-scale-to", "1280",
		"-f", "1",
		"-l", strconv.Itoa(maxSlidesPages),
		pdfPath,
		prefix,
	)
	if err != nil {
		log.Printf("slides: pdftoppm failed: %v (%s)", err, string(out))
		return nil, fmt.Errorf("تبدیل صفحات PDF به تصویر ناموفق بود.")
	}
	matches, err := filepath.Glob(prefix + "-*.png")
	if err != nil || len(matches) == 0 {
		return nil, fmt.Errorf("هیچ صفحه‌ای در فایل PDF یافت نشد.")
	}
	sort.Slice(matches, func(i, j int) bool {
		return slidePageNum(matches[i]) < slidePageNum(matches[j])
	})
	return matches, nil
}

func slidePageNum(p string) int {
	base := strings.TrimSuffix(filepath.Base(p), ".png")
	idx := strings.LastIndexByte(base, '-')
	if idx < 0 {
		return 0
	}
	n, _ := strconv.Atoi(base[idx+1:])
	return n
}

func newDeckID() (string, error) {
	buf := make([]byte, 16)
	if _, err := crand.Read(buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf), nil
}

func pruneGroupDecks(groupDir string, keep int) {
	entries, err := os.ReadDir(groupDir)
	if err != nil {
		return
	}
	type deckInfo struct {
		path string
		mod  time.Time
	}
	var decks []deckInfo
	cutoff := time.Now().Add(-slidesMaxAge)
	for _, e := range entries {
		if !e.IsDir() || !deckIDRe.MatchString(e.Name()) {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		dp := filepath.Join(groupDir, e.Name())
		if info.ModTime().Before(cutoff) {
			_ = os.RemoveAll(dp)
			continue
		}
		decks = append(decks, deckInfo{path: dp, mod: info.ModTime()})
	}
	if keep <= 0 || len(decks) <= keep {
		return
	}
	sort.Slice(decks, func(i, j int) bool {
		return decks[i].mod.After(decks[j].mod)
	})
	for i := keep; i < len(decks); i++ {
		_ = os.RemoveAll(decks[i].path)
	}
}

// CleanupExpiredSlides removes expired slide decks across all groups.
func CleanupExpiredSlides() {
	if slidesDir == "" {
		return
	}
	entries, err := os.ReadDir(slidesDir)
	if err != nil {
		return
	}
	for _, e := range entries {
		if e.IsDir() && safeGroupKeyRe.MatchString(e.Name()) {
			pruneGroupDecks(filepath.Join(slidesDir, e.Name()), maxDecksPerGroup)
		}
	}
	tmpRoot := getSlidesTmpRoot()
	if tmpEntries, err := os.ReadDir(tmpRoot); err == nil {
		cutoff := time.Now().Add(-time.Hour)
		for _, e := range tmpEntries {
			full := filepath.Join(tmpRoot, e.Name())
			if isSlideTmpActive(full) {
				continue
			}
			if info, err := e.Info(); err == nil && info.ModTime().Before(cutoff) {
				_ = os.RemoveAll(full)
			}
		}
	}
}

func slidesHandler(w http.ResponseWriter, r *http.Request) {
	if slidesDir == "" {
		writeSlidesJSON(w, http.StatusServiceUnavailable, map[string]any{
			"ok":    false,
			"error": "سرویس بارگذاری اسلاید راه‌اندازی نشده است.",
		})
		return
	}

	rel := strings.TrimPrefix(r.URL.Path, "/slides/")
	rel = strings.TrimPrefix(rel, "/")
	if rel == "" {
		writeSlidesJSON(w, http.StatusBadRequest, map[string]any{
			"ok":    false,
			"error": "نام اتاق مشخص نیست.",
		})
		return
	}

	switch r.Method {
	case http.MethodGet, http.MethodHead:
		if strings.HasPrefix(rel, "job/") {
			handleSlidesJobGet(w, r, strings.TrimPrefix(rel, "job/"))
			return
		}
		handleSlidesGet(w, r, rel)
	case http.MethodPost:
		handleSlidesUpload(w, r, rel)
	case http.MethodDelete:
		handleSlidesDelete(w, r, rel)
	default:
		methodNotAllowed(w, "GET, HEAD, POST, DELETE")
	}
}

func handleSlidesJobGet(w http.ResponseWriter, r *http.Request, jobID string) {
	if !deckIDRe.MatchString(jobID) {
		writeSlidesJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "شناسه وظیفه نامعتبر است."})
		return
	}
	job, ok := getSlideJobSnapshot(jobID)
	if !ok {
		writeSlidesJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "وظیفه تبدیل یافت نشد یا منقضی شده است."})
		return
	}
	tok := r.Header.Get("X-Slides-Token")
	if !group.ValidateSlidesToken(job.GroupName, tok) {
		writeSlidesJSON(w, http.StatusUnauthorized, map[string]any{"ok": false, "error": "دسترسی به وضعیت تبدیل مجاز نیست."})
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeSlidesJSON(w, http.StatusOK, struct {
		OK bool `json:"ok"`
		slideJob
	}{OK: true, slideJob: job})
}

func slidesImagesHandler(w http.ResponseWriter, r *http.Request) {
	if slidesDir == "" {
		writeSlidesJSON(w, http.StatusServiceUnavailable, map[string]any{"ok": false, "error": "سرویس بارگذاری اسلاید راه‌اندازی نشده است."})
		return
	}
	groupName := parseGroupName("/slides-images/", r.URL.Path)
	if groupName == "" || strings.Contains(groupName, "..") {
		writeSlidesJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "نام اتاق معتبر نیست."})
		return
	}
	tok := r.Header.Get("X-Slides-Token")
	if !group.ValidateSlidesToken(groupName, tok) {
		writeSlidesJSON(w, http.StatusUnauthorized, map[string]any{"ok": false, "error": "اجازه بارگذاری اسلاید ندارید."})
		return
	}
	gk := safeGroupKey(groupName)

	if r.Method == http.MethodGet {
		hashHex := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("sha256")))
		if !sha256HexRe.MatchString(hashHex) {
			writeSlidesJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "هش فایل معتبر نیست."})
			return
		}
		if entry, ok := loadSlideCache(gk, hashHex); ok {
			writeSlidesJSON(w, http.StatusOK, map[string]any{
				"ok":     true,
				"cached": true,
				"deckId": entry.DeckID,
				"name":   entry.Name,
				"count":  len(entry.Slides),
				"slides": entry.Slides,
			})
			return
		}
		writeSlidesJSON(w, http.StatusOK, map[string]any{"ok": true, "cached": false})
		return
	}

	if r.Method != http.MethodPost {
		methodNotAllowed(w, "GET, POST")
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, maxSlidesUploadBytes)
	if err := r.ParseMultipartForm(4 << 20); err != nil {
		var mberr *http.MaxBytesError
		if errors.As(err, &mberr) {
			writeSlidesJSON(w, http.StatusRequestEntityTooLarge, map[string]any{"ok": false, "error": "حجم تصاویر نباید بیشتر از ۲۵ مگابایت باشد."})
			return
		}
		writeSlidesJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "خواندن تصاویر اسلاید ناموفق بود."})
		return
	}
	if r.MultipartForm != nil {
		defer r.MultipartForm.RemoveAll()
	}

	hashHex := strings.ToLower(strings.TrimSpace(r.FormValue("sha256")))
	if sha256HexRe.MatchString(hashHex) {
		if entry, ok := loadSlideCache(gk, hashHex); ok {
			writeSlidesJSON(w, http.StatusOK, map[string]any{
				"ok":     true,
				"cached": true,
				"deckId": entry.DeckID,
				"name":   entry.Name,
				"count":  len(entry.Slides),
				"slides": entry.Slides,
			})
			return
		}
	}

	files := r.MultipartForm.File["page"]
	if len(files) == 0 {
		writeSlidesJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "تصویر اسلایدی ارسال نشده است."})
		return
	}
	if len(files) > maxSlidesPages {
		files = files[:maxSlidesPages]
	}

	deckID, err := newDeckID()
	if err != nil {
		writeSlidesJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": "خطا در ایجاد شناسه اسلاید."})
		return
	}
	groupDir := filepath.Join(slidesDir, gk)
	deckDir := filepath.Join(groupDir, deckID)
	if err := os.MkdirAll(deckDir, 0o750); err != nil {
		writeSlidesJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": "خطا در ایجاد پوشه اسلاید."})
		return
	}

	slideURLs := make([]string, 0, len(files))
	for i, fh := range files {
		src, err := fh.Open()
		if err != nil {
			_ = os.RemoveAll(deckDir)
			writeSlidesJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "خواندن یکی از صفحات ناموفق بود."})
			return
		}
		headerBuf := make([]byte, 12)
		hn, _ := io.ReadFull(src, headerBuf)
		ext, _, ok := detectImageFormat(headerBuf[:hn])
		if !ok {
			src.Close()
			_ = os.RemoveAll(deckDir)
			writeSlidesJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "فرمت یکی از تصاویر اسلاید معتبر نیست."})
			return
		}
		name := fmt.Sprintf("slide-%03d%s", i+1, ext)
		dst, err := os.OpenFile(filepath.Join(deckDir, name), os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o640)
		if err != nil {
			src.Close()
			_ = os.RemoveAll(deckDir)
			writeSlidesJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": "خطا در ذخیره تصویر اسلاید."})
			return
		}
		_, err1 := dst.Write(headerBuf[:hn])
		_, err2 := io.Copy(dst, src)
		err3 := dst.Close()
		src.Close()
		if err1 != nil || err2 != nil || err3 != nil {
			_ = os.RemoveAll(deckDir)
			writeSlidesJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": "خطا در نوشتن تصویر اسلاید."})
			return
		}
		slideURLs = append(slideURLs, fmt.Sprintf("/slides/%s/%s/%s", gk, deckID, name))
	}

	deckName := filepath.Base(strings.TrimSpace(r.FormValue("name")))
	if deckName == "" || deckName == "." {
		deckName = "slides.pdf"
	}
	if sha256HexRe.MatchString(hashHex) {
		saveSlideCache(gk, hashHex, slideCacheEntry{DeckID: deckID, Name: deckName, Slides: slideURLs})
	}
	pruneGroupDecks(groupDir, maxDecksPerGroup)

	writeSlidesJSON(w, http.StatusOK, map[string]any{
		"ok":     true,
		"deckId": deckID,
		"name":   deckName,
		"count":  len(slideURLs),
		"slides": slideURLs,
	})
}

func handleSlidesGet(w http.ResponseWriter, r *http.Request, rel string) {
	parts := strings.Split(rel, "/")
	if len(parts) != 3 {
		http.NotFound(w, r)
		return
	}
	gk, deckID, filename := parts[0], parts[1], parts[2]
	if !safeGroupKeyRe.MatchString(gk) || !deckIDRe.MatchString(deckID) || !slideFileRe.MatchString(filename) {
		http.NotFound(w, r)
		return
	}
	ck, err := r.Cookie(slidesViewCookieName)
	if err != nil || !group.ValidateSlidesViewTokenByKey(gk, ck.Value) {
		w.Header().Set("Cache-Control", "no-store")
		writeSlidesJSON(w, http.StatusUnauthorized, map[string]any{
			"ok":    false,
			"error": "برای مشاهده تصویر اسلاید باید عضو فعال اتاق باشید.",
		})
		return
	}
	root, err := os.OpenRoot(slidesDir)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer root.Close()
	target := filepath.ToSlash(filepath.Join(gk, deckID, filename))
	f, err := root.Open(target)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil || fi.IsDir() {
		http.NotFound(w, r)
		return
	}
	contentType := "image/png"
	switch strings.ToLower(filepath.Ext(filename)) {
	case ".webp":
		contentType = "image/webp"
	case ".jpg":
		contentType = "image/jpeg"
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("Cache-Control", "private, max-age=3600")
	http.ServeContent(w, r, filename, fi.ModTime(), f)
}

func handleSlidesDelete(w http.ResponseWriter, r *http.Request, rel string) {
	parts := strings.Split(rel, "/")
	if len(parts) != 2 {
		writeSlidesJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "مسیر نامعتبر است."})
		return
	}
	gk, deckID := parts[0], parts[1]
	if !safeGroupKeyRe.MatchString(gk) || !deckIDRe.MatchString(deckID) {
		writeSlidesJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "شناسه نامعتبر است."})
		return
	}
	groupName := r.Header.Get("X-Slides-Group")
	if groupName == "" {
		groupName = r.URL.Query().Get("group")
	}
	if groupName == "" {
		groupName = gk
	}
	if safeGroupKey(groupName) != gk {
		writeSlidesJSON(w, http.StatusForbidden, map[string]any{"ok": false, "error": "اتاق با شناسه فایل مطابقت ندارد."})
		return
	}
	tok := r.Header.Get("X-Slides-Token")
	if !group.ValidateSlidesToken(groupName, tok) {
		writeSlidesJSON(w, http.StatusUnauthorized, map[string]any{"ok": false, "error": "اجازه حذف اسلاید ندارید."})
		return
	}
	_ = os.RemoveAll(filepath.Join(slidesDir, gk, deckID))
	removeSlideCacheForDeck(gk, deckID)
	writeSlidesJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func handleSlidesUpload(w http.ResponseWriter, r *http.Request, rawGroup string) {
	groupName := parseGroupName("/slides/", r.URL.Path)
	if groupName == "" {
		groupName = strings.TrimSuffix(rawGroup, "/")
	}
	if groupName == "" || strings.Contains(groupName, "..") {
		writeSlidesJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "نام اتاق معتبر نیست."})
		return
	}
	tok := r.Header.Get("X-Slides-Token")
	if !group.ValidateSlidesToken(groupName, tok) {
		writeSlidesJSON(w, http.StatusUnauthorized, map[string]any{
			"ok":    false,
			"error": "اجازه بارگذاری اسلاید ندارید. باید دسترسی ارائه‌دهنده یا اپراتور داشته باشید.",
		})
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, maxSlidesUploadBytes)
	if err := r.ParseMultipartForm(4 << 20); err != nil {
		var mberr *http.MaxBytesError
		if errors.As(err, &mberr) {
			writeSlidesJSON(w, http.StatusRequestEntityTooLarge, map[string]any{
				"ok":    false,
				"error": "حجم فایل نباید بیشتر از ۲۵ مگابایت باشد.",
			})
			return
		}
		writeSlidesJSON(w, http.StatusBadRequest, map[string]any{
			"ok":    false,
			"error": "خواندن فایل ارسالی ناموفق بود.",
		})
		return
	}
	if r.MultipartForm != nil {
		defer r.MultipartForm.RemoveAll()
	}

	file, header, err := r.FormFile("file")
	if err != nil {
		writeSlidesJSON(w, http.StatusBadRequest, map[string]any{
			"ok":    false,
			"error": "فایلی برای بارگذاری انتخاب نشده است.",
		})
		return
	}
	defer file.Close()

	ext := strings.ToLower(filepath.Ext(header.Filename))
	magic := make([]byte, 8)
	n, err := io.ReadFull(file, magic)
	if err != nil && !errors.Is(err, io.ErrUnexpectedEOF) {
		writeSlidesJSON(w, http.StatusBadRequest, map[string]any{
			"ok":    false,
			"error": "فایل ارسالی خالی یا خراب است.",
		})
		return
	}
	magic = magic[:n]
	canonicalExt, ok := detectSlideFormat(ext, magic)
	if !ok {
		writeSlidesJSON(w, http.StatusBadRequest, map[string]any{
			"ok":    false,
			"error": "فرمت فایل پشتیبانی نمی‌شود. فقط PDF، PPTX و PPT معتبر مجاز هستند.",
		})
		return
	}

	// Keep temporary uploads/PNG renders on disk under slidesDir rather than RAM-backed /tmp tmpfs.
	tmpRoot := getSlidesTmpRoot()
	if err := os.MkdirAll(tmpRoot, 0o750); err != nil {
		writeSlidesJSON(w, http.StatusInternalServerError, map[string]any{
			"ok":    false,
			"error": "ساخت فضای موقت روی سرور ناموفق بود.",
		})
		return
	}
	tmpDir, err := os.MkdirTemp(tmpRoot, "fastroom-slide-*")
	if err != nil {
		writeSlidesJSON(w, http.StatusInternalServerError, map[string]any{
			"ok":    false,
			"error": "ساخت فضای موقت روی سرور ناموفق بود.",
		})
		return
	}
	markSlideTmpActive(tmpDir, true)
	keepTmpForAsync := false
	defer func() {
		if !keepTmpForAsync {
			markSlideTmpActive(tmpDir, false)
			_ = os.RemoveAll(tmpDir)
		}
	}()

	srcPath := filepath.Join(tmpDir, "upload"+canonicalExt)
	srcFile, err := os.Create(srcPath)
	if err != nil {
		writeSlidesJSON(w, http.StatusInternalServerError, map[string]any{
			"ok":    false,
			"error": "ذخیره موقت فایل ناموفق بود.",
		})
		return
	}
	hasher := sha256.New()
	mw := io.MultiWriter(srcFile, hasher)
	if _, err := mw.Write(magic); err != nil {
		srcFile.Close()
		writeSlidesJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": "خطا در نوشتن فایل."})
		return
	}
	if _, err := io.Copy(mw, file); err != nil {
		srcFile.Close()
		writeSlidesJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": "خطا در ذخیره فایل."})
		return
	}
	if err := srcFile.Close(); err != nil {
		writeSlidesJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": "خطا در بستن فایل."})
		return
	}
	hashHex := hex.EncodeToString(hasher.Sum(nil))
	gk := safeGroupKey(groupName)
	baseName := filepath.Base(header.Filename)

	if entry, ok := loadSlideCache(gk, hashHex); ok {
		writeSlidesJSON(w, http.StatusOK, map[string]any{
			"ok":     true,
			"cached": true,
			"deckId": entry.DeckID,
			"name":   entry.Name,
			"count":  len(entry.Slides),
			"slides": entry.Slides,
		})
		return
	}

	// PowerPoint conversions run asynchronously (jobId + polling) to avoid proxy timeouts.
	if canonicalExt == ".pptx" || canonicalExt == ".ppt" {
		jobID, err := newDeckID()
		if err != nil {
			writeSlidesJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": "خطا در ایجاد شناسه تبدیل."})
			return
		}
		job := &slideJob{
			ID:        jobID,
			GroupName: groupName,
			GroupKey:  gk,
			Name:      baseName,
			Status:    "queued",
			Progress:  5,
			Stage:     "در صف تبدیل اسلاید...",
		}
		storeSlideJob(job)
		keepTmpForAsync = true
		go runSlideConversionJob(jobID, groupName, gk, baseName, canonicalExt, srcPath, tmpDir, hashHex)
		w.Header().Set("Cache-Control", "no-store")
		writeSlidesJSON(w, http.StatusAccepted, map[string]any{
			"ok":     true,
			"async":  true,
			"jobId":  jobID,
			"status": "queued",
		})
		return
	}

	// Synchronous PDF fallback (when client-side pdf.js is unavailable or bypassed).
	ctx, cancel := context.WithTimeout(r.Context(), slidesConvertTimeout)
	defer cancel()
	entry, statusCode, convErr := executeSlideConversion(ctx, gk, baseName, canonicalExt, srcPath, tmpDir, hashHex, nil)
	if convErr != nil {
		writeSlidesJSON(w, statusCode, map[string]any{
			"ok":    false,
			"error": convErr.Error(),
		})
		return
	}
	writeSlidesJSON(w, http.StatusOK, map[string]any{
		"ok":     true,
		"deckId": entry.DeckID,
		"name":   entry.Name,
		"count":  len(entry.Slides),
		"slides": entry.Slides,
	})
}

func runSlideConversionJob(jobID, groupName, gk, baseName, canonicalExt, srcPath, tmpDir, hashHex string) {
	defer func() {
		markSlideTmpActive(tmpDir, false)
		_ = os.RemoveAll(tmpDir)
	}()
	ctx, cancel := context.WithTimeout(context.Background(), slidesConvertTimeout)
	defer cancel()

	progress := func(pct int, stage string) {
		updateSlideJob(jobID, func(j *slideJob) {
			j.Status = "processing"
			j.Progress = pct
			j.Stage = stage
		})
	}
	entry, _, err := executeSlideConversion(ctx, gk, baseName, canonicalExt, srcPath, tmpDir, hashHex, progress)
	if err != nil {
		updateSlideJob(jobID, func(j *slideJob) {
			j.Status = "error"
			j.Progress = 0
			j.Stage = "خطا در تبدیل"
			j.Error = err.Error()
		})
		return
	}
	updateSlideJob(jobID, func(j *slideJob) {
		j.Status = "done"
		j.Progress = 100
		j.Stage = "آماده نمایش"
		j.DeckID = entry.DeckID
		j.Count = len(entry.Slides)
		j.Slides = entry.Slides
	})
}

func executeSlideConversion(ctx context.Context, gk, baseName, canonicalExt, srcPath, tmpDir, hashHex string, onProgress func(int, string)) (slideCacheEntry, int, error) {
	// Serialize heavy PDF/Office conversions to protect low-RAM/1-2 vCPU servers.
	slidesConvertMu.Lock()
	defer slidesConvertMu.Unlock()

	if entry, ok := loadSlideCache(gk, hashHex); ok {
		return entry, http.StatusOK, nil
	}

	pdfPath := srcPath
	var err error
	if canonicalExt == ".pptx" || canonicalExt == ".ppt" {
		if onProgress != nil {
			onProgress(25, "در حال تبدیل PowerPoint به PDF...")
		}
		pdfPath, err = convertOfficeToPDF(ctx, srcPath, tmpDir)
		if err != nil {
			if errors.Is(err, errOfficeUnavailable) {
				return slideCacheEntry{}, http.StatusServiceUnavailable, errors.New("تبدیل مستقیم PowerPoint روی این سرور فعال نیست. لطفاً فایل را به‌صورت PDF ذخیره و بارگذاری کنید یا LibreOffice را روی سرور نصب نمایید.")
			}
			return slideCacheEntry{}, http.StatusUnprocessableEntity, err
		}
	}

	if onProgress != nil {
		onProgress(65, "در حال تبدیل صفحات به تصویر...")
	}
	pngPaths, err := convertPDFToPNG(ctx, pdfPath, tmpDir)
	if err != nil {
		return slideCacheEntry{}, http.StatusUnprocessableEntity, err
	}
	if len(pngPaths) > maxSlidesPages {
		pngPaths = pngPaths[:maxSlidesPages]
	}

	deckID, err := newDeckID()
	if err != nil {
		return slideCacheEntry{}, http.StatusInternalServerError, errors.New("خطا در ایجاد شناسه اسلاید.")
	}
	groupDir := filepath.Join(slidesDir, gk)
	deckDir := filepath.Join(groupDir, deckID)
	if err := os.MkdirAll(deckDir, 0o750); err != nil {
		return slideCacheEntry{}, http.StatusInternalServerError, errors.New("خطا در ایجاد پوشه اسلاید.")
	}

	slideURLs := make([]string, 0, len(pngPaths))
	for i, pngSrc := range pngPaths {
		name := fmt.Sprintf("slide-%03d.png", i+1)
		dst := filepath.Join(deckDir, name)
		data, err := os.ReadFile(pngSrc)
		if err != nil {
			_ = os.RemoveAll(deckDir)
			return slideCacheEntry{}, http.StatusInternalServerError, errors.New("خطا در خواندن تصویر اسلاید.")
		}
		if err := os.WriteFile(dst, data, 0o640); err != nil {
			_ = os.RemoveAll(deckDir)
			return slideCacheEntry{}, http.StatusInternalServerError, errors.New("خطا در ذخیره تصویر اسلاید.")
		}
		slideURLs = append(slideURLs, fmt.Sprintf("/slides/%s/%s/%s", gk, deckID, name))
	}

	entry := slideCacheEntry{
		DeckID: deckID,
		Name:   baseName,
		Slides: slideURLs,
	}
	saveSlideCache(gk, hashHex, entry)
	pruneGroupDecks(groupDir, maxDecksPerGroup)
	return entry, http.StatusOK, nil
}
