package group

import (
	"strings"
	"testing"
)

func TestOpusCodecEnablesDTXAndInbandFEC(t *testing.T) {
	codecs, err := codecsFromName("opus")
	if err != nil {
		t.Fatalf("codecsFromName(opus) failed: %v", err)
	}
	if len(codecs) == 0 {
		t.Fatal("expected at least one opus codec capability")
	}
	fmtp := codecs[0].SDPFmtpLine
	if !strings.Contains(fmtp, "usedtx=1") {
		t.Fatalf("expected usedtx=1 in Opus fmtp, got %q", fmtp)
	}
	if !strings.Contains(fmtp, "useinbandfec=1") {
		t.Fatalf("expected useinbandfec=1 in Opus fmtp, got %q", fmtp)
	}
}
