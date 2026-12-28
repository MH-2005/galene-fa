package group

import (
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/jech/galene/conn"
)

type capDummyClient struct {
	id       string
	username string
	perms    []string
	group    *Group
	data     map[string]interface{}
}

func (c *capDummyClient) Group() *Group                    { return c.group }
func (c *capDummyClient) Addr() net.Addr                   { return nil }
func (c *capDummyClient) Id() string                       { return c.id }
func (c *capDummyClient) Username() string                 { return c.username }
func (c *capDummyClient) Init(u string, p []string)        { c.username = u; c.perms = p }
func (c *capDummyClient) Permissions() []string            { return c.perms }
func (c *capDummyClient) Data() map[string]interface{}     { return c.data }
func (c *capDummyClient) PushConn(*Group, string, conn.Up, []conn.UpTrack, string) error {
	return nil
}
func (c *capDummyClient) RequestConns(Client, *Group, string) error { return nil }
func (c *capDummyClient) Joined(string, string) error               { return nil }
func (c *capDummyClient) PushClient(string, string, string, string, []string, map[string]interface{}) error {
	return nil
}
func (c *capDummyClient) Kick(string, *string, string) error { return nil }

func TestGlobalCapacityGuardrailAndOpBypass(t *testing.T) {
	oldDir := Directory
	tmp := t.TempDir()
	Directory = tmp
	t.Cleanup(func() {
		Directory = oldDir
		SetGlobalMaxClients(0)
	})

	roomJSON := `{
		"users": {
			"opuser": {"password": "pw", "permissions": "op"}
		},
		"wildcard-user": {"password": {"type": "wildcard"}, "permissions": "message"}
	}`
	if err := os.WriteFile(filepath.Join(tmp, "cap-a.json"), []byte(roomJSON), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(tmp, "cap-b.json"), []byte(roomJSON), 0644); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		Delete("cap-a")
		Delete("cap-b")
	})

	baseCount := TotalClients()
	SetGlobalMaxClients(baseCount + 2)

	g1 := &capDummyClient{id: "cap-g1"}
	g1Group, err := AddClient("cap-a", g1, ClientCredentials{Username: strPtr("علی"), Password: ""})
	if err != nil {
		t.Fatalf("guest 1 should join: %v", err)
	}
	g1.group = g1Group
	defer func() {
		if g1.group != nil {
			DelClient(g1)
			g1.group = nil
		}
	}()

	g2 := &capDummyClient{id: "cap-g2"}
	g2Group, err := AddClient("cap-b", g2, ClientCredentials{Username: strPtr("مریم"), Password: ""})
	if err != nil {
		t.Fatalf("guest 2 in second room should join: %v", err)
	}
	g2.group = g2Group
	defer func() {
		if g2.group != nil {
			DelClient(g2)
			g2.group = nil
		}
	}()

	if got := TotalClients(); got != baseCount+2 {
		t.Fatalf("expected totalClients=%d, got %d", baseCount+2, got)
	}

	// 3rd non-op guest must be rejected with Persian message
	g3 := &capDummyClient{id: "cap-g3"}
	_, err = AddClient("cap-a", g3, ClientCredentials{Username: strPtr("سارا"), Password: ""})
	if err == nil {
		t.Fatal("expected 3rd guest to be rejected by global cap")
	}
	if !strings.Contains(err.Error(), "ظرفیت کل سرور تکمیل است") {
		t.Fatalf("unexpected error message: %v", err)
	}

	// Operator MUST bypass global capacity guardrail
	op := &capDummyClient{id: "cap-op1"}
	opGroup, err := AddClient("cap-a", op, ClientCredentials{Username: strPtr("opuser"), Password: "pw"})
	if err != nil {
		t.Fatalf("operator must bypass global cap: %v", err)
	}
	op.group = opGroup
	defer func() {
		if op.group != nil {
			DelClient(op)
			op.group = nil
		}
	}()

	// System recording client must NOT count toward attendee total
	sys := &capDummyClient{id: "cap-rec", username: "RECORDING", perms: []string{"system"}}
	sysGroup, err := AddClient("cap-a", sys, ClientCredentials{})
	if err != nil {
		t.Fatalf("system client should join: %v", err)
	}
	sys.group = sysGroup
	defer func() {
		if sys.group != nil {
			DelClient(sys)
			sys.group = nil
		}
	}()

	if got := TotalClients(); got != baseCount+3 {
		t.Fatalf("expected system client excluded (total=%d), got %d", baseCount+3, got)
	}

	// Remove g1 and op -> capacity frees up for g3
	DelClient(g1)
	g1.group = nil
	DelClient(op)
	op.group = nil

	g3Group, err := AddClient("cap-a", g3, ClientCredentials{Username: strPtr("سارا"), Password: ""})
	if err != nil {
		t.Fatalf("guest 3 should join after space freed: %v", err)
	}
	g3.group = g3Group
	DelClient(g3)
	g3.group = nil
}

func strPtr(s string) *string { return &s }
