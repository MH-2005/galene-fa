package admin

import (
	"bytes"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"slices"
	"sort"
	"strings"
	"time"
)

const (
	maxAttendanceRecords   = 5000
	attendanceFlushSeconds = 12
)

// AttendanceRecord tracks a single participant join/leave interval.
type AttendanceRecord struct {
	ClientID    string     `json:"clientId"`
	Group       string     `json:"group"`
	Username    string     `json:"username"`
	Role        string     `json:"role"`
	JoinedAt    time.Time  `json:"joinedAt"`
	LeftAt      *time.Time `json:"leftAt,omitempty"`
	DurationSec int64      `json:"durationSec"`
	Active      bool       `json:"active"`
}

type attendanceFile struct {
	Records []AttendanceRecord `json:"records"`
}

func (m *Manager) attendancePath() string {
	return m.dataDir + string(os.PathSeparator) + "attendance.json"
}

func (m *Manager) loadAttendance() error {
	b, err := os.ReadFile(m.attendancePath())
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var af attendanceFile
	if err := json.Unmarshal(b, &af); err != nil {
		// Corrupted history file should not prevent server boot
		return nil
	}
	for _, r := range af.Records {
		r.Active = false
		m.attendance = append(m.attendance, r)
	}
	if len(m.attendance) > maxAttendanceRecords {
		m.attendance = m.attendance[len(m.attendance)-maxAttendanceRecords:]
	}
	return nil
}

func (m *Manager) saveAttendanceLocked() error {
	history := make([]AttendanceRecord, 0, len(m.attendance))
	for _, r := range m.attendance {
		if !r.Active {
			history = append(history, r)
		}
	}
	if len(history) > maxAttendanceRecords {
		history = history[len(history)-maxAttendanceRecords:]
	}
	return atomicWriteJSON(m.attendancePath(), attendanceFile{Records: history}, 0600)
}

func roleFromPermissions(perms []string) string {
	if slices.Contains(perms, "admin") {
		return "admin"
	}
	if slices.Contains(perms, "op") {
		return "op"
	}
	if slices.Contains(perms, "present") {
		return "present"
	}
	if slices.Contains(perms, "message") {
		return "message"
	}
	return "observe"
}

func (m *Manager) startAttendanceFlusher() {
	go func() {
		defer close(m.attDone)
		ticker := time.NewTicker(attendanceFlushSeconds * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				_ = m.FlushAttendance()
			case <-m.attStop:
				_ = m.FlushAttendance()
				return
			}
		}
	}()
}

// FlushAttendance persists dirty attendance history outside join/leave hot paths.
func (m *Manager) FlushAttendance() error {
	m.attMu.Lock()
	if !m.attDirty {
		m.attMu.Unlock()
		return nil
	}
	snapshot := make([]AttendanceRecord, 0, len(m.attendance))
	for _, r := range m.attendance {
		if !r.Active {
			snapshot = append(snapshot, r)
		}
	}
	m.attDirty = false
	m.attMu.Unlock()

	if len(snapshot) > maxAttendanceRecords {
		snapshot = snapshot[len(snapshot)-maxAttendanceRecords:]
	}
	if err := atomicWriteJSON(m.attendancePath(), attendanceFile{Records: snapshot}, 0600); err != nil {
		m.attMu.Lock()
		m.attDirty = true
		m.attMu.Unlock()
		return err
	}
	return nil
}

func attKey(groupName, clientID string) string {
	return groupName + "\x00" + clientID
}

// RecordClientEvent logs non-system join/leave transitions for attendance reports.
// Never performs synchronous disk I/O; background flusher persists every 12s and on shutdown.
func (m *Manager) RecordClientEvent(kind, groupName, clientID, username string, permissions []string) {
	if slices.Contains(permissions, "system") || clientID == "" {
		return
	}
	key := attKey(groupName, clientID)
	now := time.Now().UTC()
	m.attMu.Lock()
	defer m.attMu.Unlock()

	switch kind {
	case "join":
		if strings.TrimSpace(username) == "" {
			username = "ناشناس"
		}
		rec := AttendanceRecord{
			ClientID: clientID,
			Group:    groupName,
			Username: username,
			Role:     roleFromPermissions(permissions),
			JoinedAt: now,
			Active:   true,
		}
		m.attendanceActive[key] = rec
		m.attendance = append(m.attendance, rec)
		// Evict oldest inactive record only, preserving active sessions
		if len(m.attendance) > maxAttendanceRecords {
			for i := 0; i < len(m.attendance); i++ {
				if !m.attendance[i].Active {
					m.attendance = append(m.attendance[:i], m.attendance[i+1:]...)
					break
				}
			}
		}
	case "leave":
		activeRec, ok := m.attendanceActive[key]
		if !ok {
			return
		}
		delete(m.attendanceActive, key)
		dur := int64(now.Sub(activeRec.JoinedAt).Seconds())
		if dur < 0 {
			dur = 0
		}
		for i := len(m.attendance) - 1; i >= 0; i-- {
			if m.attendance[i].ClientID == clientID && m.attendance[i].Group == groupName && m.attendance[i].Active {
				m.attendance[i].Active = false
				t := now
				m.attendance[i].LeftAt = &t
				m.attendance[i].DurationSec = dur
				break
			}
		}
		m.attDirty = true
	}
}

func (m *Manager) ListAttendance(groupFilter, query string) []AttendanceRecord {
	gf := strings.TrimSpace(groupFilter)
	q := strings.ToLower(strings.TrimSpace(query))
	now := time.Now().UTC()

	m.attMu.Lock()
	out := make([]AttendanceRecord, 0, len(m.attendance))
	for _, r := range m.attendance {
		if gf != "" && r.Group != gf {
			continue
		}
		if q != "" &&
			!strings.Contains(strings.ToLower(r.Username), q) &&
			!strings.Contains(strings.ToLower(r.Group), q) {
			continue
		}
		cp := r
		if cp.Active {
			cp.DurationSec = int64(now.Sub(cp.JoinedAt).Seconds())
			if cp.DurationSec < 0 {
				cp.DurationSec = 0
			}
		}
		out = append(out, cp)
	}
	m.attMu.Unlock()

	sort.Slice(out, func(i, j int) bool {
		return out[i].JoinedAt.After(out[j].JoinedAt)
	})
	return out
}

func (m *Manager) ClearAttendance(groupFilter string) error {
	gf := strings.TrimSpace(groupFilter)
	m.attMu.Lock()
	kept := make([]AttendanceRecord, 0, len(m.attendance))
	for _, r := range m.attendance {
		// Always preserve currently active sessions so their future leave is recorded
		if r.Active || (gf != "" && r.Group != gf) {
			kept = append(kept, r)
		}
	}
	m.attendance = kept
	m.attDirty = true
	m.attMu.Unlock()
	return m.FlushAttendance()
}

// sanitizeCSVCell prevents Excel/Calc formula injection (DDE/CSV injection).
func sanitizeCSVCell(s string) string {
	if s == "" {
		return s
	}
	switch s[0] {
	case '=', '+', '-', '@', '\t', '\r':
		return "'" + s
	default:
		return s
	}
}

func (m *Manager) ExportAttendanceCSV(groupFilter, query string) []byte {
	rows := m.ListAttendance(groupFilter, query)
	var buf bytes.Buffer
	// UTF-8 BOM for proper Persian rendering in Microsoft Excel
	buf.Write([]byte{0xEF, 0xBB, 0xBF})
	w := csv.NewWriter(&buf)
	_ = w.Write([]string{
		"کلاس",
		"نام کاربر",
		"نقش",
		"زمان ورود (UTC)",
		"زمان خروج (UTC)",
		"مدت حضور (ثانیه)",
		"مدت حضور (دقیقه)",
		"وضعیت",
	})
	for _, r := range rows {
		left := ""
		status := "آنلاین"
		if !r.Active && r.LeftAt != nil {
			left = r.LeftAt.Format("2006-01-02 15:04:05")
			status = "خارج‌شده"
		}
		roleFa := r.Role
		switch r.Role {
		case "admin":
			roleFa = "مدیر"
		case "op":
			roleFa = "اپراتور"
		case "present":
			roleFa = "ارائه‌دهنده"
		case "message":
			roleFa = "کاربر عادی"
		case "observe":
			roleFa = "شنونده"
		}
		mins := fmt.Sprintf("%.1f", float64(r.DurationSec)/60.0)
		_ = w.Write([]string{
			sanitizeCSVCell(r.Group),
			sanitizeCSVCell(r.Username),
			sanitizeCSVCell(roleFa),
			r.JoinedAt.Format("2006-01-02 15:04:05"),
			left,
			fmt.Sprintf("%d", r.DurationSec),
			mins,
			status,
		})
	}
	w.Flush()
	return buf.Bytes()
}
