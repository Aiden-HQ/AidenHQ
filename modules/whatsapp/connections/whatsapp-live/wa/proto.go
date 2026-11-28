package main

// proto.go: the JSON-lines protocol between the TypeScript service and this child.
// One request, response or event per line on stdio. Protocol only: no AidenHQ logic.

import (
	"bufio"
	"encoding/json"
	"errors"
	"io"
	"os"
	"sync"
)

type request struct {
	ID   string          `json:"id"`
	Call string          `json:"call"`
	Args json.RawMessage `json:"args"`
}

type errBody struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

type response struct {
	ID     string   `json:"id"`
	OK     bool     `json:"ok"`
	Result any      `json:"result,omitempty"`
	Error  *errBody `json:"error,omitempty"`
}

type eventLine struct {
	Event string `json:"event"`
	Seq   int64  `json:"seq"`
	Data  any    `json:"data"`
}

// coded is an error carrying a protocol error code.
type coded struct{ code, msg string }

func (e *coded) Error() string        { return e.msg }
func codedErr(code, msg string) error { return &coded{code, msg} }

// API is everything the protocol can ask of WhatsApp. main.go implements it with whatsmeow;
// the test implements it with a fake.
type API interface {
	Connect() (any, error)
	PairQR() (any, error)
	PairPhone(phone string) (any, error)
	Logout() (any, error)
	Send(a SendArgs) (any, error)
	React(a ReactArgs) (any, error)
	Edit(a EditArgs) (any, error)
	Revoke(a RevokeArgs) (any, error)
	Forward(a ForwardArgs) (any, error)
	GroupCreate(name string) (any, error)
	GroupInfo(jid string) (any, error)
	Contacts() (any, error)
	Me() (any, error)
}

type SendArgs struct {
	Chat         string   `json:"chat"`
	ID           string   `json:"id"`
	Text         string   `json:"text"`
	Quoted       string   `json:"quoted"`
	QuotedSender string   `json:"quoted_sender"` // optional: needed to quote someone else's group message
	Mentions     []string `json:"mentions"`
}

type ReactArgs struct {
	Chat         string `json:"chat"`
	ID           string `json:"id"`
	Target       string `json:"target"`
	Emoji        string `json:"emoji"`
	TargetSender string `json:"target_sender"` // optional: the target's sender (groups)
	TargetFromMe bool   `json:"target_from_me"`
}

type EditArgs struct {
	Chat   string `json:"chat"`
	Target string `json:"target"`
	Text   string `json:"text"`
}

type RevokeArgs struct {
	Chat   string `json:"chat"`
	Target string `json:"target"`
	Sender string `json:"sender"` // optional: admin revoking someone else's message
}

type ForwardArgs struct {
	Chat     string `json:"chat"`
	ID       string `json:"id"`
	FromChat string `json:"from_chat"`
	Target   string `json:"target"`
	Text     string `json:"text"` // the content to forward: wa keeps no message store
}

// Server owns stdout: responses and events are serialized through one mutex.
type Server struct {
	api API

	mu   sync.Mutex
	w    io.Writer
	seq  int64
	pend map[int64]chan struct{}
}

func NewServer(api API, w io.Writer) *Server {
	return &Server{api: api, w: w, pend: map[int64]chan struct{}{}}
}

func (s *Server) writeLine(v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	_, err = s.w.Write(append(b, '\n'))
	return err
}

// Emit writes an event. A durable event then blocks until TypeScript acks its seq, so
// whatsmeow does not acknowledge the message to WhatsApp before TypeScript has persisted it.
func (s *Server) Emit(event string, data any, durable bool) {
	s.mu.Lock()
	s.seq++
	seq := s.seq
	var ch chan struct{}
	if durable {
		ch = make(chan struct{})
		s.pend[seq] = ch
	}
	err := s.writeLine(eventLine{Event: event, Seq: seq, Data: data})
	s.mu.Unlock()
	if err != nil {
		// The parent can no longer hear us: exit so the supervisor restarts the child and WhatsApp redelivers.
		os.Stderr.WriteString("wa: stdout closed: " + err.Error() + "\n")
		os.Exit(1)
	}
	if ch != nil {
		<-ch
	}
}

func (s *Server) ack(seq int64) {
	s.mu.Lock()
	ch := s.pend[seq]
	delete(s.pend, seq)
	s.mu.Unlock()
	if ch != nil {
		close(ch)
	}
}

func (s *Server) reply(id string, result any, err error) {
	r := response{ID: id}
	if err != nil {
		var c *coded
		code := "error"
		if errors.As(err, &c) {
			code = c.code
		}
		r.Error = &errBody{Code: code, Message: err.Error()}
	} else {
		r.OK = true
		if result == nil {
			result = struct{}{}
		}
		r.Result = result
	}
	s.mu.Lock()
	_ = s.writeLine(r)
	s.mu.Unlock()
}

// Run reads requests until the reader closes. Acks are handled inline so a blocked
// durable event never starves them; every other call runs in its own goroutine.
func (s *Server) Run(r io.Reader) error {
	br := bufio.NewReaderSize(r, 1<<20)
	for {
		line, err := br.ReadBytes('\n')
		if len(line) > 0 {
			var req request
			if jerr := json.Unmarshal(line, &req); jerr != nil {
				s.reply("", nil, codedErr("bad_request", jerr.Error()))
			} else if req.Call == "ack" {
				var a struct {
					Seq int64 `json:"seq"`
				}
				_ = json.Unmarshal(req.Args, &a)
				s.ack(a.Seq)
			} else {
				go func() {
					res, derr := s.dispatch(req)
					s.reply(req.ID, res, derr)
				}()
			}
		}
		if err != nil {
			if err == io.EOF {
				return nil
			}
			return err
		}
	}
}

func decode[T any](raw json.RawMessage) (T, error) {
	var v T
	if len(raw) == 0 {
		return v, nil
	}
	if err := json.Unmarshal(raw, &v); err != nil {
		return v, codedErr("bad_args", err.Error())
	}
	return v, nil
}

func (s *Server) dispatch(req request) (any, error) {
	switch req.Call {
	case "connect":
		return s.api.Connect()
	case "pair_qr":
		return s.api.PairQR()
	case "pair_phone":
		a, err := decode[struct {
			Phone string `json:"phone"`
		}](req.Args)
		if err != nil {
			return nil, err
		}
		return s.api.PairPhone(a.Phone)
	case "logout":
		return s.api.Logout()
	case "send":
		a, err := decode[SendArgs](req.Args)
		if err != nil {
			return nil, err
		}
		return s.api.Send(a)
	case "react":
		a, err := decode[ReactArgs](req.Args)
		if err != nil {
			return nil, err
		}
		return s.api.React(a)
	case "edit":
		a, err := decode[EditArgs](req.Args)
		if err != nil {
			return nil, err
		}
		return s.api.Edit(a)
	case "revoke":
		a, err := decode[RevokeArgs](req.Args)
		if err != nil {
			return nil, err
		}
		return s.api.Revoke(a)
	case "forward":
		a, err := decode[ForwardArgs](req.Args)
		if err != nil {
			return nil, err
		}
		return s.api.Forward(a)
	case "group_create":
		a, err := decode[struct {
			Name string `json:"name"`
		}](req.Args)
		if err != nil {
			return nil, err
		}
		return s.api.GroupCreate(a.Name)
	case "group_info":
		a, err := decode[struct {
			JID string `json:"jid"`
		}](req.Args)
		if err != nil {
			return nil, err
		}
		return s.api.GroupInfo(a.JID)
	case "contacts":
		return s.api.Contacts()
	case "me":
		return s.api.Me()
	}
	return nil, codedErr("unknown_call", "unknown call "+req.Call)
}
