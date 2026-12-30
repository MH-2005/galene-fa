package group

import (
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/jech/galene/conn"
)

type syncKickClient struct {
	id, username string
	g            *Group
	kicked       chan struct{}
}

func (s *syncKickClient) Group() *Group                                   { return s.g }
func (s *syncKickClient) Id() string                                      { return s.id }
func (s *syncKickClient) Username() string                                { return s.username }
func (s *syncKickClient) Init(string, []string)                           {}
func (s *syncKickClient) Permissions() []string                           { return []string{"system"} }
func (s *syncKickClient) Data() map[string]any                            { return nil }
func (s *syncKickClient) PushClient(string, string, string, string, []string, map[string]any) error {
	return nil
}
func (s *syncKickClient) RequestConns(Client, *Group, string) error { return nil }
func (s *syncKickClient) Close() error                              { return nil }
func (s *syncKickClient) Addr() net.Addr                            { return nil }
func (s *syncKickClient) Joined(string, string) error               { return nil }
func (s *syncKickClient) PushConn(*Group, string, conn.Up, []conn.UpTrack, string) error {
	return nil
}
func (s *syncKickClient) Kick(string, *string, string) error {
	// Mirrors diskwriter.Client.Kick calling DelClient synchronously
	DelClient(s)
	select {
	case <-s.kicked:
	default:
		close(s.kicked)
	}
	return nil
}

func TestShutdownNoDeadlockWithSyncKickClient(t *testing.T) {
	oldDir := Directory
	Directory = t.TempDir()
	defer func() { Directory = oldDir }()

	if err := os.WriteFile(filepath.Join(Directory, "dl-room.json"), []byte(`{"public":true}`), 0644); err != nil {
		t.Fatal(err)
	}
	g, err := Add("dl-room", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer Delete("dl-room")

	fc := &syncKickClient{id: "rec-sync-1", username: "RECORDING", g: g, kicked: make(chan struct{})}
	if _, err := AddClient("dl-room", fc, ClientCredentials{}); err != nil {
		t.Fatal(err)
	}

	done := make(chan struct{})
	go func() {
		defer close(done)
		Shutdown("shutting down")
	}()

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("g.Shutdown deadlocked with client calling DelClient synchronously in Kick")
	}
	if g.ClientCount() != 0 {
		t.Fatalf("expected 0 clients after Shutdown, got %d", g.ClientCount())
	}
}
