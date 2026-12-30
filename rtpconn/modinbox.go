package rtpconn

import (
	"sync"
	"time"
)

const (
	maxModThreadsPerGroup = 100
	maxModMsgsPerThread   = 100
	maxModMsgRunes        = 2000
	maxModMsgsPerWindow   = 10
	modMsgRateWindow      = 5 * time.Second
)

type modMessageRecord struct {
	ID            string         `json:"id"`
	ThreadID      string         `json:"threadId"`
	SenderID      string         `json:"senderId"`
	SenderName    string         `json:"senderName"`
	ResponderName string         `json:"responderName,omitempty"`
	IsOp          bool           `json:"isOp"`
	Text          string         `json:"text"`
	Time          string         `json:"time"`
	AllowedOps    map[string]bool `json:"-"`
}

type modThread struct {
	ThreadID string
	OwnerKey string // verified authenticated identity (never raw display name)
	Messages []modMessageRecord
	Updated  time.Time
}

var (
	modInboxMu sync.Mutex
	modInbox   = make(map[string]map[string]*modThread) // groupName -> threadID -> thread
)

// appendModMessage stores a private message in bounded per-session memory.
// It is never written to disk, chat history, recordings, or logs.
// allowedOpIDs records which operators were present when the message was sent so
// newly promoted operators cannot inspect past private conversations.
func appendModMessage(groupName, threadID, ownerKey string, msg modMessageRecord, allowedOpIDs []string) {
	if groupName == "" || threadID == "" {
		return
	}
	ops := make(map[string]bool, len(allowedOpIDs))
	for _, id := range allowedOpIDs {
		ops[id] = true
	}
	msg.AllowedOps = ops

	modInboxMu.Lock()
	defer modInboxMu.Unlock()

	gMap := modInbox[groupName]
	if gMap == nil {
		gMap = make(map[string]*modThread)
		modInbox[groupName] = gMap
	}
	th := gMap[threadID]
	if th == nil {
		if len(gMap) >= maxModThreadsPerGroup {
			var oldestKey string
			var oldestTime time.Time
			for k, existing := range gMap {
				if oldestKey == "" || existing.Updated.Before(oldestTime) {
					oldestKey = k
					oldestTime = existing.Updated
				}
			}
			if oldestKey != "" {
				delete(gMap, oldestKey)
			}
		}
		th = &modThread{
			ThreadID: threadID,
			OwnerKey: ownerKey,
			Messages: make([]modMessageRecord, 0, 8),
		}
		gMap[threadID] = th
	}
	th.Updated = time.Now()
	th.Messages = append(th.Messages, msg)
	if len(th.Messages) > maxModMsgsPerThread {
		th.Messages = th.Messages[len(th.Messages)-maxModMsgsPerThread:]
	}
}

// clearModInbox removes all private moderator conversations for a group when the session ends.
func clearModInbox(groupName string) {
	modInboxMu.Lock()
	delete(modInbox, groupName)
	modInboxMu.Unlock()
}

// verifiedOwnerKey returns a reconnect-safe key ONLY for authenticated identities
// (non-empty tokenID or non-empty authenticated username); empty string for guests.
func verifiedOwnerKey(c *webClient) string {
	c.mu.Lock()
	tok := c.tokenID
	c.mu.Unlock()
	if tok != "" {
		return "tok:" + tok
	}
	return ""
}
