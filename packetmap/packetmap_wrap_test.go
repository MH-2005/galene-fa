package packetmap

import "testing"

func TestMapHandlesLongSessionWraparound(t *testing.T) {
	var m Map
	// Drop one packet first so m.delta != 0 and entries slice is populated.
	if ok, _, _ := m.Map(1, 1); !ok {
		t.Fatal("initial map failed")
	}
	if !m.Drop(2, 2) {
		t.Fatal("expected Drop(2) to succeed")
	}
	// Push 100,000 consecutive packets (wraps uint16 > 1.5x).
	for i := 3; i < 100003; i++ {
		seq := uint16(i)
		ok, mapped, _ := m.Map(seq, seq)
		if !ok {
			t.Fatalf("Map(%d) failed", i)
		}
		if mapped != seq-1 {
			t.Fatalf("Map(%d): got %d want %d", i, mapped, seq-1)
		}
		if i > 99900 {
			rok, orig, _ := m.Reverse(mapped)
			if !rok || orig != seq {
				t.Fatalf("Reverse(%d) at i=%d: ok=%v orig=%d want=%d", mapped, i, rok, orig, seq)
			}
		}
	}
	// Verify every entry count stayed bounded within maxEntryCount.
	for idx, e := range m.entries {
		if e.count > maxEntryCount {
			t.Fatalf("entry %d count %d exceeds maxEntryCount %d", idx, e.count, maxEntryCount)
		}
	}
}
