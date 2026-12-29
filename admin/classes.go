package admin

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/jech/galene/group"
)

// ClassDTO is returned to the Admin Panel UI (never exposes password hashes).
type ClassDTO struct {
	Slug             string            `json:"slug"`
	DisplayName      string            `json:"displayName"`
	Description      string            `json:"description"`
	Public           bool              `json:"public"`
	MaxClients       int               `json:"maxClients"`
	AllowRecording   bool              `json:"allowRecording"`
	AccessMode        string            `json:"accessMode"` // "open" | "password" | "private"
	GuestChat         bool              `json:"guestChat"`
	ChatMode          string            `json:"chatMode"` // "public" | "mods-only" | "both" | "closed"
	AllowPrivateToOps bool              `json:"allowPrivateToOps"`
	HasGuestPassword  bool              `json:"hasGuestPassword"`
	Members          map[string]string `json:"members"`
	Online           int               `json:"online"`
	Publishers       int               `json:"publishers"`
	UpStreams        int               `json:"upStreams"`
	Recording        bool              `json:"recording"`
	Locked           bool              `json:"locked"`
	JoinURL          string            `json:"joinUrl"`
	CreatedAt        time.Time         `json:"createdAt"`
}

type classWriteReq struct {
	Slug           string            `json:"slug"`
	DisplayName    string            `json:"displayName"`
	Description    string            `json:"description"`
	Public         bool              `json:"public"`
	MaxClients     int               `json:"maxClients"`
	AllowRecording bool              `json:"allowRecording"`
	AccessMode     string            `json:"accessMode"`
	GuestPassword     string            `json:"guestPassword"`
	GuestChat         bool              `json:"guestChat"`
	ChatMode          string            `json:"chatMode"`
	AllowPrivateToOps *bool             `json:"allowPrivateToOps,omitempty"`
	Members           map[string]string `json:"members"`
}

type upCounter interface {
	UpStreamCount() int
}

func roomLiveStats(slug string) (online, publishers, upStreams int, recording, locked bool) {
	g := group.Get(slug)
	if g == nil {
		return 0, 0, 0, false, false
	}
	locked, _ = g.Locked()
	g.Range(func(c group.Client) bool {
		perms := c.Permissions()
		if slices.Contains(perms, "system") {
			if c.Username() == "RECORDING" {
				recording = true
			}
			return true
		}
		online++
		if uc, ok := c.(upCounter); ok {
			cnt := uc.UpStreamCount()
			if cnt > 0 {
				publishers++
				upStreams += cnt
			}
		}
		return true
	})
	return online, publishers, upStreams, recording, locked
}

func (m *Manager) baseURLLocked(r *http.Request) string {
	configured := strings.TrimRight(m.settings.PublicBaseURL, "/")
	if configured != "" {
		return configured
	}
	scheme := "http"
	if isHTTPS(r) {
		scheme = "https"
	}
	return fmt.Sprintf("%s://%s", scheme, r.Host)
}

func (m *Manager) baseURL(r *http.Request) string {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.baseURLLocked(r)
}

func (m *Manager) readRawGroupLocked(slug string) (map[string]any, error) {
	p, err := m.safeGroupPath(slug)
	if err != nil {
		return nil, err
	}
	b, err := os.ReadFile(p)
	if err != nil {
		return nil, err
	}
	var raw map[string]any
	if err := json.Unmarshal(b, &raw); err != nil {
		return nil, err
	}
	if raw == nil {
		raw = make(map[string]any)
	}
	return raw, nil
}

func (m *Manager) writeRawGroupLocked(slug string, raw map[string]any) error {
	p, err := m.safeGroupPath(slug)
	if err != nil {
		return err
	}
	return atomicWriteJSON(p, raw, 0644)
}

func rawUsersMap(raw map[string]any) map[string]any {
	if existing, ok := raw["users"].(map[string]any); ok {
		return existing
	}
	return make(map[string]any)
}

func buildClassDTO(slug string, raw map[string]any, managedUsers map[string]UserRecord, base string) ClassDTO {
	dto := ClassDTO{
		Slug:              slug,
		AccessMode:        "private",
		GuestChat:         true,
		ChatMode:          "public",
		AllowPrivateToOps: true,
		Members:           make(map[string]string),
		JoinURL:           fmt.Sprintf("%s/group/%s/", base, slug),
	}
	if cm, ok := raw["chatMode"].(string); ok {
		if valid, ok2 := group.ValidChatMode(cm); ok2 {
			dto.ChatMode = valid
		}
	}
	if ap, ok := raw["allowPrivateToOps"].(bool); ok {
		dto.AllowPrivateToOps = ap
	}
	if v, ok := raw["displayName"].(string); ok {
		dto.DisplayName = v
	}
	if dto.DisplayName == "" {
		dto.DisplayName = slug
	}
	if v, ok := raw["description"].(string); ok {
		dto.Description = v
	}
	if v, ok := raw["public"].(bool); ok {
		dto.Public = v
	}
	if v, ok := raw["max-clients"].(float64); ok {
		dto.MaxClients = int(v)
	}
	if v, ok := raw["allow-recording"].(bool); ok {
		dto.AllowRecording = v
	}
	if wu, ok := raw["wildcard-user"].(map[string]any); ok && wu != nil {
		switch perms := wu["permissions"].(type) {
		case string:
			dto.GuestChat = perms != "observe"
		case []any:
			hasMsg := false
			for _, item := range perms {
				if s, ok := item.(string); ok && s == "message" {
					hasMsg = true
					break
				}
			}
			dto.GuestChat = hasMsg
		}
		if pw, ok := wu["password"].(map[string]any); ok {
			t, _ := pw["type"].(string)
			if t == "wildcard" {
				dto.AccessMode = "open"
			} else {
				dto.AccessMode = "password"
				dto.HasGuestPassword = true
			}
		} else {
			dto.AccessMode = "open"
		}
	}
	// Expose managed members assigned to this class
	for uname, u := range managedUsers {
		if role, ok := u.Classes[slug]; ok {
			dto.Members[uname] = role
		}
	}
	// Include live metrics from memory
	dto.Online, dto.Publishers, dto.UpStreams, dto.Recording, dto.Locked = roomLiveStats(slug)
	return dto
}

func (m *Manager) listGroupSlugsLocked() ([]string, error) {
	entries, err := os.ReadDir(m.groupsDir)
	if err != nil {
		return nil, err
	}
	var slugs []string
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		name := e.Name()
		if strings.HasPrefix(name, ".") || !strings.HasSuffix(name, ".json") {
			continue
		}
		slug := strings.TrimSuffix(name, ".json")
		if ValidateSlug(slug) == nil {
			slugs = append(slugs, slug)
		}
	}
	sort.Strings(slugs)
	return slugs, nil
}

func (m *Manager) ListClasses(r *http.Request) ([]ClassDTO, error) {
	base := m.baseURL(r)
	m.mu.RLock()
	defer m.mu.RUnlock()

	slugs, err := m.listGroupSlugsLocked()
	if err != nil {
		return nil, err
	}
	out := make([]ClassDTO, 0, len(slugs))
	for _, slug := range slugs {
		raw, err := m.readRawGroupLocked(slug)
		if err != nil {
			continue
		}
		dto := buildClassDTO(slug, raw, m.users, base)
		dto.CreatedAt = m.classCreatedAtLocked(slug)
		out = append(out, dto)
	}
	return out, nil
}

func (m *Manager) upsertClassLocked(slug string, req classWriteReq, createOnly bool) error {
	p, err := m.safeGroupPath(slug)
	if err != nil {
		return err
	}

	raw := make(map[string]any)
	exists := false
	if _, statErr := os.Stat(p); statErr == nil {
		exists = true
		if createOnly {
			return ErrConflict
		}
		loaded, err := m.readRawGroupLocked(slug)
		if err != nil {
			return err
		}
		raw = loaded
	}

	if req.MaxClients < 0 || req.MaxClients > 10000 {
		return errors.New("سقف ظرفیت کلاس نامعتبر است")
	}
	if req.AccessMode == "" {
		req.AccessMode = "open"
	}
	if req.AccessMode != "open" && req.AccessMode != "password" && req.AccessMode != "private" {
		return errors.New("حالت ورود کلاس نامعتبر است")
	}

	raw["displayName"] = strings.TrimSpace(req.DisplayName)
	raw["description"] = strings.TrimSpace(req.Description)
	raw["public"] = req.Public
	if req.MaxClients > 0 {
		raw["max-clients"] = req.MaxClients
	} else {
		delete(raw, "max-clients")
	}
	raw["allow-recording"] = req.AllowRecording
	if req.ChatMode != "" {
		validMode, ok := group.ValidChatMode(req.ChatMode)
		if !ok {
			return errors.New("حالت گفت‌وگوی کلاس نامعتبر است")
		}
		raw["chatMode"] = validMode
	} else if !exists {
		raw["chatMode"] = "mods-only"
	}
	if req.AllowPrivateToOps != nil {
		raw["allowPrivateToOps"] = *req.AllowPrivateToOps
	} else if !exists {
		raw["allowPrivateToOps"] = true
	}
	if !exists {
		raw["autolock"] = false
		raw["autokick"] = false
		raw["codecs"] = []string{"vp8", "opus"}
	}

	// Wildcard guest access mapping
	guestPerm := "observe"
	if req.GuestChat {
		guestPerm = "message"
	}
	switch req.AccessMode {
	case "open":
		raw["wildcard-user"] = map[string]any{
			"password":    map[string]any{"type": "wildcard"},
			"permissions": guestPerm,
		}
	case "password":
		var pwObj any
		if req.GuestPassword != "" {
			hashed, err := hashPassword(req.GuestPassword, bcryptCostUser)
			if err != nil {
				return err
			}
			pwObj = hashed
		} else if wu, ok := raw["wildcard-user"].(map[string]any); ok && wu != nil {
			switch prevPW := wu["password"].(type) {
			case map[string]any:
				if prevPW["type"] != "wildcard" {
					pwObj = prevPW
				}
			case string:
				if prevPW != "" {
					pwObj = prevPW
				}
			}
		}
		if pwObj == nil {
			return errors.New("برای حالت رمز عمومی کلاس، وارد کردن رمز عبور الزامی است")
		}
		raw["wildcard-user"] = map[string]any{
			"password":    pwObj,
			"permissions": guestPerm,
		}
	case "private":
		delete(raw, "wildcard-user")
	}

	// Sync managed users while preserving unmanaged legacy entries in groups/<slug>.json
	var prevUsers map[string]UserRecord
	usersChanged := false
	if req.Members != nil {
		prevUsers = make(map[string]UserRecord, len(m.users))
		for uname, u := range m.users {
			prevUsers[uname] = cloneUserRecord(u)
		}
		usersObj := rawUsersMap(raw)
		for uname, u := range m.users {
			if desiredRole, assign := req.Members[uname]; assign {
				if !validRole(desiredRole) {
					m.users = prevUsers
					return errors.New("نقش انتخاب‌شده برای کاربر نامعتبر است")
				}
				u.Classes[slug] = desiredRole
				m.users[uname] = u
				usersObj[uname] = group.UserDescription{
					Password:    u.Password,
					Permissions: mustPermissions(desiredRole),
				}
				usersChanged = true
			} else {
				if _, wasAssigned := u.Classes[slug]; wasAssigned {
					delete(u.Classes, slug)
					m.users[uname] = u
					delete(usersObj, uname)
					usersChanged = true
				}
			}
		}
		raw["users"] = usersObj
	}

	prevGroupBytes, readPrevErr := os.ReadFile(p)
	hadGroupFile := readPrevErr == nil
	if err := m.writeRawGroupLocked(slug, raw); err != nil {
		if prevUsers != nil {
			m.users = prevUsers
		}
		return err
	}
	if usersChanged {
		if err := m.saveUsersLocked(); err != nil {
			m.users = prevUsers
			// Roll back group file to match prior disk state
			if hadGroupFile {
				_ = os.WriteFile(p, prevGroupBytes, 0644)
			} else {
				_ = os.Remove(p)
			}
			return err
		}
	}
	return nil
}

func mustPermissions(name string) group.Permissions {
	p, err := group.NewPermissions(name)
	if err != nil {
		p, _ = group.NewPermissions("message")
	}
	return p
}

func (m *Manager) SaveClass(slug string, req classWriteReq, createOnly bool, r *http.Request) (ClassDTO, error) {
	m.mu.Lock()
	err := m.upsertClassLocked(slug, req, createOnly)
	var dto ClassDTO
	if err == nil {
		if createOnly {
			m.recordClassCreatedLocked(slug, time.Now())
		}
		raw, rErr := m.readRawGroupLocked(slug)
		if rErr == nil {
			dto = buildClassDTO(slug, raw, m.users, m.baseURLLocked(r))
			dto.CreatedAt = m.classCreatedAtLocked(slug)
		}
	}
	m.mu.Unlock()
	if err != nil {
		return ClassDTO{}, err
	}
	// Hot-reload outside admin mutex
	_, _ = group.Add(slug, nil)
	dto.Online, dto.Publishers, dto.UpStreams, dto.Recording, dto.Locked = roomLiveStats(slug)
	return dto, nil
}

func (m *Manager) DuplicateClass(srcSlug, dstSlug string, includeMembers bool, r *http.Request) (ClassDTO, error) {
	if err := ValidateSlug(srcSlug); err != nil {
		return ClassDTO{}, err
	}
	if err := ValidateSlug(dstSlug); err != nil {
		return ClassDTO{}, err
	}
	m.mu.Lock()
	srcRaw, err := m.readRawGroupLocked(srcSlug)
	if err != nil {
		m.mu.Unlock()
		if errors.Is(err, os.ErrNotExist) {
			return ClassDTO{}, ErrNotFound
		}
		return ClassDTO{}, err
	}
	dstPath, _ := m.safeGroupPath(dstSlug)
	if _, err := os.Stat(dstPath); err == nil {
		m.mu.Unlock()
		return ClassDTO{}, ErrConflict
	}

	clone := make(map[string]any, len(srcRaw))
	for k, v := range srcRaw {
		if k == "users" && !includeMembers {
			continue
		}
		clone[k] = v
	}
	if name, ok := clone["displayName"].(string); ok && name != "" {
		clone["displayName"] = name + " (کپی)"
	}
	var prevUsers map[string]UserRecord
	if includeMembers {
		prevUsers = make(map[string]UserRecord, len(m.users))
		for uname, u := range m.users {
			prevUsers[uname] = cloneUserRecord(u)
		}
		for uname, u := range m.users {
			if role, ok := u.Classes[srcSlug]; ok {
				u.Classes[dstSlug] = role
				m.users[uname] = u
			}
		}
	}
	if err := m.writeRawGroupLocked(dstSlug, clone); err != nil {
		if prevUsers != nil {
			m.users = prevUsers
		}
		m.mu.Unlock()
		return ClassDTO{}, err
	}
	if includeMembers {
		if err := m.saveUsersLocked(); err != nil {
			m.users = prevUsers
			_ = os.Remove(dstPath)
			m.mu.Unlock()
			return ClassDTO{}, err
		}
	}
	m.recordClassCreatedLocked(dstSlug, time.Now())
	dto := buildClassDTO(dstSlug, clone, m.users, m.baseURLLocked(r))
	dto.CreatedAt = m.classCreatedAtLocked(dstSlug)
	m.mu.Unlock()

	_, _ = group.Add(dstSlug, nil)
	return dto, nil
}

func (m *Manager) DeleteClass(slug string, force bool) error {
	p, err := m.safeGroupPath(slug)
	if err != nil {
		return err
	}
	if g := group.Get(slug); g != nil {
		humans := g.HumanClientCount()
		if humans > 0 && !force {
			return errors.New("در حال حاضر کاربرانی داخل این کلاس حضور دارند")
		}
		if g.ClientCount() > 0 {
			g.SetLocked(true, "این کلاس توسط مدیر حذف شد")
			// Snapshot clients outside g.mu to avoid deadlocking with diskwriter.Client.Kick.
			// Stop human clients first, then RECORDING so WebM headers/trailers finalize cleanly.
			var sysClients []group.Client
			for _, c := range g.GetClients(nil) {
				if slices.Contains(c.Permissions(), "system") {
					sysClients = append(sysClients, c)
					continue
				}
				_ = c.Kick("", nil, "این کلاس توسط مدیر حذف شد")
			}
			for _, sc := range sysClients {
				_ = sc.Kick("", nil, "توقف ضبط برای حذف کلاس")
			}
			deadline := time.Now().Add(3 * time.Second)
			for g.ClientCount() > 0 && time.Now().Before(deadline) {
				time.Sleep(15 * time.Millisecond)
			}
		}
	}

	m.mu.Lock()
	if _, err := os.Stat(p); err != nil {
		m.mu.Unlock()
		if errors.Is(err, os.ErrNotExist) {
			return ErrNotFound
		}
		return err
	}
	prevUsers := make(map[string]UserRecord, len(m.users))
	changed := false
	for uname, u := range m.users {
		prevUsers[uname] = cloneUserRecord(u)
		if _, ok := u.Classes[slug]; ok {
			delete(u.Classes, slug)
			m.users[uname] = u
			changed = true
		}
	}
	if changed {
		if err := m.saveUsersLocked(); err != nil {
			m.users = prevUsers
			m.mu.Unlock()
			return err
		}
	}
	if err := os.Remove(p); err != nil {
		if changed {
			m.users = prevUsers
			_ = m.saveUsersLocked()
		}
		m.mu.Unlock()
		if errors.Is(err, os.ErrNotExist) {
			return ErrNotFound
		}
		return err
	}
	m.deleteClassMetaLocked(slug)
	group.Delete(slug)
	m.mu.Unlock()
	return nil
}

// StopClassRecording explicitly stops the server-side RECORDING client and waits
// briefly for the WebM writer to flush cleanly to disk.
func (m *Manager) StopClassRecording(slug string) error {
	if err := ValidateSlug(slug); err != nil {
		return err
	}
	g := group.Get(slug)
	if g == nil {
		return nil
	}
	var stopped bool
	for _, c := range g.GetClients(nil) {
		if slices.Contains(c.Permissions(), "system") && c.Username() == "RECORDING" {
			_ = c.Kick("", nil, "توقف ضبط توسط مدیر")
			stopped = true
		}
	}
	if stopped {
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			still := false
			for _, c := range g.GetClients(nil) {
				if slices.Contains(c.Permissions(), "system") && c.Username() == "RECORDING" {
					still = true
					break
				}
			}
			if !still {
				break
			}
			time.Sleep(15 * time.Millisecond)
		}
	}
	return nil
}

func (m *Manager) SetClassLock(slug string, locked bool, message string) error {
	if err := ValidateSlug(slug); err != nil {
		return err
	}
	g, err := group.Add(slug, nil)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return ErrNotFound
		}
		return err
	}
	g.SetLocked(locked, message)
	return nil
}

func (m *Manager) CloseClass(slug string, includeOps bool, message string) error {
	if err := ValidateSlug(slug); err != nil {
		return err
	}
	g := group.Get(slug)
	if g == nil {
		var err error
		g, err = group.Add(slug, nil)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return ErrNotFound
			}
			return err
		}
	}
	if strings.TrimSpace(message) == "" {
		message = "جلسه توسط مدیر به پایان رسید"
	}
	g.SetLocked(true, message)
	// Snapshot clients outside g.mu to avoid deadlocking with diskwriter.Client.Kick
	var sysClients []group.Client
	for _, c := range g.GetClients(nil) {
		perms := c.Permissions()
		if slices.Contains(perms, "system") {
			if c.Username() == "RECORDING" {
				sysClients = append(sysClients, c)
			}
			continue
		}
		if !includeOps && slices.Contains(perms, "op") {
			continue
		}
		_ = c.Kick("", nil, message)
	}
	// Stop active recording when ending the session so files finalize and do not keep recording an empty room.
	if includeOps || g.HumanClientCount() == 0 {
		for _, sc := range sysClients {
			_ = sc.Kick("", nil, "توقف ضبط با اتمام جلسه")
		}
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			still := false
			for _, c := range g.GetClients(nil) {
				if slices.Contains(c.Permissions(), "system") && c.Username() == "RECORDING" {
					still = true
					break
				}
			}
			if !still {
				break
			}
			time.Sleep(15 * time.Millisecond)
		}
	}
	return nil
}

// Unused helper guard if filepath package stays used cleanly.
var _ = filepath.Join
