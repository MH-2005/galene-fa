package group

import (
	crand "crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"slices"
	"sync"
)

type slidesTokenEntry struct {
	token    string
	group    string
	clientID string
}

var slidesTokens struct {
	mu       sync.RWMutex
	byClient map[string]slidesTokenEntry
}

// IssueSlidesToken returns a room-scoped ephemeral upload token for a client
// that currently holds present or op permission.
func IssueSlidesToken(groupName, clientID string) string {
	if groupName == "" || clientID == "" {
		return ""
	}
	slidesTokens.mu.Lock()
	defer slidesTokens.mu.Unlock()
	if slidesTokens.byClient == nil {
		slidesTokens.byClient = make(map[string]slidesTokenEntry)
	}
	if existing, ok := slidesTokens.byClient[clientID]; ok && existing.group == groupName && existing.token != "" {
		return existing.token
	}
	buf := make([]byte, 24)
	if _, err := crand.Read(buf); err != nil {
		return ""
	}
	tok := base64.RawURLEncoding.EncodeToString(buf)
	slidesTokens.byClient[clientID] = slidesTokenEntry{
		token:    tok,
		group:    groupName,
		clientID: clientID,
	}
	return tok
}

// RevokeSlidesToken deletes any active slides upload token held by clientID.
func RevokeSlidesToken(clientID string) {
	if clientID == "" {
		return
	}
	slidesTokens.mu.Lock()
	delete(slidesTokens.byClient, clientID)
	slidesTokens.mu.Unlock()
}

// ValidateSlidesToken verifies token against an active client in groupName that
// still holds present or op permission.
func ValidateSlidesToken(groupName, token string) bool {
	if groupName == "" || len(token) < 16 {
		return false
	}
	g := Get(groupName)
	if g == nil {
		return false
	}
	tokBytes := []byte(token)
	var matchedClientID string
	slidesTokens.mu.RLock()
	for _, entry := range slidesTokens.byClient {
		if entry.group != groupName {
			continue
		}
		if subtle.ConstantTimeCompare([]byte(entry.token), tokBytes) == 1 {
			matchedClientID = entry.clientID
			break
		}
	}
	slidesTokens.mu.RUnlock()
	if matchedClientID == "" {
		return false
	}
	c := g.GetClient(matchedClientID)
	if c == nil {
		RevokeSlidesToken(matchedClientID)
		return false
	}
	perms := c.Permissions()
	return slices.Contains(perms, "present") || slices.Contains(perms, "op")
}
