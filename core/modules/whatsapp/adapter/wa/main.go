package main

// main.go: the whatsmeow-backed API and process wiring. Session store: $WA_DATA/session.db.

import (
	"context"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/store/sqlstore"
	"go.mau.fi/whatsmeow/types"
	waLog "go.mau.fi/whatsmeow/util/log"
	"google.golang.org/protobuf/proto"
	_ "modernc.org/sqlite"
)

type wa struct {
	cli *whatsmeow.Client
	s   *Server

	mu      sync.Mutex
	qrReady chan struct{} // closed once the connection has emitted its first QR event
}

func (w *wa) markQR() {
	w.mu.Lock()
	defer w.mu.Unlock()
	select {
	case <-w.qrReady:
	default:
		close(w.qrReady)
	}
}

func (w *wa) resetQR() {
	w.mu.Lock()
	w.qrReady = make(chan struct{})
	w.mu.Unlock()
}

func (w *wa) paired() bool { return w.cli.Store.ID != nil }

func callCtx() (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.Background(), 90*time.Second)
}

func parseJID(s string) (types.JID, error) {
	j, err := types.ParseJID(s)
	if err != nil {
		return j, codedErr("bad_jid", err.Error())
	}
	return j, nil
}

func (w *wa) Connect() (any, error) {
	if !w.paired() {
		return nil, codedErr("not_paired", "no session: pair first")
	}
	if !w.cli.IsConnected() {
		if err := w.cli.Connect(); err != nil {
			return nil, err
		}
	}
	return map[string]bool{"paired": true}, nil
}

// PairQR connects an unpaired device with a QR channel; codes arrive as qr events.
func (w *wa) PairQR() (any, error) {
	if w.paired() {
		return nil, codedErr("already_paired", "already paired")
	}
	if w.cli.IsConnected() {
		w.cli.Disconnect()
	}
	w.resetQR()
	ch, err := w.cli.GetQRChannel(context.Background())
	if err != nil {
		return nil, err
	}
	if err := w.cli.Connect(); err != nil {
		return nil, err
	}
	go func() {
		for it := range ch {
			switch it.Event {
			case whatsmeow.QRChannelEventCode:
				w.s.Emit("qr", map[string]string{"code": it.Code}, false)
			case whatsmeow.QRChannelSuccess.Event: // the paired event follows from PairSuccess
			default:
				w.s.Emit("disconnected", map[string]string{"reason": "pair_" + it.Event}, false)
			}
		}
	}()
	return nil, nil
}

// PairPhone needs a connected client that has emitted its first QR event (whatsmeow's rule).
func (w *wa) PairPhone(phone string) (any, error) {
	if w.paired() {
		return nil, codedErr("already_paired", "already paired")
	}
	if !w.cli.IsConnected() {
		if err := w.cli.Connect(); err != nil {
			return nil, err
		}
	}
	w.mu.Lock()
	ready := w.qrReady
	w.mu.Unlock()
	select {
	case <-ready:
	case <-time.After(30 * time.Second):
		return nil, codedErr("pair_timeout", "no QR event from WhatsApp within 30s")
	}
	ctx, cancel := callCtx()
	defer cancel()
	code, err := w.cli.PairPhone(ctx, phone, true, whatsmeow.PairClientChrome, "Chrome (Linux)")
	if err != nil {
		return nil, err
	}
	return map[string]string{"code": code}, nil
}

func (w *wa) Logout() (any, error) {
	ctx, cancel := callCtx()
	defer cancel()
	if err := w.cli.Logout(ctx); err != nil {
		return nil, err
	}
	// The device store is deleted: the process exits so the supervisor starts a fresh one to pair again.
	time.AfterFunc(time.Second, func() { os.Exit(0) })
	return nil, nil
}

func (w *wa) sendMsg(chat, id string, m *waE2E.Message) (any, error) {
	to, err := parseJID(chat)
	if err != nil {
		return nil, err
	}
	ctx, cancel := callCtx()
	defer cancel()
	resp, err := w.cli.SendMessage(ctx, to, m, whatsmeow.SendRequestExtra{ID: id})
	if err != nil {
		return nil, err
	}
	return map[string]any{"id": resp.ID, "ts": resp.Timestamp.Unix()}, nil
}

func textMsg(text string, ci *waE2E.ContextInfo) *waE2E.Message {
	if ci == nil {
		return &waE2E.Message{Conversation: proto.String(text)}
	}
	return &waE2E.Message{ExtendedTextMessage: &waE2E.ExtendedTextMessage{Text: proto.String(text), ContextInfo: ci}}
}

func (w *wa) Send(a SendArgs) (any, error) {
	var ci *waE2E.ContextInfo
	if a.Quoted != "" || len(a.Mentions) > 0 {
		ci = &waE2E.ContextInfo{MentionedJID: a.Mentions}
		if a.Quoted != "" {
			ci.StanzaID = proto.String(a.Quoted)
			if a.QuotedSender != "" {
				ci.Participant = proto.String(a.QuotedSender)
			}
		}
	}
	return w.sendMsg(a.Chat, a.ID, textMsg(a.Text, ci))
}

// target resolves whose message a key points at: own, the DM peer, or the given group sender.
func target(chat types.JID, sender string, fromMe bool) (types.JID, error) {
	switch {
	case fromMe:
		return types.EmptyJID, nil
	case sender != "":
		return parseJID(sender)
	case chat.Server != types.GroupServer:
		return chat, nil
	}
	return types.EmptyJID, codedErr("sender_required", "target_sender is required in a group")
}

func (w *wa) React(a ReactArgs) (any, error) {
	chat, err := parseJID(a.Chat)
	if err != nil {
		return nil, err
	}
	sender, err := target(chat, a.TargetSender, a.TargetFromMe)
	if err != nil {
		return nil, err
	}
	return w.sendMsg(a.Chat, a.ID, w.cli.BuildReaction(chat, sender, a.Target, a.Emoji))
}

func (w *wa) Edit(a EditArgs) (any, error) {
	chat, err := parseJID(a.Chat)
	if err != nil {
		return nil, err
	}
	return w.sendMsg(a.Chat, "", w.cli.BuildEdit(chat, a.Target, textMsg(a.Text, nil)))
}

func (w *wa) Revoke(a RevokeArgs) (any, error) {
	chat, err := parseJID(a.Chat)
	if err != nil {
		return nil, err
	}
	sender := types.EmptyJID
	if a.Sender != "" {
		if sender, err = parseJID(a.Sender); err != nil {
			return nil, err
		}
	}
	return w.sendMsg(a.Chat, "", w.cli.BuildRevoke(chat, sender, a.Target))
}

// Forward resends the given content marked as forwarded; wa keeps no message store to look it up.
func (w *wa) Forward(a ForwardArgs) (any, error) {
	if a.Text == "" {
		return nil, codedErr("content_required", "forward needs the message text")
	}
	return w.sendMsg(a.Chat, a.ID, textMsg(a.Text, &waE2E.ContextInfo{IsForwarded: proto.Bool(true), ForwardingScore: proto.Uint32(1)}))
}

func (w *wa) GroupCreate(name string) (any, error) {
	ctx, cancel := callCtx()
	defer cancel()
	gi, err := w.cli.CreateGroup(ctx, whatsmeow.ReqCreateGroup{Name: name})
	if err != nil {
		return nil, err
	}
	return map[string]string{"jid": gi.JID.String()}, nil
}

func (w *wa) GroupInfo(jid string) (any, error) {
	j, err := parseJID(jid)
	if err != nil {
		return nil, err
	}
	ctx, cancel := callCtx()
	defer cancel()
	gi, err := w.cli.GetGroupInfo(ctx, j)
	if err != nil {
		return nil, err
	}
	return map[string]any{"jid": gi.JID.String(), "name": gi.Name, "topic": gi.Topic, "owner": jidStr(gi.OwnerJID),
		"created": gi.GroupCreated.Unix(), "members": members(gi.Participants)}, nil
}

func (w *wa) Contacts() (any, error) {
	ctx, cancel := callCtx()
	defer cancel()
	all, err := w.cli.Store.Contacts.GetAllContacts(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]map[string]string, 0, len(all))
	for j, c := range all {
		out = append(out, map[string]string{"jid": j.String(), "name": firstNonEmpty(c.FullName, c.FirstName),
			"push_name": c.PushName, "business_name": c.BusinessName})
	}
	return map[string]any{"contacts": out}, nil
}

func (w *wa) Me() (any, error) {
	id := w.cli.Store.ID
	if id == nil {
		return nil, codedErr("not_paired", "no session: pair first")
	}
	return map[string]string{"jid": id.ToNonAD().String(), "lid": jidStr(w.cli.Store.GetLID()),
		"phone": id.User, "push_name": w.cli.Store.PushName}, nil
}

func main() {
	dir := os.Getenv("WA_DATA")
	if dir == "" {
		dir = "."
	}
	ctx := context.Background()
	syscall.Umask(0o077) // the session db holds the device's private keys
	if err := os.MkdirAll(dir, 0o700); err != nil {
		fatal("data dir: " + err.Error())
	}
	store.DeviceProps.Os = proto.String("AidenHQ")
	dsn := "file:" + filepath.Join(dir, "session.db") + "?_pragma=foreign_keys(1)&_pragma=busy_timeout(10000)&_pragma=journal_mode(WAL)"
	container, err := sqlstore.New(ctx, "sqlite", dsn, waLog.Noop)
	if err != nil {
		fatal("open session store: " + err.Error())
	}
	device, err := container.GetFirstDevice(ctx)
	if err != nil {
		fatal("load device: " + err.Error())
	}
	cli := whatsmeow.NewClient(device, waLog.Noop)
	cli.AutomaticMessageRerequestFromPhone = true
	cli.SynchronousAck = true               // ack WhatsApp only after our handler (the TS ack) returns
	cli.EnableDecryptedEventBuffer = true   // keep decrypted plaintext until the handler returns
	cli.EmitAppStateEventsOnFullSync = true // mute and archive state of chats that exist at link time

	w := &wa{cli: cli, qrReady: make(chan struct{})}
	s := NewServer(w, os.Stdout)
	w.s = s
	h := &handler{s: s, wa: w}
	cli.AddEventHandler(h.handle)

	// stdin closing means the parent is gone: stop, which also releases any blocked ack.
	if err := s.Run(os.Stdin); err != nil {
		fatal(err.Error())
	}
	cli.Disconnect()
}

func fatal(msg string) {
	os.Stderr.WriteString("wa: " + msg + "\n")
	os.Exit(1)
}
