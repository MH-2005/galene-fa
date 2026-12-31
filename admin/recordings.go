package admin

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/jech/galene/group"
)

// RecordingItem describes a single recorded media file on disk.
type RecordingItem struct {
	Group       string    `json:"group"`
	Filename    string    `json:"filename"`
	Size        int64     `json:"size"`
	ModTime     time.Time `json:"modTime"`
	MP4Status   string    `json:"mp4Status,omitempty"`
	MP4Error    string    `json:"mp4Error,omitempty"`
	MP4Filename string    `json:"mp4Filename,omitempty"`
}

// RecordingsSummary summarizes recordings across classes.
type RecordingsSummary struct {
	TotalFiles   int                      `json:"totalFiles"`
	TotalBytes   int64                    `json:"totalBytes"`
	S3Enabled    bool                     `json:"s3Enabled"`
	MP4Available bool                     `json:"mp4Available"`
	MergeJobs    map[string]mergeJobState `json:"mergeJobs,omitempty"`
	Items        []RecordingItem          `json:"items"`
}

func (m *Manager) SetRecordingsDir(dir string) {
	m.mu.Lock()
	m.recordingsDir = filepath.Clean(dir)
	m.mu.Unlock()
}

func (m *Manager) getRecordingsDir() string {
	m.mu.RLock()
	dir := m.recordingsDir
	m.mu.RUnlock()
	return dir
}

func validateRecordingFilename(name string) error {
	if name == "" || name != filepath.Base(name) {
		return errors.New("نام فایل ضبط نامعتبر است")
	}
	if strings.HasPrefix(name, ".") || strings.ContainsAny(name, "/\\\x00") || strings.Contains(name, "..") {
		return errors.New("نام فایل ضبط نامعتبر است")
	}
	return nil
}

// SafeRecordingPath prevents path traversal when downloading or deleting recordings.
func (m *Manager) SafeRecordingPath(slug, filename string) (string, error) {
	if err := ValidateSlug(slug); err != nil {
		return "", err
	}
	if err := validateRecordingFilename(filename); err != nil {
		return "", err
	}
	base := m.getRecordingsDir()
	if base == "" {
		return "", ErrNotFound
	}
	target := filepath.Clean(filepath.Join(base, slug, filename))
	expectedDir := filepath.Clean(filepath.Join(base, slug))
	if filepath.Dir(target) != expectedDir {
		return "", errors.New("مسیر فایل ضبط نامعتبر است")
	}
	return target, nil
}

func (m *Manager) ListRecordings(groupFilter string) (RecordingsSummary, error) {
	sum := RecordingsSummary{
		S3Enabled:    loadS3Config().enabled(),
		MP4Available: m.isMP4Available(),
		Items:        make([]RecordingItem, 0),
	}
	base := m.getRecordingsDir()
	if base == "" {
		return sum, nil
	}
	gf := strings.TrimSpace(groupFilter)
	if gf != "" {
		if err := ValidateSlug(gf); err != nil {
			return sum, err
		}
	}

	entries, err := os.ReadDir(base)
	if errors.Is(err, os.ErrNotExist) {
		return sum, nil
	}
	if err != nil {
		return sum, err
	}
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		slug := e.Name()
		if ValidateSlug(slug) != nil {
			continue
		}
		if gf != "" && slug != gf {
			continue
		}
		dirPath := filepath.Join(base, slug)
		files, err := os.ReadDir(dirPath)
		if err != nil {
			continue
		}
		for _, f := range files {
			if f.IsDir() || strings.HasPrefix(f.Name(), ".") {
				continue
			}
			fi, err := f.Info()
			if err != nil {
				continue
			}
			item := RecordingItem{
				Group:    slug,
				Filename: f.Name(),
				Size:     fi.Size(),
				ModTime:  fi.ModTime().UTC(),
			}
			if isConvertibleRecording(f.Name()) {
				st := m.mp4StateFor(slug, f.Name())
				outName := mp4FilenameFor(f.Name())
				if st.status != "" {
					item.MP4Status = st.status
					item.MP4Error = st.errMsg
					item.MP4Filename = st.mp4Filename
				} else if mp4Info, mp4Err := os.Stat(filepath.Join(dirPath, outName)); mp4Err == nil && !mp4Info.IsDir() && mp4Info.Size() > 0 {
					item.MP4Status = "done"
					item.MP4Filename = outName
				}
			}
			sum.Items = append(sum.Items, item)
			sum.TotalFiles++
			sum.TotalBytes += fi.Size()
		}
	}

	sort.Slice(sum.Items, func(i, j int) bool {
		return sum.Items[i].ModTime.After(sum.Items[j].ModTime)
	})
	m.mp4Mu.Lock()
	if len(m.mergeStates) > 0 {
		sum.MergeJobs = make(map[string]mergeJobState, len(m.mergeStates))
		for k, v := range m.mergeStates {
			if gf == "" || k == gf {
				sum.MergeJobs[k] = v
			}
		}
	}
	m.mp4Mu.Unlock()
	return sum, nil
}

func isRoomActivelyRecording(slug string) bool {
	g := group.Get(slug)
	if g == nil {
		return false
	}
	recording := false
	g.Range(func(c group.Client) bool {
		if slices.Contains(c.Permissions(), "system") && c.Username() == "RECORDING" {
			recording = true
			return false
		}
		return true
	})
	return recording
}

func (m *Manager) DeleteRecording(slug, filename string) error {
	p, err := m.SafeRecordingPath(slug, filename)
	if err != nil {
		return err
	}
	if isRoomActivelyRecording(slug) {
		return fmt.Errorf("%w: ضبط این کلاس در حال انجام است؛ ابتدا ضبط را متوقف کنید", ErrConflict)
	}
	if m.isMP4Active(slug, filename) || m.isMergeActiveForGroup(slug) {
		return fmt.Errorf("%w: تبدیل یا ادغام این فایل در حال انجام است؛ لطفاً صبر کنید", ErrConflict)
	}
	if err := os.Remove(p); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return ErrNotFound
		}
		return err
	}
	return nil
}
