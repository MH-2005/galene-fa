package admin

import (
	"encoding/json"
	"errors"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/jech/galene/group"
)

const (
	maxAdminBody      = 2 * 1024 * 1024 // 2 MB
	maxBulkImportBody = 512 * 1024      // 512 KB cap for /admin/api/users/bulk-import
)

// Handler returns the HTTP handler mounted under /admin/.
func (m *Manager) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		setSecurityHeaders(w, r)
		if strings.HasPrefix(r.URL.Path, "/admin/api/") {
			w.Header().Set("Cache-Control", "no-store")
			m.handleAPI(w, r)
			return
		}
		m.serveStatic(w, r)
	})
}

// BrandingHandler serves public White-Label appearance JSON at /branding.json.
func (m *Manager) BrandingHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			writeErr(w, http.StatusMethodNotAllowed, "روش مجاز نیست.")
			return
		}
		w.Header().Set("Cache-Control", "public, max-age=60")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		s := m.Settings()
		writeJSON(w, http.StatusOK, struct {
			Branding
			ShowPublicRooms        bool `json:"showPublicRooms"`
			AutoDownshiftThreshold int  `json:"autoDownshiftThreshold"`
		}{
			Branding:               s.Branding,
			ShowPublicRooms:        s.ShowPublicRooms,
			AutoDownshiftThreshold: s.AutoDownshiftThreshold,
		})
	})
}

func setSecurityHeaders(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Security-Policy",
		"default-src 'self'; img-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("X-Frame-Options", "DENY")
	if isHTTPS(r) {
		w.Header().Set("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
	}
}

func (m *Manager) serveStatic(w http.ResponseWriter, r *http.Request) {
	rel := strings.TrimPrefix(r.URL.Path, "/admin/")
	if rel == "" {
		rel = "index.html"
	}
	// Reject path traversal
	if strings.Contains(rel, "..") || strings.ContainsRune(rel, '\\') {
		http.NotFound(w, r)
		return
	}
	root := filepath.Clean(filepath.Join(m.staticDir, "admin"))
	target := filepath.Clean(filepath.Join(root, filepath.Clean("/"+rel)))
	if target != root && !strings.HasPrefix(target, root+string(filepath.Separator)) {
		http.NotFound(w, r)
		return
	}
	fi, err := os.Stat(target)
	if err != nil || fi.IsDir() {
		http.NotFound(w, r)
		return
	}
	http.ServeFile(w, r, target)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

func decodeJSON(w http.ResponseWriter, r *http.Request, dst any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, maxAdminBody)
	if err := json.NewDecoder(r.Body).Decode(dst); err != nil {
		writeErr(w, http.StatusBadRequest, "قالب درخواست نامعتبر است.")
		return false
	}
	return true
}

func isMutating(method string) bool {
	return method == http.MethodPost || method == http.MethodPut ||
		method == http.MethodPatch || method == http.MethodDelete
}

func (m *Manager) handleAPI(w http.ResponseWriter, r *http.Request) {
	path := strings.TrimPrefix(r.URL.Path, "/admin/api/")
	path = strings.TrimRight(path, "/")

	if isMutating(r.Method) && !checkMutatingHeaders(r) {
		writeErr(w, http.StatusForbidden, "درخواست فاقد هدر امنیتی معتبر است.")
		return
	}

	// Public auth/setup endpoints
	switch path {
	case "status":
		if r.Method != http.MethodGet {
			writeErr(w, http.StatusMethodNotAllowed, "روش مجاز نیست.")
			return
		}
		m.mu.RLock()
		init := m.admin != nil
		m.mu.RUnlock()
		resp := map[string]any{"initialized": init, "authenticated": false}
		if s := m.getSession(r); s != nil {
			resp["authenticated"] = true
			resp["username"] = s.username
			resp["csrfToken"] = s.csrfToken
		}
		writeJSON(w, http.StatusOK, resp)
		return

	case "setup":
		if r.Method != http.MethodPost {
			writeErr(w, http.StatusMethodNotAllowed, "روش مجاز نیست.")
			return
		}
		rateKey := "setup:" + clientIP(r)
		if ok, retry := m.checkRateLimit(rateKey); !ok {
			w.Header().Set("Retry-After", strconv.Itoa(retry))
			writeErr(w, http.StatusTooManyRequests, "تعداد تلاش‌ها زیاد است. لطفاً کمی صبر کنید.")
			return
		}
		var req struct {
			Username string `json:"username"`
			Password string `json:"password"`
		}
		if !decodeJSON(w, r, &req) {
			return
		}
		uname := strings.TrimSpace(req.Username)
		m.mu.RLock()
		alreadyInit := m.admin != nil
		m.mu.RUnlock()
		if alreadyInit {
			writeErr(w, http.StatusConflict, "حساب سوپرادمین قبلاً راه‌اندازی شده است.")
			return
		}
		if err := ValidateUsername(uname); err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		if err := ValidatePassword(req.Password, 8); err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		pw, err := hashPassword(req.Password, bcryptCostAdmin)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "خطا در رمزنگاری گذرواژه.")
			return
		}
		now := time.Now().UTC()
		rec := &AdminRecord{Username: uname, Password: pw, CreatedAt: now, UpdatedAt: now}
		m.mu.Lock()
		if m.admin != nil {
			m.mu.Unlock()
			writeErr(w, http.StatusConflict, "حساب سوپرادمین قبلاً راه‌اندازی شده است.")
			return
		}
		if err := atomicWriteJSON(m.adminPath(), rec, 0600); err != nil {
			m.mu.Unlock()
			writeErr(w, http.StatusInternalServerError, "خطا در ذخیره حساب مدیر کل.")
			return
		}
		m.admin = rec
		m.mu.Unlock()
		m.clearLoginFailures(rateKey)
		s, err := m.createSession(uname)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "خطا در ایجاد نشست.")
			return
		}
		setSessionCookie(w, r, s.id)
		writeJSON(w, http.StatusCreated, map[string]string{
			"username":  s.username,
			"csrfToken": s.csrfToken,
		})
		return

	case "login":
		if r.Method != http.MethodPost {
			writeErr(w, http.StatusMethodNotAllowed, "روش مجاز نیست.")
			return
		}
		ip := clientIP(r)
		if ok, retry := m.checkRateLimit(ip); !ok {
			w.Header().Set("Retry-After", strconv.Itoa(retry))
			writeErr(w, http.StatusTooManyRequests, "تعداد تلاش‌های ناموفق زیاد است. لطفاً کمی صبر کنید.")
			return
		}
		var req struct {
			Username string `json:"username"`
			Password string `json:"password"`
		}
		if !decodeJSON(w, r, &req) {
			return
		}
		m.mu.RLock()
		rec := m.admin
		m.mu.RUnlock()
		if rec == nil {
			writeErr(w, http.StatusConflict, "ابتدا حساب سوپرادمین را راه‌اندازی کنید.")
			return
		}
		userMatched := strings.TrimSpace(req.Username) == rec.Username
		pwToCheck := rec.Password
		if !userMatched {
			pwToCheck = getDummyAdminPassword()
		}
		matched, err := pwToCheck.Match(req.Password)
		ok := userMatched && err == nil && matched
		if !ok {
			m.recordLoginFailure(ip)
			writeErr(w, http.StatusUnauthorized, "نام کاربری یا رمز عبور نادرست است.")
			return
		}
		m.clearLoginFailures(ip)
		s, err := m.createSession(rec.Username)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "خطا در ایجاد نشست.")
			return
		}
		setSessionCookie(w, r, s.id)
		writeJSON(w, http.StatusOK, map[string]string{
			"username":  s.username,
			"csrfToken": s.csrfToken,
		})
		return
	}

	// Authenticated routes
	sess := m.getSession(r)
	if sess == nil {
		writeErr(w, http.StatusUnauthorized, "نشست شما منقضی شده است. لطفاً دوباره وارد شوید.")
		return
	}
	if isMutating(r.Method) && !verifyCSRF(sess, r) {
		writeErr(w, http.StatusForbidden, "توکن امنیتی CSRF نامعتبر است.")
		return
	}

	switch path {
	case "logout":
		if r.Method != http.MethodPost {
			writeErr(w, http.StatusMethodNotAllowed, "روش مجاز نیست.")
			return
		}
		m.deleteSession(sess.id)
		clearSessionCookie(w, r)
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})

	case "change-password":
		if r.Method != http.MethodPost {
			writeErr(w, http.StatusMethodNotAllowed, "روش مجاز نیست.")
			return
		}
		rateKey := "pw:" + clientIP(r)
		if ok, retry := m.checkRateLimit(rateKey); !ok {
			w.Header().Set("Retry-After", strconv.Itoa(retry))
			writeErr(w, http.StatusTooManyRequests, "تعداد تلاش‌های ناموفق زیاد است. لطفاً کمی صبر کنید.")
			return
		}
		var req struct {
			CurrentPassword string `json:"currentPassword"`
			NewPassword     string `json:"newPassword"`
		}
		if !decodeJSON(w, r, &req) {
			return
		}
		if err := ValidatePassword(req.NewPassword, 8); err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		// Run bcrypt Match and hashPassword outside m.mu so /branding.json & reads stay responsive
		m.mu.RLock()
		curAdmin := *m.admin
		m.mu.RUnlock()
		ok, err := curAdmin.Password.Match(req.CurrentPassword)
		if err != nil || !ok {
			writeErr(w, http.StatusUnauthorized, "رمز عبور فعلی نادرست است.")
			return
		}
		m.clearLoginFailures(rateKey)
		hashed, err := hashPassword(req.NewPassword, bcryptCostAdmin)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "خطا در رمزنگاری گذرواژه.")
			return
		}
		m.mu.Lock()
		oldAdmin := *m.admin
		if !m.admin.UpdatedAt.Equal(curAdmin.UpdatedAt) {
			m.mu.Unlock()
			writeErr(w, http.StatusConflict, "رمز عبور هم‌زمان تغییر کرده است؛ دوباره تلاش کنید.")
			return
		}
		m.admin.Password = hashed
		m.admin.UpdatedAt = time.Now().UTC()
		err = atomicWriteJSON(m.adminPath(), m.admin, 0600)
		if err != nil {
			m.admin = &oldAdmin
			m.mu.Unlock()
			writeErr(w, http.StatusInternalServerError, "خطا در ذخیره رمز جدید.")
			return
		}
		m.mu.Unlock()
		m.deleteOtherSessions(sess.id)
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})

	case "dashboard":
		if r.Method != http.MethodGet {
			writeErr(w, http.StatusMethodNotAllowed, "روش مجاز نیست.")
			return
		}
		m.handleDashboard(w, r)

	case "events":
		m.handleEvents(w, r)

	case "settings":
		m.handleSettings(w, r)

	case "classes":
		m.handleClassesCollection(w, r)

	case "users":
		m.handleUsersCollection(w, r)

	case "users/bulk-preview":
		if r.Method != http.MethodPost {
			writeErr(w, http.StatusMethodNotAllowed, "روش مجاز نیست.")
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, maxBulkImportBody)
		var req struct {
			CSV string `json:"csv"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			var mberr *http.MaxBytesError
			if errors.As(err, &mberr) {
				writeErr(w, http.StatusRequestEntityTooLarge, "حجم فایل ورود گروهی نباید بیشتر از ۵۱۲ کیلوبایت باشد.")
				return
			}
			writeErr(w, http.StatusBadRequest, "قالب درخواست نامعتبر است.")
			return
		}
		writeJSON(w, http.StatusOK, m.ParseBulkCSV(req.CSV))

	case "users/bulk-import":
		if r.Method != http.MethodPost {
			writeErr(w, http.StatusMethodNotAllowed, "روش مجاز نیست.")
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, maxBulkImportBody)
		var req struct {
			CSV     string        `json:"csv"`
			Rows    []BulkJSONRow `json:"rows"`
			Classes []string      `json:"classes"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			var mberr *http.MaxBytesError
			if errors.As(err, &mberr) {
				writeErr(w, http.StatusRequestEntityTooLarge, "حجم فایل ورود گروهی نباید بیشتر از ۵۱۲ کیلوبایت باشد.")
				return
			}
			writeErr(w, http.StatusBadRequest, "قالب درخواست نامعتبر است.")
			return
		}
		var (
			res BulkImportResult
			err error
		)
		if len(req.Rows) > 0 {
			res, err = m.BulkImportRows(req.Rows, req.Classes)
		} else {
			res, err = m.BulkImport(req.CSV, req.Classes)
		}
		if err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, res)

	case "attendance":
		switch r.Method {
		case http.MethodGet:
			rows := m.ListAttendance(r.URL.Query().Get("group"), r.URL.Query().Get("q"))
			if paged, page, pageSize := parsePaginationQuery(r); paged {
				writeJSON(w, http.StatusOK, paginateSlice(rows, page, pageSize))
				return
			}
			writeJSON(w, http.StatusOK, rows)
		case http.MethodDelete:
			if err := m.ClearAttendance(r.URL.Query().Get("group")); err != nil {
				writeErr(w, http.StatusInternalServerError, "خطا در پاکسازی گزارش حضور و غیاب.")
				return
			}
			writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
		default:
			writeErr(w, http.StatusMethodNotAllowed, "روش مجاز نیست.")
		}

	case "attendance/summary":
		if r.Method != http.MethodGet {
			writeErr(w, http.StatusMethodNotAllowed, "روش مجاز نیست.")
			return
		}
		lateMins := 10
		if v := r.URL.Query().Get("lateMinutes"); v != "" {
			if n, err := strconv.Atoi(v); err == nil && n >= 0 && n <= 240 {
				lateMins = n
			}
		}
		summary := m.SummarizeAttendance(r.URL.Query().Get("group"), r.URL.Query().Get("q"), lateMins)
		if paged, page, pageSize := parsePaginationQuery(r); paged {
			writeJSON(w, http.StatusOK, paginateSlice(summary, page, pageSize))
			return
		}
		writeJSON(w, http.StatusOK, summary)

	case "attendance/export.xlsx":
		if r.Method != http.MethodGet {
			writeErr(w, http.StatusMethodNotAllowed, "روش مجاز نیست.")
			return
		}
		lateMins := 10
		if v := r.URL.Query().Get("lateMinutes"); v != "" {
			if n, err := strconv.Atoi(v); err == nil && n >= 0 && n <= 240 {
				lateMins = n
			}
		}
		data, err := m.ExportAttendanceXLSX(r.URL.Query().Get("group"), r.URL.Query().Get("q"), lateMins)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "خطا در تولید فایل اکسل.")
			return
		}
		w.Header().Set("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
		w.Header().Set("Content-Disposition", `attachment; filename="attendance.xlsx"`)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(data)

	case "attendance/export.csv":
		if r.Method != http.MethodGet {
			writeErr(w, http.StatusMethodNotAllowed, "روش مجاز نیست.")
			return
		}
		data := m.ExportAttendanceCSV(r.URL.Query().Get("group"), r.URL.Query().Get("q"))
		w.Header().Set("Content-Type", "text/csv; charset=utf-8")
		w.Header().Set("Content-Disposition", `attachment; filename="attendance.csv"`)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(data)

	case "recordings":
		if r.Method != http.MethodGet {
			writeErr(w, http.StatusMethodNotAllowed, "روش مجاز نیست.")
			return
		}
		sum, err := m.ListRecordings(r.URL.Query().Get("group"))
		if err != nil {
			writeDomainErr(w, err)
			return
		}
		writeJSON(w, http.StatusOK, sum)

	case "invites":
		switch r.Method {
		case http.MethodGet:
			list, err := m.ListInvites(r.URL.Query().Get("group"), r)
			if err != nil {
				writeDomainErr(w, err)
				return
			}
			writeJSON(w, http.StatusOK, list)
		case http.MethodPost:
			var req inviteCreateReq
			if !decodeJSON(w, r, &req) {
				return
			}
			dto, err := m.CreateInvite(req, r)
			if err != nil {
				writeDomainErr(w, err)
				return
			}
			writeJSON(w, http.StatusCreated, dto)
		default:
			writeErr(w, http.StatusMethodNotAllowed, "روش مجاز نیست.")
		}

	default:
		if strings.HasPrefix(path, "classes/") {
			m.handleClassItem(w, r, strings.TrimPrefix(path, "classes/"))
			return
		}
		if strings.HasPrefix(path, "users/") {
			m.handleUserItem(w, r, strings.TrimPrefix(path, "users/"))
			return
		}
		if strings.HasPrefix(path, "recordings/") {
			m.handleRecordingItem(w, r, strings.TrimPrefix(path, "recordings/"))
			return
		}
		if strings.HasPrefix(path, "invites/") {
			if r.Method != http.MethodDelete {
				writeErr(w, http.StatusMethodNotAllowed, "روش مجاز نیست.")
				return
			}
			if err := m.DeleteInvite(strings.TrimPrefix(path, "invites/")); err != nil {
				writeDomainErr(w, err)
				return
			}
			writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
			return
		}
		writeErr(w, http.StatusNotFound, "مسیر API یافت نشد.")
	}
}

func (m *Manager) handleRecordingItem(w http.ResponseWriter, r *http.Request, rest string) {
	parts := strings.Split(rest, "/")
	if len(parts) == 2 && parts[1] == "merge-mp4" {
		if r.Method != http.MethodPost {
			writeErr(w, http.StatusMethodNotAllowed, "روش مجاز نیست.")
			return
		}
		var req struct {
			Files []string `json:"files"`
		}
		if !decodeJSON(w, r, &req) {
			return
		}
		outName, err := m.EnqueueManualMerge(parts[0], req.Files)
		if err != nil {
			writeDomainErr(w, err)
			return
		}
		writeJSON(w, http.StatusAccepted, map[string]any{
			"ok":             true,
			"status":         "queued",
			"outputFilename": outName,
		})
		return
	}
	if len(parts) == 3 && parts[2] == "convert-mp4" {
		if r.Method != http.MethodPost {
			writeErr(w, http.StatusMethodNotAllowed, "روش مجاز نیست.")
			return
		}
		delSrc := m.Settings().DeleteSourceAfterMP4
		mp4Name, err := m.EnqueueMP4Conversion(parts[0], parts[1], delSrc)
		if err != nil {
			writeDomainErr(w, err)
			return
		}
		writeJSON(w, http.StatusAccepted, map[string]any{
			"ok":          true,
			"status":      "queued",
			"mp4Filename": mp4Name,
		})
		return
	}
	if len(parts) == 3 && parts[2] == "offload" {
		if r.Method != http.MethodPost {
			writeErr(w, http.StatusMethodNotAllowed, "روش مجاز نیست.")
			return
		}
		remoteURL, err := m.OffloadRecordingToS3(parts[0], parts[1])
		if err != nil {
			writeDomainErr(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]string{"url": remoteURL})
		return
	}
	if len(parts) != 2 {
		writeErr(w, http.StatusBadRequest, "مسیر فایل ضبط نامعتبر است.")
		return
	}
	slug, filename := parts[0], parts[1]
	switch r.Method {
	case http.MethodGet:
		target, err := m.SafeRecordingPath(slug, filename)
		if err != nil {
			writeDomainErr(w, err)
			return
		}
		fi, err := os.Stat(target)
		if err != nil || fi.IsDir() {
			writeErr(w, http.StatusNotFound, ErrNotFound.Error())
			return
		}
		cd := mime.FormatMediaType("attachment", map[string]string{"filename": filename})
		if cd == "" {
			cd = `attachment; filename="recording"`
		}
		w.Header().Set("Content-Disposition", cd)
		http.ServeFile(w, r, target)
	case http.MethodDelete:
		if err := m.DeleteRecording(slug, filename); err != nil {
			writeDomainErr(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	default:
		writeErr(w, http.StatusMethodNotAllowed, "روش مجاز نیست.")
	}
}

type pagedResponse[T any] struct {
	Items      []T `json:"items"`
	Total      int `json:"total"`
	Page       int `json:"page"`
	PageSize   int `json:"pageSize"`
	TotalPages int `json:"totalPages"`
}

func parsePaginationQuery(r *http.Request) (paged bool, page, pageSize int) {
	q := r.URL.Query()
	if q.Get("paged") != "1" && q.Get("page") == "" && q.Get("pageSize") == "" {
		return false, 1, 25
	}
	page = 1
	pageSize = 25
	if v := q.Get("page"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			page = n
		}
	}
	if v := q.Get("pageSize"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n >= 1 && n <= 200 {
			pageSize = n
		}
	}
	return true, page, pageSize
}

func paginateSlice[T any](all []T, page, pageSize int) pagedResponse[T] {
	if pageSize < 1 {
		pageSize = 25
	}
	total := len(all)
	totalPages := (total + pageSize - 1) / pageSize
	if totalPages < 1 {
		totalPages = 1
	}
	if page < 1 {
		page = 1
	} else if page > totalPages {
		page = totalPages
	}
	start := (page - 1) * pageSize
	end := start + pageSize
	if start > total {
		start = total
	}
	if end > total {
		end = total
	}
	items := make([]T, end-start)
	copy(items, all[start:end])
	return pagedResponse[T]{
		Items:      items,
		Total:      total,
		Page:       page,
		PageSize:   pageSize,
		TotalPages: totalPages,
	}
}

func (m *Manager) handleDashboard(w http.ResponseWriter, r *http.Request) {
	payload, _, err := m.dashboardSnapshot(r)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "خطا در خواندن وضعیت کلاس‌ها.")
		return
	}
	writeJSON(w, http.StatusOK, payload)
}

func (m *Manager) handleSettings(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, m.Settings())
	case http.MethodPut:
		var req Settings
		if !decodeJSON(w, r, &req) {
			return
		}
		if req.GlobalMaxClients < 0 || req.GlobalMaxClients > 10000 {
			writeErr(w, http.StatusBadRequest, "سقف کل کاربران باید بین ۰ (نامحدود) تا ۱۰۰۰۰ باشد.")
			return
		}
		if req.SafePublisherLimit <= 0 {
			req.SafePublisherLimit = defaultSafePublisherLimit()
		}
		if req.MaxConnsPerIP < 0 || req.MaxConnsPerIP > 1000 {
			writeErr(w, http.StatusBadRequest, "سقف اتصال هم‌زمان برای هر IP باید بین ۰ (نامحدود) تا ۱۰۰۰ باشد.")
			return
		}
		if req.AutoDownshiftThreshold < 0 || req.AutoDownshiftThreshold > 5000 {
			writeErr(w, http.StatusBadRequest, "آستانه کاهش خودکار کیفیت باید بین ۰ (غیرفعال) تا ۵۰۰۰ باشد.")
			return
		}
		baseURL, err := ValidatePublicBaseURL(req.PublicBaseURL)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		req.PublicBaseURL = baseURL

		defBrand := defaultBranding()
		req.Branding.BrandName = strings.TrimSpace(req.Branding.BrandName)
		req.Branding.HomeTitle = strings.TrimSpace(req.Branding.HomeTitle)
		req.Branding.WelcomeText = strings.TrimSpace(req.Branding.WelcomeText)
		req.Branding.PrimaryColor = strings.TrimSpace(req.Branding.PrimaryColor)
		if req.Branding.BrandName == "" {
			req.Branding.BrandName = defBrand.BrandName
		}
		if req.Branding.HomeTitle == "" {
			req.Branding.HomeTitle = req.Branding.BrandName
		}
		if req.Branding.WelcomeText == "" {
			req.Branding.WelcomeText = defBrand.WelcomeText
		}
		if req.Branding.PrimaryColor == "" {
			req.Branding.PrimaryColor = defBrand.PrimaryColor
		} else if !ValidateHexColor(req.Branding.PrimaryColor) {
			writeErr(w, http.StatusBadRequest, "رنگ اصلی برند باید با فرمت هگز ۶ رقمی مثل #0d9488 باشد.")
			return
		}

		m.mu.Lock()
		prev := m.settings
		m.settings = req
		err = m.saveSettingsLocked()
		if err != nil {
			m.settings = prev
			m.mu.Unlock()
			writeErr(w, http.StatusInternalServerError, "خطا در ذخیره تنظیمات.")
			return
		}
		m.mu.Unlock()
		group.SetGlobalMaxClients(req.GlobalMaxClients)
		group.SetMaxConnsPerIP(req.MaxConnsPerIP)
		writeJSON(w, http.StatusOK, req)
	default:
		writeErr(w, http.StatusMethodNotAllowed, "روش مجاز نیست.")
	}
}

func (m *Manager) handleClassesCollection(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		list, err := m.ListClasses(r)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "خطا در دریافت فهرست کلاس‌ها.")
			return
		}
		writeJSON(w, http.StatusOK, list)
	case http.MethodPost:
		var req classWriteReq
		if !decodeJSON(w, r, &req) {
			return
		}
		slug := strings.TrimSpace(req.Slug)
		dto, err := m.SaveClass(slug, req, true, r)
		if err != nil {
			writeDomainErr(w, err)
			return
		}
		writeJSON(w, http.StatusCreated, dto)
	default:
		writeErr(w, http.StatusMethodNotAllowed, "روش مجاز نیست.")
	}
}

func (m *Manager) handleClassItem(w http.ResponseWriter, r *http.Request, rest string) {
	parts := strings.Split(rest, "/")
	slug := parts[0]
	if err := ValidateSlug(slug); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}

	if len(parts) == 2 {
		switch parts[1] {
		case "lock":
			if r.Method != http.MethodPost {
				writeErr(w, http.StatusMethodNotAllowed, "روش مجاز نیست.")
				return
			}
			var req struct {
				Locked  bool   `json:"locked"`
				Message string `json:"message"`
			}
			if !decodeJSON(w, r, &req) {
				return
			}
			if err := m.SetClassLock(slug, req.Locked, req.Message); err != nil {
				writeDomainErr(w, err)
				return
			}
			writeJSON(w, http.StatusOK, map[string]bool{"locked": req.Locked})
			return

		case "stop-recording":
			if r.Method != http.MethodPost {
				writeErr(w, http.StatusMethodNotAllowed, "روش مجاز نیست.")
				return
			}
			if err := m.StopClassRecording(slug); err != nil {
				writeDomainErr(w, err)
				return
			}
			writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
			return

		case "close":
			if r.Method != http.MethodPost {
				writeErr(w, http.StatusMethodNotAllowed, "روش مجاز نیست.")
				return
			}
			var req struct {
				IncludeOps bool   `json:"includeOps"`
				Message    string `json:"message"`
			}
			if r.Body != nil && r.ContentLength != 0 {
				if !decodeJSON(w, r, &req) {
					return
				}
			}
			if err := m.CloseClass(slug, req.IncludeOps, req.Message); err != nil {
				writeDomainErr(w, err)
				return
			}
			writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
			return

		case "duplicate":
			if r.Method != http.MethodPost {
				writeErr(w, http.StatusMethodNotAllowed, "روش مجاز نیست.")
				return
			}
			var req struct {
				Slug           string `json:"slug"`
				IncludeMembers bool   `json:"includeMembers"`
			}
			if !decodeJSON(w, r, &req) {
				return
			}
			dto, err := m.DuplicateClass(slug, strings.TrimSpace(req.Slug), req.IncludeMembers, r)
			if err != nil {
				writeDomainErr(w, err)
				return
			}
			writeJSON(w, http.StatusCreated, dto)
			return
		}
		writeErr(w, http.StatusNotFound, "عملیات کلاس یافت نشد.")
		return
	}

	if len(parts) != 1 {
		writeErr(w, http.StatusNotFound, "مسیر نامعتبر است.")
		return
	}

	switch r.Method {
	case http.MethodPut:
		var req classWriteReq
		if !decodeJSON(w, r, &req) {
			return
		}
		dto, err := m.SaveClass(slug, req, false, r)
		if err != nil {
			writeDomainErr(w, err)
			return
		}
		writeJSON(w, http.StatusOK, dto)
	case http.MethodDelete:
		force := r.URL.Query().Get("force") == "true"
		if err := m.DeleteClass(slug, force); err != nil {
			if strings.Contains(err.Error(), "حضور دارند") {
				writeErr(w, http.StatusConflict, err.Error())
				return
			}
			writeDomainErr(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	default:
		writeErr(w, http.StatusMethodNotAllowed, "روش مجاز نیست.")
	}
}

func (m *Manager) handleUsersCollection(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		q := r.URL.Query().Get("q")
		role := r.URL.Query().Get("role")
		classSlug := r.URL.Query().Get("class")
		writeJSON(w, http.StatusOK, m.ListUsers(q, role, classSlug))
	case http.MethodPost:
		var req userWriteReq
		if !decodeJSON(w, r, &req) {
			return
		}
		dto, err := m.CreateUser(req)
		if err != nil {
			writeDomainErr(w, err)
			return
		}
		writeJSON(w, http.StatusCreated, dto)
	default:
		writeErr(w, http.StatusMethodNotAllowed, "روش مجاز نیست.")
	}
}

func (m *Manager) handleUserItem(w http.ResponseWriter, r *http.Request, username string) {
	if strings.ContainsRune(username, '/') {
		writeErr(w, http.StatusBadRequest, ErrInvalidUsername.Error())
		return
	}
	switch r.Method {
	case http.MethodPut:
		var req userWriteReq
		if !decodeJSON(w, r, &req) {
			return
		}
		dto, err := m.UpdateUser(username, req)
		if err != nil {
			writeDomainErr(w, err)
			return
		}
		writeJSON(w, http.StatusOK, dto)
	case http.MethodDelete:
		if err := m.DeleteUser(username); err != nil {
			writeDomainErr(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	default:
		writeErr(w, http.StatusMethodNotAllowed, "روش مجاز نیست.")
	}
}

func writeDomainErr(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, ErrMP4Unavailable):
		writeErr(w, http.StatusServiceUnavailable, err.Error())
	case errors.Is(err, ErrNotFound):
		writeErr(w, http.StatusNotFound, err.Error())
	case errors.Is(err, ErrConflict):
		writeErr(w, http.StatusConflict, err.Error())
	default:
		writeErr(w, http.StatusBadRequest, err.Error())
	}
}
