//go:build !linux

package admin

import (
	"runtime"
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
	return ServerHealth{
		RAMUsedMB:  ms.Sys / (1024 * 1024),
		RAMTotalMB: 0, // /proc/meminfo unavailable on non-Linux hosts
		GoAllocMB:  ms.Alloc / (1024 * 1024),
		CPUPct:     nil,
		Goroutines: runtime.NumGoroutine(),
		NumCPU:     runtime.NumCPU(),
		UptimeSec:  int64(time.Since(m.startedAt).Seconds()),
		OS:         runtime.GOOS,
	}
}
