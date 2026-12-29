package group

import (
	"os"
	"path/filepath"
	"testing"
)

func TestAutoLockAndChatModes(t *testing.T) {
	prevDir := Directory
	Directory = t.TempDir()
	defer func() { Directory = prevDir }()

	cfg := `{
		"public": false,
		"autolock": true,
		"chatMode": "mods-only",
		"users": {
			"op1": {"password": "pw", "permissions": ["op", "message"]},
			"stu1": {"password": "pw", "permissions": ["message"]}
		}
	}`
	if err := os.WriteFile(filepath.Join(Directory, "chat-lock-room.json"), []byte(cfg), 0o600); err != nil {
		t.Fatal(err)
	}
	defer Delete("chat-lock-room")

	opUser := "op1"
	stuUser := "stu1"
	opC := &tokenTestClient{id: "op-1", tokenID: ""}
	stuC := &tokenTestClient{id: "stu-1", tokenID: ""}

	g, err := AddClient("chat-lock-room", opC, ClientCredentials{Username: &opUser, Password: "pw"})
	if err != nil {
		t.Fatal(err)
	}
	opC.g = g
	if _, err := AddClient("chat-lock-room", stuC, ClientCredentials{Username: &stuUser, Password: "pw"}); err != nil {
		t.Fatal(err)
	}
	stuC.g = g

	if got := g.EffectiveChatMode(); got != "mods-only" {
		t.Fatalf("expected default chatMode=mods-only, got %s", got)
	}
	if ops := g.GetOps(); len(ops) != 1 || ops[0].Id() != "op-1" {
		t.Fatalf("expected 1 op (op-1), got %v", ops)
	}

	// Switch session override to closed -> chatLocked synced, then back to public -> chatLocked cleared
	g.UpdateData(map[string]any{"chatMode": "closed"})
	if locked, _ := g.Data()["chatLocked"].(bool); !locked {
		t.Fatalf("expected chatLocked=true in closed mode")
	}
	g.UpdateData(map[string]any{"chatMode": "public"})
	rd := g.ResolvedData()
	if rd["chatMode"] != "public" {
		t.Fatalf("expected resolved chatMode=public, got %v", rd)
	}
	if _, exists := rd["chatLocked"]; exists {
		t.Fatalf("expected chatLocked deleted after leaving closed mode, got %v", rd)
	}

	// Removing last operator must trigger autolock cleanly outside g.mu
	DelClient(opC)
	if locked, _ := g.Locked(); !locked {
		t.Fatalf("expected autolock to lock group after last op leaves")
	}
	DelClient(stuC)
}
