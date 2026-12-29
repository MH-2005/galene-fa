package admin

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/jech/galene/group"
)

const (
	sessionCookieName = "galene_admin_session"
	defaultSessionTTL = 2 * time.Hour
	sessionIdleTTL    = 30 * time.Minute
	maxSessions       = 64

	rateWindow     = 60 * time.Second
	maxFailures    = 5
	maxAttemptKeys = 4096
)

var sessionTTL = resolveSessionTTL()

func resolveSessionTTL() time.Duration {
	if raw := strings.TrimSpace(os.Getenv("GALENE_ADMIN_SESSION_TTL")); raw != "" {
		if d, err := time.ParseDuration(raw); err == nil && d >= 10*time.Minute && d <= 24*time.Hour {
			return d
		}
	}
	return defaultSessionTTL
}

type session struct {
	id         string
	username   string
	csrfToken  string
	expiresAt  time.Time
	lastSeenAt time.Time
}

type attemptWindow struct {
	fails   int
	resetAt time.Time
}

func randomHex(nBytes int) (string, error) {
	b := make([]byte, nBytes)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

var (
	dummyAdminOnce sync.Once
	dummyAdminPW   group.Password
)

func getDummyAdminPassword() group.Password {
	dummyAdminOnce.Do(func() {
		pw, err := hashPassword("timing-equalizer-placeholder-value", bcryptCostAdmin)
		if err == nil {
			dummyAdminPW = pw
		}
	})
	return dummyAdminPW
}

func isLoopbackPeer(r *http.Request) bool {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func isHTTPS(r *http.Request) bool {
	if r.TLS != nil {
		return true
	}
	if isLoopbackPeer(r) {
		return strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https")
	}
	return false
}

func clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	// Trust proxy headers only when peer is loopback (e.g., local reverse proxy)
	if isLoopbackPeer(r) {
		if realIP := strings.TrimSpace(r.Header.Get("X-Real-IP")); realIP != "" {
			if ip := net.ParseIP(realIP); ip != nil {
				return ip.String()
			}
		}
		if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
			first := strings.TrimSpace(strings.Split(xff, ",")[0])
			if ip := net.ParseIP(first); ip != nil {
				return ip.String()
			}
		}
	}
	return host
}

// checkRateLimit atomically reserves one attempt slot so concurrent bursts
// cannot bypass maxFailures while bcrypt runs. Call clearLoginFailures on success.
func (m *Manager) checkRateLimit(ip string) (bool, int) {
	now := time.Now()
	m.authMu.Lock()
	defer m.authMu.Unlock()

	if len(m.attempts) >= maxAttemptKeys {
		for k, v := range m.attempts {
			if now.After(v.resetAt) {
				delete(m.attempts, k)
			}
		}
		if len(m.attempts) >= maxAttemptKeys {
			var oldestKey string
			var oldestReset time.Time
			for k, v := range m.attempts {
				if oldestKey == "" || v.resetAt.Before(oldestReset) {
					oldestKey = k
					oldestReset = v.resetAt
				}
			}
			if oldestKey != "" {
				delete(m.attempts, oldestKey)
			}
		}
	}

	w, ok := m.attempts[ip]
	if !ok || now.After(w.resetAt) {
		m.attempts[ip] = &attemptWindow{fails: 1, resetAt: now.Add(rateWindow)}
		return true, 0
	}
	if w.fails >= maxFailures {
		secs := int(time.Until(w.resetAt).Seconds())
		if secs < 1 {
			secs = 1
		}
		return false, secs
	}
	w.fails++
	return true, 0
}

func (m *Manager) recordLoginFailure(ip string) {
	// Attempt slot is already reserved atomically in checkRateLimit.
	_ = ip
}

func (m *Manager) clearLoginFailures(ip string) {
	m.authMu.Lock()
	defer m.authMu.Unlock()
	delete(m.attempts, ip)
}

func (m *Manager) createSession(username string) (*session, error) {
	id, err := randomHex(32)
	if err != nil {
		return nil, err
	}
	csrf, err := randomHex(24)
	if err != nil {
		return nil, err
	}
	now := time.Now()
	s := &session{
		id:         id,
		username:   username,
		csrfToken:  csrf,
		expiresAt:  now.Add(sessionTTL),
		lastSeenAt: now,
	}

	m.authMu.Lock()
	defer m.authMu.Unlock()

	// Clean expired and idle-expired sessions, then enforce maxSessions cap
	for k, existing := range m.sessions {
		if now.After(existing.expiresAt) || (!existing.lastSeenAt.IsZero() && now.Sub(existing.lastSeenAt) > sessionIdleTTL) {
			delete(m.sessions, k)
		}
	}
	if len(m.sessions) >= maxSessions {
		var oldestKey string
		var oldestTime time.Time
		for k, existing := range m.sessions {
			if oldestKey == "" || existing.expiresAt.Before(oldestTime) {
				oldestKey = k
				oldestTime = existing.expiresAt
			}
		}
		if oldestKey != "" {
			delete(m.sessions, oldestKey)
		}
	}
	m.sessions[id] = s
	return s, nil
}

func (m *Manager) getSession(r *http.Request) *session {
	c, err := r.Cookie(sessionCookieName)
	if err != nil || c.Value == "" {
		return nil
	}
	now := time.Now()
	m.authMu.Lock()
	defer m.authMu.Unlock()
	s, ok := m.sessions[c.Value]
	if !ok {
		return nil
	}
	if now.After(s.expiresAt) || (!s.lastSeenAt.IsZero() && now.Sub(s.lastSeenAt) > sessionIdleTTL) {
		delete(m.sessions, c.Value)
		return nil
	}
	s.lastSeenAt = now
	return s
}

func (m *Manager) deleteSession(id string) {
	m.authMu.Lock()
	defer m.authMu.Unlock()
	delete(m.sessions, id)
}

func (m *Manager) deleteOtherSessions(keepID string) {
	m.authMu.Lock()
	defer m.authMu.Unlock()
	for k := range m.sessions {
		if k != keepID {
			delete(m.sessions, k)
		}
	}
}

func setSessionCookie(w http.ResponseWriter, r *http.Request, id string) {
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookieName,
		Value:    id,
		Path:     "/admin/",
		HttpOnly: true,
		Secure:   isHTTPS(r),
		SameSite: http.SameSiteStrictMode,
		MaxAge:   int(sessionTTL.Seconds()),
	})
}

func clearSessionCookie(w http.ResponseWriter, r *http.Request) {
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookieName,
		Value:    "",
		Path:     "/admin/",
		HttpOnly: true,
		Secure:   isHTTPS(r),
		SameSite: http.SameSiteStrictMode,
		MaxAge:   -1,
	})
}

func checkMutatingHeaders(r *http.Request) bool {
	if r.Header.Get("X-Requested-With") != "FastRoomAdmin" {
		return false
	}
	if origin := r.Header.Get("Origin"); origin != "" {
		// Origin must match host (strip scheme)
		o := strings.TrimPrefix(strings.TrimPrefix(origin, "https://"), "http://")
		if idx := strings.IndexByte(o, '/'); idx >= 0 {
			o = o[:idx]
		}
		if !strings.EqualFold(o, r.Host) {
			return false
		}
	}
	return true
}

func verifyCSRF(s *session, r *http.Request) bool {
	if s == nil {
		return false
	}
	got := r.Header.Get("X-CSRF-Token")
	if len(got) != len(s.csrfToken) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(got), []byte(s.csrfToken)) == 1
}
