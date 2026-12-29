package admin

import (
	"encoding/json"
	"os"
	"time"
)

func (m *Manager) loadClassMeta() error {
	b, err := os.ReadFile(m.classMetaPath())
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	var raw map[string]time.Time
	if err := json.Unmarshal(b, &raw); err != nil {
		return nil
	}
	if raw != nil {
		m.classMeta = raw
	}
	return nil
}

func (m *Manager) saveClassMetaLocked() error {
	if m.classMeta == nil {
		m.classMeta = make(map[string]time.Time)
	}
	return atomicWriteJSON(m.classMetaPath(), m.classMeta, 0600)
}

func (m *Manager) recordClassCreatedLocked(slug string, t time.Time) {
	if m.classMeta == nil {
		m.classMeta = make(map[string]time.Time)
	}
	m.classMeta[slug] = t.UTC()
	_ = m.saveClassMetaLocked()
}

func (m *Manager) deleteClassMetaLocked(slug string) {
	if m.classMeta == nil {
		return
	}
	if _, ok := m.classMeta[slug]; !ok {
		return
	}
	delete(m.classMeta, slug)
	_ = m.saveClassMetaLocked()
}

func (m *Manager) classCreatedAtLocked(slug string) time.Time {
	if m.classMeta != nil {
		if t, ok := m.classMeta[slug]; ok && !t.IsZero() {
			return t
		}
	}
	p, err := m.safeGroupPath(slug)
	if err != nil {
		return time.Time{}
	}
	if fi, err := os.Stat(p); err == nil {
		return fi.ModTime().UTC()
	}
	return time.Time{}
}
