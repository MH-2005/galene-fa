package admin

import (
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"

	"github.com/jech/galene/conn"
	"github.com/jech/galene/group"
)

type matrixClient struct {
	id    string
	name  string
	perms []string
	addr  net.Addr
	g     *group.Group
}

func (m *matrixClient) Group() *group.Group       { return m.g }
func (m *matrixClient) Addr() net.Addr            { return m.addr }
func (m *matrixClient) Id() string                { return m.id }
func (m *matrixClient) Username() string          { return m.name }
func (m *matrixClient) Init(u string, p []string) { m.name = u; m.perms = p }
func (m *matrixClient) Permissions() []string     { return m.perms }
func (m *matrixClient) Data() map[string]any      { return nil }
func (m *matrixClient) PushConn(*group.Group, string, conn.Up, []conn.UpTrack, string) error {
	return nil
}
func (m *matrixClient) RequestConns(group.Client, *group.Group, string) error { return nil }
func (m *matrixClient) Joined(string, string) error                           { return nil }
func (m *matrixClient) PushClient(string, string, string, string, []string, map[string]any) error {
	return nil
}
func (m *matrixClient) Kick(string, *string, string) error {
	go group.DelClient(m)
	return nil
}

func TestMatrixClassModesEditPublicAndCreatedAt(t *testing.T) {
	mgr, _, _ := newTestManager(t, "admin", "secretpass123")
	defer mgr.Close()

	if mgr.ShowPublicRooms() {
		t.Fatal("expected ShowPublicRooms to default to false")
	}

	r := httptest.NewRequest(http.MethodPost, "https://meet.example.com/admin/api/classes", nil)
	modes := []string{"open", "password", "private"}
	idx := 0
	for _, mode := range modes {
		for _, guestChat := range []bool{true, false} {
			for _, rec := range []bool{true, false} {
				idx++
				slug := fmt.Sprintf("mtx-%s-%d", mode, idx)
				req := classWriteReq{
					Slug:           slug,
					DisplayName:    "کلاس " + slug,
					Public:         true,
					MaxClients:     50,
					AllowRecording: rec,
					AccessMode:     mode,
					GuestPassword:  "RoomPass123",
					GuestChat:      guestChat,
				}
				dto, err := mgr.SaveClass(slug, req, true, r)
				if err != nil {
					t.Fatalf("SaveClass(%s) failed: %v", slug, err)
				}
				defer group.Delete(slug)
				if dto.CreatedAt.IsZero() {
					t.Fatalf("expected CreatedAt on %s", slug)
				}
				origCreated := dto.CreatedAt

				// Edit class and verify CreatedAt stays preserved
				req.DisplayName = "ویرایش‌شده " + slug
				req.GuestPassword = "" // keep existing guest password
				edited, err := mgr.SaveClass(slug, req, false, r)
				if err != nil {
					t.Fatalf("edit SaveClass(%s) failed: %v", slug, err)
				}
				if edited.DisplayName != req.DisplayName {
					t.Fatalf("expected edited name %q, got %q", req.DisplayName, edited.DisplayName)
				}
				if !edited.CreatedAt.Equal(origCreated) {
					t.Fatalf("expected CreatedAt %v preserved, got %v", origCreated, edited.CreatedAt)
				}

				// Lock room and confirm GetPublic excludes it
				if err := mgr.SetClassLock(slug, true, "closed"); err != nil {
					t.Fatalf("SetClassLock(%s): %v", slug, err)
				}
			}
		}
	}

	base, _ := url.Parse("https://meet.example.com")
	for _, st := range group.GetPublic(base) {
		if st.Locked {
			t.Fatalf("locked group %q must not appear in GetPublic()", st.Name)
		}
	}
}

func TestTenConcurrentUsersPerIPLimitAndRecordingCleanup(t *testing.T) {
	mgr, _, _ := newTestManager(t, "admin", "secretpass123")
	defer mgr.Close()

	prevIPCap := group.MaxConnsPerIP()
	group.SetMaxConnsPerIP(4)
	defer group.SetMaxConnsPerIP(prevIPCap)

	slug := "load-10-room"
	r := httptest.NewRequest(http.MethodPost, "https://meet.example.com/admin/api/classes", nil)
	_, err := mgr.SaveClass(slug, classWriteReq{
		Slug:           slug,
		DisplayName:    "اتاق تست ۱۰ کاربر",
		AccessMode:     "open",
		GuestChat:      true,
		AllowRecording: true,
		MaxClients:     100,
	}, true, r)
	if err != nil {
		t.Fatal(err)
	}
	defer group.Delete(slug)

	// Add 10 distinct users (different client IPs: 1 op, 2 presenters, 7 guests)
	var clients []*matrixClient
	opName := "op-user"
	op := &matrixClient{id: "c-op", addr: &net.TCPAddr{IP: net.ParseIP("198.51.100.1")}}
	if g, err := group.AddClient(slug, op, group.ClientCredentials{Username: &opName}); err != nil {
		t.Fatal(err)
	} else {
		op.g = g
		clients = append(clients, op)
	}
	for i := 2; i <= 10; i++ {
		mc := &matrixClient{id: fmt.Sprintf("c-%d", i), addr: &net.TCPAddr{IP: net.ParseIP(fmt.Sprintf("198.51.100.%d", i))}}
		u := fmt.Sprintf("user-%d", i)
		g, err := group.AddClient(slug, mc, group.ClientCredentials{Username: &u})
		if err != nil {
			t.Fatalf("client %d join failed: %v", i, err)
		}
		mc.g = g
		clients = append(clients, mc)
	}
	if got := group.Get(slug).HumanClientCount(); got != 10 {
		t.Fatalf("expected 10 human clients, got %d", got)
	}

	// Verify per-IP cap blocks 5th simultaneous non-op tab from same IP
	sameIP := net.ParseIP("203.0.113.77")
	for i := 1; i <= 4; i++ {
		mc := &matrixClient{id: fmt.Sprintf("ip-%d", i), addr: &net.TCPAddr{IP: sameIP}}
		u := fmt.Sprintf("tab-%d", i)
		g, err := group.AddClient(slug, mc, group.ClientCredentials{Username: &u})
		if err != nil {
			t.Fatalf("same-IP tab %d should be allowed: %v", i, err)
		}
		mc.g = g
		clients = append(clients, mc)
	}
	blocked := &matrixClient{id: "ip-5", addr: &net.TCPAddr{IP: sameIP}}
	u5 := "tab-5"
	if _, err := group.AddClient(slug, blocked, group.ClientCredentials{Username: &u5}); err == nil {
		t.Fatal("expected 5th same-IP non-op tab to be blocked")
	}

	for _, c := range clients {
		group.DelClient(c)
	}

	// Add only a system RECORDING client; DeleteClass(force=false) must treat room as empty and succeed!
	recClient := &matrixClient{id: "rec-sys", name: "RECORDING", perms: []string{"system"}}
	g := group.Get(slug)
	// Simulate recording presence via direct system join
	if _, err := group.AddClient(slug, recClient, group.ClientCredentials{}); err == nil {
		recClient.g = g
	}
	if err := mgr.DeleteClass(slug, false); err != nil {
		t.Fatalf("expected DeleteClass(false) on room with no human users to succeed, got %v", err)
	}
}

func TestBulkImportRowCap(t *testing.T) {
	mgr, _, _ := newTestManager(t, "admin", "secretpass123")
	defer mgr.Close()

	rows := make([]BulkJSONRow, 501)
	for i := range rows {
		rows[i] = BulkJSONRow{
			Username: fmt.Sprintf("u%04d", i),
			Password: "Password1",
			Role:     "message",
		}
	}
	if _, err := mgr.BulkImportRows(rows, nil); err == nil {
		t.Fatal("expected BulkImportRows to reject >500 rows")
	}
}
