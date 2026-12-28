package admin

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/bcrypt"

	"github.com/jech/galene/group"
)

const (
	bcryptCostAdmin = 12
	bcryptCostUser  = 8

	defaultGlobalMaxClients   = 200
	defaultSafePublisherLimit = 4
)

var (
	slugRegexp = regexp.MustCompile(`^[a-zA-Z0-9_-]{2,48}$`)

	reservedSlugs = map[string]bool{
		"admin":         true,
		"api":           true,
		"ws":            true,
		"group":         true,
		"groups":        true,
		"recordings":    true,
		"static":        true,
		"galene-api":    true,
		"public-groups": true,
		"fonts":         true,
		"third-party":   true,
	}

	ErrInvalidSlug     = errors.New("شناسه کلاس باید ۲ تا ۴۸ کاراکتر انگلیسی، عدد، خط تیره یا زیرخط باشد")
	ErrInvalidUsername = errors.New("نام کاربری نامعتبر است (۲ تا ۶۴ کاراکتر، بدون / یا \\ یا نقطه در ابتدا)")
	ErrNotFound        = errors.New("مورد درخواستی یافت نشد")
	ErrConflict        = errors.New("این مورد قبلاً ثبت شده است")
)

// AdminRecord is stored in data/admin.json.
type AdminRecord struct {
	Username  string         `json:"username"`
	Password  group.Password `json:"password"`
	CreatedAt time.Time      `json:"createdAt"`
	UpdatedAt time.Time      `json:"updatedAt"`
}

// Settings is stored in data/settings.json.
type Settings struct {
	GlobalMaxClients   int    `json:"globalMaxClients"`
	SafePublisherLimit int    `json:"safePublisherLimit"`
	PublicBaseURL      string `json:"publicBaseURL,omitempty"`
}

// UserRecord is stored in data/users.json.
type UserRecord struct {
	Username    string            `json:"username"`
	DisplayName string            `json:"displayName"`
	Password    group.Password    `json:"password"`
	DefaultRole string            `json:"defaultRole"`
	Classes     map[string]string `json:"classes,omitempty"`
	CreatedAt   time.Time         `json:"createdAt"`
	UpdatedAt   time.Time         `json:"updatedAt"`
}

type usersFile struct {
	Users []UserRecord `json:"users"`
}

// Manager coordinates atomic file persistence, authentication, and live room control.
type Manager struct {
	dataDir   string
	groupsDir string
	staticDir string
	startedAt time.Time

	mu       sync.RWMutex
	admin    *AdminRecord
	settings Settings
	users    map[string]UserRecord

	authMu   sync.Mutex
	sessions map[string]*session
	attempts map[string]*attemptWindow

	cpuMu     sync.Mutex
	lastTotal uint64
	lastIdle  uint64
	hasCPU    bool
}

// New initializes the Admin Manager, loading data/*.json and optionally
// bootstrapping the super-admin account if adminUser/adminPass are provided
// and data/admin.json does not yet exist.
func New(dataDir, groupsDir, staticDir, adminUser, adminPass string) (*Manager, error) {
	if err := os.MkdirAll(dataDir, 0700); err != nil {
		return nil, fmt.Errorf("admin mkdir dataDir: %w", err)
	}
	if err := os.MkdirAll(groupsDir, 0755); err != nil {
		return nil, fmt.Errorf("admin mkdir groupsDir: %w", err)
	}

	m := &Manager{
		dataDir:   filepath.Clean(dataDir),
		groupsDir: filepath.Clean(groupsDir),
		staticDir: filepath.Clean(staticDir),
		startedAt: time.Now(),
		settings: Settings{
			GlobalMaxClients:   defaultGlobalMaxClients,
			SafePublisherLimit: defaultSafePublisherLimit,
		},
		users:    make(map[string]UserRecord),
		sessions: make(map[string]*session),
		attempts: make(map[string]*attemptWindow),
	}

	if err := m.loadAdmin(); err != nil {
		return nil, err
	}
	if err := m.loadSettings(); err != nil {
		return nil, err
	}
	if err := m.loadUsers(); err != nil {
		return nil, err
	}

	if m.admin == nil && strings.TrimSpace(adminUser) != "" && adminPass != "" {
		if err := m.createInitialAdmin(strings.TrimSpace(adminUser), adminPass); err != nil {
			return nil, err
		}
	}

	group.SetGlobalMaxClients(m.settings.GlobalMaxClients)
	return m, nil
}

// Settings returns a copy of current global settings.
func (m *Manager) Settings() Settings {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.settings
}

func (m *Manager) adminPath() string    { return filepath.Join(m.dataDir, "admin.json") }
func (m *Manager) settingsPath() string { return filepath.Join(m.dataDir, "settings.json") }
func (m *Manager) usersPath() string    { return filepath.Join(m.dataDir, "users.json") }

// ValidateSlug prevents path traversal and enforces clean URL room identifiers.
func ValidateSlug(slug string) error {
	if !slugRegexp.MatchString(slug) {
		return ErrInvalidSlug
	}
	if reservedSlugs[strings.ToLower(slug)] {
		return errors.New("این شناسه رزرو شده است")
	}
	return nil
}

// ValidateUsername checks Galène username constraints (no path separators or leading dot).
func ValidateUsername(u string) error {
	if len(u) < 2 || len(u) > 64 {
		return ErrInvalidUsername
	}
	if strings.HasPrefix(u, ".") || strings.ContainsAny(u, "/\\\r\n\t\x00") {
		return ErrInvalidUsername
	}
	if strings.TrimSpace(u) != u {
		return ErrInvalidUsername
	}
	return nil
}

func validRole(role string) bool {
	switch role {
	case "op", "present", "message", "observe":
		return true
	default:
		return false
	}
}

func (m *Manager) safeGroupPath(slug string) (string, error) {
	if err := ValidateSlug(slug); err != nil {
		return "", err
	}
	p := filepath.Join(m.groupsDir, slug+".json")
	if filepath.Dir(filepath.Clean(p)) != m.groupsDir {
		return "", ErrInvalidSlug
	}
	return p, nil
}

func hashPassword(plain string, cost int) (group.Password, error) {
	h, err := bcrypt.GenerateFromPassword([]byte(plain), cost)
	if err != nil {
		return group.Password{}, err
	}
	key := string(h)
	return group.Password{
		Type: "bcrypt",
		Key:  &key,
	}, nil
}

func atomicWriteJSON(target string, val any, perm os.FileMode) error {
	dir := filepath.Dir(target)
	if err := os.MkdirAll(dir, 0755); err != nil {
		return err
	}
	tmpFile, err := os.CreateTemp(dir, ".admin-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmpFile.Name()

	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	enc := json.NewEncoder(tmpFile)
	enc.SetIndent("", "  ")
	if err := enc.Encode(val); err != nil {
		_ = tmpFile.Close()
		return err
	}
	if err := tmpFile.Sync(); err != nil {
		_ = tmpFile.Close()
		return err
	}
	if err := tmpFile.Close(); err != nil {
		return err
	}
	_ = os.Chmod(tmpPath, perm)
	if err := os.Rename(tmpPath, target); err != nil {
		return err
	}
	cleanup = false
	return nil
}

func (m *Manager) loadAdmin() error {
	b, err := os.ReadFile(m.adminPath())
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var rec AdminRecord
	if err := json.Unmarshal(b, &rec); err != nil {
		return fmt.Errorf("invalid admin.json: %w", err)
	}
	m.admin = &rec
	return nil
}

func (m *Manager) loadSettings() error {
	b, err := os.ReadFile(m.settingsPath())
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var s Settings
	if err := json.Unmarshal(b, &s); err != nil {
		return fmt.Errorf("invalid settings.json: %w", err)
	}
	if s.GlobalMaxClients <= 0 {
		s.GlobalMaxClients = defaultGlobalMaxClients
	}
	if s.SafePublisherLimit <= 0 {
		s.SafePublisherLimit = defaultSafePublisherLimit
	}
	m.settings = s
	return nil
}

func (m *Manager) loadUsers() error {
	b, err := os.ReadFile(m.usersPath())
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var uf usersFile
	if err := json.Unmarshal(b, &uf); err != nil {
		return fmt.Errorf("invalid users.json: %w", err)
	}
	for _, u := range uf.Users {
		if u.Classes == nil {
			u.Classes = make(map[string]string)
		}
		m.users[u.Username] = u
	}
	return nil
}

func (m *Manager) saveUsersLocked() error {
	list := make([]UserRecord, 0, len(m.users))
	for _, u := range m.users {
		list = append(list, u)
	}
	return atomicWriteJSON(m.usersPath(), usersFile{Users: list}, 0600)
}

func (m *Manager) saveSettingsLocked() error {
	return atomicWriteJSON(m.settingsPath(), m.settings, 0600)
}

func (m *Manager) createInitialAdmin(username, plainPass string) error {
	if err := ValidateUsername(username); err != nil {
		return err
	}
	if len(plainPass) < 8 {
		return errors.New("رمز عبور ادمین باید حداقل ۸ کاراکتر باشد")
	}
	pw, err := hashPassword(plainPass, bcryptCostAdmin)
	if err != nil {
		return err
	}
	now := time.Now().UTC()
	rec := &AdminRecord{
		Username:  username,
		Password:  pw,
		CreatedAt: now,
		UpdatedAt: now,
	}
	if err := atomicWriteJSON(m.adminPath(), rec, 0600); err != nil {
		return err
	}
	m.admin = rec
	return nil
}
