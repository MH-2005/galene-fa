package admin

import (
	"bytes"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"slices"
	"sort"
	"strings"
	"time"
)

const (
	maxAttendanceRecords   = 5000
	maxTotalAttendanceMem  = 20000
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

func (m *Manager) attendanceWALPath() string {
	return m.dataDir + string(os.PathSeparator) + "attendance.ndjson"
}

func (m *Manager) loadAttendance() error {
	seen := make(map[string]bool)
	addUnique := func(r AttendanceRecord) {
		k := r.Group + "\x00" + r.ClientID + "\x00" + r.JoinedAt.UTC().Format(time.RFC3339Nano)
		if seen[k] {
			return
		}
		seen[k] = true
		r.Active = false
		m.attendance = append(m.attendance, r)
	}

	b, err := os.ReadFile(m.attendancePath())
	if err == nil {
		var af attendanceFile
		if uerr := json.Unmarshal(b, &af); uerr != nil {
			corruptPath := m.attendancePath() + ".corrupt"
			_ = os.Rename(m.attendancePath(), corruptPath)
			log.Printf("attendance.json corrupt, moved to %s: %v", corruptPath, uerr)
		} else {
			for _, r := range af.Records {
				addUnique(r)
			}
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	// Replay any append-only WAL entries written after the last snapshot (deduplicated)
	if wb, werr := os.ReadFile(m.attendanceWALPath()); werr == nil && len(wb) > 0 {
		for _, line := range strings.Split(string(wb), "\n") {
			line = strings.TrimSpace(line)
			if line == "" {
				continue
			}
			var r AttendanceRecord
			if json.Unmarshal([]byte(line), &r) == nil {
				addUnique(r)
			}
		}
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
				_ = m.FlushAttendanceWAL(false)
			case <-m.attStop:
				_ = m.FlushAttendanceWAL(true)
				return
			}
		}
	}()
}

// FlushAttendance persists and compacts attendance history into attendance.json.
func (m *Manager) FlushAttendance() error {
	return m.FlushAttendanceWAL(true)
}

// FlushAttendanceWAL appends newly completed records to attendance.ndjson in O(Δ)
// and compacts into attendance.json when compact=true or WAL grows past 200 entries.
func (m *Manager) FlushAttendanceWAL(compact bool) error {
	// Serialize flushes/compactions strictly before attMu so a concurrent WAL append is never lost
	m.attFlushMu.Lock()
	defer m.attFlushMu.Unlock()

	m.attMu.Lock()
	if !m.attDirty && len(m.attPendingWAL) == 0 && !(compact && m.attWALCount > 0) {
		m.attMu.Unlock()
		return nil
	}
	shouldCompact := compact || m.attWALCount+len(m.attPendingWAL) >= 200
	if !shouldCompact {
		pending := append([]AttendanceRecord(nil), m.attPendingWAL...)
		m.attPendingWAL = nil
		m.attDirty = false
		m.attMu.Unlock()
		if len(pending) == 0 {
			return nil
		}
		if err := m.appendAttendanceWALBatch(pending); err != nil {
			m.attMu.Lock()
			m.attPendingWAL = append(pending, m.attPendingWAL...)
			m.attDirty = true
			m.attMu.Unlock()
			return err
		}
		m.attMu.Lock()
		m.attWALCount += len(pending)
		m.attMu.Unlock()
		return nil
	}

	snapshot := make([]AttendanceRecord, 0, len(m.attendance))
	for _, r := range m.attendance {
		if !r.Active {
			snapshot = append(snapshot, r)
		}
	}
	prevPending := m.attPendingWAL
	m.attPendingWAL = nil
	m.attDirty = false
	m.attWALCount = 0
	m.attMu.Unlock()

	if len(snapshot) > maxAttendanceRecords {
		snapshot = snapshot[len(snapshot)-maxAttendanceRecords:]
	}
	// Compact snapshot atomically and truncate WAL
	if err := atomicWriteJSON(m.attendancePath(), attendanceFile{Records: snapshot}, 0600); err != nil {
		m.attMu.Lock()
		m.attPendingWAL = append(prevPending, m.attPendingWAL...)
		m.attDirty = true
		m.attMu.Unlock()
		return err
	}
	removeOrTruncateWAL(m.attendanceWALPath())
	return nil
}

func removeOrTruncateWAL(walPath string) {
	if err := os.Remove(walPath); err != nil && !errors.Is(err, os.ErrNotExist) {
		log.Printf("attendance: failed to remove WAL %s: %v; truncating instead", walPath, err)
		if truncErr := os.WriteFile(walPath, nil, 0600); truncErr != nil {
			log.Printf("attendance: failed to truncate WAL %s: %v", walPath, truncErr)
		}
	}
}

// appendAttendanceWALBatch appends completed records to attendance.ndjson without rewriting history.
func (m *Manager) appendAttendanceWALBatch(recs []AttendanceRecord) error {
	var buf bytes.Buffer
	for _, rec := range recs {
		b, err := json.Marshal(rec)
		if err != nil {
			return err
		}
		buf.Write(b)
		buf.WriteByte('\n')
	}
	f, err := os.OpenFile(m.attendanceWALPath(), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0600)
	if err != nil {
		return err
	}
	_, werr := f.Write(buf.Bytes())
	cerr := f.Close()
	if werr != nil {
		return werr
	}
	return cerr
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
		// Evict oldest inactive record only, preserving active sessions (with hard memory cap)
		if len(m.attendance) > maxAttendanceRecords {
			evicted := false
			for i := 0; i < len(m.attendance); i++ {
				if !m.attendance[i].Active {
					m.attendance = append(m.attendance[:i], m.attendance[i+1:]...)
					evicted = true
					break
				}
			}
			if !evicted && len(m.attendance) > maxTotalAttendanceMem {
				m.attendance = m.attendance[1:]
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
				m.attPendingWAL = append(m.attPendingWAL, m.attendance[i])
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
	m.attPendingWAL = nil
	m.attWALCount = 0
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
