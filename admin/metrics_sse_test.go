package admin

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestMetricsAuthAndPrometheusFormat(t *testing.T) {
	mgr, _ := setupBugfixMgr(t)
	defer mgr.Close()
	mh := mgr.MetricsHandler()

	// Remote unauthenticated request -> 401
	rRemote := httptest.NewRequest(http.MethodGet, "/metrics", nil)
	rRemote.RemoteAddr = "203.0.113.5:12345"
	wRemote := httptest.NewRecorder()
	mh.ServeHTTP(wRemote, rRemote)
	if wRemote.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 for unauthenticated remote /metrics, got %d", wRemote.Code)
	}

	// Remote request with valid Bearer token -> 200
	t.Setenv("GALENE_METRICS_TOKEN", "secret-prom-token")
	rTok := httptest.NewRequest(http.MethodGet, "/metrics", nil)
	rTok.RemoteAddr = "203.0.113.5:12345"
	rTok.Header.Set("Authorization", "Bearer secret-prom-token")
	wTok := httptest.NewRecorder()
	mh.ServeHTTP(wTok, rTok)
	if wTok.Code != http.StatusOK {
		t.Fatalf("expected 200 with valid metrics token, got %d", wTok.Code)
	}

	// Loopback request -> 200 with expected Prometheus gauges
	rLocal := httptest.NewRequest(http.MethodGet, "/metrics", nil)
	rLocal.RemoteAddr = "127.0.0.1:4444"
	wLocal := httptest.NewRecorder()
	mh.ServeHTTP(wLocal, rLocal)
	if wLocal.Code != http.StatusOK {
		t.Fatalf("expected 200 for loopback /metrics, got %d", wLocal.Code)
	}
	body := wLocal.Body.String()
	for _, metric := range []string{
		"fastroom_clients_online",
		"fastroom_global_max_clients",
		"fastroom_rooms_active",
		"fastroom_publishers_active",
		"fastroom_up_streams",
		"fastroom_go_goroutines",
		"fastroom_go_mem_alloc_bytes",
		"fastroom_uptime_seconds",
	} {
		if !strings.Contains(body, metric) {
			t.Fatalf("missing metric %q in /metrics output:\n%s", metric, body)
		}
	}
}

func TestAdminEventsSSEInitialFrame(t *testing.T) {
	mgr, _ := setupBugfixMgr(t)
	defer mgr.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	req := httptest.NewRequest(http.MethodGet, "/admin/api/events", nil).WithContext(ctx)
	w := httptest.NewRecorder()
	mgr.handleEvents(w, req)

	if ct := w.Header().Get("Content-Type"); !strings.Contains(ct, "text/event-stream") {
		t.Fatalf("expected text/event-stream Content-Type, got %q", ct)
	}
	if !strings.Contains(w.Body.String(), "data: {") || !strings.Contains(w.Body.String(), `"totalClients"`) {
		t.Fatalf("expected initial SSE JSON frame, got %q", w.Body.String())
	}
}
