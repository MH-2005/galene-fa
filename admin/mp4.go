package admin

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/jech/galene/diskwriter"
)

const (
	mp4QueueSize  = 64
	mp4JobTimeout = 2 * time.Hour
)

var (
	// ErrMP4Unavailable is returned when ffmpeg is not installed on the host.
	ErrMP4Unavailable = errors.New("ابزار ffmpeg روی سرور نصب نیست؛ برای تبدیل به MP4 ابتدا ffmpeg را نصب کنید")
	lookPathFFmpeg    = exec.LookPath
)

type mp4Job struct {
	isMerge      bool
	slug         string
	filename     string
	sessionID    string
	tracks       []diskwriter.SessionTrack
	deleteSource bool
}

type mp4JobState struct {
	status      string // queued | converting | done | failed
	errMsg      string
	mp4Filename string
}

func isConvertibleRecording(filename string) bool {
	ext := strings.ToLower(filepath.Ext(filename))
	return ext == ".webm" || ext == ".mkv"
}

func mp4FilenameFor(filename string) string {
	ext := filepath.Ext(filename)
	return strings.TrimSuffix(filename, ext) + ".mp4"
}

func mp4Key(slug, filename string) string {
	return slug + "/" + filename
}

func (m *Manager) isMP4Available() bool {
	_, err := lookPathFFmpeg("ffmpeg")
	return err == nil
}

func (m *Manager) startMP4Worker() {
	m.mp4Ctx, m.mp4Cancel = context.WithCancel(context.Background())
	go func() {
		defer close(m.mp4Done)
		for {
			select {
			case <-m.mp4Ctx.Done():
				return
			case job := <-m.mp4Queue:
				if job.isMerge {
					m.runMergeJob(m.mp4Ctx, job)
				} else {
					m.runMP4Job(m.mp4Ctx, job)
				}
			}
		}
	}()
}

// HandleRecordingClosed is invoked asynchronously after diskwriter finishes
// closing a recording file. It enqueues MP4 conversion only when enabled.
func (m *Manager) HandleRecordingClosed(slug, filename string) {
	s := m.Settings()
	// When unified session merge is active, skip per-track auto-conversion to save CPU.
	if !s.AutoConvertMP4 || s.AutoMergeSessionMP4 {
		return
	}
	if !isConvertibleRecording(filename) {
		return
	}
	if !m.isMP4Available() {
		return
	}
	if _, err := m.EnqueueMP4Conversion(slug, filename, s.DeleteSourceAfterMP4); err != nil {
		log.Printf("mp4 auto-convert enqueue skipped for %s/%s: %v", slug, filename, err)
	}
}

func (m *Manager) mp4StateFor(slug, filename string) mp4JobState {
	m.mp4Mu.Lock()
	st := m.mp4States[mp4Key(slug, filename)]
	m.mp4Mu.Unlock()
	return st
}

func (m *Manager) setMP4State(slug, filename string, st mp4JobState) {
	m.mp4Mu.Lock()
	if m.mp4States == nil {
		m.mp4States = make(map[string]mp4JobState)
	}
	m.mp4States[mp4Key(slug, filename)] = st
	m.mp4Mu.Unlock()
}

func (m *Manager) isMP4Active(slug, filename string) bool {
	st := m.mp4StateFor(slug, filename)
	return st.status == "queued" || st.status == "converting"
}

// EnqueueMP4Conversion validates inputs and schedules a single-worker low-priority
// ffmpeg conversion to universal H.264/AAC MP4 (+faststart).
func (m *Manager) EnqueueMP4Conversion(slug, filename string, deleteSource bool) (string, error) {
	if !isConvertibleRecording(filename) {
		return "", errors.New("فقط فایل‌های WebM یا MKV قابل تبدیل به MP4 هستند")
	}
	srcPath, err := m.SafeRecordingPath(slug, filename)
	if err != nil {
		return "", err
	}
	if isRoomActivelyRecording(slug) {
		return "", fmt.Errorf("%w: ضبط این کلاس در حال انجام است؛ ابتدا ضبط را متوقف کنید", ErrConflict)
	}
	fi, err := os.Stat(srcPath)
	if err != nil || fi.IsDir() {
		if errors.Is(err, os.ErrNotExist) || fi == nil || fi.IsDir() {
			return "", ErrNotFound
		}
		return "", err
	}
	if !m.isMP4Available() {
		return "", ErrMP4Unavailable
	}
	outName := mp4FilenameFor(filename)
	m.mp4Mu.Lock()
	if m.mp4States == nil {
		m.mp4States = make(map[string]mp4JobState)
	}
	key := mp4Key(slug, filename)
	if cur, ok := m.mp4States[key]; ok && (cur.status == "queued" || cur.status == "converting") {
		m.mp4Mu.Unlock()
		return outName, nil
	}
	m.mp4States[key] = mp4JobState{status: "queued", mp4Filename: outName}
	m.mp4Mu.Unlock()

	select {
	case m.mp4Queue <- mp4Job{slug: slug, filename: filename, deleteSource: deleteSource}:
		return outName, nil
	default:
		m.setMP4State(slug, filename, mp4JobState{status: "failed", errMsg: "صف تبدیل MP4 پر است؛ کمی بعد دوباره تلاش کنید.", mp4Filename: outName})
		return "", fmt.Errorf("%w: صف تبدیل MP4 پر است", ErrConflict)
	}
}

type probedStreams struct {
	probed   bool
	hasVideo bool
	vcodec   string
	hasAudio bool
	acodec   string
}

func probeRecordingStreams(ctx context.Context, path string) probedStreams {
	ffprobe, err := exec.LookPath("ffprobe")
	if err != nil {
		return probedStreams{}
	}
	cmd := exec.CommandContext(ctx, ffprobe,
		"-v", "error",
		"-show_entries", "stream=codec_type,codec_name",
		"-of", "json",
		path,
	)
	configureMP4Cmd(cmd)
	out, err := cmd.Output()
	if err != nil {
		return probedStreams{}
	}
	var parsed struct {
		Streams []struct {
			CodecType string `json:"codec_type"`
			CodecName string `json:"codec_name"`
		} `json:"streams"`
	}
	if err := json.Unmarshal(out, &parsed); err != nil {
		return probedStreams{}
	}
	res := probedStreams{probed: true}
	for _, s := range parsed.Streams {
		switch s.CodecType {
		case "video":
			res.hasVideo = true
			res.vcodec = strings.ToLower(s.CodecName)
		case "audio":
			res.hasAudio = true
			res.acodec = strings.ToLower(s.CodecName)
		}
	}
	return res
}

func buildFFmpegMP4Args(srcPath, tmpOut string, info probedStreams) []string {
	args := []string{"-y", "-hide_banner", "-loglevel", "error", "-threads", "1", "-i", srcPath}
	if info.probed {
		if info.hasVideo {
			if info.vcodec == "h264" {
				args = append(args, "-c:v", "copy")
			} else {
				args = append(args, "-c:v", "libx264", "-preset", "veryfast", "-crf", "26", "-pix_fmt", "yuv420p")
			}
		} else {
			args = append(args, "-vn")
		}
		if info.hasAudio {
			if info.acodec == "aac" {
				args = append(args, "-c:a", "copy")
			} else {
				args = append(args, "-c:a", "aac", "-b:a", "128k")
			}
		} else {
			args = append(args, "-an")
		}
	} else {
		args = append(args,
			"-c:v", "libx264", "-preset", "veryfast", "-crf", "26", "-pix_fmt", "yuv420p",
			"-c:a", "aac", "-b:a", "128k",
		)
	}
	args = append(args, "-movflags", "+faststart", "-f", "mp4", tmpOut)
	return args
}

func (m *Manager) runMP4Job(parent context.Context, job mp4Job) {
	outName := mp4FilenameFor(job.filename)
	m.setMP4State(job.slug, job.filename, mp4JobState{status: "converting", mp4Filename: outName})

	srcPath, err := m.SafeRecordingPath(job.slug, job.filename)
	if err != nil {
		m.setMP4State(job.slug, job.filename, mp4JobState{status: "failed", errMsg: err.Error(), mp4Filename: outName})
		return
	}
	finalPath, err := m.SafeRecordingPath(job.slug, outName)
	if err != nil {
		m.setMP4State(job.slug, job.filename, mp4JobState{status: "failed", errMsg: err.Error(), mp4Filename: outName})
		return
	}
	tmpPath := filepath.Join(filepath.Dir(finalPath), ".tmp-"+outName)
	_ = os.Remove(tmpPath)

	ffmpegBin, err := lookPathFFmpeg("ffmpeg")
	if err != nil {
		m.setMP4State(job.slug, job.filename, mp4JobState{status: "failed", errMsg: ErrMP4Unavailable.Error(), mp4Filename: outName})
		return
	}

	ctx, cancel := context.WithTimeout(parent, mp4JobTimeout)
	defer cancel()

	info := probeRecordingStreams(ctx, srcPath)
	ffArgs := buildFFmpegMP4Args(srcPath, tmpPath, info)
	cmdBin := ffmpegBin
	cmdArgs := ffArgs
	if nicePath, nerr := exec.LookPath("nice"); nerr == nil {
		cmdArgs = append([]string{"-n", "19", ffmpegBin}, ffArgs...)
		cmdBin = nicePath
	}
	cmd := exec.CommandContext(ctx, cmdBin, cmdArgs...)
	configureMP4Cmd(cmd)
	out, err := cmd.CombinedOutput()
	if err != nil {
		_ = os.Remove(tmpPath)
		msg := strings.TrimSpace(string(out))
		if msg == "" {
			msg = err.Error()
		}
		if len(msg) > 240 {
			msg = msg[:240]
		}
		log.Printf("mp4 convert failed for %s/%s: %v (%s)", job.slug, job.filename, err, msg)
		m.setMP4State(job.slug, job.filename, mp4JobState{status: "failed", errMsg: "تبدیل به MP4 ناموفق بود: " + msg, mp4Filename: outName})
		return
	}
	st, err := os.Stat(tmpPath)
	if err != nil || st.Size() == 0 {
		_ = os.Remove(tmpPath)
		m.setMP4State(job.slug, job.filename, mp4JobState{status: "failed", errMsg: "خروجی MP4 خالی است.", mp4Filename: outName})
		return
	}
	if err := os.Rename(tmpPath, finalPath); err != nil {
		_ = os.Remove(tmpPath)
		m.setMP4State(job.slug, job.filename, mp4JobState{status: "failed", errMsg: "خطا در ذخیره فایل نهایی MP4.", mp4Filename: outName})
		return
	}
	m.setMP4State(job.slug, job.filename, mp4JobState{status: "done", mp4Filename: outName})

	if job.deleteSource && !isRoomActivelyRecording(job.slug) {
		_ = os.Remove(srcPath)
	}
}
