package diskwriter

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/jech/galene/conn"
	"github.com/jech/galene/group"
	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"
)

type fakeUp struct {
	id       string
	label    string
	userID   string
	username string
}

func (u *fakeUp) AddLocal(conn.Down) error { return nil }
func (u *fakeUp) DelLocal(conn.Down) bool  { return true }
func (u *fakeUp) Id() string               { return u.id }
func (u *fakeUp) Label() string            { return u.label }
func (u *fakeUp) User() (string, string)   { return u.userID, u.username }

type fakeUpTrack struct {
	kind       webrtc.RTPCodecType
	label      string
	codec      webrtc.RTPCodecCapability
	kfRequests atomic.Int32
}

func (ft *fakeUpTrack) AddLocal(conn.DownTrack) error            { return nil }
func (ft *fakeUpTrack) DelLocal(conn.DownTrack) bool             { return true }
func (ft *fakeUpTrack) Kind() webrtc.RTPCodecType                { return ft.kind }
func (ft *fakeUpTrack) Label() string                            { return ft.label }
func (ft *fakeUpTrack) Codec() webrtc.RTPCodecCapability         { return ft.codec }
func (ft *fakeUpTrack) GetPacket(uint16, []byte, bool) uint16    { return 0 }
func (ft *fakeUpTrack) RequestKeyframe() error                   { ft.kfRequests.Add(1); return nil }

func setupTestGroup(t *testing.T) (*group.Group, string) {
	t.Helper()
	tmp := t.TempDir()
	groupsDir := filepath.Join(tmp, "groups")
	recDir := filepath.Join(tmp, "recordings")
	if err := os.MkdirAll(groupsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(recDir, 0o700); err != nil {
		t.Fatal(err)
	}
	prevGroups := group.Directory
	prevRec := Directory
	group.Directory = groupsDir
	Directory = recDir
	t.Cleanup(func() {
		group.Directory = prevGroups
		Directory = prevRec
	})
	desc, _ := json.Marshal(map[string]any{
		"public":          true,
		"allow-recording": true,
	})
	if err := os.WriteFile(filepath.Join(groupsDir, "rec-test.json"), desc, 0o600); err != nil {
		t.Fatal(err)
	}
	g, err := group.Add("rec-test", nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		group.Delete("rec-test")
	})
	return g, filepath.Join(recDir, "rec-test")
}

func makeOpusRTPPacket(t *testing.T, seq uint16, ts uint32, payload []byte) []byte {
	t.Helper()
	p := &rtp.Packet{
		Header: rtp.Header{
			Version:        2,
			PayloadType:    111,
			SequenceNumber: seq,
			Timestamp:      ts,
			SSRC:           0x12345678,
		},
		Payload: payload,
	}
	raw, err := p.Marshal()
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func TestBufferedFileWriteCloserFlushBeforeWriteAt(t *testing.T) {
	p := filepath.Join(t.TempDir(), "patch.bin")
	f, err := os.OpenFile(p, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	bwc := newBufferedFileWriteCloser(f, 256*1024)
	header := []byte("0123456789ABCDEF")
	if _, err := bwc.Write(header); err != nil {
		t.Fatal(err)
	}
	if _, err := bwc.WriteAt([]byte("WXYZ"), 4); err != nil {
		t.Fatal(err)
	}
	if err := bwc.Close(); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	want := []byte("0123WXYZ89ABCDEF")
	if !bytes.Equal(got, want) {
		t.Fatalf("expected %q, got %q (buffered flush overwrote WriteAt)", want, got)
	}
}

func TestCloseNeverReopensOrCreatesOrphanFile(t *testing.T) {
	g, recDir := setupTestGroup(t)
	client, err := New(g)
	if err != nil {
		t.Fatal(err)
	}
	up := &fakeUp{id: "up-1", label: "camera", userID: "u1", username: "teacher"}
	audio := &fakeUpTrack{
		kind:  webrtc.RTPCodecTypeAudio,
		label: "audio",
		codec: webrtc.RTPCodecCapability{MimeType: "audio/opus", ClockRate: 48000, Channels: 2},
	}
	if err := client.PushConn(g, up.id, up, []conn.UpTrack{audio}, ""); err != nil {
		t.Fatal(err)
	}
	client.mu.Lock()
	dc := client.down[up.id]
	client.mu.Unlock()
	if dc == nil || len(dc.tracks) != 1 {
		t.Fatalf("expected 1 disk track")
	}
	dt := dc.tracks[0]

	// Write a few packets so the file is created, then close the client.
	opusFrame := []byte{0xf8, 0xff, 0xfe}
	for i := 0; i < 5; i++ {
		if _, err := dt.Write(makeOpusRTPPacket(t, uint16(100+i), uint32(1000+i*960), opusFrame)); err != nil {
			t.Fatalf("initial write %d failed: %v", i, err)
		}
	}
	if err := client.Close(); err != nil {
		t.Fatal(err)
	}
	readMediaFiles := func() []os.DirEntry {
		all, err := os.ReadDir(recDir)
		if err != nil {
			t.Fatal(err)
		}
		var out []os.DirEntry
		for _, e := range all {
			if !e.IsDir() {
				out = append(out, e)
			}
		}
		return out
	}
	before := readMediaFiles()
	if len(before) != 1 {
		t.Fatalf("expected 1 recording file after close, got %d", len(before))
	}

	// Simulate late RTP packets racing in after DelLocal/Close.
	for i := 5; i < 15; i++ {
		if _, err := dt.Write(makeOpusRTPPacket(t, uint16(100+i), uint32(1000+i*960), opusFrame)); err != nil {
			t.Fatalf("late write %d returned error (should be dropped silently): %v", i, err)
		}
	}
	after := readMediaFiles()
	if len(after) != len(before) {
		t.Fatalf("expected %d files after late packets, got %d", len(before), len(after))
	}
}

func TestPushConnWithEmptyTracksIsSilent(t *testing.T) {
	g, _ := setupTestGroup(t)
	client, err := New(g)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	up := &fakeUp{id: "up-empty", label: "screenshare", userID: "u1", username: "teacher"}
	if err := client.PushConn(g, up.id, up, nil, ""); err != nil {
		t.Fatalf("expected nil error for empty tracks waiting on OnTrack, got %v", err)
	}
}

func TestNewDiskConnRequestsKeyframeImmediately(t *testing.T) {
	g, _ := setupTestGroup(t)
	client, err := New(g)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	up := &fakeUp{id: "up-vid", label: "screenshare", userID: "u1", username: "teacher"}
	video := &fakeUpTrack{
		kind:  webrtc.RTPCodecTypeVideo,
		label: "h",
		codec: webrtc.RTPCodecCapability{MimeType: "video/vp8", ClockRate: 90000},
	}
	if err := client.PushConn(g, up.id, up, []conn.UpTrack{video}, ""); err != nil {
		t.Fatal(err)
	}
	if got := video.kfRequests.Load(); got < 1 {
		t.Fatalf("expected immediate RequestKeyframe on new video diskConn, got %d", got)
	}
}

func TestRecordingWritesSeekableDurationAndCues(t *testing.T) {
	g, recDir := setupTestGroup(t)
	client, err := New(g)
	if err != nil {
		t.Fatal(err)
	}
	up := &fakeUp{id: "up-dur", label: "camera", userID: "u1", username: "teacher"}
	audio := &fakeUpTrack{
		kind:  webrtc.RTPCodecTypeAudio,
		label: "audio",
		codec: webrtc.RTPCodecCapability{MimeType: "audio/opus", ClockRate: 48000, Channels: 2},
	}
	if err := client.PushConn(g, up.id, up, []conn.UpTrack{audio}, ""); err != nil {
		t.Fatal(err)
	}
	client.mu.Lock()
	dt := client.down[up.id].tracks[0]
	client.mu.Unlock()

	opusSilence := []byte{0xf8, 0xff, 0xfe}
	for i := 0; i < 150; i++ {
		if _, err := dt.Write(makeOpusRTPPacket(t, uint16(1+i), uint32(i*960), opusSilence)); err != nil {
			t.Fatalf("write packet %d: %v", i, err)
		}
	}
	if err := client.Close(); err != nil {
		t.Fatal(err)
	}
	allEntries, err := os.ReadDir(recDir)
	if err != nil {
		t.Fatal(err)
	}
	var entries []os.DirEntry
	for _, e := range allEntries {
		if !e.IsDir() {
			entries = append(entries, e)
		}
	}
	if len(entries) != 1 {
		t.Fatalf("expected 1 recorded file, got %d", len(entries))
	}
	webmPath := filepath.Join(recDir, entries[0].Name())
	raw, err := os.ReadFile(webmPath)
	if err != nil {
		t.Fatal(err)
	}
	// Check EBML Cues element ID (0x1C 0x53 0xBB 0x6B) and Duration ID (0x44 0x89) exist.
	if !bytes.Contains(raw, []byte{0x1c, 0x53, 0xbb, 0x6b}) {
		t.Fatalf("recorded WebM missing Cues seek index")
	}
	if !bytes.Contains(raw, []byte{0x44, 0x89}) {
		t.Fatalf("recorded WebM missing Duration header")
	}
	if ffprobe, err := exec.LookPath("ffprobe"); err == nil {
		out, err := exec.Command(ffprobe, "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", webmPath).Output()
		if err != nil {
			t.Fatalf("ffprobe failed: %v", err)
		}
		durStr := strings.TrimSpace(string(out))
		dur, err := strconv.ParseFloat(durStr, 64)
		if err != nil || dur < 2.0 {
			t.Fatalf("expected valid WebM duration >= 2.0s, got %q (err=%v)", durStr, err)
		}
	}
}
