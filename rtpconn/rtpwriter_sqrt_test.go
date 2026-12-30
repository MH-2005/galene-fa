package rtpconn

import (
	"sync"
	"testing"
	"time"
)

func TestSqrtBoundaryValues(t *testing.T) {
	cases := []struct {
		n, want int
	}{
		{0, 0},
		{1, 1},
		{2, 1},
		{3, 1},
		{4, 2},
		{15, 3},
		{16, 4},
		{17, 4},
		{63, 7},
		{64, 8},
		{65, 8},
		{200, 14},
		{1000, 31},
	}
	for _, tc := range cases {
		if got := sqrt(tc.n); got != tc.want {
			t.Errorf("sqrt(%d) = %d, want %d", tc.n, got, tc.want)
		}
	}
}

func TestWhipClientConcurrentAccessorsAndClose(t *testing.T) {
	c := NewWhipClient(nil, "whip-1", "tok-1", nil)
	c.Init("presenter", []string{"present"})

	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 200; j++ {
				_ = c.Group()
				_ = c.Username()
				p := c.Permissions()
				if len(p) > 0 {
					p[0] = "mutated"
				}
				_ = c.RequestConns(nil, nil, "")
			}
		}()
	}
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_ = c.Close()
		}()
	}
	wg.Wait()
	if c.Group() != nil {
		t.Fatalf("expected nil group after Close")
	}
}

func TestModMessageRateLimiter(t *testing.T) {
	c := &webClient{}
	base := time.Now()
	for i := 0; i < maxModMsgsPerWindow; i++ {
		if !c.allowModMessage(base.Add(time.Duration(i) * 10 * time.Millisecond)) {
			t.Fatalf("expected message %d to be allowed", i)
		}
	}
	if c.allowModMessage(base.Add(500 * time.Millisecond)) {
		t.Fatalf("expected message exceeding window cap to be rate-limited")
	}
	if !c.allowModMessage(base.Add(modMsgRateWindow + time.Second)) {
		t.Fatalf("expected message after window reset to be allowed")
	}
}
