package diskwriter

import (
	"bufio"
	crand "crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/at-wat/ebml-go/mkvcore"
	"github.com/at-wat/ebml-go/webm"
	"github.com/pion/rtp"
	"github.com/pion/rtp/codecs"
	"github.com/pion/webrtc/v4/pkg/media"

	"github.com/jech/samplebuilder"

	gcodecs "github.com/jech/galene/codecs"
	"github.com/jech/galene/conn"
	"github.com/jech/galene/group"
	"github.com/jech/galene/rtptime"
)

const (
	audioMaxLate      = 32
	videoMaxLate      = 256
	writeBufBytes     = 256 * 1024 // 256 KB buffer cuts raw disk write syscalls ~98%
	cuesReservedBytes = 32 * 1024  // 32 KB reserved header index for Cues + Duration
)

// bufferedWriteCloser wraps an io.WriteCloser with a bufio.Writer and flushes
// before closing the underlying writer so recorded WebM streams remain intact.
type bufferedWriteCloser struct {
	bw *bufio.Writer
	wc io.WriteCloser
}

func newBufferedWriteCloser(wc io.WriteCloser, size int) *bufferedWriteCloser {
	return &bufferedWriteCloser{
		bw: bufio.NewWriterSize(wc, size),
		wc: wc,
	}
}

func (b *bufferedWriteCloser) Write(p []byte) (int, error) {
	return b.bw.Write(p)
}

func (b *bufferedWriteCloser) Close() error {
	flushErr := b.bw.Flush()
	closeErr := b.wc.Close()
	if flushErr != nil {
		return flushErr
	}
	return closeErr
}

// bufferedFileWriteCloser adds WriteAt support over *os.File for EBML Cues and
// Duration finalization. It flushes buffered bytes before calling f.WriteAt so
// subsequent Close flushes never overwrite patched header metadata.
type bufferedFileWriteCloser struct {
	bufferedWriteCloser
	f *os.File
}

func newBufferedFileWriteCloser(f *os.File, size int) *bufferedFileWriteCloser {
	return &bufferedFileWriteCloser{
		bufferedWriteCloser: *newBufferedWriteCloser(f, size),
		f:                   f,
	}
}

func (b *bufferedFileWriteCloser) WriteAt(p []byte, off int64) (int, error) {
	if err := b.bw.Flush(); err != nil {
		return 0, err
	}
	return b.f.WriteAt(p, off)
}

var Directory string

// OnFileClosed is invoked asynchronously after a recorded media file is
// flushed and closed on disk.
var OnFileClosed func(groupName, filename string)

// SessionTrack describes a single recorded stream within a recording session.
type SessionTrack struct {
	Filename    string `json:"filename"`
	Username    string `json:"username"`
	StreamLabel string `json:"streamLabel"`
	HasAudio    bool   `json:"hasAudio"`
	HasVideo    bool   `json:"hasVideo"`
	OffsetMs    int64  `json:"offsetMs"`
	DurationMs  int64  `json:"durationMs"`
}

// SessionManifest records all tracks captured during one Start->Stop recording.
type SessionManifest struct {
	SessionID string         `json:"sessionId"`
	Group     string         `json:"group"`
	StartedAt time.Time      `json:"startedAt"`
	EndedAt   time.Time      `json:"endedAt"`
	Tracks    []SessionTrack `json:"tracks"`
}

// OnSessionClosed is invoked asynchronously after a recording session finishes
// closing all tracks and writes its .sessions/<sessionId>.json manifest.
var OnSessionClosed func(groupName, sessionID string, tracks []SessionTrack)

type Client struct {
	group     *group.Group
	id        string
	sessionID string
	startedAt time.Time
	dir       string
	root      *os.Root

	mu     sync.Mutex
	down   map[string]*diskConn
	closed atomic.Bool

	sessionMu     sync.Mutex
	sessionTracks []SessionTrack
}

func newId() string {
	b := make([]byte, 16)
	crand.Read(b)
	return hex.EncodeToString(b)
}

func newSessionID(started time.Time) string {
	var b [2]byte
	_, _ = crand.Read(b[:])
	return started.Format("2006-01-02T15-04-05") + "-" + hex.EncodeToString(b[:])
}

func New(g *group.Group) (*Client, error) {
	directory := filepath.Join(Directory, g.Name())
	err := os.MkdirAll(directory, 0700)
	if err != nil {
		return nil, err
	}

	root, err := os.OpenRoot(directory)
	if err != nil {
		return nil, err
	}

	started := time.Now().UTC()
	return &Client{
		group:     g,
		id:        newId(),
		sessionID: newSessionID(started),
		startedAt: started,
		dir:       directory,
		root:      root,
	}, nil
}

func (client *Client) Group() *group.Group {
	return client.group
}

func (client *Client) Id() string {
	return client.id
}

func (client *Client) Username() string {
	return "RECORDING"
}

func (client *Client) Init(string, []string) {
	return
}

func (client *Client) Permissions() []string {
	return []string{"system"}
}

func (client *Client) Data() map[string]interface{} {
	return nil
}

func (client *Client) PushClient(group, kind, id, username string, perms []string, data map[string]interface{}) error {
	return nil
}

func (client *Client) RequestConns(target group.Client, g *group.Group, id string) error {
	return nil
}

func (client *Client) Close() error {
	if client.closed.Swap(true) {
		return nil
	}
	client.mu.Lock()
	conns := client.down
	client.down = nil
	root := client.root
	client.mu.Unlock()
	for _, down := range conns {
		down.Close()
	}
	if root != nil {
		root.Close()
	}

	client.sessionMu.Lock()
	tracks := append([]SessionTrack(nil), client.sessionTracks...)
	client.sessionMu.Unlock()
	if len(tracks) > 0 && client.dir != "" && client.sessionID != "" {
		manifest := SessionManifest{
			SessionID: client.sessionID,
			Group:     client.group.Name(),
			StartedAt: client.startedAt,
			EndedAt:   time.Now().UTC(),
			Tracks:    tracks,
		}
		writeSessionManifest(client.dir, manifest)
		if OnSessionClosed != nil {
			go OnSessionClosed(client.group.Name(), client.sessionID, tracks)
		}
	}
	return nil
}

func writeSessionManifest(groupDir string, m SessionManifest) {
	sessionsDir := filepath.Join(groupDir, ".sessions")
	if err := os.MkdirAll(sessionsDir, 0700); err != nil {
		log.Printf("diskwriter manifest mkdir: %v", err)
		return
	}
	target := filepath.Join(sessionsDir, m.SessionID+".json")
	tmp, err := os.CreateTemp(sessionsDir, ".manifest-*.tmp")
	if err != nil {
		log.Printf("diskwriter manifest tmp: %v", err)
		return
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	enc := json.NewEncoder(tmp)
	enc.SetIndent("", "  ")
	if err := enc.Encode(m); err != nil {
		_ = tmp.Close()
		return
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return
	}
	if err := tmp.Close(); err != nil {
		return
	}
	_ = os.Chmod(tmpPath, 0600)
	if err := os.Rename(tmpPath, target); err != nil {
		log.Printf("diskwriter manifest rename: %v", err)
		return
	}
	cleanup = false
}

func (client *Client) Kick(id string, user *string, message string) error {
	err := client.Close()
	go group.DelClient(client)
	return err
}

func (client *Client) Addr() net.Addr {
	return nil
}

func (client *Client) Joined(group, kind string) error {
	return nil
}

func (client *Client) PushConn(g *group.Group, id string, up conn.Up, tracks []conn.UpTrack, replace string) error {
	if client.group != g {
		return nil
	}

	client.mu.Lock()
	defer client.mu.Unlock()

	if client.closed.Load() {
		return errors.New("disk client is closed")
	}

	if replace != "" {
		rp := client.down[replace]
		if rp != nil {
			rp.Close()
			delete(client.down, replace)
		} else {
			log.Printf("Disk writer: replacing unknown connection")
		}
	}

	old := client.down[id]
	if old != nil {
		old.Close()
		delete(client.down, id)
	}

	if up == nil || len(tracks) == 0 {
		return nil
	}

	if client.down == nil {
		client.down = make(map[string]*diskConn)
	}

	down, err := newDiskConn(client, up, tracks)
	if err != nil {
		g.WallOps("Write to disk: " + err.Error())
		return err
	}
	if down == nil {
		return nil
	}

	client.down[up.Id()] = down
	return nil
}

type diskConn struct {
	client      *Client
	username    string
	streamLabel string
	hasAudio    bool
	hasVideo    bool

	mu                sync.Mutex
	file              *os.File
	filename          string
	openedAt          time.Time
	openOffsetMs      int64
	remote            conn.Up
	tracks            []*diskTrack
	width, height     uint32
	lastWarning       time.Time
	originLocal       time.Time
	originRemote      uint64
	closing           bool
	permanentlyClosed bool
}

// called locked
func (conn *diskConn) warn(message string) {
	now := time.Now()
	if now.Sub(conn.lastWarning) < 10*time.Second {
		return
	}
	log.Println(message)
	conn.client.group.WallOps(message)
	conn.lastWarning = now
}

// called locked
func (conn *diskConn) open(extension string) error {
	if conn.file != nil {
		return errors.New("already open")
	}

	file, filename, err := openDiskFile(conn.client.root, conn.username, extension)
	if err != nil {
		return err
	}

	now := time.Now().UTC()
	offsetMs := now.Sub(conn.client.startedAt).Milliseconds()
	if offsetMs < 0 {
		offsetMs = 0
	}
	conn.file = file
	conn.filename = filename
	conn.openedAt = now
	conn.openOffsetMs = offsetMs
	return nil
}

// called locked
func (conn *diskConn) close() []*diskTrack {
	if conn.closing {
		return nil
	}
	conn.closing = true
	defer func() { conn.closing = false }()

	conn.originLocal = time.Time{}
	conn.originRemote = 0

	closedFilename := conn.filename
	openedAt := conn.openedAt
	openOffsetMs := conn.openOffsetMs
	hadWriter := false
	tracks := make([]*diskTrack, 0, len(conn.tracks))
	for _, t := range conn.tracks {
		// Never open a new file while flushing buffered frames during close.
		if err := t.writeBuffered(true, false); err != nil {
			log.Printf("diskwriter flush: %v", err)
		}
		if t.writer != nil {
			hadWriter = true
			if err := t.writer.Close(); err != nil {
				log.Printf("diskwriter close: %v", err)
			}
			t.writer = nil
		}
		t.origin = none
		tracks = append(tracks, t)
	}
	conn.file = nil
	conn.filename = ""
	if hadWriter && closedFilename != "" {
		durMs := int64(0)
		if !openedAt.IsZero() {
			durMs = time.Since(openedAt).Milliseconds()
			if durMs < 0 {
				durMs = 0
			}
		}
		conn.client.sessionMu.Lock()
		conn.client.sessionTracks = append(conn.client.sessionTracks, SessionTrack{
			Filename:    closedFilename,
			Username:    conn.username,
			StreamLabel: conn.streamLabel,
			HasAudio:    conn.hasAudio,
			HasVideo:    conn.hasVideo,
			OffsetMs:    openOffsetMs,
			DurationMs:  durMs,
		})
		conn.client.sessionMu.Unlock()
		if OnFileClosed != nil {
			go OnFileClosed(conn.client.group.Name(), closedFilename)
		}
	}
	return tracks
}

func (conn *diskConn) Close() error {
	conn.remote.DelLocal(conn)

	conn.mu.Lock()
	conn.permanentlyClosed = true
	tracks := conn.close()
	conn.mu.Unlock()

	for _, t := range tracks {
		t.remote.DelLocal(t)
	}
	return nil
}

var replacer = strings.NewReplacer(
	"/", "-slash-",
	"\\", "-backslash-",
)

// sanitise sanitises a string so it can be safely used in a filename
// It does not need to be injective, since we check for filename collisions.
func sanitise(s string) string {
	return replacer.Replace(s)
}

func openDiskFile(root *os.Root, username, extension string) (*os.File, string, error) {
	filenameFormat := "2006-01-02T15:04:05.000"
	if runtime.GOOS == "windows" {
		filenameFormat = "2006-01-02T15-04-05-000"
	}

	filename := time.Now().Format(filenameFormat)
	if username != "" {
		filename = filename + "-" + sanitise(username)
	}
	for counter := 0; counter < 100; counter++ {
		var fn string
		if counter == 0 {
			fn = fmt.Sprintf("%v.%v", filename, extension)
		} else {
			fn = fmt.Sprintf("%v-%02d.%v",
				filename, counter, extension,
			)
		}

		f, err := root.OpenFile(
			fn, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600,
		)
		if err == nil {
			return f, fn, nil
		} else if !errors.Is(err, os.ErrExist) {
			return nil, "", err
		}
	}
	return nil, "", errors.New("couldn't create file")
}

type maybeUint32 uint64

const none maybeUint32 = 0

func some(value uint32) maybeUint32 {
	return maybeUint32(uint64(1<<32) | uint64(value))
}

func valid(m maybeUint32) bool {
	return (m & (1 << 32)) != 0
}

func value(m maybeUint32) uint32 {
	return uint32(m)
}

type diskTrack struct {
	remote conn.UpTrack
	conn   *diskConn

	writer    mkvcore.BlockWriteCloser
	builder   *samplebuilder.SampleBuilder
	lastSeqno maybeUint32

	origin maybeUint32

	remoteNTP uint64
	remoteRTP uint32

	kfRequested time.Time
	lastKf      time.Time
	savedKf     *rtp.Packet
}

func newDiskConn(client *Client, up conn.Up, remoteTracks []conn.UpTrack) (*diskConn, error) {
	var audio, video conn.UpTrack

	for _, remote := range remoteTracks {
		codec := remote.Codec().MimeType
		if strings.EqualFold(codec, "audio/opus") {
			if audio == nil {
				audio = remote
			} else {
				client.group.WallOps("Multiple audio tracks, recording just one")
			}
		} else if strings.EqualFold(codec, "video/vp8") ||
			strings.EqualFold(codec, "video/vp9") ||
			strings.EqualFold(codec, "video/h264") {
			if video == nil || video.Label() == "l" {
				video = remote
			} else if remote.Label() != "l" {
				client.group.WallOps("Multiple video tracks, recording just one")
			}
		} else {
			client.group.WallOps("Unknown codec, " + codec + ", not recording")
		}
	}

	if video == nil && audio == nil {
		return nil, errors.New("no usable tracks found")
	}

	tracks := make([]conn.UpTrack, 0, 2)
	if audio != nil {
		tracks = append(tracks, audio)
	}
	if video != nil {
		tracks = append(tracks, video)
	}

	_, username := up.User()
	conn := diskConn{
		client:      client,
		username:    username,
		streamLabel: up.Label(),
		hasAudio:    audio != nil,
		tracks:      make([]*diskTrack, 0, len(tracks)),
		remote:      up,
	}

	for _, remote := range tracks {
		var builder *samplebuilder.SampleBuilder
		codec := remote.Codec()
		if strings.EqualFold(codec.MimeType, "audio/opus") {
			builder = samplebuilder.New(
				audioMaxLate,
				&codecs.OpusPacket{}, codec.ClockRate,
			)
		} else if strings.EqualFold(codec.MimeType, "video/vp8") {
			builder = samplebuilder.New(
				videoMaxLate,
				&codecs.VP8Packet{}, codec.ClockRate,
			)
			conn.hasVideo = true
		} else if strings.EqualFold(codec.MimeType, "video/vp9") {
			builder = samplebuilder.New(
				videoMaxLate, &codecs.VP9Packet{},
				codec.ClockRate,
			)
			conn.hasVideo = true
		} else if strings.EqualFold(codec.MimeType, "video/h264") {
			builder = samplebuilder.New(
				videoMaxLate, &codecs.H264Packet{},
				codec.ClockRate,
			)
			conn.hasVideo = true
		} else {
			// this shouldn't happen
			return nil, errors.New(
				"cannot record codec " + codec.MimeType,
			)
		}
		track := &diskTrack{
			remote:  remote,
			builder: builder,
			conn:    &conn,
		}
		conn.tracks = append(conn.tracks, track)
	}

	// Only do this after all tracks have been added to conn, to avoid
	// racing on hasVideo.
	for _, t := range conn.tracks {
		err := t.remote.AddLocal(t)
		if err != nil {
			log.Printf("Couldn't add disk track: %v", err)
			conn.warn("Couldn't add disk track: " + err.Error())
		}
	}
	err := up.AddLocal(&conn)
	if err != nil {
		for _, t := range conn.tracks {
			t.remote.DelLocal(t)
		}
		return nil, err
	}
	// Request an initial keyframe immediately so mid-stream video recording starts promptly.
	for _, t := range conn.tracks {
		if strings.HasPrefix(strings.ToLower(t.remote.Codec().MimeType), "video/") {
			requestKeyframe(t)
		}
	}

	return &conn, nil
}

func (t *diskTrack) SetCname(string) {
}

func (t *diskTrack) Write(buf []byte) (int, error) {
	t.conn.mu.Lock()
	defer t.conn.mu.Unlock()

	if t.builder == nil || t.conn.permanentlyClosed || t.conn.client.closed.Load() {
		return 0, nil
	}

	// samplebuilder retains packets
	data := make([]byte, len(buf))
	copy(data, buf)
	p := new(rtp.Packet)
	err := p.Unmarshal(data)
	if err != nil {
		log.Printf("Diskwriter: %v", err)
		return 0, nil
	}

	if valid(t.lastSeqno) {
		lastSeqno := uint16(value(t.lastSeqno))
		if ((p.SequenceNumber - lastSeqno) & 0x8000) == 0 {
			// jump forward
			count := p.SequenceNumber - lastSeqno
			if count < 256 {
				for i := uint16(1); i < count; i++ {
					fetch(t, lastSeqno+i)
				}
			} else {
				requestKeyframe(t)
			}
			t.lastSeqno = some(uint32(p.SequenceNumber))
		} else {
			// jump backward
			count := lastSeqno - p.SequenceNumber
			if count >= 512 {
				t.lastSeqno = none
				requestKeyframe(t)
			}
		}
	} else {
		t.lastSeqno = some(uint32(p.SequenceNumber))
	}

	err = t.writeRTP(p)
	if err != nil {
		return 0, err
	}
	return len(buf), nil
}

func fetch(t *diskTrack, seqno uint16) {
	// since the samplebuilder retains packets, use a fresh buffer
	buf := make([]byte, 1504)
	n := t.remote.GetPacket(seqno, buf, false)
	if n == 0 {
		return
	}
	p := new(rtp.Packet)
	err := p.Unmarshal(buf[:n])
	if err != nil {
		return
	}
	t.writeRTP(p)
}

func requestKeyframe(t *diskTrack) {
	now := time.Now()
	if now.Sub(t.kfRequested) > 500*time.Millisecond {
		t.remote.RequestKeyframe()
		t.kfRequested = now
	}
}

// writeRTP writes the packet without fetching lost packets
// Called locked.
func (t *diskTrack) writeRTP(p *rtp.Packet) error {
	codec := t.remote.Codec().MimeType
	if len(codec) > 6 && strings.EqualFold(codec[:6], "video/") {
		kf, _ := gcodecs.Keyframe(codec, p)
		if kf {
			t.savedKf = p
			t.lastKf = time.Now()
			if !valid(t.origin) {
				t.setOrigin(
					p.Timestamp, time.Now(),
					t.remote.Codec().ClockRate,
				)
			}
		} else if time.Since(t.lastKf) > 4*time.Second {
			requestKeyframe(t)
		}
	}

	if !valid(t.origin) {
		if !t.conn.hasVideo || !t.conn.originLocal.Equal(time.Time{}) {
			t.setOrigin(
				p.Timestamp, time.Now(),
				t.remote.Codec().ClockRate,
			)
		}
	}

	t.builder.Push(p)

	return t.writeBuffered(false, true)
}

// writeBuffered writes buffered samples to disk.  If force is true, then
// samples will be flushed even if they are preceded by incomplete
// samples. If allowOpen is false, no new output file will be opened.
func (t *diskTrack) writeBuffered(force, allowOpen bool) error {
	codec := t.remote.Codec().MimeType

	for {
		var sample *media.Sample
		var ts uint32
		if !force {
			sample, ts = t.builder.PopWithTimestamp()
		} else {
			sample, ts = t.builder.ForcePopWithTimestamp()
		}
		if sample == nil {
			return nil
		}

		if valid(t.origin) && int32(ts-value(t.origin)) < 0 {
			if value(t.origin)-ts < 0x10000 {
				// late packet before origin, drop
				continue
			}
			// we've gone around 2^31 timestamps, force
			// creating a new file to avoid wraparound
			t.conn.close()
		}

		var keyframe bool
		if len(codec) > 6 && strings.EqualFold(codec[:6], "video/") {
			if t.savedKf == nil {
				keyframe = false
			} else {
				keyframe = (ts == t.savedKf.Timestamp)
			}

			if keyframe && allowOpen {
				w, h := gcodecs.KeyframeDimensions(
					codec, t.savedKf,
				)
				err := t.conn.initWriter(w, h, t, ts)
				if err != nil {
					t.conn.warn(
						"Write to disk " + err.Error(),
					)
					return err
				}
			}
		} else {
			keyframe = true
			if t.writer == nil && allowOpen {
				if !t.conn.hasVideo {
					err := t.conn.initWriter(0, 0, t, ts)
					if err != nil {
						t.conn.warn(
							"Write to disk " +
								err.Error(),
						)
						return err
					}
				}
			}
		}

		if t.writer == nil {
			continue
		}

		if !valid(t.origin) {
			log.Println("Invalid origin")
			return nil
		}

		tm := (ts - value(t.origin)) /
			(t.remote.Codec().ClockRate / 1000)
		_, err := t.writer.Write(keyframe, int64(tm), sample.Data)
		if err != nil {
			return err
		}
	}
}

// setOrigin sets the origin of track t after receiving a packet with
// timestamp ts at local time now.
// called locked
func (t *diskTrack) setOrigin(ts uint32, now time.Time, clockrate uint32) {
	sub := func(a, b uint32, hz uint32) time.Duration {
		return rtptime.ToDuration(int64(int32(a-b)), hz)
	}

	if t.conn.originLocal.Equal(time.Time{}) {
		t.origin = some(ts)
		t.conn.originLocal = now
		if t.remoteNTP != 0 {
			remote := rtptime.NTPToTime(t.remoteNTP).Add(
				sub(ts, t.remoteRTP, clockrate),
			)
			t.conn.originRemote = rtptime.TimeToNTP(remote)
		} else {
			t.conn.originRemote = 0
		}
	} else if t.conn.originRemote != 0 && t.remoteNTP != 0 {
		remote := rtptime.NTPToTime(t.remoteNTP).Add(
			sub(ts, t.remoteRTP, clockrate),
		)
		origin := rtptime.NTPToTime(t.conn.originRemote)
		delta := rtptime.FromDuration(remote.Sub(origin), clockrate)
		t.origin = some(ts - uint32(delta))
	} else {
		d := now.Sub(t.conn.originLocal)
		delta := rtptime.FromDuration(d, clockrate)
		t.origin = some(ts - uint32(delta))
		if t.remoteNTP != 0 {
			remote := rtptime.NTPToTime(t.remoteNTP).Add(
				sub(ts, t.remoteRTP, clockrate),
			)
			t.conn.originRemote = rtptime.TimeToNTP(
				remote.Add(-d),
			)
		}
	}
}

// SetTimeOffset adjusts the origin of track t given remote sync information.
func (t *diskTrack) SetTimeOffset(ntp uint64, rtp uint32) {
	t.conn.mu.Lock()
	defer t.conn.mu.Unlock()
	t.setTimeOffset(ntp, rtp, t.remote.Codec().ClockRate)
}

// called locked
func (t *diskTrack) setTimeOffset(ntp uint64, rtp uint32, clockrate uint32) {
	if valid(t.origin) {
		local := rtptime.ToDuration(
			int64(int32(rtp-value(t.origin))), clockrate,
		)
		if t.conn.originRemote == 0 {
			t.conn.originRemote =
				rtptime.TimeToNTP(
					rtptime.NTPToTime(ntp).Add(-local))
		} else {
			remote := rtptime.NTPToTime(ntp).Sub(
				rtptime.NTPToTime(t.conn.originRemote))
			delta := rtptime.FromDuration(remote-local, clockrate)
			t.origin = some(value(t.origin) - uint32(delta))
		}
	}

	t.remoteNTP = ntp
	t.remoteRTP = rtp
}

// adjustOrigin adjusts all origin-related fields of all tracks so that
// the origin of track t is equal to ts.
// Called locked.
func (t *diskTrack) adjustOrigin(ts uint32) {
	if !valid(t.origin) || value(t.origin) == ts {
		return
	}

	offset := rtptime.ToDuration(
		int64(int32(ts-value(t.origin))), t.remote.Codec().ClockRate,
	)

	if !t.conn.originLocal.Equal(time.Time{}) {
		t.conn.originLocal = t.conn.originLocal.Add(offset)
	}
	if t.conn.originRemote != 0 {
		t.conn.originRemote =
			rtptime.TimeToNTP(
				rtptime.NTPToTime(
					t.conn.originRemote,
				).Add(offset),
			)
	}

	for _, tt := range t.conn.tracks {
		if valid(tt.origin) {
			tt.origin = some(value(tt.origin) +
				uint32(rtptime.FromDuration(
					offset,
					tt.remote.Codec().ClockRate,
				)),
			)
		}
	}
}

// called locked
func (conn *diskConn) initWriter(width, height uint32, track *diskTrack, ts uint32) error {
	if conn.permanentlyClosed || conn.closing || conn.client.closed.Load() {
		return nil
	}
	if conn.file != nil {
		if width == conn.width && height == conn.height {
			return nil
		} else {
			conn.close()
		}
	}

	isWebm := true
	mainTrackNumber := uint64(1)
	var desc []mkvcore.TrackDescription
	for i, t := range conn.tracks {
		var entry webm.TrackEntry
		codec := t.remote.Codec()
		if strings.EqualFold(codec.MimeType, "audio/opus") {
			entry = webm.TrackEntry{
				Name:        "Audio",
				TrackNumber: uint64(i + 1),
				CodecID:     "A_OPUS",
				TrackType:   2,
				Audio: &webm.Audio{
					SamplingFrequency: float64(codec.ClockRate),
					Channels:          uint64(codec.Channels),
				},
			}
		} else if strings.EqualFold(codec.MimeType, "video/vp8") {
			mainTrackNumber = uint64(i + 1)
			entry = webm.TrackEntry{
				Name:        "Video",
				TrackNumber: uint64(i + 1),
				CodecID:     "V_VP8",
				TrackType:   1,
				Video: &webm.Video{
					PixelWidth:  uint64(width),
					PixelHeight: uint64(height),
				},
			}
		} else if strings.EqualFold(codec.MimeType, "video/vp9") {
			mainTrackNumber = uint64(i + 1)
			entry = webm.TrackEntry{
				Name:        "Video",
				TrackNumber: uint64(i + 1),
				CodecID:     "V_VP9",
				TrackType:   1,
				Video: &webm.Video{
					PixelWidth:  uint64(width),
					PixelHeight: uint64(height),
				},
			}
		} else if strings.EqualFold(codec.MimeType, "video/h264") {
			mainTrackNumber = uint64(i + 1)
			entry = webm.TrackEntry{
				Name:        "Video",
				TrackNumber: uint64(i + 1),
				CodecID:     "V_MPEG4/ISO/AVC",
				TrackType:   1,
				Video: &webm.Video{
					PixelWidth:  uint64(width),
					PixelHeight: uint64(height),
				},
			}
			isWebm = false
		} else {
			return errors.New("unknown track type")
		}
		desc = append(desc,
			mkvcore.TrackDescription{
				TrackNumber: uint64(i + 1),
				TrackEntry:  entry,
			},
		)
	}

	extension := "webm"
	header := webm.DefaultEBMLHeader
	if !isWebm {
		extension = "mkv"
		h := *header
		h.DocType = "matroska"
		header = &h
	}

	if track != nil {
		track.adjustOrigin(ts)
	}

	err := conn.open(extension)
	if err != nil {
		return err
	}
	cleanupFile := func() {
		fn := conn.filename
		if conn.file != nil {
			_ = conn.file.Close()
			conn.file = nil
		}
		conn.filename = ""
		if fn != "" && conn.client.root != nil {
			_ = conn.client.root.Remove(fn)
		}
	}

	interceptor, err := mkvcore.NewMultiTrackBlockSorter(
		// must be larger than the samplebuilder's MaxLate.
		mkvcore.WithMaxDelayedPackets(videoMaxLate+16),
		mkvcore.WithSortRule(mkvcore.BlockSorterWriteOutdated),
	)
	if err != nil {
		cleanupFile()
		return err
	}

	// Clone SegmentInfo per recording because WithCues mutates Duration in place.
	segInfo := *webm.DefaultSegmentInfo
	segInfo.DateUTC = time.Now().UTC()
	bwc := newBufferedFileWriteCloser(conn.file, writeBufBytes)
	ws, err := mkvcore.NewSimpleBlockWriter(
		bwc, desc,
		mkvcore.WithEBMLHeader(header),
		mkvcore.WithSegmentInfo(&segInfo),
		mkvcore.WithSeekHead(true),
		mkvcore.WithCues(cuesReservedBytes),
		mkvcore.WithMinMaxClusterDuration(mainTrackNumber, 2000, 10000),
		mkvcore.WithBlockInterceptor(interceptor),
		mkvcore.WithOnFatalHandler(func(werr error) {
			log.Printf("diskwriter fatal: %v", werr)
			conn.client.group.WallOps("Write to disk: " + werr.Error())
		}),
	)
	if err != nil {
		cleanupFile()
		return err
	}

	if len(ws) != len(conn.tracks) {
		cleanupFile()
		return errors.New("unexpected number of writers")
	}

	conn.width = width
	conn.height = height

	for i, t := range conn.tracks {
		t.writer = ws[i]
	}
	return nil
}

func (t *diskTrack) GetMaxBitrate() (uint64, int, int) {
	return ^uint64(0), -1, -1
}
