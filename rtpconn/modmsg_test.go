package rtpconn

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/jech/galene/group"
	"github.com/jech/galene/unbounded"
)

func newTestWebClient(id string) *webClient {
	return &webClient{
		id:      id,
		writeCh: make(chan interface{}, 32),
		done:    make(chan struct{}),
		actions: unbounded.New[any](),
	}
}

func drainMessages(ch chan interface{}) []clientMessage {
	var out []clientMessage
	for {
		select {
		case item := <-ch:
			if cm, ok := item.(clientMessage); ok {
				out = append(out, cm)
			}
		default:
			return out
		}
	}
}

func TestModeratorInboxRoutingAndChatModeEnforcement(t *testing.T) {
	prevDir := group.Directory
	group.Directory = t.TempDir()
	defer func() { group.Directory = prevDir }()

	cfg := `{
		"public": false,
		"chatMode": "mods-only",
		"users": {
			"op1": {"password": "pw", "permissions": ["op", "message"]},
			"op2": {"password": "pw", "permissions": ["op", "message"]},
			"pres1": {"password": "pw", "permissions": ["present", "message"]},
			"stu1": {"password": "pw", "permissions": ["message"]},
			"stu2": {"password": "pw", "permissions": ["message"]}
		}
	}`
	if err := os.WriteFile(filepath.Join(group.Directory, "modbox-test.json"), []byte(cfg), 0o600); err != nil {
		t.Fatal(err)
	}
	defer group.Delete("modbox-test")
	defer clearModInbox("modbox-test")

	join := func(id, uname string) *webClient {
		wc := newTestWebClient(id)
		u := uname
		g, err := group.AddClient("modbox-test", wc, group.ClientCredentials{Username: &u, Password: "pw"})
		if err != nil {
			t.Fatalf("join %s failed: %v", uname, err)
		}
		wc.group = g
		return wc
	}

	op1 := join("op1-id", "op1")
	op2 := join("op2-id", "op2")
	pres := join("pres-id", "pres1")
	stu1 := join("stu1-id", "stu1")
	stu2 := join("stu2-id", "stu2")
	defer func() {
		for _, c := range []*webClient{op1, op2, pres, stu1, stu2} {
			group.DelClient(c)
		}
	}()

	// Clear join notifications
	for _, c := range []*webClient{op1, op2, pres, stu1, stu2} {
		drainMessages(c.writeCh)
	}

	// 1. Public chat from student in mods-only mode must be blocked (writes error to sender, never broadcasts)
	if err := handleClientMessage(stu1, clientMessage{
		Type: "chat", Source: stu1.id, Value: "public spam",
	}); err != nil {
		t.Fatalf("unexpected fatal error: %v", err)
	}
	stu1Errs := drainMessages(stu1.writeCh)
	if len(stu1Errs) != 1 || stu1Errs[0].Type != "usermessage" || stu1Errs[0].Kind != "error" {
		t.Fatalf("expected error message to stu1 for blocked public chat, got %+v", stu1Errs)
	}
	if len(drainMessages(stu2.writeCh)) != 0 || len(drainMessages(op1.writeCh)) != 0 {
		t.Fatalf("blocked public chat must not broadcast")
	}

	// 2. Peer-to-peer direct chat from student to another student in mods-only mode must be blocked
	if err := handleClientMessage(stu1, clientMessage{
		Type: "chat", Source: stu1.id, Dest: stu2.id, Value: "hi peer",
	}); err != nil {
		t.Fatalf("unexpected fatal error: %v", err)
	}
	stu1Errs = drainMessages(stu1.writeCh)
	if len(stu1Errs) != 1 || stu1Errs[0].Type != "usermessage" || stu1Errs[0].Kind != "error" {
		t.Fatalf("expected error message to stu1 for blocked peer DM, got %+v", stu1Errs)
	}
	if len(drainMessages(stu2.writeCh)) != 0 {
		t.Fatalf("blocked peer DM must not reach stu2")
	}

	// 3. Private modmsg from stu1 must reach op1, op2, and stu1 ONLY (NOT pres or stu2!)
	if err := handleClientMessage(stu1, clientMessage{
		Type: "usermessage", Kind: "modmsg", Source: stu1.id, Value: map[string]any{"text": "صدای استاد ضعیف است"},
	}); err != nil {
		t.Fatalf("modmsg failed: %v", err)
	}
	if len(drainMessages(op1.writeCh)) != 1 || len(drainMessages(op2.writeCh)) != 1 || len(drainMessages(stu1.writeCh)) != 1 {
		t.Fatalf("expected op1, op2, and sender stu1 to receive modmsg")
	}
	if leaked := drainMessages(pres.writeCh); len(leaked) != 0 {
		t.Fatalf("LEAK: presenter without op received modmsg: %+v", leaked)
	}
	if leaked := drainMessages(stu2.writeCh); len(leaked) != 0 {
		t.Fatalf("LEAK: stu2 received stu1 modmsg: %+v", leaked)
	}

	// 4. Non-op cannot send modreply
	if err := handleClientMessage(pres, clientMessage{
		Type: "usermessage", Kind: "modreply", Source: pres.id, Dest: stu1.id, Value: map[string]any{"text": "fake"},
	}); err != nil {
		t.Fatalf("unexpected fatal error: %v", err)
	}
	presErrs := drainMessages(pres.writeCh)
	if len(presErrs) != 1 || presErrs[0].Type != "usermessage" || presErrs[0].Kind != "error" {
		t.Fatalf("expected error message denying non-op modreply, got %+v", presErrs)
	}

	// 5. op1 reply reaches stu1, op1, op2 (NOT pres or stu2) with responderName=op1
	if err := handleClientMessage(op1, clientMessage{
		Type: "usermessage", Kind: "modreply", Source: op1.id, Dest: stu1.id, Value: map[string]any{"text": "بررسی شد"},
	}); err != nil {
		t.Fatalf("modreply failed: %v", err)
	}
	op2Msgs := drainMessages(op2.writeCh)
	stu1Msgs := drainMessages(stu1.writeCh)
	if len(op2Msgs) != 1 || len(stu1Msgs) != 1 || len(drainMessages(op1.writeCh)) != 1 {
		t.Fatalf("expected shared op thread reply on op1, op2, stu1")
	}
	if len(drainMessages(pres.writeCh)) != 0 || len(drainMessages(stu2.writeCh)) != 0 {
		t.Fatalf("LEAK: modreply reached unauthorized attendee")
	}
	if val, ok := op2Msgs[0].Value.(modMessageRecord); !ok || val.ResponderName != "op1" {
		t.Fatalf("expected ResponderName=op1, got %+v", op2Msgs[0].Value)
	}

	// 6. Public chat history must NOT contain any private modmsg/modreply
	if hist := op1.group.GetChatHistory(); len(hist) != 0 {
		t.Fatalf("private messages leaked into public chat history: %+v", hist)
	}

	// 7. requestStream on unknown/closed stream must return nil (not close WebSocket)
	if err := handleClientMessage(stu1, clientMessage{
		Type: "requestStream", Id: "closed-stream-id", Request: []any{"audio"},
	}); err != nil {
		t.Fatalf("expected requestStream for closed stream to return nil, got %v", err)
	}
	_ = time.Second
}
