package admin

import (
	"encoding/json"
	"fmt"
	"log"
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
		backup := fmt.Sprintf("%s.corrupt.%d", m.classMetaPath(), time.Now().UTC().Unix())
		if rerr := os.Rename(m.classMetaPath(), backup); rerr != nil {
			log.Printf("class_meta.json corrupt (%v) and backup rename failed: %v", err, rerr)
		} else {
			log.Printf("class_meta.json corrupt, moved to %s: %v", backup, err)
		}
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
	if err := m.saveClassMetaLocked(); err != nil {
		log.Printf("class_meta save failed for %s: %v", slug, err)
	}
}

func (m *Manager) deleteClassMetaLocked(slug string) {
	if m.classMeta == nil {
		return
	}
	if _, ok := m.classMeta[slug]; !ok {
		return
	}
	delete(m.classMeta, slug)
	if err := m.saveClassMetaLocked(); err != nil {
		log.Printf("class_meta delete save failed for %s: %v", slug, err)
	}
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
