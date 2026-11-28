package main

import (
	"bufio"
	"encoding/json"
	"io"
	"strings"
	"testing"
)

type fakeAPI struct{ API }

func (fakeAPI) Me() (any, error) {
	return map[string]string{"jid": "1555@s.whatsapp.net"}, nil
}

func TestRoundTripAndAck(t *testing.T) {
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	s := NewServer(fakeAPI{}, outW)
	go s.Run(inR)
	out := bufio.NewReader(outR)

	io.WriteString(inW, `{"id":"1","call":"me"}`+"\n")
	line, _ := out.ReadString('\n')
	var r response
	if err := json.Unmarshal([]byte(line), &r); err != nil || !r.OK || r.ID != "1" ||
		!strings.Contains(line, `"jid":"1555@s.whatsapp.net"`) {
		t.Fatalf("bad me response: %s", line)
	}

	io.WriteString(inW, `{"id":"2","call":"nope"}`+"\n")
	line, _ = out.ReadString('\n')
	if !strings.Contains(line, `"ok":false`) || !strings.Contains(line, `"unknown_call"`) {
		t.Fatalf("bad error response: %s", line)
	}

	// A durable event blocks its emitter until the ack arrives.
	done := make(chan struct{})
	go func() { s.Emit("message", map[string]string{"id": "m1"}, true); close(done) }()
	line, _ = out.ReadString('\n')
	var ev eventLine
	if err := json.Unmarshal([]byte(line), &ev); err != nil || ev.Event != "message" || ev.Seq != 1 {
		t.Fatalf("bad event: %s", line)
	}
	select {
	case <-done:
		t.Fatal("durable event returned before ack")
	default:
	}
	io.WriteString(inW, `{"call":"ack","args":{"seq":1}}`+"\n")
	<-done
}
