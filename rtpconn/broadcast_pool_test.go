package rtpconn

import (
	"encoding/json"
	"testing"
)

func TestMarshalBroadcastMessagePoolIsolation(t *testing.T) {
	b1, err := marshalBroadcastMessage(clientMessage{Type: "chat", Value: "first"})
	if err != nil {
		t.Fatal(err)
	}
	b2, err := marshalBroadcastMessage(clientMessage{Type: "chat", Value: "second-longer-message"})
	if err != nil {
		t.Fatal(err)
	}
	var m1, m2 clientMessage
	if err := json.Unmarshal(b1, &m1); err != nil {
		t.Fatalf("b1 invalid JSON after second pooled marshal: %v (%q)", err, string(b1))
	}
	if err := json.Unmarshal(b2, &m2); err != nil {
		t.Fatalf("b2 invalid JSON: %v (%q)", err, string(b2))
	}
	if m1.Value != "first" || m2.Value != "second-longer-message" {
		t.Fatalf("buffer aliasing detected: m1=%q m2=%q", m1.Value, m2.Value)
	}
	if len(b1) > 0 && b1[len(b1)-1] == '\n' {
		t.Fatalf("expected trimmed JSON without trailing newline")
	}
}
