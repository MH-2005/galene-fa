package admin

import (
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/jech/galene/conn"
	"github.com/jech/galene/group"
)

type fakeRecClient struct {
	id, username string
	perms        []string
	g            *group.Group
}

func (f *fakeRecClient) Group() *group.Group                                   { return f.g }
func (f *fakeRecClient) Id() string                                            { return f.id }
func (f *fakeRecClient) Username() string                                      { return f.username }
func (f *fakeRecClient) Init(string, []string)                                 {}
func (f *fakeRecClient) Permissions() []string                                 { return f.perms }
func (f *fakeRecClient) Data() map[string]any                                  { return nil }
func (f *fakeRecClient) PushClient(string, string, string, string, []string, map[string]any) error {
	return nil
}
func (f *fakeRecClient) RequestConns(group.Client, *group.Group, string) error { return nil }
func (f *fakeRecClient) Close() error                                          { return nil }
func (f *fakeRecClient) Kick(string, *string, string) error                    { return nil }
func (f *fakeRecClient) Addr() net.Addr                                        { return nil }
func (f *fakeRecClient) Joined(string, string) error                           { return nil }
func (f *fakeRecClient) PushConn(*group.Group, string, conn.Up, []conn.UpTrack, string) error {
	return nil
}

func TestClearAttendanceAllKeepsActiveUsers(t *testing.T) {
	mgr, _ := setupBugfixMgr(t)
	defer mgr.Close()

	mgr.RecordClientEvent("join", "class-a", "c-old", "قدیمی", []string{"message"})
	mgr.RecordClientEvent("leave", "class-a", "c-old", "قدیمی", []string{"message"})
	mgr.RecordClientEvent("join", "class-a", "c-live", "زنده", []string{"message"})

	if err := mgr.ClearAttendance(""); err != nil {
		t.Fatal(err)
	}
	// Completed record removed; active user kept so their subsequent leave is recorded
	rows := mgr.ListAttendance("", "")
	if len(rows) != 1 || rows[0].ClientID != "c-live" || !rows[0].Active {
		t.Fatalf("expected active record preserved on ClearAttendance(\"\"), got %+v", rows)
	}
	mgr.RecordClientEvent("leave", "class-a", "c-live", "زنده", []string{"message"})
	rows2 := mgr.ListAttendance("", "")
	if len(rows2) != 1 || rows2[0].Active || rows2[0].LeftAt == nil {
		t.Fatalf("expected active user's leave to be logged after ClearAttendance(\"\"), got %+v", rows2)
	}
}

func TestAttendanceBatchedFlushOnShutdown(t *testing.T) {
	mgr, _ := setupBugfixMgr(t)
	mgr.RecordClientEvent("join", "class-a", "c1", "علی", []string{"message"})
	mgr.RecordClientEvent("leave", "class-a", "c1", "علی", []string{"message"})

	// Leave must NOT write synchronously on every event
	if _, err := os.Stat(mgr.attendancePath()); !os.IsNotExist(err) {
		t.Fatalf("expected attendance leave not to synchronously fsync immediately")
	}
	// FlushAttendance (and Close) persists cleanly
	if err := mgr.FlushAttendance(); err != nil {
		t.Fatalf("FlushAttendance failed: %v", err)
	}
	if _, err := os.Stat(mgr.attendancePath()); err != nil {
		t.Fatalf("expected attendance.json after FlushAttendance, got %v", err)
	}
	mgr.Close()
}

func TestCreateInviteValidatesRoomAndExistingUserWhenUnloaded(t *testing.T) {
	mgr, _ := setupBugfixMgr(t)
	req := httptest.NewRequest(http.MethodPost, "/admin/api/invites", nil)

	// Missing class must return ErrNotFound
	if _, err := mgr.CreateInvite(inviteCreateReq{Group: "no-such-room", Role: "message", ExpiresHours: 2}, req); err == nil {
		t.Fatalf("expected error creating invite for non-existent class")
	}

	// Create class with user "teacher", then evict from memory
	if _, err := mgr.SaveClass("room-inv", classWriteReq{Slug: "room-inv", DisplayName: "Inv", AccessMode: "private"}, true, req); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.CreateUser(userWriteReq{
		Username: "teacher", DisplayName: "Teacher", Password: "Password1",
		DefaultRole: "op", Classes: map[string]string{"room-inv": "op"},
	}); err != nil {
		t.Fatal(err)
	}
	group.Delete("room-inv")
	defer group.Delete("room-inv")

	// Must still reject duplicate username even when room is unloaded
	if _, err := mgr.CreateInvite(inviteCreateReq{Group: "room-inv", Username: "teacher", Role: "message", ExpiresHours: 2}, req); err == nil {
		t.Fatalf("expected duplicate username rejected even when room is unloaded")
	}
}

func TestDeleteRecordingBlockedWhileRoomRecording(t *testing.T) {
	mgr, _ := setupBugfixMgr(t)
	recDir := t.TempDir()
	mgr.SetRecordingsDir(recDir)
	req := httptest.NewRequest(http.MethodPost, "/admin/api/classes", nil)
	if _, err := mgr.SaveClass("rec-live", classWriteReq{Slug: "rec-live", DisplayName: "Rec", AccessMode: "open"}, true, req); err != nil {
		t.Fatal(err)
	}
	defer group.Delete("rec-live")

	subDir := filepath.Join(recDir, "rec-live")
	if err := os.MkdirAll(subDir, 0755); err != nil {
		t.Fatal(err)
	}
	fpath := filepath.Join(subDir, "active.webm")
	if err := os.WriteFile(fpath, []byte("recording-in-progress"), 0644); err != nil {
		t.Fatal(err)
	}
	// Simulate active RECORDING system client in room
	g, err := group.Add("rec-live", nil)
	if err != nil {
		t.Fatal(err)
	}
	fc := &fakeRecClient{id: "rec-sys-1", username: "RECORDING", perms: []string{"system"}, g: g}
	if _, err := group.AddClient("rec-live", fc, group.ClientCredentials{}); err != nil {
		t.Fatal(err)
	}
	defer group.DelClient(fc)

	time.Sleep(5 * time.Millisecond)
	// RecordClientEvent must not block; also verify TestDeleteRecordingBlockedWhileRoomRecording returns ErrConflict
	if err := mgr.DeleteRecording("rec-live", "active.webm"); err == nil {
		t.Fatalf("expected DeleteRecording to reject deletion while class is actively recording")
	}
	if _, err := os.Stat(fpath); err != nil {
		t.Fatalf("expected recording file to remain untouched while recording is active")
	}
}
