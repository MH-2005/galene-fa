package admin

import (
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"runtime"
	"strings"
	"time"

	"github.com/jech/galene/group"
)

type dashboardRoomSummary struct {
	Slug        string    `json:"slug"`
	DisplayName string    `json:"displayName"`
	Online      int       `json:"online"`
	MaxClients  int       `json:"maxClients"`
	Publishers  int       `json:"publishers"`
	Recording   bool      `json:"recording"`
	Locked      bool      `json:"locked"`
	JoinURL     string    `json:"joinUrl"`
	CreatedAt   time.Time `json:"createdAt"`
}

func (m *Manager) dashboardSnapshot(r *http.Request) (map[string]any, string, error) {
	classes, err := m.ListClasses(r)
	if err != nil {
		return nil, "", err
	}
	settings := m.Settings()
	totalPubs := 0
	totalStreams := 0
	rooms := make([]dashboardRoomSummary, 0, len(classes))
	var fp strings.Builder
	for _, c := range classes {
		totalPubs += c.Publishers
		totalStreams += c.UpStreams
		rooms = append(rooms, dashboardRoomSummary{
			Slug:        c.Slug,
			DisplayName: c.DisplayName,
			Online:      c.Online,
			MaxClients:  c.MaxClients,
			Publishers:  c.Publishers,
			Recording:   c.Recording,
			Locked:      c.Locked,
			JoinURL:     c.JoinURL,
			CreatedAt:   c.CreatedAt,
		})
		fmt.Fprintf(&fp, "%s:%d:%d:%t:%t:%d|", c.Slug, c.Online, c.Publishers, c.Recording, c.Locked, c.CreatedAt.Unix())
	}
	totalClients := group.TotalClients()
	globalMax := group.GlobalMaxClients()
	fingerprint := fmt.Sprintf("%d:%d:%d:%d:%s", totalClients, globalMax, totalPubs, totalStreams, fp.String())

	payload := map[string]any{
		"totalClients":       totalClients,
		"globalMaxClients":   globalMax,
		"activePublishers":   totalPubs,
		"activeUpStreams":    totalStreams,
		"safePublisherLimit": settings.SafePublisherLimit,
		"publisherWarning":   totalStreams > settings.SafePublisherLimit,
		"activeRoomsCount":   len(rooms),
		"health":             m.readHealth(),
		"rooms":              rooms,
	}
	return payload, fingerprint, nil
}

// handleEvents streams live dashboard snapshots via Server-Sent Events (SSE).
// Only pushes payloads when state changes (with 15s keepalive pings), avoiding polling load.
func (m *Manager) handleEvents(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, http.StatusMethodNotAllowed, "روش مجاز نیست.")
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeErr(w, http.StatusInternalServerError, "مرورگر یا سرور از SSE پشتیبانی نمی‌کند.")
		return
	}

	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache, no-store")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")

	sendSnapshot := func(lastFP string) (string, bool) {
		payload, fp, err := m.dashboardSnapshot(r)
		if err != nil {
			return lastFP, true
		}
		if fp == lastFP && lastFP != "" {
			return lastFP, true
		}
		b, err := json.Marshal(payload)
		if err != nil {
			return lastFP, true
		}
		if _, err := fmt.Fprintf(w, "data: %s\n\n", b); err != nil {
			return lastFP, false
		}
		flusher.Flush()
		return fp, true
	}

	lastFP, ok := sendSnapshot("")
	if !ok {
		return
	}
	checkTicker := time.NewTicker(2 * time.Second)
	pingTicker := time.NewTicker(15 * time.Second)
	defer checkTicker.Stop()
	defer pingTicker.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case <-checkTicker.C:
			if m.getSession(r) == nil {
				return
			}
			lastFP, ok = sendSnapshot(lastFP)
			if !ok {
				return
			}
		case <-pingTicker.C:
			if m.getSession(r) == nil {
				return
			}
			if _, err := fmt.Fprint(w, ": ping\n\n"); err != nil {
				return
			}
			flusher.Flush()
		}
	}
}

// MetricsHandler exposes lightweight Prometheus text metrics at /metrics.
// Access is allowed only from loopback, authenticated admin sessions, or matching GALENE_METRICS_TOKEN.
func (m *Manager) MetricsHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if !m.isMetricsAuthorized(r) {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}

		totalClients := group.TotalClients()
		globalMax := group.GlobalMaxClients()
		var roomNames []string
		group.Range(func(g *group.Group) bool {
			roomNames = append(roomNames, g.Name())
			return true
		})
		activeRooms := len(roomNames)
		activePubs := 0
		activeUpStreams := 0
		recordingRooms := 0
		for _, name := range roomNames {
			_, pubs, ups, rec, _ := roomLiveStats(name)
			activePubs += pubs
			activeUpStreams += ups
			if rec {
				recordingRooms++
			}
		}

		var ms runtime.MemStats
		runtime.ReadMemStats(&ms)
		uptime := time.Since(m.startedAt).Seconds()

		w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = fmt.Fprintf(w,
			"# HELP fastroom_clients_online Current connected clients across all rooms.\n"+
				"# TYPE fastroom_clients_online gauge\n"+
				"fastroom_clients_online %d\n"+
				"# HELP fastroom_global_max_clients Configured global client limit (0 = unlimited).\n"+
				"# TYPE fastroom_global_max_clients gauge\n"+
				"fastroom_global_max_clients %d\n"+
				"# HELP fastroom_rooms_active Currently loaded rooms in memory.\n"+
				"# TYPE fastroom_rooms_active gauge\n"+
				"fastroom_rooms_active %d\n"+
				"# HELP fastroom_rooms_recording Rooms currently recording to disk.\n"+
				"# TYPE fastroom_rooms_recording gauge\n"+
				"fastroom_rooms_recording %d\n"+
				"# HELP fastroom_publishers_active Active media publishers across all rooms.\n"+
				"# TYPE fastroom_publishers_active gauge\n"+
				"fastroom_publishers_active %d\n"+
				"# HELP fastroom_up_streams Total active upstream media tracks.\n"+
				"# TYPE fastroom_up_streams gauge\n"+
				"fastroom_up_streams %d\n"+
				"# HELP fastroom_go_goroutines Current number of Go goroutines.\n"+
				"# TYPE fastroom_go_goroutines gauge\n"+
				"fastroom_go_goroutines %d\n"+
				"# HELP fastroom_go_mem_alloc_bytes Current allocated heap bytes.\n"+
				"# TYPE fastroom_go_mem_alloc_bytes gauge\n"+
				"fastroom_go_mem_alloc_bytes %d\n"+
				"# HELP fastroom_uptime_seconds Server process uptime in seconds.\n"+
				"# TYPE fastroom_uptime_seconds gauge\n"+
				"fastroom_uptime_seconds %.2f\n",
			totalClients, globalMax, activeRooms, recordingRooms,
			activePubs, activeUpStreams, runtime.NumGoroutine(), ms.Alloc, uptime,
		)
	})
}

func hasProxyHeaders(r *http.Request) bool {
	return r.Header.Get("X-Forwarded-For") != "" ||
		r.Header.Get("X-Real-IP") != "" ||
		r.Header.Get("X-Forwarded-Proto") != ""
}

func (m *Manager) isMetricsAuthorized(r *http.Request) bool {
	if isLoopbackPeer(r) && !hasProxyHeaders(r) {
		return true
	}
	if m.getSession(r) != nil {
		return true
	}
	token := strings.TrimSpace(os.Getenv("GALENE_METRICS_TOKEN"))
	if token != "" {
		auth := r.Header.Get("Authorization")
		if strings.HasPrefix(auth, "Bearer ") {
			got := strings.TrimPrefix(auth, "Bearer ")
			if subtle.ConstantTimeCompare([]byte(got), []byte(token)) == 1 {
				return true
			}
		}
	}
	return false
}
