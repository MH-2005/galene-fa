package diskwriter

import (
	"bytes"
	"strings"
	"testing"
)

type spyWriteCloser struct {
	buf    bytes.Buffer
	writes int
	closed bool
}

func (s *spyWriteCloser) Write(p []byte) (int, error) {
	s.writes++
	return s.buf.Write(p)
}

func (s *spyWriteCloser) Close() error {
	s.closed = true
	return nil
}

func TestBufferedWriteCloserBatchesSyscallsAndFlushes(t *testing.T) {
	spy := &spyWriteCloser{}
	bwc := newBufferedWriteCloser(spy, 256*1024)
	chunk := []byte(strings.Repeat("a", 128))
	for i := 0; i < 500; i++ {
		if _, err := bwc.Write(chunk); err != nil {
			t.Fatal(err)
		}
	}
	if spy.writes != 0 {
		t.Fatalf("expected 0 underlying writes before buffer fills/closes, got %d", spy.writes)
	}
	if err := bwc.Close(); err != nil {
		t.Fatal(err)
	}
	if !spy.closed {
		t.Fatalf("expected underlying writer closed")
	}
	if spy.buf.Len() != 500*len(chunk) {
		t.Fatalf("expected %d bytes flushed, got %d", 500*len(chunk), spy.buf.Len())
	}
	if spy.writes != 1 {
		t.Fatalf("expected 1 batched write on flush, got %d", spy.writes)
	}
}
