package diskwriter

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/jech/galene/conn"
	"github.com/pion/webrtc/v4"
)

func TestSessionManifestCapturesMultipleStreamsAndCallsHook(t *testing.T) {
	g, recDir := setupTestGroup(t)

	var (
		mu       sync.Mutex
		gotGroup string
		gotID    string
		gotTrks  []SessionTrack
		doneCh   = make(chan struct{}, 1)
	)
	prevHook := OnSessionClosed
	OnSessionClosed = func(groupName, sessionID string, tracks []SessionTrack) {
		mu.Lock()
		gotGroup = groupName
		gotID = sessionID
		gotTrks = append([]SessionTrack(nil), tracks...)
		mu.Unlock()
		select {
		case doneCh <- struct{}{}:
		default:
		}
	}
	t.Cleanup(func() { OnSessionClosed = prevHook })

	client, err := New(g)
	if err != nil {
		t.Fatal(err)
	}
	camUp := &fakeUp{id: "up-cam", label: "camera", userID: "u1", username: "mh"}
	camAudio := &fakeUpTrack{
		kind:  webrtc.RTPCodecTypeAudio,
		label: "audio",
		codec: webrtc.RTPCodecCapability{MimeType: "audio/opus", ClockRate: 48000, Channels: 2},
	}
	if err := client.PushConn(g, camUp.id, camUp, []conn.UpTrack{camAudio}, ""); err != nil {
		t.Fatal(err)
	}
	client.mu.Lock()
	dt1 := client.down[camUp.id].tracks[0]
	client.mu.Unlock()
	opusFrame := []byte{0xf8, 0xff, 0xfe}
	for i := 0; i < 4; i++ {
		if _, err := dt1.Write(makeOpusRTPPacket(t, uint16(1+i), uint32(i*960), opusFrame)); err != nil {
			t.Fatal(err)
		}
	}

	time.Sleep(40 * time.Millisecond)

	guestUp := &fakeUp{id: "up-guest", label: "screenshare", userID: "u2", username: "علیرضا شیرازی"}
	guestAudio := &fakeUpTrack{
		kind:  webrtc.RTPCodecTypeAudio,
		label: "audio",
		codec: webrtc.RTPCodecCapability{MimeType: "audio/opus", ClockRate: 48000, Channels: 2},
	}
	if err := client.PushConn(g, guestUp.id, guestUp, []conn.UpTrack{guestAudio}, ""); err != nil {
		t.Fatal(err)
	}
	client.mu.Lock()
	dt2 := client.down[guestUp.id].tracks[0]
	client.mu.Unlock()
	for i := 0; i < 4; i++ {
		if _, err := dt2.Write(makeOpusRTPPacket(t, uint16(10+i), uint32(i*960), opusFrame)); err != nil {
			t.Fatal(err)
		}
	}

	if err := client.Close(); err != nil {
		t.Fatal(err)
	}
	select {
	case <-doneCh:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for OnSessionClosed hook")
	}

	mu.Lock()
	defer mu.Unlock()
	if gotGroup != g.Name() || gotID == "" {
		t.Fatalf("unexpected hook metadata: group=%q id=%q", gotGroup, gotID)
	}
	if len(gotTrks) != 2 {
		t.Fatalf("expected 2 session tracks, got %d (%+v)", len(gotTrks), gotTrks)
	}
	manifestPath := filepath.Join(recDir, ".sessions", gotID+".json")
	raw, err := os.ReadFile(manifestPath)
	if err != nil {
		t.Fatalf("manifest missing at %s: %v", manifestPath, err)
	}
	var m SessionManifest
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatalf("invalid manifest JSON: %v", err)
	}
	if len(m.Tracks) != 2 {
		t.Fatalf("expected 2 manifest tracks, got %d", len(m.Tracks))
	}
	var sawCam, sawStage bool
	for _, tr := range m.Tracks {
		if tr.StreamLabel == "camera" && tr.Username == "mh" && tr.HasAudio {
			sawCam = true
		}
		if tr.StreamLabel == "screenshare" && tr.Username == "علیرضا شیرازی" && tr.OffsetMs >= 20 {
			sawStage = true
		}
	}
	if !sawCam || !sawStage {
		t.Fatalf("unexpected tracks in manifest: %+v", m.Tracks)
	}
}
