//go:build linux

package admin

import (
	"os"
	"runtime"
	"strconv"
	"strings"
	"time"
)

type ServerHealth struct {
	RAMUsedMB  uint64   `json:"ramUsedMB"`
	RAMTotalMB uint64   `json:"ramTotalMB"`
	GoAllocMB  uint64   `json:"goAllocMB"`
	CPUPct     *float64 `json:"cpuPct"`
	Goroutines int      `json:"goroutines"`
	NumCPU     int      `json:"numCPU"`
	UptimeSec  int64    `json:"uptimeSec"`
	OS         string   `json:"os"`
}

func (m *Manager) readHealth() ServerHealth {
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)

	h := ServerHealth{
		GoAllocMB:  ms.Alloc / (1024 * 1024),
		Goroutines: runtime.NumGoroutine(),
		NumCPU:     runtime.NumCPU(),
		UptimeSec:  int64(time.Since(m.startedAt).Seconds()),
		OS:         runtime.GOOS,
	}

	if total, avail, ok := readProcMemInfo(); ok {
		h.RAMTotalMB = total / 1024
		if total >= avail {
			h.RAMUsedMB = (total - avail) / 1024
		}
	}
	if pct, ok := m.sampleProcCPU(); ok {
		h.CPUPct = &pct
	}
	return h
}

func readProcMemInfo() (totalKB, availKB uint64, ok bool) {
	b, err := os.ReadFile("/proc/meminfo")
	if err != nil {
		return 0, 0, false
	}
	var freeKB, buffersKB, cachedKB uint64
	hasAvail := false
	for _, line := range strings.Split(string(b), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		val, err := strconv.ParseUint(fields[1], 10, 64)
		if err != nil {
			continue
		}
		switch fields[0] {
		case "MemTotal:":
			totalKB = val
		case "MemAvailable:":
			availKB = val
			hasAvail = true
		case "MemFree:":
			freeKB = val
		case "Buffers:":
			buffersKB = val
		case "Cached:":
			cachedKB = val
		}
	}
	if !hasAvail {
		availKB = freeKB + buffersKB + cachedKB
	}
	return totalKB, availKB, totalKB > 0
}

func parseProcStatLine(line string) (total, idle uint64, ok bool) {
	fields := strings.Fields(line)
	if len(fields) < 5 || fields[0] != "cpu" {
		return 0, 0, false
	}
	// Sum columns 1..8 (user..steal); guest (9) and guest_nice (10) are already included in user/nice.
	limit := 9
	if len(fields) < limit {
		limit = len(fields)
	}
	for i := 1; i < limit; i++ {
		v, err := strconv.ParseUint(fields[i], 10, 64)
		if err != nil {
			continue
		}
		total += v
		if i == 4 || i == 5 { // idle + iowait
			idle += v
		}
	}
	return total, idle, true
}

func (m *Manager) sampleProcCPU() (float64, bool) {
	b, err := os.ReadFile("/proc/stat")
	if err != nil {
		return 0, false
	}
	line, _, _ := strings.Cut(string(b), "\n")
	total, idle, ok := parseProcStatLine(line)
	if !ok {
		return 0, false
	}
	m.cpuMu.Lock()
	defer m.cpuMu.Unlock()
	if !m.hasCPU {
		m.lastTotal = total
		m.lastIdle = idle
		m.hasCPU = true
		return 0, false
	}
	if total < m.lastTotal || idle < m.lastIdle {
		m.lastTotal = total
		m.lastIdle = idle
		return 0, false
	}
	dt := total - m.lastTotal
	di := idle - m.lastIdle
	m.lastTotal = total
	m.lastIdle = idle
	if dt == 0 || di > dt {
		return 0, false
	}
	pct := float64(dt-di) / float64(dt) * 100.0
	if pct < 0 {
		pct = 0
	}
	return float64(int(pct*10+0.5)) / 10.0, true
}
