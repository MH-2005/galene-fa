package group

import (
	"net"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"

	"github.com/jech/galene/conn"
)

type tokenTestClient struct {
	id          string
	addr        net.Addr
	tokenID     string
	username    string
	permissions []string
	g           *Group
	kicked      atomic.Bool
}

func (c *tokenTestClient) Id() string                     { return c.id }
func (c *tokenTestClient) Group() *Group                  { return c.g }
func (c *tokenTestClient) Username() string               { return c.username }
func (c *tokenTestClient) Permissions() []string          { return c.permissions }
func (c *tokenTestClient) Data() map[string]interface{}   { return nil }
func (c *tokenTestClient) Addr() net.Addr                 { return c.addr }
func (c *tokenTestClient) Init(u string, p []string)      { c.username = u; c.permissions = p }
func (c *tokenTestClient) TokenID() string                { return c.tokenID }
func (c *tokenTestClient) Joined(group, kind string) error { return nil }
func (c *tokenTestClient) PushConn(*Group, string, conn.Up, []conn.UpTrack, string) error {
	return nil
}
func (c *tokenTestClient) RequestConns(Client, *Group, string) error { return nil }
func (c *tokenTestClient) PushClient(string, string, string, string, []string, map[string]any) error {
	return nil
}
func (c *tokenTestClient) Kick(id string, user *string, message string) error {
	c.kicked.Store(true)
	go DelClient(c)
	return nil
}

func TestTokenTakeoverWithMaxConnsPerIPOne(t *testing.T) {
	prevDir := Directory
	prevIP := maxConnsPerIP.Load()
	Directory = t.TempDir()
	SetMaxConnsPerIP(1)
	defer func() {
		Directory = prevDir
		SetMaxConnsPerIP(int(prevIP))
	}()

	cfg := `{"public":false,"users":{"alice":{"password":"pw","permissions":["message"]}}}`
	if err := os.WriteFile(filepath.Join(Directory, "tok-room.json"), []byte(cfg), 0o600); err != nil {
		t.Fatal(err)
	}
	defer Delete("tok-room")

	ipAddr := &net.TCPAddr{IP: net.ParseIP("198.51.100.10"), Port: 12345}
	c1 := &tokenTestClient{id: "c1", addr: ipAddr, tokenID: "tok-xyz"}
	alice := "alice"
	creds := ClientCredentials{Username: &alice, Password: "pw"}
	g, err := AddClient("tok-room", c1, creds)
	if err != nil {
		t.Fatalf("first join failed: %v", err)
	}
	c1.g = g

	// Second join from same IP with different token must be rejected by maxConnsPerIP=1
	cOther := &tokenTestClient{id: "cOther", addr: ipAddr, tokenID: "tok-other", g: g}
	if _, err := AddClient("tok-room", cOther, creds); err == nil {
		t.Fatalf("expected different token from same IP to hit maxConnsPerIP=1")
	}

	// Second join from same IP with SAME token must succeed and kick c1
	c2 := &tokenTestClient{id: "c2", addr: ipAddr, tokenID: "tok-xyz", g: g}
	if _, err := AddClient("tok-room", c2, creds); err != nil {
		t.Fatalf("same-token takeover failed under maxConnsPerIP=1: %v", err)
	}
	c2.g = g
	if !c1.kicked.Load() {
		t.Fatalf("expected previous session c1 to be kicked on takeover")
	}
	DelClient(c1)
	DelClient(c2)
}
