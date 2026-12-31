package admin

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func makeTestWebM(t *testing.T, outPath string, withVideo, withAudio bool) {
	t.Helper()
	ffmpeg, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Skip("ffmpeg not installed")
	}
	args := []string{"-y", "-loglevel", "error"}
	if withVideo {
		args = append(args, "-f", "lavfi", "-i", "color=c=blue:s=320x240:d=1.5:r=10")
	}
	if withAudio {
		args = append(args, "-f", "lavfi", "-i", "sine=frequency=440:duration=1.5")
	}
	if withVideo {
		args = append(args, "-c:v", "libvpx", "-b:v", "128k")
	}
	if withAudio {
		args = append(args, "-c:a", "libopus", "-b:a", "32k")
	}
	args = append(args, outPath)
	if out, err := exec.Command(ffmpeg, args...).CombinedOutput(); err != nil {
		t.Fatalf("failed to generate test webm: %v (%s)", err, string(out))
	}
}

func waitForMP4Status(t *testing.T, mgr *Manager, slug, filename string) RecordingItem {
	t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		sum, err := mgr.ListRecordings(slug)
		if err != nil {
			t.Fatal(err)
		}
		for _, it := range sum.Items {
			if it.Filename == filename && (it.MP4Status == "done" || it.MP4Status == "failed") {
				return it
			}
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for MP4 conversion of %s/%s", slug, filename)
	return RecordingItem{}
}

func probeCodecsAndDuration(t *testing.T, mediaPath string) (vcodec, acodec, pixFmt string, dur float64) {
	t.Helper()
	ffprobe, err := exec.LookPath("ffprobe")
	if err != nil {
		t.Skip("ffprobe not installed")
	}
	out, err := exec.Command(ffprobe, "-v", "error", "-show_entries", "stream=codec_type,codec_name,pix_fmt", "-show_entries", "format=duration", "-of", "json", mediaPath).Output()
	if err != nil {
		t.Fatalf("ffprobe failed on %s: %v", mediaPath, err)
	}
	var parsed struct {
		Streams []struct {
			CodecType string `json:"codec_type"`
			CodecName string `json:"codec_name"`
			PixFmt    string `json:"pix_fmt"`
		} `json:"streams"`
		Format struct {
			Duration string `json:"duration"`
		} `json:"format"`
	}
	if err := json.Unmarshal(out, &parsed); err != nil {
		t.Fatal(err)
	}
	for _, s := range parsed.Streams {
		switch s.CodecType {
		case "video":
			vcodec = s.CodecName
			pixFmt = s.PixFmt
		case "audio":
			acodec = s.CodecName
		}
	}
	if parsed.Format.Duration != "" {
		dur, _ = strconv.ParseFloat(parsed.Format.Duration, 64)
	}
	return vcodec, acodec, pixFmt, dur
}

func TestMP4ConvertVideoAndAudioProducesUniversalH264AAC(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("ffmpeg not installed")
	}
	tmp := t.TempDir()
	recDir := filepath.Join(tmp, "recordings")
	if err := os.MkdirAll(filepath.Join(recDir, "class-a"), 0o700); err != nil {
		t.Fatal(err)
	}
	mgr, err := New(filepath.Join(tmp, "data"), filepath.Join(tmp, "groups"), tmp, "admin", "StrongPass123!")
	if err != nil {
		t.Fatal(err)
	}
	defer mgr.Close()
	mgr.SetRecordingsDir(recDir)

	srcName := "2026-12-31T01-00-00-000-teacher.webm"
	srcPath := filepath.Join(recDir, "class-a", srcName)
	makeTestWebM(t, srcPath, true, true)

	mp4Name, err := mgr.EnqueueMP4Conversion("class-a", srcName, false)
	if err != nil {
		t.Fatal(err)
	}
	if mp4Name != "2026-12-31T01-00-00-000-teacher.mp4" {
		t.Fatalf("unexpected mp4 name: %q", mp4Name)
	}
	item := waitForMP4Status(t, mgr, "class-a", srcName)
	if item.MP4Status != "done" {
		t.Fatalf("expected done, got %q (err=%q)", item.MP4Status, item.MP4Error)
	}
	mp4Path := filepath.Join(recDir, "class-a", mp4Name)
	vcodec, acodec, pixFmt, dur := probeCodecsAndDuration(t, mp4Path)
	if vcodec != "h264" || pixFmt != "yuv420p" {
		t.Fatalf("expected h264 yuv420p video, got %q %q", vcodec, pixFmt)
	}
	if acodec != "aac" {
		t.Fatalf("expected aac audio, got %q", acodec)
	}
	if dur < 1.0 {
		t.Fatalf("expected duration >= 1.0s, got %.3f", dur)
	}
	// Source webm must remain when deleteSourceAfterMP4 is false.
	if _, err := os.Stat(srcPath); err != nil {
		t.Fatalf("expected source webm kept: %v", err)
	}
	// Confirm +faststart placed moov atom before mdat atom.
	raw, err := os.ReadFile(mp4Path)
	if err != nil {
		t.Fatal(err)
	}
	moovIdx := bytes.Index(raw, []byte("moov"))
	mdatIdx := bytes.Index(raw, []byte("mdat"))
	if moovIdx < 0 || mdatIdx < 0 || moovIdx > mdatIdx {
		t.Fatalf("expected faststart moov before mdat (moov=%d mdat=%d)", moovIdx, mdatIdx)
	}
}

func TestMP4ConvertAudioOnlyAndDeleteSource(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("ffmpeg not installed")
	}
	tmp := t.TempDir()
	recDir := filepath.Join(tmp, "recordings")
	if err := os.MkdirAll(filepath.Join(recDir, "class-b"), 0o700); err != nil {
		t.Fatal(err)
	}
	mgr, err := New(filepath.Join(tmp, "data"), filepath.Join(tmp, "groups"), tmp, "admin", "StrongPass123!")
	if err != nil {
		t.Fatal(err)
	}
	defer mgr.Close()
	mgr.SetRecordingsDir(recDir)

	// Enable single-file auto-convert (disable unified merge for this unit test).
	mgr.mu.Lock()
	mgr.settings.AutoMergeSessionMP4 = false
	mgr.settings.AutoConvertMP4 = true
	mgr.settings.DeleteSourceAfterMP4 = true
	mgr.mu.Unlock()

	srcName := "audio-only.webm"
	srcPath := filepath.Join(recDir, "class-b", srcName)
	makeTestWebM(t, srcPath, false, true)

	mgr.HandleRecordingClosed("class-b", srcName)
	mp4Path := filepath.Join(recDir, "class-b", "audio-only.mp4")

	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		if st, err := os.Stat(mp4Path); err == nil && st.Size() > 0 {
			if _, srcErr := os.Stat(srcPath); os.IsNotExist(srcErr) {
				break
			}
		}
		time.Sleep(100 * time.Millisecond)
	}
	vcodec, acodec, _, dur := probeCodecsAndDuration(t, mp4Path)
	if vcodec != "" {
		t.Fatalf("expected no video stream, got %q", vcodec)
	}
	if acodec != "aac" || dur < 1.0 {
		t.Fatalf("expected aac audio >= 1.0s, got %q (dur=%.3f)", acodec, dur)
	}
	if _, err := os.Stat(srcPath); !os.IsNotExist(err) {
		t.Fatalf("expected source webm deleted after successful auto-convert, stat err=%v", err)
	}
}

func TestMP4ConvertRejectsTraversalAndMissingFFmpeg(t *testing.T) {
	tmp := t.TempDir()
	recDir := filepath.Join(tmp, "recordings")
	if err := os.MkdirAll(filepath.Join(recDir, "class-c"), 0o700); err != nil {
		t.Fatal(err)
	}
	mgr, err := New(filepath.Join(tmp, "data"), filepath.Join(tmp, "groups"), tmp, "admin", "StrongPass123!")
	if err != nil {
		t.Fatal(err)
	}
	defer mgr.Close()
	mgr.SetRecordingsDir(recDir)

	if _, err := mgr.EnqueueMP4Conversion("../bad", "a.webm", false); err == nil {
		t.Fatalf("expected traversal slug rejected")
	}
	if _, err := mgr.EnqueueMP4Conversion("class-c", "../a.webm", false); err == nil {
		t.Fatalf("expected traversal filename rejected")
	}
	if _, err := mgr.EnqueueMP4Conversion("class-c", "already.mp4", false); err == nil {
		t.Fatalf("expected mp4 input rejected")
	}

	// Simulate missing ffmpeg on API endpoint.
	prev := lookPathFFmpeg
	lookPathFFmpeg = func(string) (string, error) { return "", exec.ErrNotFound }
	defer func() { lookPathFFmpeg = prev }()

	src := filepath.Join(recDir, "class-c", "clip.webm")
	if err := os.WriteFile(src, []byte("webm"), 0o600); err != nil {
		t.Fatal(err)
	}
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/admin/api/recordings/class-c/clip.webm/convert-mp4", nil)
	mgr.handleRecordingItem(rec, req, "class-c/clip.webm/convert-mp4")
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 when ffmpeg unavailable, got %d (%s)", rec.Code, strings.TrimSpace(rec.Body.String()))
	}
}
