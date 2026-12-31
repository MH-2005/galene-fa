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
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/jech/galene/diskwriter"
)

const (
	maxMergeInputs = 12
	mergeWidth     = 1280
	mergeHeight    = 720
	mergeFPS       = 15
)

var recTimestampRegexp = regexp.MustCompile(`^(\d{4}-\d{2}-\d{2})T(\d{2})[:\-](\d{2})[:\-](\d{2})[.\-](\d{3})`)

type mergeJobState struct {
	Status         string `json:"status"` // queued | merging | done | failed
	ErrMsg         string `json:"errMsg,omitempty"`
	OutputFilename string `json:"outputFilename,omitempty"`
}

func parseRecordingTimestamp(filename string) (time.Time, bool) {
	match := recTimestampRegexp.FindStringSubmatch(filename)
	if len(match) != 6 {
		return time.Time{}, false
	}
	ms, err := strconv.Atoi(match[5])
	if err != nil {
		return time.Time{}, false
	}
	iso := fmt.Sprintf("%sT%s:%s:%s.%03dZ", match[1], match[2], match[3], match[4], ms)
	t, err := time.Parse("2006-01-02T15:04:05.000Z", iso)
	if err != nil {
		return time.Time{}, false
	}
	return t, true
}

func sanitizeSessionID(id string) string {
	var b strings.Builder
	for _, r := range id {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		}
	}
	out := strings.Trim(b.String(), "-_")
	if out == "" {
		return time.Now().UTC().Format("2006-01-02T15-04-05")
	}
	if len(out) > 64 {
		out = out[:64]
	}
	return out
}

func (m *Manager) mergeStateFor(slug string) mergeJobState {
	m.mp4Mu.Lock()
	st := m.mergeStates[slug]
	m.mp4Mu.Unlock()
	return st
}

func (m *Manager) setMergeState(slug string, st mergeJobState) {
	m.mp4Mu.Lock()
	if m.mergeStates == nil {
		m.mergeStates = make(map[string]mergeJobState)
	}
	m.mergeStates[slug] = st
	m.mp4Mu.Unlock()
}

func (m *Manager) isMergeActiveForGroup(slug string) bool {
	m.mp4Mu.Lock()
	st := m.mergeStates[slug]
	m.mp4Mu.Unlock()
	return st.Status == "queued" || st.Status == "merging"
}

// HandleSessionClosed is invoked asynchronously after diskwriter finishes
// closing all tracks of a recording session.
func (m *Manager) HandleSessionClosed(slug, sessionID string, tracks []diskwriter.SessionTrack) {
	s := m.Settings()
	if !s.AutoMergeSessionMP4 || len(tracks) == 0 {
		return
	}
	if !m.isMP4Available() {
		return
	}
	if _, err := m.EnqueueSessionMerge(slug, sessionID, tracks, s.DeleteRawAfterMerge); err != nil {
		log.Printf("mp4 session merge skipped for %s/%s: %v", slug, sessionID, err)
	}
}

// EnqueueSessionMerge schedules a single composite H.264/AAC MP4 recording
// combining all video sources and mixed audio from all speakers.
func (m *Manager) EnqueueSessionMerge(slug, sessionID string, tracks []diskwriter.SessionTrack, deleteRaw bool) (string, error) {
	if err := ValidateSlug(slug); err != nil {
		return "", err
	}
	if len(tracks) == 0 {
		return "", errors.New("هیچ فایلی برای ادغام وجود ندارد")
	}
	if len(tracks) > maxMergeInputs {
		return "", fmt.Errorf("حداکثر %d فایل را می‌توان هم‌زمان ادغام کرد", maxMergeInputs)
	}
	for _, tr := range tracks {
		if _, err := m.SafeRecordingPath(slug, tr.Filename); err != nil {
			return "", err
		}
	}
	if !m.isMP4Available() {
		return "", ErrMP4Unavailable
	}
	sid := sanitizeSessionID(sessionID)
	outName := "session-" + sid + ".mp4"
	m.setMergeState(slug, mergeJobState{Status: "queued", OutputFilename: outName})

	job := mp4Job{
		isMerge:      true,
		slug:         slug,
		sessionID:    sid,
		tracks:       append([]diskwriter.SessionTrack(nil), tracks...),
		deleteSource: deleteRaw,
	}
	select {
	case m.mp4Queue <- job:
		return outName, nil
	default:
		m.setMergeState(slug, mergeJobState{Status: "failed", ErrMsg: "صف ادغام ویدیو پر است؛ کمی بعد دوباره تلاش کنید.", OutputFilename: outName})
		return "", fmt.Errorf("%w: صف ادغام ویدیو پر است", ErrConflict)
	}
}

// EnqueueManualMerge merges user-selected existing recording files using their
// filename timestamps for audio/video synchronization.
func (m *Manager) EnqueueManualMerge(slug string, filenames []string) (string, error) {
	if err := ValidateSlug(slug); err != nil {
		return "", err
	}
	if len(filenames) == 0 {
		return "", errors.New("حداقل یک فایل را برای ادغام انتخاب کنید")
	}
	if len(filenames) > maxMergeInputs {
		return "", fmt.Errorf("حداکثر %d فایل را می‌توان هم‌زمان ادغام کرد", maxMergeInputs)
	}
	if isRoomActivelyRecording(slug) {
		return "", fmt.Errorf("%w: ضبط این کلاس هنوز در حال انجام است؛ ابتدا ضبط را متوقف کنید", ErrConflict)
	}
	if !m.isMP4Available() {
		return "", ErrMP4Unavailable
	}

	type parsedItem struct {
		name string
		ts   time.Time
		ok   bool
	}
	seen := make(map[string]bool, len(filenames))
	var parsed []parsedItem
	var earliest time.Time
	hasEarliest := false
	for _, raw := range filenames {
		fn := strings.TrimSpace(raw)
		if seen[fn] {
			continue
		}
		seen[fn] = true
		p, err := m.SafeRecordingPath(slug, fn)
		if err != nil {
			return "", err
		}
		st, err := os.Stat(p)
		if err != nil || st.IsDir() {
			return "", ErrNotFound
		}
		ts, ok := parseRecordingTimestamp(fn)
		if ok && (!hasEarliest || ts.Before(earliest)) {
			earliest = ts
			hasEarliest = true
		}
		parsed = append(parsed, parsedItem{name: fn, ts: ts, ok: ok})
	}
	if len(parsed) == 0 {
		return "", errors.New("هیچ فایل معتبری انتخاب نشده است")
	}
	sort.SliceStable(parsed, func(i, j int) bool {
		if parsed[i].ok && parsed[j].ok {
			return parsed[i].ts.Before(parsed[j].ts)
		}
		return parsed[i].name < parsed[j].name
	})

	tracks := make([]diskwriter.SessionTrack, 0, len(parsed))
	for _, it := range parsed {
		offsetMs := int64(0)
		if it.ok && hasEarliest {
			d := it.ts.Sub(earliest).Milliseconds()
			if d > 0 {
				offsetMs = d
			}
		}
		tracks = append(tracks, diskwriter.SessionTrack{
			Filename: it.name,
			OffsetMs: offsetMs,
		})
	}
	stamp := time.Now().UTC().Format("2006-01-02T15-04-05")
	if hasEarliest {
		stamp = earliest.UTC().Format("2006-01-02T15-04-05") + "-merged"
	}
	return m.EnqueueSessionMerge(slug, stamp, tracks, m.Settings().DeleteRawAfterMerge)
}

type mergeInput struct {
	path       string
	offsetMs   int64
	durationMs int64
	hasAudio   bool
	hasVideo   bool
	isStage    bool
}

func probeMergeDurationMs(ctx context.Context, path string) (hasVideo, hasAudio bool, durMs int64) {
	ffprobe, err := exec.LookPath("ffprobe")
	if err != nil {
		return false, false, 0
	}
	cmd := exec.CommandContext(ctx, ffprobe,
		"-v", "error",
		"-show_entries", "stream=codec_type,duration",
		"-show_entries", "format=duration",
		"-of", "json",
		path,
	)
	configureMP4Cmd(cmd)
	out, err := cmd.Output()
	if err != nil {
		return false, false, 0
	}
	var parsed struct {
		Streams []struct {
			CodecType string `json:"codec_type"`
			Duration  string `json:"duration"`
		} `json:"streams"`
		Format struct {
			Duration string `json:"duration"`
		} `json:"format"`
	}
	if err := json.Unmarshal(out, &parsed); err != nil {
		return false, false, 0
	}
	for _, s := range parsed.Streams {
		switch s.CodecType {
		case "video":
			hasVideo = true
		case "audio":
			hasAudio = true
		}
		if s.Duration != "" && s.Duration != "N/A" {
			if f, ferr := strconv.ParseFloat(s.Duration, 64); ferr == nil && f > 0 {
				ms := int64(f * 1000)
				if ms > durMs {
					durMs = ms
				}
			}
		}
	}
	if durMs == 0 && parsed.Format.Duration != "" && parsed.Format.Duration != "N/A" {
		if f, ferr := strconv.ParseFloat(parsed.Format.Duration, 64); ferr == nil && f > 0 {
			durMs = int64(f * 1000)
		}
	}
	return hasVideo, hasAudio, durMs
}

func buildFFmpegMergeArgs(inputs []mergeInput, tmpOut string) ([]string, error) {
	if len(inputs) == 0 {
		return nil, errors.New("no valid inputs to merge")
	}
	var totalMs int64
	var videoInputs []int
	var audioInputs []int
	for i, in := range inputs {
		dur := in.durationMs
		if dur <= 0 {
			dur = 1000
		}
		if end := in.offsetMs + dur; end > totalMs {
			totalMs = end
		}
		if in.hasVideo {
			videoInputs = append(videoInputs, i)
		}
		if in.hasAudio {
			audioInputs = append(audioInputs, i)
		}
	}
	if len(videoInputs) == 0 && len(audioInputs) == 0 {
		return nil, errors.New("no audio or video streams found in selected files")
	}
	if totalMs < 500 {
		totalMs = 500
	}
	totalSec := fmt.Sprintf("%.3f", float64(totalMs)/1000.0)

	args := []string{"-y", "-hide_banner", "-loglevel", "error", "-threads", "1"}
	for _, in := range inputs {
		args = append(args, "-threads", "1", "-i", in.path)
	}

	var filters []string

	// Build unified audio mix across all speakers at natural volume with limiter.
	audioLabel := ""
	if len(audioInputs) > 0 {
		var aLabels []string
		for k, idx := range audioInputs {
			in := inputs[idx]
			lbl := fmt.Sprintf("[a%d]", k)
			chain := fmt.Sprintf("[%d:a]aformat=sample_rates=48000:channel_layouts=stereo", idx)
			if in.offsetMs > 0 {
				chain += fmt.Sprintf(",adelay=%d|%d", in.offsetMs, in.offsetMs)
			}
			filters = append(filters, chain+lbl)
			aLabels = append(aLabels, lbl)
		}
		if len(aLabels) == 1 {
			filters = append(filters, fmt.Sprintf("%salimiter=limit=0.95[aout]", aLabels[0]))
		} else {
			filters = append(filters, fmt.Sprintf("%samix=inputs=%d:duration=longest:dropout_transition=0:normalize=0,alimiter=limit=0.95[aout]",
				strings.Join(aLabels, ""), len(aLabels)))
		}
		audioLabel = "[aout]"
	}

	// Build unified 1280x720 video stage: cameras fill stage when alone, shrink to PiP over screenshare/whiteboard.
	videoLabel := ""
	if len(videoInputs) > 0 {
		var stageIdx, camIdx []int
		for _, idx := range videoInputs {
			if inputs[idx].isStage {
				stageIdx = append(stageIdx, idx)
			} else {
				camIdx = append(camIdx, idx)
			}
		}

		filters = append(filters, fmt.Sprintf("color=c=0x0f172a:s=%dx%d:r=%d:d=%s[v0]",
			mergeWidth, mergeHeight, mergeFPS, totalSec))
		cur := "[v0]"
		step := 1
		nextLabel := func() string {
			lbl := fmt.Sprintf("[v%d]", step)
			step++
			return lbl
		}

		if len(stageIdx) == 0 {
			// Cameras only: 1 full-stage, 2 side-by-side, 3+ in 2x2 grid.
			for k, idx := range camIdx {
				in := inputs[idx]
				offSec := fmt.Sprintf("%.3f", float64(in.offsetMs)/1000.0)
				endSec := fmt.Sprintf("%.3f", float64(in.offsetMs+maxInt64(in.durationMs, 1000))/1000.0)
				w, h, x, y := camTileLayout(len(camIdx), k)
				scaled := fmt.Sprintf("[cs%d]", idx)
				filters = append(filters, fmt.Sprintf(
					"[%d:v]fps=%d,setpts=PTS-STARTPTS+%s/TB,scale=%d:%d:force_original_aspect_ratio=decrease,pad=%d:%d:(ow-iw)/2:(oh-ih)/2:color=0x0f172a,setsar=1%s",
					idx, mergeFPS, offSec, w, h, w, h, scaled,
				))
				out := nextLabel()
				filters = append(filters, fmt.Sprintf(
					"%s%soverlay=x=%d:y=%d:eof_action=pass:repeatlast=0:enable='between(t,%s,%s)'%s",
					cur, scaled, x, y, offSec, endSec, out,
				))
				cur = out
			}
		} else {
			// Split each camera into full-frame layer (when no stage is active) + PiP corner layer over stage.
			var pipLabels []struct {
				lbl, off, end string
				x, y          int
			}
			for k, idx := range camIdx {
				in := inputs[idx]
				offSec := fmt.Sprintf("%.3f", float64(in.offsetMs)/1000.0)
				endSec := fmt.Sprintf("%.3f", float64(in.offsetMs+maxInt64(in.durationMs, 1000))/1000.0)
				rawA := fmt.Sprintf("[cr%da]", idx)
				rawB := fmt.Sprintf("[cr%db]", idx)
				filters = append(filters, fmt.Sprintf(
					"[%d:v]fps=%d,setpts=PTS-STARTPTS+%s/TB,split=2%s%s",
					idx, mergeFPS, offSec, rawA, rawB,
				))
				fullLbl := fmt.Sprintf("[cf%d]", idx)
				filters = append(filters, fmt.Sprintf(
					"%sscale=%d:%d:force_original_aspect_ratio=decrease,pad=%d:%d:(ow-iw)/2:(oh-ih)/2:color=0x0f172a,setsar=1%s",
					rawA, mergeWidth, mergeHeight, mergeWidth, mergeHeight, fullLbl,
				))
				out := nextLabel()
				filters = append(filters, fmt.Sprintf(
					"%s%soverlay=x=0:y=0:eof_action=pass:repeatlast=0:enable='between(t,%s,%s)'%s",
					cur, fullLbl, offSec, endSec, out,
				))
				cur = out

				pipLbl := fmt.Sprintf("[cp%d]", idx)
				filters = append(filters, fmt.Sprintf(
					"%sscale=240:136:force_original_aspect_ratio=decrease,pad=240:136:(ow-iw)/2:(oh-ih)/2:color=0x0f172a,setsar=1%s",
					rawB, pipLbl,
				))
				pipY := mergeHeight - 136 - 16 - (k%4)*148
				pipLabels = append(pipLabels, struct {
					lbl, off, end string
					x, y          int
				}{pipLbl, offSec, endSec, 16, pipY})
			}

			// Stage (whiteboard / screenshare) overlays full 1280x720.
			for _, idx := range stageIdx {
				in := inputs[idx]
				offSec := fmt.Sprintf("%.3f", float64(in.offsetMs)/1000.0)
				endSec := fmt.Sprintf("%.3f", float64(in.offsetMs+maxInt64(in.durationMs, 1000))/1000.0)
				stLbl := fmt.Sprintf("[st%d]", idx)
				filters = append(filters, fmt.Sprintf(
					"[%d:v]fps=%d,setpts=PTS-STARTPTS+%s/TB,scale=%d:%d:force_original_aspect_ratio=decrease,pad=%d:%d:(ow-iw)/2:(oh-ih)/2:color=0x0f172a,setsar=1%s",
					idx, mergeFPS, offSec, mergeWidth, mergeHeight, mergeWidth, mergeHeight, stLbl,
				))
				out := nextLabel()
				filters = append(filters, fmt.Sprintf(
					"%s%soverlay=x=0:y=0:eof_action=pass:repeatlast=0:enable='between(t,%s,%s)'%s",
					cur, stLbl, offSec, endSec, out,
				))
				cur = out
			}

			// Draw camera PiP tile(s) above stage so presenter face stays visible over whiteboard/slides.
			for _, p := range pipLabels {
				out := nextLabel()
				filters = append(filters, fmt.Sprintf(
					"%s%soverlay=x=%d:y=%d:eof_action=pass:repeatlast=0:enable='between(t,%s,%s)'%s",
					cur, p.lbl, p.x, p.y, p.off, p.end, out,
				))
				cur = out
			}
		}
		videoLabel = cur
	}

	args = append(args, "-filter_complex", strings.Join(filters, ";"))
	if videoLabel != "" {
		args = append(args, "-map", videoLabel, "-c:v", "libx264", "-preset", "veryfast", "-crf", "27", "-pix_fmt", "yuv420p", "-r", strconv.Itoa(mergeFPS))
	} else {
		args = append(args, "-vn")
	}
	if audioLabel != "" {
		args = append(args, "-map", audioLabel, "-c:a", "aac", "-b:a", "128k")
	} else {
		args = append(args, "-an")
	}
	args = append(args, "-t", totalSec, "-movflags", "+faststart", "-f", "mp4", tmpOut)
	return args, nil
}

func camTileLayout(total, idx int) (w, h, x, y int) {
	if total <= 1 {
		return mergeWidth, mergeHeight, 0, 0
	}
	if total == 2 {
		return mergeWidth / 2, mergeHeight, (idx % 2) * (mergeWidth / 2), 0
	}
	col := idx % 2
	row := (idx / 2) % 2
	return mergeWidth / 2, mergeHeight / 2, col * (mergeWidth / 2), row * (mergeHeight / 2)
}

func maxInt64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}

func (m *Manager) runMergeJob(parent context.Context, job mp4Job) {
	outName := "session-" + job.sessionID + ".mp4"
	m.setMergeState(job.slug, mergeJobState{Status: "merging", OutputFilename: outName})

	finalPath, err := m.SafeRecordingPath(job.slug, outName)
	if err != nil {
		m.setMergeState(job.slug, mergeJobState{Status: "failed", ErrMsg: err.Error(), OutputFilename: outName})
		return
	}
	tmpPath := filepath.Join(filepath.Dir(finalPath), ".tmp-"+outName)
	_ = os.Remove(tmpPath)

	ffmpegBin, err := lookPathFFmpeg("ffmpeg")
	if err != nil {
		m.setMergeState(job.slug, mergeJobState{Status: "failed", ErrMsg: ErrMP4Unavailable.Error(), OutputFilename: outName})
		return
	}

	ctx, cancel := context.WithTimeout(parent, mp4JobTimeout)
	defer cancel()

	var inputs []mergeInput
	var sourcePaths []string
	for _, tr := range job.tracks {
		p, perr := m.SafeRecordingPath(job.slug, tr.Filename)
		if perr != nil {
			continue
		}
		fi, serr := os.Stat(p)
		if serr != nil || fi.IsDir() || fi.Size() < 128 {
			continue
		}
		hasV, hasA, durMs := probeMergeDurationMs(ctx, p)
		if !hasV && !hasA {
			hasV = tr.HasVideo
			hasA = tr.HasAudio
		}
		if durMs <= 0 {
			durMs = tr.DurationMs
		}
		if !hasV && !hasA {
			continue
		}
		isStage := tr.StreamLabel == "screenshare" || (tr.StreamLabel == "" && hasV && !hasA)
		inputs = append(inputs, mergeInput{
			path:       p,
			offsetMs:   maxInt64(0, tr.OffsetMs),
			durationMs: durMs,
			hasAudio:   hasA,
			hasVideo:   hasV,
			isStage:    isStage,
		})
		sourcePaths = append(sourcePaths, p)
	}
	if len(inputs) == 0 {
		m.setMergeState(job.slug, mergeJobState{Status: "failed", ErrMsg: "هیچ جریان صوتی یا تصویری معتبری برای ادغام یافت نشد.", OutputFilename: outName})
		return
	}

	// If any explicit video-only track exists alongside audio tracks, keep it on stage;
	// otherwise all video tracks share camera layout naturally.
	ffArgs, err := buildFFmpegMergeArgs(inputs, tmpPath)
	if err != nil {
		m.setMergeState(job.slug, mergeJobState{Status: "failed", ErrMsg: err.Error(), OutputFilename: outName})
		return
	}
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
		log.Printf("mp4 merge failed for %s/%s: %v (%s)", job.slug, job.sessionID, err, msg)
		m.setMergeState(job.slug, mergeJobState{Status: "failed", ErrMsg: "ادغام ویدیو ناموفق بود: " + msg, OutputFilename: outName})
		return
	}
	st, err := os.Stat(tmpPath)
	if err != nil || st.Size() == 0 {
		_ = os.Remove(tmpPath)
		m.setMergeState(job.slug, mergeJobState{Status: "failed", ErrMsg: "فایل خروجی ادغام خالی است.", OutputFilename: outName})
		return
	}
	if err := os.Rename(tmpPath, finalPath); err != nil {
		_ = os.Remove(tmpPath)
		m.setMergeState(job.slug, mergeJobState{Status: "failed", ErrMsg: "خطا در ذخیره فایل نهایی ادغام.", OutputFilename: outName})
		return
	}
	m.setMergeState(job.slug, mergeJobState{Status: "done", OutputFilename: outName})

	if job.deleteSource && !isRoomActivelyRecording(job.slug) {
		for _, sp := range sourcePaths {
			if sp != finalPath {
				_ = os.Remove(sp)
			}
		}
	}
}
