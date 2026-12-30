//go:build linux

package admin

import "testing"

func TestParseProcStatExcludesGuestDoubleCount(t *testing.T) {
	// Fields: cpu user nice system idle iowait irq softirq steal guest guest_nice
	line := "cpu  100 10 20 300 40 5 5 10 50 5\n"
	total, idle, ok := parseProcStatLine(line)
	if !ok {
		t.Fatalf("expected parse ok")
	}
	wantTotal := uint64(100 + 10 + 20 + 300 + 40 + 5 + 5 + 10) // excludes guest(50) + guest_nice(5)
	wantIdle := uint64(300 + 40)
	if total != wantTotal || idle != wantIdle {
		t.Fatalf("got total=%d idle=%d, want total=%d idle=%d", total, idle, wantTotal, wantIdle)
	}
}
