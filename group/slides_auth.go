package group

import (
	crand "crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"regexp"
	"slices"
	"sync"
)

type slidesTokenEntry struct {
	token    string
	group    string
	clientID string
}

var (
	safeGroupKeyRe = regexp.MustCompile(`^[a-zA-Z0-9_-]{2,48}$`)

	slidesTokens struct {
		mu           sync.RWMutex
		byClient     map[string]slidesTokenEntry
		viewByClient map[string]slidesTokenEntry
	}
)

// SafeGroupKey maps any valid group name to a collision-resistant, path-safe
// single directory segment suitable for /slides/<key>/ URLs and cookies.
func SafeGroupKey(groupName string) string {
	if safeGroupKeyRe.MatchString(groupName) {
		return groupName
	}
	h := sha256.Sum256([]byte(groupName))
	return "g-" + hex.EncodeToString(h[:12])
}

func randomSlidesToken() string {
	buf := make([]byte, 24)
	if _, err := crand.Read(buf); err != nil {
		return ""
	}
	return base64.RawURLEncoding.EncodeToString(buf)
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
	tok := randomSlidesToken()
	if tok == "" {
		return ""
	}
	slidesTokens.byClient[clientID] = slidesTokenEntry{
		token:    tok,
		group:    groupName,
		clientID: clientID,
	}
	return tok
}

// IssueSlidesViewToken returns a room-scoped ephemeral view token for any
// active attendee in groupName so slide PNG requests stay restricted to room members.
func IssueSlidesViewToken(groupName, clientID string) string {
	if groupName == "" || clientID == "" {
		return ""
	}
	slidesTokens.mu.Lock()
	defer slidesTokens.mu.Unlock()
	if slidesTokens.viewByClient == nil {
		slidesTokens.viewByClient = make(map[string]slidesTokenEntry)
	}
	if existing, ok := slidesTokens.viewByClient[clientID]; ok && existing.group == groupName && existing.token != "" {
		return existing.token
	}
	tok := randomSlidesToken()
	if tok == "" {
		return ""
	}
	slidesTokens.viewByClient[clientID] = slidesTokenEntry{
		token:    tok,
		group:    groupName,
		clientID: clientID,
	}
	return tok
}

// RevokeSlidesUploadToken deletes only the upload token (e.g. when demoted to listener).
func RevokeSlidesUploadToken(clientID string) {
	if clientID == "" {
		return
	}
	slidesTokens.mu.Lock()
	delete(slidesTokens.byClient, clientID)
	slidesTokens.mu.Unlock()
}

// RevokeSlidesToken deletes both upload and view tokens held by clientID.
func RevokeSlidesToken(clientID string) {
	if clientID == "" {
		return
	}
	slidesTokens.mu.Lock()
	delete(slidesTokens.byClient, clientID)
	delete(slidesTokens.viewByClient, clientID)
	slidesTokens.mu.Unlock()
}

// ValidateSlidesToken verifies an upload token against an active client in
// groupName that still holds present or op permission.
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

// ValidateSlidesViewToken verifies a view token for an exact group name.
func ValidateSlidesViewToken(groupName, token string) bool {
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
	for _, entry := range slidesTokens.viewByClient {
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
	if g.GetClient(matchedClientID) == nil {
		RevokeSlidesToken(matchedClientID)
		return false
	}
	return true
}

// ValidateSlidesViewTokenByKey verifies a view token against a SafeGroupKey URL segment.
func ValidateSlidesViewTokenByKey(groupKey, token string) bool {
	if !safeGroupKeyRe.MatchString(groupKey) || len(token) < 16 {
		return false
	}
	tokBytes := []byte(token)
	var matchedGroup, matchedClientID string
	slidesTokens.mu.RLock()
	for _, entry := range slidesTokens.viewByClient {
		if SafeGroupKey(entry.group) != groupKey {
			continue
		}
		if subtle.ConstantTimeCompare([]byte(entry.token), tokBytes) == 1 {
			matchedGroup = entry.group
			matchedClientID = entry.clientID
			break
		}
	}
	slidesTokens.mu.RUnlock()
	if matchedClientID == "" {
		return false
	}
	g := Get(matchedGroup)
	if g == nil || g.GetClient(matchedClientID) == nil {
		RevokeSlidesToken(matchedClientID)
		return false
	}
	return true
}
