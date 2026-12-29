package admin

import (
	"sort"
	"strings"
	"time"
)

// AttendanceSummary aggregates per-user attendance for a class and compares against registered members.
type AttendanceSummary struct {
	Group        string     `json:"group"`
	Username     string     `json:"username"`
	DisplayName  string     `json:"displayName"`
	Role         string     `json:"role"`
	FirstJoin    *time.Time `json:"firstJoin,omitempty"`
	LastLeave    *time.Time `json:"lastLeave,omitempty"`
	TotalMinutes float64    `json:"totalMinutes"`
	Sessions     int        `json:"sessions"`
	Active       bool       `json:"active"`
	Status       string     `json:"status"` // "present" | "late" | "absent"
}

func roleLabelFa(role string) string {
	switch role {
	case "admin":
		return "مدیر"
	case "op":
		return "اپراتور"
	case "present":
		return "ارائه‌دهنده"
	case "message":
		return "کاربر عادی"
	case "observe":
		return "شنونده"
	default:
		return role
	}
}

func statusLabelFa(status string) string {
	switch status {
	case "present":
		return "حاضر"
	case "late":
		return "با تأخیر"
	case "absent":
		return "غایب"
	default:
		return status
	}
}

// SummarizeAttendance computes first-join, last-leave, total minutes, and present/late/absent
// status per user per class, including registered members who never joined.
func (m *Manager) SummarizeAttendance(groupFilter, query string, lateMinutes int) []AttendanceSummary {
	gf := strings.TrimSpace(groupFilter)
	q := strings.ToLower(strings.TrimSpace(query))
	if lateMinutes < 0 {
		lateMinutes = 0
	}

	records := m.ListAttendance(gf, "")

	type aggKey struct {
		group    string
		username string
	}
	agg := make(map[aggKey]*AttendanceSummary)
	classStart := make(map[string]time.Time)

	// Map registered usernames to deep-copied records so map iteration outside m.mu never races.
	m.mu.RLock()
	usersCopy := make(map[string]UserRecord, len(m.users))
	for k, u := range m.users {
		cp := u
		if u.Classes != nil {
			cp.Classes = make(map[string]string, len(u.Classes))
			for slug, role := range u.Classes {
				cp.Classes[slug] = role
			}
		}
		usersCopy[k] = cp
	}
	m.mu.RUnlock()

	for _, r := range records {
		if r.Group == "" || r.Username == "" {
			continue
		}
		if curStart, ok := classStart[r.Group]; !ok || r.JoinedAt.Before(curStart) {
			classStart[r.Group] = r.JoinedAt
		}
		k := aggKey{group: r.Group, username: r.Username}
		s, ok := agg[k]
		if !ok {
			dname := r.Username
			if u, exists := usersCopy[r.Username]; exists && u.DisplayName != "" {
				dname = u.DisplayName
			}
			tJoin := r.JoinedAt
			s = &AttendanceSummary{
				Group:       r.Group,
				Username:    r.Username,
				DisplayName: dname,
				Role:        r.Role,
				FirstJoin:   &tJoin,
			}
			agg[k] = s
		}
		if s.FirstJoin == nil || r.JoinedAt.Before(*s.FirstJoin) {
			t := r.JoinedAt
			s.FirstJoin = &t
		}
		if r.Active {
			s.Active = true
		} else if r.LeftAt != nil {
			if s.LastLeave == nil || r.LeftAt.After(*s.LastLeave) {
				t := *r.LeftAt
				s.LastLeave = &t
			}
		}
		s.Sessions++
		s.TotalMinutes += float64(r.DurationSec) / 60.0
		if r.Role == "op" || r.Role == "admin" || (r.Role == "present" && s.Role != "op" && s.Role != "admin") {
			s.Role = r.Role
		}
	}

	// Mark present vs late relative to earliest join for that class
	for _, s := range agg {
		start, hasStart := classStart[s.Group]
		if s.FirstJoin != nil && hasStart && lateMinutes > 0 && s.FirstJoin.After(start.Add(time.Duration(lateMinutes)*time.Minute)) {
			s.Status = "late"
		} else {
			s.Status = "present"
		}
		s.TotalMinutes = float64(int64(s.TotalMinutes*10+0.5)) / 10.0
	}

	// Add absent rows for registered members assigned to matching classes who have no sessions
	for _, u := range usersCopy {
		for slug, role := range u.Classes {
			if gf != "" && slug != gf {
				continue
			}
			k := aggKey{group: slug, username: u.Username}
			if _, ok := agg[k]; ok {
				continue
			}
			// Match against display name too in case user joined with display name
			kDisp := aggKey{group: slug, username: u.DisplayName}
			if u.DisplayName != "" {
				if _, ok := agg[kDisp]; ok {
					continue
				}
			}
			dname := u.DisplayName
			if dname == "" {
				dname = u.Username
			}
			agg[k] = &AttendanceSummary{
				Group:       slug,
				Username:    u.Username,
				DisplayName: dname,
				Role:        role,
				Status:      "absent",
			}
		}
	}

	out := make([]AttendanceSummary, 0, len(agg))
	for _, s := range agg {
		if q != "" &&
			!strings.Contains(strings.ToLower(s.Username), q) &&
			!strings.Contains(strings.ToLower(s.DisplayName), q) &&
			!strings.Contains(strings.ToLower(s.Group), q) {
			continue
		}
		out = append(out, *s)
	}

	statusOrder := map[string]int{"present": 0, "late": 1, "absent": 2}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Group != out[j].Group {
			return out[i].Group < out[j].Group
		}
		if statusOrder[out[i].Status] != statusOrder[out[j].Status] {
			return statusOrder[out[i].Status] < statusOrder[out[j].Status]
		}
		return out[i].DisplayName < out[j].DisplayName
	})
	return out
}
