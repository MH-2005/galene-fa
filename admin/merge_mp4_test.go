package admin

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/jech/galene/diskwriter"
)

func TestParseRecordingTimestamp(t *testing.T) {
	ts1, ok1 := parseRecordingTimestamp("2026-12-31T14:28:29.060-mh.webm")
	if !ok1 || ts1.Second() != 29 || ts1.Nanosecond()/1e6 != 60 {
		t.Fatalf("linux timestamp parse failed: %v (ok=%v)", ts1, ok1)
	}
	ts2, ok2 := parseRecordingTimestamp("2026-12-31T14-28-29-086-علیرضا شیرازی.webm")
	if !ok2 || ts2.Second() != 29 || ts2.Nanosecond()/1e6 != 86 {
		t.Fatalf("windows/persian timestamp parse failed: %v (ok=%v)", ts2, ok2)
	}
	if _, ok := parseRecordingTimestamp("session-2026-12-31.mp4"); ok {
		t.Fatalf("expected non-track filename not to match")
	}
}

func TestMergeRecordingsProducesSingleCompositeMP4(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("ffmpeg not installed")
	}
	tmp := t.TempDir()
	recDir := filepath.Join(tmp, "recordings")
	groupDir := filepath.Join(recDir, "class-mix")
	if err := os.MkdirAll(groupDir, 0o700); err != nil {
		t.Fatal(err)
	}
	mgr, err := New(filepath.Join(tmp, "data"), filepath.Join(tmp, "groups"), tmp, "admin", "StrongPass123!")
	if err != nil {
		t.Fatal(err)
	}
	defer mgr.Close()
	mgr.SetRecordingsDir(recDir)

	camFile := "2026-12-31T14-28-29-000-mh.webm"
	guestFile := "2026-12-31T14-28-29-500-alireza.webm"
	stageFile := "2026-12-31T14-28-30-000-mh.webm"
	makeTestWebM(t, filepath.Join(groupDir, camFile), true, true)
	makeTestWebM(t, filepath.Join(groupDir, guestFile), false, true)
	makeTestWebM(t, filepath.Join(groupDir, stageFile), true, false)

	tracks := []diskwriter.SessionTrack{
		{Filename: camFile, Username: "mh", StreamLabel: "camera", HasAudio: true, HasVideo: true, OffsetMs: 0, DurationMs: 1500},
		{Filename: guestFile, Username: "alireza", StreamLabel: "camera", HasAudio: true, HasVideo: false, OffsetMs: 500, DurationMs: 1500},
		{Filename: stageFile, Username: "mh", StreamLabel: "screenshare", HasAudio: false, HasVideo: true, OffsetMs: 1000, DurationMs: 1500},
	}

	outName, err := mgr.EnqueueSessionMerge("class-mix", "test-mix-01", tracks, false)
	if err != nil {
		t.Fatal(err)
	}
	if outName != "session-test-mix-01.mp4" {
		t.Fatalf("unexpected output name: %q", outName)
	}
	deadline := time.Now().Add(45 * time.Second)
	var st mergeJobState
	for time.Now().Before(deadline) {
		st = mgr.mergeStateFor("class-mix")
		if st.Status == "done" || st.Status == "failed" {
			break
		}
		time.Sleep(150 * time.Millisecond)
	}
	if st.Status != "done" {
		t.Fatalf("expected merge done, got %q (err=%q)", st.Status, st.ErrMsg)
	}
	outPath := filepath.Join(groupDir, outName)
	vcodec, acodec, pixFmt, dur := probeCodecsAndDuration(t, outPath)
	if vcodec != "h264" || pixFmt != "yuv420p" {
		t.Fatalf("expected h264 yuv420p video, got %q %q", vcodec, pixFmt)
	}
	if acodec != "aac" {
		t.Fatalf("expected aac mixed audio, got %q", acodec)
	}
	if dur < 2.2 {
		t.Fatalf("expected composite duration >= 2.2s (offset 1s + 1.5s), got %.3f", dur)
	}
	raw, err := os.ReadFile(outPath)
	if err != nil {
		t.Fatal(err)
	}
	moovIdx := bytes.Index(raw, []byte("moov"))
	mdatIdx := bytes.Index(raw, []byte("mdat"))
	if moovIdx < 0 || mdatIdx < 0 || moovIdx > mdatIdx {
		t.Fatalf("expected +faststart moov before mdat (moov=%d mdat=%d)", moovIdx, mdatIdx)
	}
}

func TestMergeRecordingsRejectsInvalidInputs(t *testing.T) {
	tmp := t.TempDir()
	recDir := filepath.Join(tmp, "recordings")
	if err := os.MkdirAll(filepath.Join(recDir, "class-m"), 0o700); err != nil {
		t.Fatal(err)
	}
	mgr, err := New(filepath.Join(tmp, "data"), filepath.Join(tmp, "groups"), tmp, "admin", "StrongPass123!")
	if err != nil {
		t.Fatal(err)
	}
	defer mgr.Close()
	mgr.SetRecordingsDir(recDir)

	if _, err := mgr.EnqueueManualMerge("class-m", nil); err == nil {
		t.Fatalf("expected empty file list rejected")
	}
	if _, err := mgr.EnqueueManualMerge("class-m", []string{"../evil.webm"}); err == nil {
		t.Fatalf("expected path traversal rejected")
	}
}
