package admin

import (
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
)

func TestCheckRateLimitAtomicUnderBurstAndBounded(t *testing.T) {
	mgr, _ := setupBugfixMgr(t)
	defer mgr.Close()

	const burst = 25
	var allowed atomic.Int32
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := 0; i < burst; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			if ok, _ := mgr.checkRateLimit("198.51.100.7"); ok {
				allowed.Add(1)
			}
		}()
	}
	close(start)
	wg.Wait()

	if int(allowed.Load()) != maxFailures {
		t.Fatalf("expected exactly %d concurrent attempts allowed, got %d", maxFailures, allowed.Load())
	}

	// Ensure map stays bounded at maxAttemptKeys
	for i := 0; i < maxAttemptKeys+50; i++ {
		mgr.checkRateLimit(fmt.Sprintf("10.0.%d.%d", i/256, i%256))
	}
	mgr.authMu.Lock()
	n := len(mgr.attempts)
	mgr.authMu.Unlock()
	if n > maxAttemptKeys {
		t.Fatalf("expected attempts map bounded to %d, got %d", maxAttemptKeys, n)
	}
}

func TestValidatePasswordCountsRunesAndBcryptMaxBytes(t *testing.T) {
	// 4 Persian characters = 8 bytes; must fail minRunes=8
	if err := ValidatePassword("سلمپ", 8); err == nil {
		t.Fatalf("expected 4-rune Persian password to fail minRunes=8")
	}
	// 8 Persian characters = 16 bytes; must pass minRunes=8
	if err := ValidatePassword("سلامدنیا", 8); err != nil {
		t.Fatalf("expected 8-rune Persian password to pass minRunes=8: %v", err)
	}
	// >72 bytes must be rejected so bcrypt never silently truncates
	if err := ValidatePassword(strings.Repeat("a", 73), 8); err == nil {
		t.Fatalf("expected 73-byte password to be rejected")
	}
}

func TestAttendanceCompositeKeySameClientAcrossRooms(t *testing.T) {
	mgr, _ := setupBugfixMgr(t)
	defer mgr.Close()

	mgr.RecordClientEvent("join", "room-a", "same-id", "علی", []string{"message"})
	mgr.RecordClientEvent("join", "room-b", "same-id", "علی", []string{"message"})
	mgr.RecordClientEvent("leave", "room-a", "same-id", "علی", []string{"message"})

	rowsA := mgr.ListAttendance("room-a", "")
	rowsB := mgr.ListAttendance("room-b", "")
	if len(rowsA) != 1 || rowsA[0].Active {
		t.Fatalf("expected room-a record closed, got %+v", rowsA)
	}
	if len(rowsB) != 1 || !rowsB[0].Active {
		t.Fatalf("expected room-b record still active, got %+v", rowsB)
	}
}
