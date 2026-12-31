package admin

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"golang.org/x/crypto/bcrypt"

	"github.com/jech/galene/group"
)

const (
	bcryptCostAdmin = 12
	bcryptCostUser  = 8

	defaultGlobalMaxClients = 0 // 0 = unlimited
)

var hexColorRegexp = regexp.MustCompile(`^#[0-9a-fA-F]{6}$`)

func defaultSafePublisherLimit() int {
	n := runtime.NumCPU() * 2
	if n < 2 {
		return 2
	}
	if n > 64 {
		return 64
	}
	return n
}

// Branding configures White-Label appearance exposed via GET /branding.json.
type Branding struct {
	BrandName    string `json:"brandName"`
	HomeTitle    string `json:"homeTitle"`
	WelcomeText  string `json:"welcomeText"`
	PrimaryColor string `json:"primaryColor"`
}

func defaultBranding() Branding {
	return Branding{
		BrandName:    "فَست‌روم",
		HomeTitle:    "فَست‌روم",
		WelcomeText:  "نام اتاق مورد نظر را وارد کنید یا از فهرست اتاق‌های عمومی وارد شوید.",
		PrimaryColor: "#0d9488",
	}
}

func ValidateHexColor(hex string) bool {
	return hexColorRegexp.MatchString(strings.TrimSpace(hex))
}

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
	GlobalMaxClients       int      `json:"globalMaxClients"`
	SafePublisherLimit     int      `json:"safePublisherLimit"`
	PublicBaseURL          string   `json:"publicBaseURL,omitempty"`
	ShowPublicRooms        bool     `json:"showPublicRooms"`
	MaxConnsPerIP          int      `json:"maxConnsPerIP"`
	AutoDownshiftThreshold int      `json:"autoDownshiftThreshold"`
	AutoConvertMP4         bool     `json:"autoConvertMP4"`
	DeleteSourceAfterMP4   bool     `json:"deleteSourceAfterMP4"`
	AutoMergeSessionMP4    bool     `json:"autoMergeSessionMP4"`
	DeleteRawAfterMerge    bool     `json:"deleteRawAfterMerge"`
	Branding               Branding `json:"branding"`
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
	dataDir       string
	groupsDir     string
	staticDir     string
	recordingsDir string
	startedAt     time.Time

	mu        sync.RWMutex
	admin     *AdminRecord
	settings  Settings
	users     map[string]UserRecord
	classMeta map[string]time.Time

	attFlushMu       sync.Mutex
	attMu            sync.Mutex
	attendance       []AttendanceRecord
	attendanceActive map[string]AttendanceRecord
	attPendingWAL    []AttendanceRecord
	attWALCount      int
	attDirty         bool
	attStop          chan struct{}
	attDone          chan struct{}
	attCloseOnce     sync.Once

	authMu   sync.Mutex
	sessions map[string]*session
	attempts map[string]*attemptWindow

	cpuMu     sync.Mutex
	lastTotal uint64
	lastIdle  uint64
	hasCPU    bool

	mp4Mu        sync.Mutex
	mp4States    map[string]mp4JobState
	mergeStates  map[string]mergeJobState
	mp4Queue     chan mp4Job
	mp4Ctx       context.Context
	mp4Cancel    context.CancelFunc
	mp4Done      chan struct{}
	mp4CloseOnce sync.Once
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
		dataDir:       filepath.Clean(dataDir),
		groupsDir:     filepath.Clean(groupsDir),
		staticDir:     filepath.Clean(staticDir),
		recordingsDir: filepath.Clean(filepath.Join(filepath.Dir(filepath.Clean(dataDir)), "recordings")),
		startedAt:     time.Now(),
		settings: Settings{
			GlobalMaxClients:       defaultGlobalMaxClients,
			SafePublisherLimit:     defaultSafePublisherLimit(),
			ShowPublicRooms:        false,
			MaxConnsPerIP:          4,
			AutoDownshiftThreshold: 50,
			AutoMergeSessionMP4:    true,
			Branding:               defaultBranding(),
		},
		users:            make(map[string]UserRecord),
		classMeta:        make(map[string]time.Time),
		attendanceActive: make(map[string]AttendanceRecord),
		attStop:          make(chan struct{}),
		attDone:          make(chan struct{}),
		sessions:         make(map[string]*session),
		attempts:         make(map[string]*attemptWindow),
		mp4States:        make(map[string]mp4JobState),
		mergeStates:      make(map[string]mergeJobState),
		mp4Queue:         make(chan mp4Job, mp4QueueSize),
		mp4Done:          make(chan struct{}),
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
	if err := m.loadClassMeta(); err != nil {
		return nil, err
	}
	if err := m.loadAttendance(); err != nil {
		return nil, err
	}

	if m.admin == nil && strings.TrimSpace(adminUser) != "" && adminPass != "" {
		if err := m.createInitialAdmin(strings.TrimSpace(adminUser), adminPass); err != nil {
			return nil, err
		}
	}

	group.SetGlobalMaxClients(m.settings.GlobalMaxClients)
	group.SetMaxConnsPerIP(m.settings.MaxConnsPerIP)
	m.startAttendanceFlusher()
	m.startMP4Worker()
	return m, nil
}

// Close stops background workers and flushes pending attendance records to disk.
func (m *Manager) Close() {
	m.mp4CloseOnce.Do(func() {
		if m.mp4Cancel != nil {
			m.mp4Cancel()
			<-m.mp4Done
		}
	})
	m.attCloseOnce.Do(func() {
		close(m.attStop)
		<-m.attDone
	})
}

// Settings returns a copy of current global settings.
func (m *Manager) Settings() Settings {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.settings
}

// ShowPublicRooms returns whether public rooms should be listed on the landing page.
func (m *Manager) ShowPublicRooms() bool {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.settings.ShowPublicRooms
}

func (m *Manager) adminPath() string     { return filepath.Join(m.dataDir, "admin.json") }
func (m *Manager) settingsPath() string  { return filepath.Join(m.dataDir, "settings.json") }
func (m *Manager) usersPath() string     { return filepath.Join(m.dataDir, "users.json") }
func (m *Manager) classMetaPath() string { return filepath.Join(m.dataDir, "class_meta.json") }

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

// ValidateUsername checks Galène username constraints using UTF-8 rune count.
func ValidateUsername(u string) error {
	n := utf8.RuneCountInString(u)
	if n < 2 || n > 64 {
		return ErrInvalidUsername
	}
	if strings.HasPrefix(u, ".") || strings.ContainsAny(u, "/\\:\r\n\t\x00") {
		return ErrInvalidUsername
	}
	if strings.TrimSpace(u) != u {
		return ErrInvalidUsername
	}
	return nil
}

// ValidatePublicBaseURL restricts configured public base URLs to http/https origins.
func ValidatePublicBaseURL(raw string) (string, error) {
	trimmed := strings.TrimRight(strings.TrimSpace(raw), "/")
	if trimmed == "" {
		return "", nil
	}
	if strings.ContainsAny(trimmed, "\r\n\t\x00 ") {
		return "", errors.New("آدرس عمومی سرور نامعتبر است")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Host == "" || parsed.User != nil {
		return "", errors.New("آدرس عمومی سرور باید با http:// یا https:// شروع شود")
	}
	if parsed.RawQuery != "" || parsed.ForceQuery || parsed.Fragment != "" {
		return "", errors.New("آدرس عمومی سرور نباید شامل query یا fragment باشد")
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", errors.New("فقط پروتکل‌های http:// و https:// برای آدرس عمومی مجاز هستند")
	}
	parsed.Scheme = scheme
	return strings.TrimRight(parsed.String(), "/"), nil
}

func cloneUserRecord(u UserRecord) UserRecord {
	cp := u
	cp.Classes = make(map[string]string, len(u.Classes))
	for k, v := range u.Classes {
		cp.Classes[k] = v
	}
	return cp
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
	s := Settings{AutoMergeSessionMP4: true}
	if err := json.Unmarshal(b, &s); err != nil {
		return fmt.Errorf("invalid settings.json: %w", err)
	}
	if s.GlobalMaxClients < 0 {
		s.GlobalMaxClients = defaultGlobalMaxClients
	}
	if s.SafePublisherLimit <= 0 {
		s.SafePublisherLimit = defaultSafePublisherLimit()
	}
	defBrand := defaultBranding()
	if strings.TrimSpace(s.Branding.BrandName) == "" {
		s.Branding.BrandName = defBrand.BrandName
	}
	if strings.TrimSpace(s.Branding.HomeTitle) == "" {
		s.Branding.HomeTitle = defBrand.HomeTitle
	}
	if strings.TrimSpace(s.Branding.WelcomeText) == "" {
		s.Branding.WelcomeText = defBrand.WelcomeText
	}
	if !ValidateHexColor(s.Branding.PrimaryColor) {
		s.Branding.PrimaryColor = defBrand.PrimaryColor
	}
	if validated, err := ValidatePublicBaseURL(s.PublicBaseURL); err == nil {
		s.PublicBaseURL = validated
	} else {
		s.PublicBaseURL = ""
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

// ValidatePassword enforces minimum UTF-8 rune count and bcrypt's 72-byte limit.
func ValidatePassword(plain string, minRunes int) error {
	if utf8.RuneCountInString(plain) < minRunes {
		return fmt.Errorf("رمز عبور باید حداقل %d کاراکتر باشد", minRunes)
	}
	if len(plain) > 72 {
		return errors.New("رمز عبور نباید بیشتر از ۷۲ بایت باشد")
	}
	return nil
}

func (m *Manager) createInitialAdmin(username, plainPass string) error {
	if err := ValidateUsername(username); err != nil {
		return err
	}
	if err := ValidatePassword(plainPass, 8); err != nil {
		return err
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
