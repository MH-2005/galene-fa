package webserver

import (
	"bytes"
	"context"
	crand "crypto/rand"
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

	safeGroupKeyRe = regexp.MustCompile(`^[a-zA-Z0-9_-]{2,48}$`)
	deckIDRe       = regexp.MustCompile(`^[a-f0-9]{32}$`)
	slideFileRe    = regexp.MustCompile(`^slide-[0-9]{3}\.png$`)

	errOfficeUnavailable = errors.New("libreoffice not installed")

	convertPDFToPNG    = defaultConvertPDFToPNG
	convertOfficeToPDF = defaultConvertOfficeToPDF
)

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
	profileDir := filepath.Join(outDir, "lo-profile")
	if err := os.MkdirAll(profileDir, 0o700); err != nil {
		return "", err
	}
	profileURI := (&url.URL{Scheme: "file", Path: filepath.ToSlash(profileDir)}).String()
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
		"--outdir", outDir,
		srcPath,
	)
	if err != nil {
		log.Printf("slides: office convert failed: %v (%s)", err, string(out))
		return "", fmt.Errorf("تبدیل فایل PowerPoint ناموفق بود.")
	}
	base := strings.TrimSuffix(filepath.Base(srcPath), filepath.Ext(srcPath))
	pdfPath := filepath.Join(outDir, base+".pdf")
	if st, err := os.Stat(pdfPath); err != nil || st.Size() == 0 {
		matches, _ := filepath.Glob(filepath.Join(outDir, "*.pdf"))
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
	if slidesTmpDir != "" {
		tmpEntries, err := os.ReadDir(slidesTmpDir)
		if err == nil {
			cutoff := time.Now().Add(-time.Hour)
			for _, e := range tmpEntries {
				if info, err := e.Info(); err == nil && info.ModTime().Before(cutoff) {
					_ = os.RemoveAll(filepath.Join(slidesTmpDir, e.Name()))
				}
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
		handleSlidesGet(w, r, rel)
	case http.MethodPost:
		handleSlidesUpload(w, r, rel)
	case http.MethodDelete:
		handleSlidesDelete(w, r, rel)
	default:
		methodNotAllowed(w, "GET, HEAD, POST, DELETE")
	}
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
	w.Header().Set("Content-Type", "image/png")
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
	if slidesTmpDir == "" {
		slidesTmpDir = filepath.Join(slidesDir, ".tmp")
	}
	if err := os.MkdirAll(slidesTmpDir, 0o750); err != nil {
		writeSlidesJSON(w, http.StatusInternalServerError, map[string]any{
			"ok":    false,
			"error": "ساخت فضای موقت روی سرور ناموفق بود.",
		})
		return
	}
	tmpDir, err := os.MkdirTemp(slidesTmpDir, "fastroom-slide-*")
	if err != nil {
		writeSlidesJSON(w, http.StatusInternalServerError, map[string]any{
			"ok":    false,
			"error": "ساخت فضای موقت روی سرور ناموفق بود.",
		})
		return
	}
	defer os.RemoveAll(tmpDir)

	srcPath := filepath.Join(tmpDir, "upload"+canonicalExt)
	srcFile, err := os.Create(srcPath)
	if err != nil {
		writeSlidesJSON(w, http.StatusInternalServerError, map[string]any{
			"ok":    false,
			"error": "ذخیره موقت فایل ناموفق بود.",
		})
		return
	}
	if _, err := srcFile.Write(magic); err != nil {
		srcFile.Close()
		writeSlidesJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": "خطا در نوشتن فایل."})
		return
	}
	if _, err := io.Copy(srcFile, file); err != nil {
		srcFile.Close()
		writeSlidesJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": "خطا در ذخیره فایل."})
		return
	}
	if err := srcFile.Close(); err != nil {
		writeSlidesJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": "خطا در بستن فایل."})
		return
	}

	// Serialize heavy PDF/Office conversions to protect low-RAM/1-2 vCPU servers.
	slidesConvertMu.Lock()
	defer slidesConvertMu.Unlock()

	ctx, cancel := context.WithTimeout(r.Context(), slidesConvertTimeout)
	defer cancel()

	pdfPath := srcPath
	if canonicalExt == ".pptx" || canonicalExt == ".ppt" {
		pdfPath, err = convertOfficeToPDF(ctx, srcPath, tmpDir)
		if err != nil {
			if errors.Is(err, errOfficeUnavailable) {
				writeSlidesJSON(w, http.StatusServiceUnavailable, map[string]any{
					"ok":    false,
					"error": "تبدیل مستقیم PowerPoint روی این سرور فعال نیست. لطفاً فایل را به‌صورت PDF ذخیره و بارگذاری کنید یا LibreOffice را روی سرور نصب نمایید.",
				})
				return
			}
			writeSlidesJSON(w, http.StatusUnprocessableEntity, map[string]any{
				"ok":    false,
				"error": err.Error(),
			})
			return
		}
	}

	pngPaths, err := convertPDFToPNG(ctx, pdfPath, tmpDir)
	if err != nil {
		writeSlidesJSON(w, http.StatusUnprocessableEntity, map[string]any{
			"ok":    false,
			"error": err.Error(),
		})
		return
	}
	if len(pngPaths) > maxSlidesPages {
		pngPaths = pngPaths[:maxSlidesPages]
	}

	gk := safeGroupKey(groupName)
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

	slideURLs := make([]string, 0, len(pngPaths))
	for i, pngSrc := range pngPaths {
		name := fmt.Sprintf("slide-%03d.png", i+1)
		dst := filepath.Join(deckDir, name)
		data, err := os.ReadFile(pngSrc)
		if err != nil {
			_ = os.RemoveAll(deckDir)
			writeSlidesJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": "خطا در خواندن تصویر اسلاید."})
			return
		}
		if err := os.WriteFile(dst, data, 0o640); err != nil {
			_ = os.RemoveAll(deckDir)
			writeSlidesJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": "خطا در ذخیره تصویر اسلاید."})
			return
		}
		slideURLs = append(slideURLs, fmt.Sprintf("/slides/%s/%s/%s", gk, deckID, name))
	}

	pruneGroupDecks(groupDir, maxDecksPerGroup)

	writeSlidesJSON(w, http.StatusOK, map[string]any{
		"ok":     true,
		"deckId": deckID,
		"name":   filepath.Base(header.Filename),
		"count":  len(slideURLs),
		"slides": slideURLs,
	})
}
