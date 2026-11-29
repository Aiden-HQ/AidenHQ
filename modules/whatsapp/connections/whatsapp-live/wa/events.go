package main

// events.go: whatsmeow events to protocol events. Durable kinds block whatsmeow's
// synchronous handler until TypeScript acks (persist before ack).

import (
	"context"
	"strconv"
	"sync"

	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/proto/waHistorySync"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
)

const historyChunk = 200

type reactionData struct {
	Emoji  string `json:"emoji"`
	Target string `json:"target"`
}

type messageData struct {
	Chat         string        `json:"chat"`
	ChatAlt      string        `json:"chat_alt,omitempty"`
	ID           string        `json:"id"`
	Sender       string        `json:"sender"`
	SenderAlt    string        `json:"sender_alt,omitempty"`
	FromMe       bool          `json:"from_me"`
	Ts           int64         `json:"ts"`
	Text         string        `json:"text"`
	QuotedID     string        `json:"quoted_id,omitempty"`
	Mentions     []string      `json:"mentions"`
	MediaKind    string        `json:"media_kind,omitempty"`
	IsEdit       bool          `json:"is_edit"`
	EditTarget   string        `json:"edit_target,omitempty"`
	IsRevoke     bool          `json:"is_revoke"`
	RevokeTarget string        `json:"revoke_target,omitempty"`
	Reaction     *reactionData `json:"reaction,omitempty"`
	Forwarded    bool          `json:"forwarded,omitempty"` // WhatsApp marks it as forwarded: someone else's words
}

func jidStr(j types.JID) string {
	if j.IsEmpty() {
		return ""
	}
	return j.String()
}

// content pulls text, quoting, mentions and media kind out of one message body.
func content(m *waE2E.Message) (text string, ctx *waE2E.ContextInfo, media string) {
	switch {
	case m.GetConversation() != "":
		text = m.GetConversation()
	case m.GetExtendedTextMessage() != nil:
		text, ctx = m.GetExtendedTextMessage().GetText(), m.GetExtendedTextMessage().GetContextInfo()
	case m.GetImageMessage() != nil:
		text, ctx, media = m.GetImageMessage().GetCaption(), m.GetImageMessage().GetContextInfo(), "image"
	case m.GetVideoMessage() != nil:
		text, ctx, media = m.GetVideoMessage().GetCaption(), m.GetVideoMessage().GetContextInfo(), "video"
	case m.GetAudioMessage() != nil:
		ctx, media = m.GetAudioMessage().GetContextInfo(), "audio"
	case m.GetDocumentMessage() != nil:
		text, ctx, media = m.GetDocumentMessage().GetCaption(), m.GetDocumentMessage().GetContextInfo(), "document"
	case m.GetStickerMessage() != nil:
		ctx, media = m.GetStickerMessage().GetContextInfo(), "sticker"
	}
	return
}

// toMessage returns nil for messages that carry nothing the owner can read (key shares and the like).
func toMessage(info types.MessageInfo, m *waE2E.Message, isEdit bool) *messageData {
	d := &messageData{
		Chat: info.Chat.String(), ID: info.ID, Sender: info.Sender.String(), SenderAlt: jidStr(info.SenderAlt),
		FromMe: info.IsFromMe, Ts: info.Timestamp.Unix(), Mentions: []string{}, IsEdit: isEdit,
	}
	if !info.IsGroup {
		if info.IsFromMe {
			d.ChatAlt = jidStr(info.RecipientAlt)
		} else {
			d.ChatAlt = jidStr(info.SenderAlt)
		}
	}
	if pm := m.GetProtocolMessage(); pm != nil {
		switch pm.GetType() {
		case waE2E.ProtocolMessage_REVOKE:
			d.IsRevoke, d.RevokeTarget = true, pm.GetKey().GetID()
			return d
		case waE2E.ProtocolMessage_MESSAGE_EDIT:
			d.IsEdit, d.EditTarget = true, pm.GetKey().GetID()
			m = pm.GetEditedMessage()
		default:
			return nil
		}
	}
	if r := m.GetReactionMessage(); r != nil {
		d.Reaction = &reactionData{Emoji: r.GetText(), Target: r.GetKey().GetID()}
		return d
	}
	var ctx *waE2E.ContextInfo
	d.Text, ctx, d.MediaKind = content(m)
	d.QuotedID = ctx.GetStanzaID()
	d.Forwarded = ctx.GetIsForwarded()
	if ctx != nil {
		d.Mentions = append(d.Mentions, ctx.GetMentionedJID()...)
	}
	if d.Text == "" && d.MediaKind == "" && !d.IsEdit {
		return nil
	}
	return d
}

// handler turns whatsmeow events into protocol events.
type handler struct {
	s  *Server
	wa *wa
	// gen counts the membership changes seen per group: a lookup that has been overtaken by a newer change is not emitted.
	genMu sync.Mutex
	gen   map[string]uint64
}

func (h *handler) nextGen(jid string) uint64 {
	h.genMu.Lock()
	defer h.genMu.Unlock()
	if h.gen == nil {
		h.gen = map[string]uint64{}
	}
	h.gen[jid]++
	return h.gen[jid]
}

func (h *handler) currentGen(jid string, g uint64) bool {
	h.genMu.Lock()
	defer h.genMu.Unlock()
	return h.gen[jid] == g
}

// currentGenWhile runs fn with the generation lock held: a newer change can't invalidate g between the check and fn's effect, so a
// membership lookup that is still current is emitted (or the group changed) atomically, never an old one after a newer change.
func (h *handler) currentGenWhile(jid string, g uint64, fn func()) bool {
	h.genMu.Lock()
	defer h.genMu.Unlock()
	if h.gen[jid] != g {
		return false
	}
	fn()
	return true
}

func (h *handler) handle(raw any) {
	switch e := raw.(type) {
	case *events.QR:
		h.wa.markQR()
	case *events.PairSuccess:
		h.s.Emit("paired", map[string]string{"jid": e.ID.String(), "lid": jidStr(e.LID)}, false)
	case *events.Connected:
		h.s.Emit("connected", struct{}{}, false)
	case *events.Disconnected:
		h.wa.resetQR()
		h.s.Emit("disconnected", map[string]string{"reason": "closed"}, false)
	case *events.StreamReplaced:
		h.s.Emit("disconnected", map[string]string{"reason": "stream_replaced"}, false)
	case *events.LoggedOut:
		h.loggedOut(e.Reason)
	case *events.TemporaryBan:
		h.s.Emit("banned", map[string]any{"code": int(e.Code), "temporary": true, "expire_s": int64(e.Expire.Seconds())}, false)
	case *events.ClientOutdated:
		h.s.Emit("client_outdated", struct{}{}, false)
	case *events.ConnectFailure:
		switch e.Reason {
		case events.ConnectFailureTempBanned:
			h.s.Emit("banned", map[string]any{"code": int(e.Reason), "temporary": true}, false)
		case events.ConnectFailureClientOutdated:
			h.s.Emit("client_outdated", struct{}{}, false)
		default:
			h.s.Emit("disconnected", map[string]string{"reason": "connect_failure_" + e.Reason.NumberString()}, false)
		}
	case *events.OfflineSyncPreview:
		h.s.Emit("offline_sync", map[string]any{"count": e.Total, "done": false}, false)
	case *events.OfflineSyncCompleted:
		h.s.Emit("offline_sync", map[string]any{"count": e.Count, "done": true}, false)
	case *events.Message:
		if d := toMessage(e.Info, e.Message, e.IsEdit); d != nil {
			h.s.Emit("message", d, true)
		}
	case *events.Receipt:
		ids := make([]string, len(e.MessageIDs))
		for i, id := range e.MessageIDs {
			ids[i] = id
		}
		h.s.Emit("receipt", map[string]any{"chat": e.Chat.String(), "sender": e.Sender.String(), "ids": ids,
			"ts": e.Timestamp.Unix(), "type": string(e.Type)}, true)
	case *events.HistorySync:
		h.history(e.Data)
	case *events.Mute:
		until := int64(0)
		if e.Action != nil {
			if e.Action.GetMuted() {
				until = e.Action.GetMuteEndTimestamp() / 1000 // ms to s: every protocol time is Unix seconds
				if until <= 0 {
					until = -1 // muted with no end
				}
			}
		}
		h.s.Emit("mute", map[string]any{"chat": e.JID.String(), "until": until}, false)
	case *events.Archive:
		h.s.Emit("archive", map[string]any{"chat": e.JID.String(), "on": e.Action.GetArchived()}, false)
	case *events.Contact:
		h.s.Emit("contact", map[string]string{"jid": e.JID.String(), "name": firstNonEmpty(e.Action.GetFullName(), e.Action.GetFirstName())}, false)
	case *events.PushName:
		h.s.Emit("push_name", map[string]string{"jid": e.JID.String(), "name": e.NewPushName}, false)
	case *events.JoinedGroup:
		h.s.Emit("group_members", map[string]any{"jid": e.JID.String(), "members": members(e.Participants)}, false)
	case *events.GroupInfo:
		if len(e.Join) > 0 || len(e.Leave) > 0 {
			// The generation is bumped before the change is announced: a lookup read after this bump is never mistaken for the
			// current one, and one read before it can't emit once the announcement has passed (its gen is already stale).
			g := h.nextGen(e.JID.String())
			// Told at once so the service stops delivering to the group; the full member list follows when it has been read.
			h.s.Emit("group_changed", map[string]string{"jid": e.JID.String()}, false)
			go func() {
				if gi, err := h.wa.cli.GetGroupInfo(context.Background(), e.JID); err == nil {
					// Emitted under the generation lock: a change arriving now takes the lock after this emit, so it can't let a
					// stale owner-only list clear aiden_suspended after the newer group_changed.
					h.currentGenWhile(e.JID.String(), g, func() {
						h.s.Emit("group_members", map[string]any{"jid": e.JID.String(), "members": members(gi.Participants)}, false)
					})
				}
			}()
		}
	}
}

func (h *handler) loggedOut(r events.ConnectFailureReason) {
	switch r {
	case events.ConnectFailureUnknownLogout, events.ConnectFailureTempBanned:
		h.s.Emit("banned", map[string]any{"code": int(r)}, false)
	case events.ConnectFailureClientOutdated:
		h.s.Emit("client_outdated", struct{}{}, false)
	default:
		reason := "logged_out"
		if r == events.ConnectFailureMainDeviceGone {
			reason = "main_device_gone"
		} else if r != 0 {
			reason = "code_" + strconv.Itoa(int(r))
		}
		h.s.Emit("logged_out", map[string]string{"reason": reason}, false)
	}
}

// history chunks one history blob into durable events so a single ack never covers a huge line.
func (h *handler) history(d *waHistorySync.HistorySync) {
	progress := int(d.GetProgress())
	for _, p := range d.GetPushnames() {
		if p.GetID() != "" && p.GetPushname() != "" {
			h.s.Emit("push_name", map[string]string{"jid": p.GetID(), "name": p.GetPushname()}, false)
		}
	}
	batch := []*messageData{}
	flush := func() {
		h.s.Emit("history", map[string]any{"messages": batch, "progress": progress}, true)
		batch = []*messageData{}
	}
	for _, c := range d.GetConversations() {
		chat, err := types.ParseJID(c.GetID())
		if err != nil {
			continue
		}
		for _, hm := range c.GetMessages() {
			evt, err := h.wa.cli.ParseWebMessage(chat, hm.GetMessage())
			if err != nil {
				continue
			}
			if m := toMessage(evt.Info, evt.Message, evt.IsEdit); m != nil {
				batch = append(batch, m)
				if len(batch) >= historyChunk {
					flush()
				}
			}
		}
	}
	flush()
}

func members(ps []types.GroupParticipant) []map[string]any {
	out := make([]map[string]any, 0, len(ps))
	for _, p := range ps {
		out = append(out, map[string]any{"jid": p.JID.String(), "lid": jidStr(p.LID), "phone": jidStr(p.PhoneNumber), "admin": p.IsAdmin || p.IsSuperAdmin})
	}
	return out
}

func firstNonEmpty(a ...string) string {
	for _, s := range a {
		if s != "" {
			return s
		}
	}
	return ""
}
