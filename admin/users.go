package admin

import (
	"encoding/csv"
	"errors"
	"io"
	"log"
	"os"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/jech/galene/group"
)

// UserDTO omits Password hash completely from API responses.
type UserDTO struct {
	Username    string            `json:"username"`
	DisplayName string            `json:"displayName"`
	HasPassword bool              `json:"hasPassword"`
	DefaultRole string            `json:"defaultRole"`
	Classes     map[string]string `json:"classes"`
	CreatedAt   time.Time         `json:"createdAt"`
	UpdatedAt   time.Time         `json:"updatedAt"`
}

type userWriteReq struct {
	Username    string            `json:"username"`
	DisplayName string            `json:"displayName"`
	Password    string            `json:"password"`
	DefaultRole string            `json:"defaultRole"`
	Classes     map[string]string `json:"classes"`
}

type BulkRowPreview struct {
	Line        int    `json:"line"`
	Username    string `json:"username"`
	DisplayName string `json:"displayName"`
	Role        string `json:"role"`
	Valid       bool   `json:"valid"`
	Error       string `json:"error,omitempty"`
	plainPass   string
}

type BulkPreviewResult struct {
	Rows         []BulkRowPreview `json:"rows"`
	ValidCount   int              `json:"validCount"`
	InvalidCount int              `json:"invalidCount"`
	Truncated    bool             `json:"truncated,omitempty"`
}

func toUserDTO(u UserRecord) UserDTO {
	cls := make(map[string]string, len(u.Classes))
	for k, v := range u.Classes {
		cls[k] = v
	}
	return UserDTO{
		Username:    u.Username,
		DisplayName: u.DisplayName,
		HasPassword: u.Password.Type != "" && u.Password.Key != nil,
		DefaultRole: u.DefaultRole,
		Classes:     cls,
		CreatedAt:   u.CreatedAt,
		UpdatedAt:   u.UpdatedAt,
	}
}

func (m *Manager) ListUsers(query, roleFilter, classFilter string) []UserDTO {
	q := strings.ToLower(strings.TrimSpace(query))
	rf := strings.TrimSpace(roleFilter)
	cf := strings.TrimSpace(classFilter)

	m.mu.RLock()
	out := make([]UserDTO, 0, len(m.users))
	for _, u := range m.users {
		if cf != "" {
			classRole, ok := u.Classes[cf]
			if !ok {
				continue
			}
			if rf != "" && classRole != rf {
				continue
			}
		} else if rf != "" && u.DefaultRole != rf {
			continue
		}
		if q != "" {
			if !strings.Contains(strings.ToLower(u.Username), q) &&
				!strings.Contains(strings.ToLower(u.DisplayName), q) {
				continue
			}
		}
		out = append(out, toUserDTO(u))
	}
	m.mu.RUnlock()

	sort.Slice(out, func(i, j int) bool {
		return out[i].Username < out[j].Username
	})
	return out
}

func (m *Manager) syncGroupSlugsLocked(slugs map[string]bool) error {
	snapshots := make(map[string][]byte, len(slugs))
	existed := make(map[string]bool, len(slugs))
	rollback := func() {
		for slug, had := range existed {
			p, err := m.safeGroupPath(slug)
			if err != nil {
				continue
			}
			if had {
				_ = os.WriteFile(p, snapshots[slug], 0644)
			} else {
				_ = os.Remove(p)
			}
		}
	}

	for slug := range slugs {
		p, err := m.safeGroupPath(slug)
		if err != nil {
			rollback()
			return err
		}
		prevBytes, statErr := os.ReadFile(p)
		if errors.Is(statErr, os.ErrNotExist) {
			continue
		}
		if statErr != nil {
			rollback()
			return statErr
		}
		raw, err := m.readRawGroupLocked(slug)
		if err != nil {
			rollback()
			return err
		}
		usersObj := rawUsersMap(raw)
		for uname, u := range m.users {
			if role, assigned := u.Classes[slug]; assigned {
				usersObj[uname] = group.UserDescription{
					Password:    u.Password,
					Permissions: mustPermissions(role),
				}
			}
		}
		raw["users"] = usersObj
		if err := m.writeRawGroupLocked(slug, raw); err != nil {
			rollback()
			return err
		}
		existed[slug] = true
		snapshots[slug] = prevBytes
	}
	return nil
}

func (m *Manager) removeUserFromSlugsLocked(username string, slugs map[string]bool) error {
	snapshots := make(map[string][]byte, len(slugs))
	existed := make(map[string]bool, len(slugs))
	rollback := func() {
		for slug, had := range existed {
			p, err := m.safeGroupPath(slug)
			if err != nil {
				continue
			}
			if had {
				_ = os.WriteFile(p, snapshots[slug], 0644)
			}
		}
	}
	for slug := range slugs {
		p, err := m.safeGroupPath(slug)
		if err != nil {
			rollback()
			return err
		}
		prevBytes, readErr := os.ReadFile(p)
		if errors.Is(readErr, os.ErrNotExist) {
			continue
		}
		if readErr != nil {
			rollback()
			return readErr
		}
		raw, err := m.readRawGroupLocked(slug)
		if err != nil {
			rollback()
			return err
		}
		usersObj := rawUsersMap(raw)
		if _, exists := usersObj[username]; exists {
			delete(usersObj, username)
			raw["users"] = usersObj
			if err := m.writeRawGroupLocked(slug, raw); err != nil {
				rollback()
				return err
			}
			existed[slug] = true
			snapshots[slug] = prevBytes
		}
	}
	return nil
}

func reloadGroups(slugs map[string]bool) {
	for slug := range slugs {
		_, _ = group.Add(slug, nil)
	}
}

func (m *Manager) CreateUser(req userWriteReq) (UserDTO, error) {
	username := strings.TrimSpace(req.Username)
	if err := ValidateUsername(username); err != nil {
		return UserDTO{}, err
	}
	if err := ValidatePassword(req.Password, 4); err != nil {
		return UserDTO{}, err
	}
	role := req.DefaultRole
	if role == "" {
		role = "message"
	}
	if !validRole(role) {
		return UserDTO{}, errors.New("نقش انتخاب‌شده نامعتبر است")
	}
	pw, err := hashPassword(req.Password, bcryptCostUser)
	if err != nil {
		return UserDTO{}, err
	}
	classes := make(map[string]string)
	for slug, r := range req.Classes {
		if err := ValidateSlug(slug); err != nil {
			return UserDTO{}, err
		}
		if !validRole(r) {
			r = role
		}
		classes[slug] = r
	}
	now := time.Now().UTC()
	rec := UserRecord{
		Username:    username,
		DisplayName: strings.TrimSpace(req.DisplayName),
		Password:    pw,
		DefaultRole: role,
		Classes:     classes,
		CreatedAt:   now,
		UpdatedAt:   now,
	}
	if rec.DisplayName == "" {
		rec.DisplayName = username
	}

	touched := make(map[string]bool, len(classes))
	m.mu.Lock()
	if _, exists := m.users[username]; exists {
		m.mu.Unlock()
		return UserDTO{}, ErrConflict
	}
	m.users[username] = rec
	if err := m.saveUsersLocked(); err != nil {
		delete(m.users, username)
		m.mu.Unlock()
		return UserDTO{}, err
	}
	for slug := range classes {
		touched[slug] = true
	}
	syncErr := m.syncGroupSlugsLocked(touched)
	if syncErr != nil {
		delete(m.users, username)
		_ = m.saveUsersLocked()
		m.mu.Unlock()
		return UserDTO{}, syncErr
	}
	m.mu.Unlock()

	reloadGroups(touched)
	return toUserDTO(rec), nil
}

func (m *Manager) UpdateUser(username string, req userWriteReq) (UserDTO, error) {
	if err := ValidateUsername(username); err != nil {
		return UserDTO{}, err
	}
	var newPW *group.Password
	if req.Password != "" {
		if err := ValidatePassword(req.Password, 4); err != nil {
			return UserDTO{}, err
		}
		hashed, err := hashPassword(req.Password, bcryptCostUser)
		if err != nil {
			return UserDTO{}, err
		}
		newPW = &hashed
	}

	touchedAdd := make(map[string]bool)
	touchedRemove := make(map[string]bool)
	allTouched := make(map[string]bool)

	m.mu.Lock()
	old, exists := m.users[username]
	if !exists {
		m.mu.Unlock()
		return UserDTO{}, ErrNotFound
	}
	updated := old
	if d := strings.TrimSpace(req.DisplayName); d != "" {
		updated.DisplayName = d
	}
	if newPW != nil {
		updated.Password = *newPW
	}
	if req.DefaultRole != "" {
		if !validRole(req.DefaultRole) {
			m.mu.Unlock()
			return UserDTO{}, errors.New("نقش انتخاب‌شده نامعتبر است")
		}
		updated.DefaultRole = req.DefaultRole
	}
	if req.Classes != nil {
		nextClasses := make(map[string]string, len(req.Classes))
		for slug, r := range req.Classes {
			if err := ValidateSlug(slug); err != nil {
				m.mu.Unlock()
				return UserDTO{}, err
			}
			if !validRole(r) {
				r = updated.DefaultRole
			}
			nextClasses[slug] = r
			touchedAdd[slug] = true
			allTouched[slug] = true
		}
		for prevSlug := range old.Classes {
			if _, keep := nextClasses[prevSlug]; !keep {
				touchedRemove[prevSlug] = true
				allTouched[prevSlug] = true
			}
		}
		updated.Classes = nextClasses
	} else {
		for slug := range old.Classes {
			touchedAdd[slug] = true
			allTouched[slug] = true
		}
	}
	updated.UpdatedAt = time.Now().UTC()
	m.users[username] = updated

	if err := m.saveUsersLocked(); err != nil {
		m.users[username] = old
		m.mu.Unlock()
		return UserDTO{}, err
	}
	// Snapshot touchedAdd files before mutating so a removeUserFromSlugsLocked failure rolls back cleanly
	addSnapshots := make(map[string][]byte, len(touchedAdd))
	addExisted := make(map[string]bool, len(touchedAdd))
	for slug := range touchedAdd {
		if p, perr := m.safeGroupPath(slug); perr == nil {
			if prev, rerr := os.ReadFile(p); rerr == nil {
				addExisted[slug] = true
				addSnapshots[slug] = prev
			}
		}
	}
	if err := m.syncGroupSlugsLocked(touchedAdd); err != nil {
		m.users[username] = old
		_ = m.saveUsersLocked()
		m.mu.Unlock()
		return UserDTO{}, err
	}
	if err := m.removeUserFromSlugsLocked(username, touchedRemove); err != nil {
		for slug, had := range addExisted {
			if had {
				if p, perr := m.safeGroupPath(slug); perr == nil {
					_ = os.WriteFile(p, addSnapshots[slug], 0644)
				}
			}
		}
		m.users[username] = old
		_ = m.saveUsersLocked()
		m.mu.Unlock()
		return UserDTO{}, err
	}
	m.mu.Unlock()

	reloadGroups(allTouched)
	return toUserDTO(updated), nil
}

func (m *Manager) DeleteUser(username string) error {
	if err := ValidateUsername(username); err != nil {
		return err
	}
	touched := make(map[string]bool)
	m.mu.Lock()
	old, exists := m.users[username]
	if !exists {
		m.mu.Unlock()
		return ErrNotFound
	}
	for slug := range old.Classes {
		touched[slug] = true
	}
	delete(m.users, username)
	if err := m.saveUsersLocked(); err != nil {
		m.users[username] = old
		m.mu.Unlock()
		return err
	}
	err := m.removeUserFromSlugsLocked(username, touched)
	if err != nil {
		m.users[username] = old
		_ = m.saveUsersLocked()
		m.mu.Unlock()
		return err
	}
	m.mu.Unlock()

	reloadGroups(touched)
	return nil
}

// ParseBulkCSV parses Excel-friendly CSV (with optional UTF-8 BOM and header row).
// Format: username,password,display_name,role
func (m *Manager) ParseBulkCSV(rawCSV string) BulkPreviewResult {
	cleaned := strings.TrimPrefix(rawCSV, "\uFEFF")
	r := csv.NewReader(strings.NewReader(cleaned))
	r.FieldsPerRecord = -1
	r.TrimLeadingSpace = true

	m.mu.RLock()
	existing := make(map[string]bool, len(m.users))
	for k := range m.users {
		existing[k] = true
	}
	m.mu.RUnlock()

	seen := make(map[string]bool)
	res := BulkPreviewResult{Rows: make([]BulkRowPreview, 0)}
	lineNo := 0
	dataRows := 0
	seenFirstDataRow := false

	for {
		rec, err := r.Read()
		if err == io.EOF {
			break
		}
		lineNo++
		if err != nil {
			res.Rows = append(res.Rows, BulkRowPreview{
				Line: lineNo, Valid: false, Error: "قالب ردیف CSV نامعتبر است",
			})
			res.InvalidCount++
			continue
		}
		if len(rec) == 0 || (len(rec) == 1 && strings.TrimSpace(rec[0]) == "") {
			continue
		}
		uname := strings.TrimSpace(rec[0])
		if !seenFirstDataRow {
			seenFirstDataRow = true
			if strings.EqualFold(uname, "username") {
				continue
			}
		}
		dataRows++
		if dataRows > 500 {
			res.Truncated = true
			res.Rows = append(res.Rows, BulkRowPreview{
				Line: lineNo, Valid: false, Error: "تعداد ردیف‌ها از سقف مجاز (۵۰۰ کاربر) بیشتر است",
			})
			res.InvalidCount++
			break
		}
		pass := ""
		if len(rec) >= 2 {
			pass = strings.TrimSpace(rec[1])
		}
		dname := uname
		if len(rec) >= 3 && strings.TrimSpace(rec[2]) != "" {
			dname = strings.TrimSpace(rec[2])
		}
		role := "message"
		if len(rec) >= 4 && strings.TrimSpace(rec[3]) != "" {
			role = strings.ToLower(strings.TrimSpace(rec[3]))
		}

		row := BulkRowPreview{
			Line:        lineNo,
			Username:    uname,
			DisplayName: dname,
			Role:        role,
			plainPass:   pass,
		}
		switch {
		case ValidateUsername(uname) != nil:
			row.Error = ErrInvalidUsername.Error()
		case existing[uname] || seen[uname]:
			row.Error = "نام کاربری تکراری است"
		case ValidatePassword(pass, 4) != nil:
			row.Error = ValidatePassword(pass, 4).Error()
		case !validRole(role):
			row.Error = "نقش نامعتبر (op / present / message / observe)"
		default:
			row.Valid = true
			seen[uname] = true
		}

		if row.Valid {
			res.ValidCount++
		} else {
			res.InvalidCount++
		}
		res.Rows = append(res.Rows, row)
	}
	return res
}

type BulkImportResult struct {
	Imported     int              `json:"imported"`
	Skipped      int              `json:"skipped"`
	InvalidCount int              `json:"invalidCount"`
	Rows         []BulkRowPreview `json:"rows"`
}

// BulkJSONRow represents a single client-parsed user row submitted as JSON.
type BulkJSONRow struct {
	Username    string `json:"username"`
	Password    string `json:"password"`
	DisplayName string `json:"displayName"`
	Role        string `json:"role"`
}

// BulkImportRows validates client-parsed JSON rows and commits them atomically.
func (m *Manager) BulkImportRows(rows []BulkJSONRow, targetClasses []string) (BulkImportResult, error) {
	// Safety cap to prevent DoS via excessive bcrypt hashing in a single request.
	const maxBulkImportRows = 500
	if len(rows) > maxBulkImportRows {
		return BulkImportResult{}, errors.New("حداکثر ۵۰۰ کاربر در هر بار ورود گروهی مجاز است.")
	}
	touched := make(map[string]bool, len(targetClasses))
	for _, slug := range targetClasses {
		if err := ValidateSlug(slug); err != nil {
			return BulkImportResult{}, err
		}
		touched[slug] = true
	}

	m.mu.RLock()
	existing := make(map[string]bool, len(m.users))
	for k := range m.users {
		existing[k] = true
	}
	m.mu.RUnlock()

	seen := make(map[string]bool, len(rows))
	preview := BulkPreviewResult{Rows: make([]BulkRowPreview, 0, len(rows))}
	for i, r := range rows {
		uname := strings.TrimSpace(r.Username)
		pass := strings.TrimSpace(r.Password)
		dname := strings.TrimSpace(r.DisplayName)
		if dname == "" {
			dname = uname
		}
		role := strings.ToLower(strings.TrimSpace(r.Role))
		if role == "" {
			role = "message"
		}
		row := BulkRowPreview{
			Line:        i + 1,
			Username:    uname,
			DisplayName: dname,
			Role:        role,
			plainPass:   pass,
		}
		switch {
		case ValidateUsername(uname) != nil:
			row.Error = ErrInvalidUsername.Error()
		case existing[uname] || seen[uname]:
			row.Error = "نام کاربری تکراری است"
		case ValidatePassword(pass, 4) != nil:
			row.Error = ValidatePassword(pass, 4).Error()
		case !validRole(role):
			row.Error = "نقش نامعتبر (op / present / message / observe)"
		default:
			row.Valid = true
			seen[uname] = true
		}
		if row.Valid {
			preview.ValidCount++
		} else {
			preview.InvalidCount++
		}
		preview.Rows = append(preview.Rows, row)
	}
	return m.bulkImportFromPreview(preview, touched)
}

// BulkImport hashes valid rows with bounded concurrency (= GOMAXPROCS) and
// writes data/users.json + all target groups/*.json in one atomic sync pass.
func (m *Manager) BulkImport(rawCSV string, targetClasses []string) (BulkImportResult, error) {
	touched := make(map[string]bool, len(targetClasses))
	for _, slug := range targetClasses {
		if err := ValidateSlug(slug); err != nil {
			return BulkImportResult{}, err
		}
		touched[slug] = true
	}

	preview := m.ParseBulkCSV(rawCSV)
	if preview.Truncated || len(preview.Rows) > 500 {
		return BulkImportResult{}, errors.New("حداکثر ۵۰۰ کاربر در هر بار ورود گروهی مجاز است.")
	}
	return m.bulkImportFromPreview(preview, touched)
}

func (m *Manager) bulkImportFromPreview(preview BulkPreviewResult, touched map[string]bool) (BulkImportResult, error) {
	validRows := make([]BulkRowPreview, 0, preview.ValidCount)
	for _, row := range preview.Rows {
		if row.Valid {
			validRows = append(validRows, row)
		}
	}
	if len(validRows) == 0 {
		return BulkImportResult{
			Imported:     0,
			Skipped:      preview.InvalidCount,
			InvalidCount: preview.InvalidCount,
			Rows:         preview.Rows,
		}, nil
	}

	// Bounded bcrypt hashing to protect 2 vCPU / 2 GB RAM
	workers := runtime.GOMAXPROCS(-1)
	if workers < 1 {
		workers = 1
	}
	if workers > len(validRows) {
		workers = len(validRows)
	}
	hashed := make([]group.Password, len(validRows))
	errs := make([]error, len(validRows))
	jobs := make(chan int, len(validRows))
	for i := range validRows {
		jobs <- i
	}
	close(jobs)

	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for idx := range jobs {
				hashed[idx], errs[idx] = hashPassword(validRows[idx].plainPass, bcryptCostUser)
			}
		}()
	}
	wg.Wait()

	now := time.Now().UTC()
	imported := 0
	added := make([]string, 0, len(validRows))
	m.mu.Lock()
	for i, row := range validRows {
		if errs[i] != nil {
			for j := range preview.Rows {
				if preview.Rows[j].Line == row.Line {
					preview.Rows[j].Valid = false
					preview.Rows[j].Error = "خطا در رمزنگاری گذرواژه"
					preview.InvalidCount++
					break
				}
			}
			continue
		}
		if _, exists := m.users[row.Username]; exists {
			continue
		}
		clsMap := make(map[string]string, len(touched))
		for slug := range touched {
			clsMap[slug] = row.Role
		}
		m.users[row.Username] = UserRecord{
			Username:    row.Username,
			DisplayName: row.DisplayName,
			Password:    hashed[i],
			DefaultRole: row.Role,
			Classes:     clsMap,
			CreatedAt:   now,
			UpdatedAt:   now,
		}
		added = append(added, row.Username)
		imported++
	}
	if err := m.saveUsersLocked(); err != nil {
		for _, uname := range added {
			delete(m.users, uname)
		}
		m.mu.Unlock()
		return BulkImportResult{}, err
	}
	if err := m.syncGroupSlugsLocked(touched); err != nil {
		for _, uname := range added {
			delete(m.users, uname)
		}
		_ = m.saveUsersLocked()
		m.mu.Unlock()
		return BulkImportResult{}, err
	}
	m.mu.Unlock()

	reloadGroups(touched)
	return BulkImportResult{
		Imported:     imported,
		Skipped:      len(preview.Rows) - imported,
		InvalidCount: preview.InvalidCount,
		Rows:         preview.Rows,
	}, nil
}

// SyncUserPassword propagates password changes made through /change-password.html
// back into data/users.json and every other class assigned to the managed user.
func (m *Manager) SyncUserPassword(groupName, username string, pw group.Password) {
	if username == "" {
		return
	}
	otherSlugs := make(map[string]bool)
	m.mu.Lock()
	u, exists := m.users[username]
	if !exists {
		m.mu.Unlock()
		return
	}
	// Only sync if the changed group actually belongs to this managed user
	if _, assigned := u.Classes[groupName]; !assigned {
		m.mu.Unlock()
		return
	}
	old := cloneUserRecord(u)
	u.Password = pw
	u.UpdatedAt = time.Now().UTC()
	m.users[username] = u
	if err := m.saveUsersLocked(); err != nil {
		m.users[username] = old
		m.mu.Unlock()
		return
	}
	for slug := range u.Classes {
		if slug != groupName {
			otherSlugs[slug] = true
		}
	}
	if err := m.syncGroupSlugsLocked(otherSlugs); err != nil {
		m.users[username] = old
		_ = m.saveUsersLocked()
		m.mu.Unlock()
		log.Printf("SyncUserPassword failed for %s: %v", username, err)
		return
	}
	m.mu.Unlock()
	reloadGroups(otherSlugs)
}
