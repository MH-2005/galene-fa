package group

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"maps"
	"net"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/interceptor"
	"github.com/pion/webrtc/v4"

	"github.com/jech/galene/token"
)

var Directory, DataDirectory string
var UseMDNS bool
var UDPMin, UDPMax uint16
var udpMux ice.UDPMux

var totalClients atomic.Int64
var globalMaxClients atomic.Int64
var maxConnsPerIP atomic.Int64

func init() {
	maxConnsPerIP.Store(4)
}

// SetMaxConnsPerIP configures the max simultaneous non-op connections per client IP.
// Values <= 0 disable the limit.
func SetMaxConnsPerIP(limit int) {
	if limit < 0 {
		limit = 0
	}
	maxConnsPerIP.Store(int64(limit))
}

// MaxConnsPerIP returns the current per-IP concurrent connection cap.
func MaxConnsPerIP() int {
	return int(maxConnsPerIP.Load())
}

// SetGlobalMaxClients configures the server-wide concurrent non-op client cap.
// Values <= 0 disable the global cap. Safe to call concurrently (lock-free).
func SetGlobalMaxClients(limit int) {
	if limit < 0 {
		limit = 0
	}
	globalMaxClients.Store(int64(limit))
}

// GlobalMaxClients returns the current global concurrent client limit.
func GlobalMaxClients() int {
	return int(globalMaxClients.Load())
}

// TotalClients returns the live count of connected non-system clients across all groups.
func TotalClients() int {
	return int(totalClients.Load())
}

// OnClientEvent is optionally wired by the admin package to record attendance.
// Parameters: kind ("join"|"leave"), groupName, clientID, username, permissions.
var OnClientEvent func(kind, groupName, clientID, username string, permissions []string)

var ErrUsernameRequired = errors.New("username required")

type NotAuthorisedError struct {
	err error
}

func (err *NotAuthorisedError) Error() string {
	if err.err != nil {
		return "not authorised: " + err.err.Error()
	}
	return "not authorised"
}
func (err *NotAuthorisedError) Unwrap() error {
	return err.err
}

var ErrBadPassword = &NotAuthorisedError{
	err: errors.New("bad password"),
}

var ErrNoSuchUsername = &NotAuthorisedError{
	err: errors.New("user not found"),
}

var ErrDuplicateUsername = &NotAuthorisedError{
	err: errors.New("this username is taken"),
}

type UserError string

func (err UserError) Error() string {
	return string(err)
}

type KickError struct {
	Id       string
	Username *string
	Message  string
}

func (err KickError) Error() string {
	m := "kicked out"
	if err.Message != "" {
		m += " (" + err.Message + ")"
	}
	if err.Username != nil && *err.Username != "" {
		m += " by " + *err.Username
	}
	return m
}

type ProtocolError string

func (err ProtocolError) Error() string {
	return string(err)
}

type ChatHistoryEntry struct {
	Id     string
	Source string
	User   *string
	Time   time.Time
	Kind   string
	Value  interface{}
}

const (
	LowBitrate = 100 * 1024
	MinBitrate = LowBitrate * 2
	MaxBitrate = 1024 * 1024 * 1024
)

// TokenCarrier is an optional interface implemented by clients associated
// with a stateful invite token so AddClient can atomically replace prior
// sessions for the same token without tripping maxConnsPerIP.
type TokenCarrier interface {
	TokenID() string
}

type Group struct {
	name string

	mu          sync.Mutex
	description *Description
	locked      *string
	clients     map[string]Client
	history     []ChatHistoryEntry
	timestamp   time.Time
	data        map[string]interface{}
}

func (g *Group) Name() string {
	return g.name
}

func (g *Group) Locked() (bool, string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.locked != nil {
		return true, *g.locked
	} else {
		return false, ""
	}
}

func (g *Group) SetLocked(locked bool, message string) {
	g.mu.Lock()
	if locked {
		g.locked = &message
	} else {
		g.locked = nil
	}
	clients := g.getClientsUnlocked(nil)
	g.mu.Unlock()

	for _, c := range clients {
		c.Joined(g.Name(), "change")
	}
}

// ValidChatMode normalizes and validates a chat mode identifier.
func ValidChatMode(mode string) (string, bool) {
	switch mode {
	case "public", "mods-only", "both", "closed":
		return mode, true
	default:
		return "public", false
	}
}

// EffectiveChatMode returns the active chat mode for the group:
// session override in g.data["chatMode"] -> legacy g.data["chatLocked"] ->
// class default in g.description.ChatMode -> "public".
func (g *Group) EffectiveChatMode() string {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.effectiveChatModeUnlocked()
}

func (g *Group) effectiveChatModeUnlocked() string {
	if g.data != nil {
		if m, ok := g.data["chatMode"].(string); ok {
			if valid, ok2 := ValidChatMode(m); ok2 {
				return valid
			}
		}
		if locked, ok := g.data["chatLocked"].(bool); ok && locked {
			return "closed"
		}
	}
	if g.description != nil && g.description.ChatMode != "" {
		if valid, ok := ValidChatMode(g.description.ChatMode); ok {
			return valid
		}
	}
	return "public"
}

// AllowPrivateToOps reports whether non-operators may send private messages to moderators.
func (g *Group) AllowPrivateToOps() bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.allowPrivateToOpsUnlocked()
}

func (g *Group) allowPrivateToOpsUnlocked() bool {
	if g.data != nil {
		if v, ok := g.data["allowPrivateToOps"].(bool); ok {
			return v
		}
	}
	if g.description != nil && g.description.AllowPrivateToOps != nil {
		return *g.description.AllowPrivateToOps
	}
	return true
}

// ResolvedData returns a non-empty snapshot of g.data enriched with effective
// chatMode and allowPrivateToOps so JSON omitempty never drops cleared locks.
func (g *Group) ResolvedData() map[string]interface{} {
	g.mu.Lock()
	defer g.mu.Unlock()
	out := maps.Clone(g.data)
	if out == nil {
		out = make(map[string]interface{}, 2)
	}
	out["chatMode"] = g.effectiveChatModeUnlocked()
	out["allowPrivateToOps"] = g.allowPrivateToOpsUnlocked()
	return out
}

// GetOps returns all currently connected clients holding the "op" permission.
func (g *Group) GetOps() []Client {
	g.mu.Lock()
	defer g.mu.Unlock()
	var ops []Client
	for _, c := range g.clients {
		if slices.Contains(c.Permissions(), "op") {
			ops = append(ops, c)
		}
	}
	return ops
}

func (g *Group) Data() map[string]interface{} {
	g.mu.Lock()
	defer g.mu.Unlock()
	return maps.Clone(g.data)
}

func (g *Group) UpdateData(d map[string]interface{}) {
	g.mu.Lock()
	if g.data == nil {
		g.data = make(map[string]interface{})
	}
	for k, v := range d {
		if v == nil {
			delete(g.data, k)
		} else {
			g.data[k] = v
		}
	}
	// Keep legacy chatLocked synchronized with chatMode changes
	if rawMode, hasMode := d["chatMode"]; hasMode {
		if ms, ok := rawMode.(string); ok {
			if valid, ok2 := ValidChatMode(ms); ok2 {
				g.data["chatMode"] = valid
				if valid == "closed" {
					g.data["chatLocked"] = true
				} else {
					delete(g.data, "chatLocked")
				}
			} else {
				delete(g.data, "chatMode")
			}
		} else if rawMode == nil {
			delete(g.data, "chatMode")
		}
	} else if rawLock, hasLock := d["chatLocked"]; hasLock {
		if locked, ok := rawLock.(bool); ok && locked {
			g.data["chatMode"] = "closed"
		} else if rawLock == nil || !locked {
			if cur, _ := g.data["chatMode"].(string); cur == "closed" {
				g.data["chatMode"] = "public"
			}
		}
	}
	clients := g.getClientsUnlocked(nil)
	g.mu.Unlock()

	for _, c := range clients {
		c.Joined(g.Name(), "change")
	}
}

func (g *Group) Description() *Description {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.description
}

func (g *Group) ClientCount() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return len(g.clients)
}

// HumanClientCount returns the count of non-system (human) clients in the group.
func (g *Group) HumanClientCount() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	count := 0
	for _, c := range g.clients {
		if !slices.Contains(c.Permissions(), "system") {
			count++
		}
	}
	return count
}

func (g *Group) mayExpire() bool {
	g.mu.Lock()
	defer g.mu.Unlock()

	if g.description.Public {
		return false
	}
	if len(g.clients) > 0 {
		return false
	}
	return time.Since(g.timestamp) > maxHistoryAge(g.description)
}

var groups struct {
	mu     sync.Mutex
	groups map[string]*Group
}

func (g *Group) API() (*webrtc.API, error) {
	g.mu.Lock()
	codecs := g.description.Codecs
	g.mu.Unlock()

	return APIFromNames(codecs)
}

func fmtpValue(fmtp, key string) string {
	fields := strings.Split(fmtp, ";")
	for _, f := range fields {
		k, v, found := strings.Cut(f, "=")
		if found && k == key {
			return v
		}
	}
	return ""
}

func CodecPayloadType(codec webrtc.RTPCodecCapability) (webrtc.PayloadType, error) {
	switch strings.ToLower(codec.MimeType) {
	case "video/vp8":
		return 96, nil
	case "video/vp9":
		profile := fmtpValue(codec.SDPFmtpLine, "profile-id")
		switch profile {
		case "", "0":
			return 98, nil
		case "2":
			return 100, nil
		default:
			return 0, fmt.Errorf("unknown VP9 profile %v", profile)

		}
	case "video/av1":
		return 35, nil
	case "video/h264":
		profile := fmtpValue(codec.SDPFmtpLine, "profile-level-id")
		if profile == "" {
			return 102, nil
		}
		if len(profile) < 4 {
			return 0, errors.New("malforned H.264 profile")
		}
		switch strings.ToLower(profile[:4]) {
		case "4200":
			return 102, nil
		case "42e0":
			return 108, nil
		default:
			return 0, fmt.Errorf(
				"unknown H.264 profile %v", profile,
			)
		}
	case "audio/opus":
		return 111, nil
	case "audio/g722":
		return 9, nil
	case "audio/pcmu":
		return 0, nil
	case "audio/pcma":
		return 8, nil
	default:
		return 0, fmt.Errorf("unknown codec %v", codec.MimeType)
	}
}

// VideoRTCPFeedback are the RTCP feedback types that we expect for video
// tracks.
var VideoRTCPFeedback = []webrtc.RTCPFeedback{
	{"goog-remb", ""},
	{"nack", ""},
	{"nack", "pli"},
	{"ccm", "fir"},
}

// AudioRTCPFeedback is like VideoRTCPFeedback but for audio tracks.
var AudioRTCPFeedback = []webrtc.RTCPFeedback(nil)

func codecsFromName(name string) ([]webrtc.RTPCodecParameters, error) {
	var codecs []webrtc.RTPCodecCapability

	switch name {
	case "vp8":
		codecs = []webrtc.RTPCodecCapability{
			{
				"video/VP8", 90000, 0,
				"",
				VideoRTCPFeedback,
			},
		}
	case "vp9":
		codecs = []webrtc.RTPCodecCapability{
			{
				"video/VP9", 90000, 0,
				"profile-id=0",
				VideoRTCPFeedback,
			},
			{
				"video/VP9", 90000, 0,
				"profile-id=2",
				VideoRTCPFeedback,
			},
		}
	case "av1":
		codecs = []webrtc.RTPCodecCapability{
			{
				"video/AV1", 90000, 0,
				"",
				VideoRTCPFeedback,
			},
		}
	case "h264":
		codecs = []webrtc.RTPCodecCapability{
			{
				"video/H264", 90000, 0,
				"level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
				VideoRTCPFeedback,
			},
		}
	case "opus":
		codecs = []webrtc.RTPCodecCapability{
			{
				"audio/opus", 48000, 2,
				"minptime=10;useinbandfec=1;usedtx=1;stereo=1;sprop-stereo=1",
				AudioRTCPFeedback,
			},
		}
	case "g722":
		codecs = []webrtc.RTPCodecCapability{
			{
				"audio/G722", 8000, 1,
				"",
				AudioRTCPFeedback,
			},
		}
	case "pcmu":
		codecs = []webrtc.RTPCodecCapability{
			{
				"audio/PCMU", 8000, 1,
				"",
				AudioRTCPFeedback,
			},
		}
	case "pcma":
		codecs = []webrtc.RTPCodecCapability{
			{
				"audio/PCMA", 8000, 1,
				"",
				AudioRTCPFeedback,
			},
		}
	default:
		return nil, errors.New("unknown codec")
	}

	parms := make([]webrtc.RTPCodecParameters, 0, len(codecs))
	for _, c := range codecs {
		ptype, err := CodecPayloadType(c)
		if err != nil {
			log.Printf("Couldn't determine ptype for codec %v: %v",
				c.MimeType, err)
			continue
		}
		parms = append(parms, webrtc.RTPCodecParameters{
			RTPCodecCapability: c,
			PayloadType:        ptype,
		})
	}
	return parms, nil
}

func SetUDPMux(port int) error {
	var err error
	udpMux, err = ice.NewMultiUDPMuxFromPort(port)
	return err
}

func APIFromCodecs(codecs []webrtc.RTPCodecParameters) (*webrtc.API, error) {
	s := webrtc.SettingEngine{}
	s.SetSRTPReplayProtectionWindow(512)
	s.DisableActiveTCP(true)
	if !UseMDNS {
		s.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	}

	m := webrtc.MediaEngine{}

	for _, codec := range codecs {
		tpe := webrtc.RTPCodecTypeVideo
		if strings.HasPrefix(strings.ToLower(codec.MimeType), "audio/") {
			tpe = webrtc.RTPCodecTypeAudio
		}
		err := m.RegisterCodec(codec, tpe)
		if err != nil {
			log.Printf("%v", err)
			continue
		}
	}

	if udpMux != nil {
		s.SetICEUDPMux(udpMux)
	} else if UDPMin > 0 && UDPMax > 0 {
		s.SetEphemeralUDPPortRange(UDPMin, UDPMax)
	}

	err := webrtc.ConfigureSimulcastExtensionHeaders(&m)
	if err != nil {
		return nil, err
	}

	ir := interceptor.Registry{}

	return webrtc.NewAPI(
		webrtc.WithSettingEngine(s),
		webrtc.WithMediaEngine(&m),
		webrtc.WithInterceptorRegistry(&ir),
	), nil
}

func APIFromNames(names []string) (*webrtc.API, error) {
	if len(names) == 0 {
		names = []string{"vp8", "opus"}
	}
	var codecs []webrtc.RTPCodecParameters
	for _, n := range names {
		cs, err := codecsFromName(n)
		if err != nil {
			log.Printf("Codec %v: %v", n, err)
			continue
		}
		codecs = append(codecs, cs...)
	}

	return APIFromCodecs(codecs)
}

func Add(name string, desc *Description) (*Group, error) {
	g, notify, lockNotify, kickList, err := add(name, desc)
	if err != nil {
		return g, err
	}
	for _, c := range notify {
		c.Joined(g.Name(), "change")
	}
	dispatchAutoLockKick(g.Name(), lockNotify, kickList)
	return g, nil
}

func validGroupName(name string) bool {
	if strings.ContainsRune(name, '\\') {
		return false
	}
	if s := filepath.Separator; s != '/' && s != '\\' {
		if strings.ContainsRune(name, s) {
			return false
		}
	}

	s := path.Clean("/" + name)
	if s == "/" {
		return false
	}

	return s == "/"+name
}

func add(name string, desc *Description) (*Group, []Client, []Client, []Client, error) {
	if !validGroupName(name) {
		return nil, nil, nil, nil, UserError("illegal group name")
	}

	groups.mu.Lock()
	defer groups.mu.Unlock()

	if groups.groups == nil {
		groups.groups = make(map[string]*Group)
	}

	var err error

	g := groups.groups[name]
	if g == nil {
		if desc == nil {
			desc, err = readDescription(name, true)
			if err != nil {
				return nil, nil, nil, nil, err
			}
		}

		g = &Group{
			name:        name,
			description: desc,
			clients:     make(map[string]Client),
			timestamp:   time.Now(),
		}
		groups.groups[name] = g
	}

	g.mu.Lock()
	defer g.mu.Unlock()

	notify := false
	if desc != nil {
		if !descriptionMatch(g.description, desc) {
			g.description = desc
			notify = true
		}
	} else if !descriptionUnchanged(name, g.description) {
		desc, err = readDescription(name, true)
		if err != nil {
			if !errors.Is(err, os.ErrNotExist) {
				log.Printf("Reading group %v: %v", name, err)
			}
			deleteUnlocked(g)
			return nil, nil, nil, nil, err
		}
		g.description = desc
		notify = true
	}

	var lockNotify, kickList []Client
	if len(g.clients) > 0 {
		lockNotify, kickList = collectAutoLockKickUnlocked(g)
	}

	var clients []Client
	if notify {
		clients = g.getClientsUnlocked(nil)
	}
	return g, clients, lockNotify, kickList, nil
}

func Range(f func(g *Group) bool) {
	groups.mu.Lock()
	defer groups.mu.Unlock()

	for _, g := range groups.groups {
		ok := f(g)
		if !ok {
			break
		}
	}
}

func GetNames() []string {
	names := make([]string, 0)

	Range(func(g *Group) bool {
		names = append(names, g.name)
		return true
	})
	return names
}

type SubGroup struct {
	Name        string `json:"name"`
	ClientCount int    `json:"clientCount,omitempty"`
}

func GetSubGroups(parent string) []SubGroup {
	prefix := parent + "/"
	subgroups := make([]SubGroup, 0)

	Range(func(g *Group) bool {
		if strings.HasPrefix(g.name, prefix) {
			g.mu.Lock()
			count := len(g.clients)
			g.mu.Unlock()
			subgroups = append(subgroups, SubGroup{g.name, count})
		}
		return true
	})
	return subgroups
}

func Get(name string) *Group {
	groups.mu.Lock()
	defer groups.mu.Unlock()
	if groups.groups == nil {
		return nil
	}
	return groups.groups[name]
}

func Delete(name string) bool {
	groups.mu.Lock()
	defer groups.mu.Unlock()
	g := groups.groups[name]
	if g == nil {
		return false
	}

	g.mu.Lock()
	defer g.mu.Unlock()
	return deleteUnlocked(g)
}

// Called with both groups.mu and g.mu taken.
func deleteUnlocked(g *Group) bool {
	if len(g.clients) != 0 {
		return false
	}

	delete(groups.groups, g.name)
	return true
}

func AddClient(group string, c Client, creds ClientCredentials) (*Group, error) {
	g, err := Add(group, nil)
	if err != nil {
		return nil, err
	}

	g.mu.Lock()
	locked := true
	defer func() {
		if locked {
			g.mu.Unlock()
		}
	}()

	clients := g.getClientsUnlocked(nil)

	isSystem := slices.Contains(c.Permissions(), "system")
	incomingTok := ""
	if tc, ok := c.(TokenCarrier); ok {
		incomingTok = tc.TokenID()
	}
	var sameTokenClients []Client
	if incomingTok != "" {
		for _, existing := range clients {
			if etc, ok := existing.(TokenCarrier); ok && etc.TokenID() == incomingTok {
				sameTokenClients = append(sameTokenClients, existing)
			}
		}
	}
	sameTokenSet := make(map[string]bool, len(sameTokenClients))
	for _, old := range sameTokenClients {
		sameTokenSet[old.Id()] = true
	}

	reserved := false
	committed := false
	defer func() {
		if reserved && !committed {
			totalClients.Add(-1)
		}
	}()

	if !isSystem {
		username, perms, err := g.description.GetPermission(
			g.name, creds,
		)
		if err != nil {
			return nil, err
		}

		c.Init(username, perms)

		isOp := slices.Contains(perms, "op")
		if !isOp {
			if g.locked != nil {
				m := *g.locked
				if m == "" {
					m = "this group is locked"
				}
				return nil, UserError(m)
			}
			if g.description.NotBefore != nil ||
				g.description.Expires != nil {
				now := time.Now()
				if g.description.NotBefore != nil &&
					g.description.NotBefore.After(now) {
					return nil, UserError(
						"this group is not open yet",
					)
				}
				if g.description.Expires != nil &&
					g.description.Expires.Before(now) {
					return nil, UserError(
						"this group is closed",
					)
				}
			}
			if g.description.Autokick {
				ops := false
				for _, c := range clients {
					if slices.Contains(
						c.Permissions(), "op",
					) {
						ops = true
						break
					}
				}
				if !ops {
					return nil, UserError(
						"there are no operators " +
							"in this group",
					)
				}
			}
		}

		if !isOp &&
			g.description.MaxClients > 0 {
			if len(g.clients)-len(sameTokenClients) >= g.description.MaxClients {
				return nil, UserError("too many users")
			}
		}

		if !isOp {
			if ipLimit := maxConnsPerIP.Load(); ipLimit > 0 && c.Addr() != nil {
				cHost := clientAddrHost(c.Addr())
				if cHost != "" {
					ipCount := int64(0)
					for _, existing := range clients {
						if sameTokenSet[existing.Id()] {
							continue
						}
						if existing.Addr() != nil && !slices.Contains(existing.Permissions(), "op") && !slices.Contains(existing.Permissions(), "system") {
							if clientAddrHost(existing.Addr()) == cHost {
								ipCount++
							}
						}
					}
					if ipCount >= ipLimit {
						return nil, UserError("تعداد تب‌ها یا اتصالات هم‌زمان از آدرس IP شما به سقف مجاز رسیده است.")
					}
				}
			}
		}

		if !isOp {
			if limit := globalMaxClients.Load(); limit > 0 {
				for {
					cur := totalClients.Load()
					if cur-int64(len(sameTokenClients)) >= limit {
						return nil, UserError("ظرفیت کل سرور تکمیل است. لطفاً کمی بعد دوباره تلاش کنید.")
					}
					if totalClients.CompareAndSwap(cur, cur+1) {
						reserved = true
						break
					}
				}
			}
		}
	}
	id := c.Id()
	if id == "" {
		return nil, errors.New("client has empty id")
	}
	if g.clients[id] != nil {
		return nil, ProtocolError("duplicate client id")
	}
	if !isSystem && !reserved {
		totalClients.Add(1)
		reserved = true
	}
	committed = true
	g.clients[id] = c
	g.timestamp = time.Now()

	c.Joined(g.Name(), "join")

	u := c.Username()
	p := c.Permissions()
	s := c.Data()
	c.PushClient(g.Name(), "add", c.Id(), u, p, s)
	for _, cc := range clients {
		pp := cc.Permissions()
		uu := cc.Username()
		c.PushClient(g.Name(), "add", cc.Id(), uu, pp, cc.Data())
		cc.PushClient(g.Name(), "add", id, u, p, s)
	}
	gName := g.Name()
	g.mu.Unlock()
	locked = false

	// Kick superseded same-token sessions outside g.mu to avoid lock cycles with DelClient.
	for _, old := range sameTokenClients {
		_ = old.Kick("", nil, "این لینک دعوت در تب یا دستگاه دیگری باز شد.")
	}

	// Fire attendance callback outside g.mu to avoid blocking concurrent joins
	if !isSystem && OnClientEvent != nil {
		OnClientEvent("join", gName, id, u, p)
	}

	return g, nil
}

// Checks if the client credentials are correct for a group.
// This only checks the credentials, it ignores group expiry times,
// locked status, etc.
func ClientCredentialsAuthorised(group string, creds ClientCredentials) bool {
	g, err := Add(group, nil)
	if err != nil {
		return false
	}

	g.mu.Lock()
	defer g.mu.Unlock()
	_, _, err = g.description.GetPermission(g.name, creds)
	if err != nil {
		return false
	}

	return true
}

// collectAutoLockKickUnlocked inspects autolock/autokick rules while g.mu is held
// and returns immutable client snapshots to notify/kick after releasing locks.
func collectAutoLockKickUnlocked(g *Group) (notify []Client, kick []Client) {
	if g.description == nil {
		return nil, nil
	}
	if !(g.description.Autolock && g.locked == nil) &&
		!g.description.Autokick {
		return nil, nil
	}

	clients := g.getClientsUnlocked(nil)
	for _, c := range clients {
		if slices.Contains(c.Permissions(), "op") {
			return nil, nil
		}
	}
	if g.description.Autolock && g.locked == nil {
		m := "this group is locked"
		g.locked = &m
		notify = append([]Client(nil), clients...)
	}
	if g.description.Autokick {
		kick = append([]Client(nil), clients...)
	}
	return notify, kick
}

func dispatchAutoLockKick(groupName string, notify, kick []Client) {
	for _, c := range notify {
		c.Joined(groupName, "change")
	}
	if len(kick) > 0 {
		go func(list []Client) {
			for _, c := range list {
				c.Kick(
					"", nil,
					"there are no operators in this group",
				)
			}
		}(kick)
	}
}

func DelClient(c Client) {
	g := c.Group()
	if g == nil {
		return
	}
	g.mu.Lock()
	if g.clients[c.Id()] != c {
		log.Printf("Deleting unknown client")
		g.mu.Unlock()
		return
	}
	delete(g.clients, c.Id())
	if !slices.Contains(c.Permissions(), "system") {
		totalClients.Add(-1)
	}
	g.timestamp = time.Now()
	clients := g.getClientsUnlocked(nil)
	lockNotify, kickList := collectAutoLockKickUnlocked(g)
	g.mu.Unlock()

	c.Joined(g.Name(), "leave")
	RevokeSlidesToken(c.Id())
	if !slices.Contains(c.Permissions(), "system") && OnClientEvent != nil {
		OnClientEvent("leave", g.Name(), c.Id(), c.Username(), c.Permissions())
	}
	for _, cc := range clients {
		cc.PushClient(
			g.Name(), "delete", c.Id(), c.Username(), nil, nil,
		)
	}
	dispatchAutoLockKick(g.Name(), lockNotify, kickList)
}

func (g *Group) GetClients(except Client) []Client {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.getClientsUnlocked(except)
}

func (g *Group) getClientsUnlocked(except Client) []Client {
	clients := make([]Client, 0, len(g.clients))
	for _, c := range g.clients {
		if c != except {
			clients = append(clients, c)
		}
	}
	return clients
}

func (g *Group) GetClient(id string) Client {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.getClientUnlocked(id)
}

func (g *Group) getClientUnlocked(id string) Client {
	for idd, c := range g.clients {
		if idd == id {
			return c
		}
	}
	return nil
}

func (g *Group) Range(f func(c Client) bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	for _, c := range g.clients {
		ok := f(c)
		if !ok {
			break
		}
	}
}

func kickall(g *Group, message string) {
	for _, c := range g.GetClients(nil) {
		c.Kick("", nil, message)
	}
}

func Shutdown(message string) {
	Range(func(g *Group) bool {
		g.SetLocked(true, message)
		kickall(g, message)
		return true
	})
}

type warner interface {
	Warn(oponly bool, message string) error
}

func (g *Group) WallOps(message string) {
	clients := g.GetClients(nil)
	for _, c := range clients {
		w, ok := c.(warner)
		if !ok {
			continue
		}
		err := w.Warn(true, message)
		if err != nil {
			log.Printf("WallOps: %v", err)
		}
	}
}

const maxChatHistory = 50

func (g *Group) ClearChatHistory(id string, userId string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if id == "" && userId == "" {
		g.history = nil
		return
	}
	g.history = slices.DeleteFunc(g.history, func(e ChatHistoryEntry) bool {
		return e.Source == userId && (id == "" || e.Id == id)
	})
}

func (g *Group) AddToChatHistory(id, source string, user *string, time time.Time, kind string, value interface{}) {
	g.mu.Lock()
	defer g.mu.Unlock()

	if len(g.history) >= maxChatHistory {
		copy(g.history, g.history[1:])
		g.history = g.history[:len(g.history)-1]
	}
	g.history = append(g.history,
		ChatHistoryEntry{Id: id, Source: source, User: user, Time: time, Kind: kind, Value: value},
	)
}

func discardObsoleteHistory(h []ChatHistoryEntry, duration time.Duration) []ChatHistoryEntry {
	i := 0
	for i < len(h) {
		if time.Since(h[i].Time) <= duration {
			break
		}
		i++
	}
	if i > 0 {
		copy(h, h[i:])
		h = h[:len(h)-i]
	}
	return h
}

func (g *Group) GetChatHistory() []ChatHistoryEntry {
	g.mu.Lock()
	defer g.mu.Unlock()

	g.history = discardObsoleteHistory(
		g.history, maxHistoryAge(g.description),
	)

	h := make([]ChatHistoryEntry, len(g.history))
	copy(h, g.history)
	return h
}

// Configuration represents the contents of the data/config.json file.
type Configuration struct {
	// The modtime and size of the file.  These are used to detect
	// when a file has changed on disk.
	modTime  time.Time `json:"-"`
	fileSize int64     `json:"-"`

	CanonicalHost    string                     `json:"canonicalHost,omitempty"`
	AllowOrigin      []string                   `json:"allowOrigin,omitempty"`
	AllowAdminOrigin []string                   `json:"allowAdminOrigin,omitempty"`
	ProxyURL         string                     `json:"proxyURL,omitempty"`
	WritableGroups   bool                       `json:"writableGroups,omitempty"`
	Users            map[string]UserDescription `json:"users,omitempty"`

	// obsolete fields
	Admin []ClientPattern `json:"admin,omitempty"`
}

func (conf Configuration) Zero() bool {
	return conf.modTime.Equal(time.Time{}) &&
		conf.fileSize == 0
}

var configuration struct {
	mu            sync.Mutex
	filePath      string
	configuration *Configuration
}

func GetConfiguration() (*Configuration, error) {
	configuration.mu.Lock()
	defer configuration.mu.Unlock()

	if configuration.configuration == nil {
		configuration.configuration = &Configuration{}
	}

	filename := filepath.Join(DataDirectory, "config.json")
	fi, err := os.Stat(filename)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			if !configuration.configuration.Zero() {
				configuration.configuration = &Configuration{}
			}
			return configuration.configuration, nil
		}
		return nil, err
	}

	// Cache only when path, size, and mtime match outside the 2s racy-clean window
	if configuration.filePath == filename &&
		configuration.configuration.modTime.Equal(fi.ModTime()) &&
		configuration.configuration.fileSize == fi.Size() &&
		time.Since(fi.ModTime()) > 2*time.Second {
		return configuration.configuration, nil
	}

	f, err := os.Open(filename)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	d := json.NewDecoder(f)
	d.DisallowUnknownFields()
	var conf Configuration
	err = d.Decode(&conf)
	if err != nil {
		return nil, err
	}
	if conf.Admin != nil {
		log.Printf("%v: field \"admin\" is obsolete, ignored", filename)
		conf.Admin = nil
	}
	conf.modTime = fi.ModTime()
	conf.fileSize = fi.Size()
	configuration.filePath = filename
	configuration.configuration = &conf
	return configuration.configuration, nil
}

func (desc *Description) getPasswordPermission(creds ClientCredentials) (Permissions, error) {
	if creds.Username == nil {
		return Permissions{}, errors.New("username not provided")
	}
	if desc.Users != nil {
		if c, found := desc.Users[*creds.Username]; found {
			ok, err := c.Password.Match(creds.Password)
			if err != nil {
				return Permissions{}, err
			}
			if ok {
				return c.Permissions, nil
			} else {
				return Permissions{}, ErrBadPassword
			}
		}
	}

	if desc.WildcardUser != nil {
		ok, _ := desc.WildcardUser.Password.Match(creds.Password)
		if ok {
			return desc.WildcardUser.Permissions, nil
		}
	}
	return Permissions{}, ErrNoSuchUsername
}

// Return true if there is a user entry with the given username.
// Always return false for an empty username.
func (g *Group) UserExists(username string) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.description.userExists(username)
}

func (desc *Description) userExists(username string) bool {
	if desc.Users == nil {
		return false
	}
	_, found := desc.Users[username]
	return found
}

// validUsername returns true if a string is a valid username.
// On the one hand, we want to allow usernames such as "jch@work"
// or "Alice c/o Bob".  On the other hand, not restricting
// usernames might lead to security vulnaribilities.
// For now, we just do the minimal validation that avoids path traversal.
func validUsername(username string) bool {
	return username == "" || validGroupName(username)
}

func (desc *Description) GetPermission(groupname string, creds ClientCredentials) (string, []string, error) {
	var username string
	var perms []string
	if creds.Token != "" {
		tok, err := token.Parse(creds.Token, desc.AuthKeys)
		if err != nil {
			return "", nil, &NotAuthorisedError{err: err}
		}

		if creds.Username == nil && tok.NeedsUsername() {
			return "", nil, ErrUsernameRequired
		}

		conf, err := GetConfiguration()
		if err != nil {
			return "", nil, err
		}

		username, perms, err =
			tok.Check(conf.CanonicalHost, groupname)
		if err != nil {
			return "", nil, &NotAuthorisedError{err: err}
		}
		if username == "" && creds.Username != nil {
			if desc.userExists(*creds.Username) {
				return "", nil, ErrDuplicateUsername
			}
			username = *creds.Username
		}
	} else if creds.Username != nil {
		username = *creds.Username
		ps, err := desc.getPasswordPermission(creds)
		if err != nil {
			return "", nil, err
		}
		perms = ps.Permissions(desc)
	} else {
		return "", nil, errors.New("neither username nor token provided")
	}

	if !validUsername(username) {
		return "", nil, &NotAuthorisedError{
			errors.New("invalid username"),
		}
	}

	return username, perms, nil
}

type Status struct {
	Name              string `json:"name"`
	Redirect          string `json:"redirect,omitempty"`
	Location          string `json:"location,omitempty"`
	Endpoint          string `json:"endpoint,omitempty"`
	DisplayName       string `json:"displayName,omitempty"`
	Description       string `json:"description,omitempty"`
	AuthServer        string `json:"authServer,omitempty"`
	AuthPortal        string `json:"authPortal,omitempty"`
	Locked                bool   `json:"locked,omitempty"`
	ClientCount           *int   `json:"clientCount,omitempty"`
	CanChangePassword     bool   `json:"canChangePassword,omitempty"`
	GuestPasswordRequired bool   `json:"guestPasswordRequired,omitempty"`
}

// Status returns a group's status.
// Base is the base URL for groups; if omitted, then both the Location and
// Endpoint members are omitted from the result.
func (g *Group) Status(authentified bool, base *url.URL) Status {
	desc := g.Description()

	if desc.Redirect != "" {
		return Status{
			Name:        g.name,
			Redirect:    desc.Redirect,
			DisplayName: desc.DisplayName,
			Description: desc.Description,
		}
	}

	var location, endpoint string
	if base != nil {
		wss := "wss"
		if base.Scheme == "http" {
			wss = "ws"
		}
		l := url.URL{
			Scheme: base.Scheme,
			Host:   base.Host,
			Path: path.Join(
				path.Join(base.Path, "/group/"),
				g.Name()) + "/",
		}
		location = l.String()
		e := url.URL{
			Scheme: wss,
			Host:   base.Host,
			Path:   path.Join(base.Path, "/ws"),
		}
		endpoint = e.String()
	}

	d := Status{
		Name:        g.name,
		Location:    location,
		Endpoint:    endpoint,
		DisplayName: desc.DisplayName,
		AuthServer:  desc.AuthServer,
		AuthPortal:  desc.AuthPortal,
		Description: desc.Description,
		GuestPasswordRequired: desc.WildcardUser != nil &&
			desc.WildcardUser.Password.Type != "" &&
			desc.WildcardUser.Password.Type != "wildcard",
	}

	if authentified || desc.Public {
		// these are considered private information
		locked, _ := g.Locked()
		count := g.ClientCount()
		d.Locked = locked
		d.ClientCount = &count
	}
	if authentified {
		conf, err := GetConfiguration()
		if err == nil {
			d.CanChangePassword = conf.WritableGroups
		}
	}
	return d
}

func clientAddrHost(addr net.Addr) string {
	if addr == nil {
		return ""
	}
	if ta, ok := addr.(*net.TCPAddr); ok && ta.IP != nil {
		return ta.IP.String()
	}
	host, _, err := net.SplitHostPort(addr.String())
	if err != nil {
		return addr.String()
	}
	return host
}

func GetPublic(base *url.URL) []Status {
	gs := make([]Status, 0)
	Range(func(g *Group) bool {
		if locked, _ := g.Locked(); locked {
			return true
		}
		if g.Description().Public {
			gs = append(gs, g.Status(false, base))
		}
		return true
	})
	sort.Slice(gs, func(i, j int) bool {
		return gs[i].Name < gs[j].Name
	})
	return gs
}

// Update checks that all in-memory groups are up-to-date and updates the
// list of public groups.  It also removes from memory any non-public
// groups that haven't been accessed in maxHistoryAge.
func Update() {
	_, err := GetConfiguration()
	if err != nil {
		log.Printf("%v: %v",
			filepath.Join(DataDirectory, "config.json"),
			err,
		)
	}

	names := GetNames()
	for _, name := range names {
		g := Get(name)
		if g == nil {
			continue
		}

		deleted := false
		if g.mayExpire() {
			// Delete checks if the group is still empty
			deleted = Delete(name)
		}

		// update group description
		if !deleted {
			Add(name, nil)
		}
	}

	err = filepath.WalkDir(
		Directory,
		func(path string, d fs.DirEntry, err error) error {
			if err != nil {
				log.Printf("Group file %v: %v", path, err)
				return nil
			}
			if d.IsDir() {
				base := filepath.Base(path)
				if base[0] == '.' {
					log.Printf(
						"Ignoring group directory %v",
						path,
					)
					return fs.SkipDir
				}
				return nil
			}
			filename, err := filepath.Rel(Directory, path)
			if err != nil {
				log.Printf("Group file %v: %v", path, err)
				return nil
			}
			if !strings.HasSuffix(filename, ".json") {
				log.Printf(
					"Unexpected extension for group file %v",
					path,
				)
				return nil
			}
			base := filepath.Base(filename)
			if base[0] == '.' {
				log.Printf("Ignoring group file %v", filename)
				return nil
			}
			name := strings.TrimSuffix(filename, ".json")
			desc, err := GetDescription(name)
			if err != nil {
				log.Printf("Group file %v: %v", path, err)
				return nil
			}
			if desc.Public {
				Add(name, desc)
			}
			return nil
		},
	)

	if err != nil {
		log.Printf("Couldn't read groups: %v", err)
	}
}
