package webserver

import (
	"compress/gzip"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"github.com/jech/cert"
	"github.com/jech/galene/diskwriter"
	"github.com/jech/galene/group"
	"github.com/jech/galene/rtpconn"
)

var server *http.Server

var StaticRoot string
var staticRoot *os.Root

var Insecure bool

// AdminHandler serves /admin/ when configured by the main binary.
var AdminHandler http.Handler

// BrandingHandler serves public /branding.json for White-Label settings.
var BrandingHandler http.Handler

// ShowPublicRooms reports whether /public-groups.json should list active rooms.
var ShowPublicRooms func() bool

// MetricsHandler serves Prometheus-compatible /metrics when configured.
var MetricsHandler http.Handler

type ipRateWindow struct {
	count   int
	resetAt time.Time
}

type ipRateLimiter struct {
	mu      sync.Mutex
	limit   int
	window  time.Duration
	entries map[string]*ipRateWindow
}

func newIPRateLimiter(limit int, window time.Duration) *ipRateLimiter {
	return &ipRateLimiter{limit: limit, window: window, entries: make(map[string]*ipRateWindow)}
}

func (l *ipRateLimiter) allow(ip string) (bool, int) {
	now := time.Now()
	l.mu.Lock()
	defer l.mu.Unlock()
	if len(l.entries) >= 4096 {
		for k, v := range l.entries {
			if now.After(v.resetAt) {
				delete(l.entries, k)
			}
		}
		if len(l.entries) >= 4096 {
			return false, int(l.window.Seconds())
		}
	}
	w, ok := l.entries[ip]
	if !ok || now.After(w.resetAt) {
		l.entries[ip] = &ipRateWindow{count: 1, resetAt: now.Add(l.window)}
		return true, 0
	}
	if w.count >= l.limit {
		secs := int(time.Until(w.resetAt).Seconds())
		if secs < 1 {
			secs = 1
		}
		return false, secs
	}
	w.count++
	return true, 0
}

func reqClientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	if isLoopbackPeer(r) {
		if realIP := strings.TrimSpace(r.Header.Get("X-Real-IP")); realIP != "" {
			if ip := net.ParseIP(realIP); ip != nil {
				return ip.String()
			}
		}
		if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
			first := strings.TrimSpace(strings.Split(xff, ",")[0])
			if ip := net.ParseIP(first); ip != nil {
				return ip.String()
			}
		}
	}
	return host
}

var (
	statusRateLimiter = newIPRateLimiter(30, time.Minute)
	wsRateLimiter     = newIPRateLimiter(20, time.Minute)
)

func Serve(address string, dataDir string) error {
	var err error
	staticRoot, err = os.OpenRoot(StaticRoot)
	if err != nil {
		return err
	}
	http.Handle("/", &fileHandler{staticRoot})
	http.HandleFunc("/group/", groupHandler)
	http.HandleFunc("/recordings",
		func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r,
				"/recordings/", http.StatusPermanentRedirect)
		})
	http.HandleFunc("/recordings/", recordingsHandler)
	initSlidesDir(dataDir)
	http.HandleFunc("/slides/", slidesHandler)
	http.HandleFunc("/slides-images/", slidesImagesHandler)
	http.HandleFunc("/slides-session/", slidesSessionHandler)
	http.HandleFunc("/ws", wsHandler)
	http.HandleFunc("/public-groups.json", publicHandler)
	http.HandleFunc("/galene-api/", apiHandler)
	http.HandleFunc("/admin",
		func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, "/admin/", http.StatusPermanentRedirect)
		})
	if AdminHandler != nil {
		http.Handle("/admin/", AdminHandler)
	}
	if BrandingHandler != nil {
		http.Handle("/branding.json", BrandingHandler)
	}
	if MetricsHandler != nil {
		http.Handle("/metrics", MetricsHandler)
	}

	s := &http.Server{
		Addr:              address,
		ReadHeaderTimeout: 60 * time.Second,
		IdleTimeout:       120 * time.Second,
	}
	if !Insecure {
		certificate := cert.New(
			filepath.Join(dataDir, "cert.pem"),
			filepath.Join(dataDir, "key.pem"),
		)
		s.TLSConfig = &tls.Config{
			MinVersion: tls.VersionTLS12,
			GetCertificate: func(hello *tls.ClientHelloInfo) (*tls.Certificate, error) {
				return certificate.Get()
			},
		}
	}
	s.RegisterOnShutdown(func() {
		group.Shutdown("server is shutting down")
	})

	server = s

	proto := "tcp"
	if strings.HasPrefix(address, "/") {
		proto = "unix"
	}

	listener, err := net.Listen(proto, address)
	if err != nil {
		return err
	}
	go func() {
		defer listener.Close()
		if !Insecure {
			err = s.ServeTLS(listener, "", "")
		} else {
			err = s.Serve(listener)
		}
	}()
	return nil
}

func isHTTPSRequest(r *http.Request) bool {
	if r == nil {
		return false
	}
	return r.TLS != nil || (isLoopbackPeer(r) && strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https"))
}

func cspHeader(w http.ResponseWriter, r *http.Request, connect string) {
	c := "connect-src ws: wss: 'self'; "
	if connect != "" {
		c = "connect-src " + connect + " ws: wss: 'self'; "
	}
	w.Header().Add("Content-Security-Policy",
		c+"img-src 'self'; media-src blob: 'self'; script-src 'unsafe-eval' 'self'; default-src 'self'")

	// Make browser stop sending referrer information
	w.Header().Add("Referrer-Policy", "no-referrer")

	// Require correct MIME type to load CSS and JS
	w.Header().Add("X-Content-Type-Options", "nosniff")

	// Mitigate clickjacking
	w.Header().Add("X-Frame-Options", "DENY")

	// Enforce HTTPS on TLS or loopback HTTPS reverse-proxy deployments
	if !Insecure || isHTTPSRequest(r) {
		w.Header().Add("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
	}
}

func notFound(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(http.StatusNotFound)

	f, err := staticRoot.Open("404.html")
	if err != nil {
		fmt.Fprintln(w, "<p>Not found</p>")
		return
	}
	defer f.Close()

	io.Copy(w, f)
}

func internalError(w http.ResponseWriter, format string, args ...any) {
	log.Printf(format, args...)
	http.Error(w, "Internal server error", http.StatusInternalServerError)
}

var ErrIsDirectory = errors.New("is a directory")

func httpError(w http.ResponseWriter, err error) {
	if errors.Is(err, os.ErrNotExist) {
		notFound(w)
		return
	}
	if errors.Is(err, group.ErrUnknownPermission) {
		http.Error(w, "unknown permission", http.StatusBadRequest)
		return
	}
	var autherr *group.NotAuthorisedError
	if errors.As(err, &autherr) {
		log.Printf("HTTP server error: %v", err)
		http.Error(w, "not authorised", http.StatusUnauthorized)
		return
	}
	var mberr *http.MaxBytesError
	if errors.As(err, &mberr) {
		http.Error(w, "Request body too large",
			http.StatusRequestEntityTooLarge)
		return
	}
	internalError(w, "HTTP server error: %v", err)
}

func methodNotAllowed(w http.ResponseWriter, methods string) {
	w.Header().Set("Allow", "OPTIONS, "+methods)
	http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
}

const (
	normalCacheControl       = "max-age=1800"
	veryCachableCacheControl = "public, max-age=86400"
	immutableCacheControl    = "public, max-age=604800, immutable"
)

var gzipPool = sync.Pool{
	New: func() any {
		gz, _ := gzip.NewWriterLevel(io.Discard, gzip.BestSpeed)
		return gz
	},
}

type gzipResponseWriter struct {
	http.ResponseWriter
	gz          *gzip.Writer
	useGzip     bool
	headerSent  bool
	wroteBytes  bool
}

func (g *gzipResponseWriter) WriteHeader(code int) {
	if g.headerSent {
		return
	}
	g.headerSent = true
	if code == http.StatusOK {
		g.useGzip = true
		g.Header().Add("Vary", "Accept-Encoding")
		g.Header().Set("Content-Encoding", "gzip")
		g.Header().Del("Content-Length")
		// Convert strong ETag to weak ETag per RFC 9110 for transformed representation
		if et := g.Header().Get("ETag"); et != "" && !strings.HasPrefix(et, "W/") {
			g.Header().Set("ETag", "W/"+et)
		}
	}
	g.ResponseWriter.WriteHeader(code)
}

func (g *gzipResponseWriter) Write(b []byte) (int, error) {
	if !g.headerSent {
		g.WriteHeader(http.StatusOK)
	}
	if !g.useGzip {
		return g.ResponseWriter.Write(b)
	}
	if g.gz == nil {
		g.gz = gzipPool.Get().(*gzip.Writer)
		g.gz.Reset(g.ResponseWriter)
	}
	if len(b) > 0 {
		g.wroteBytes = true
	}
	return g.gz.Write(b)
}

func (g *gzipResponseWriter) Close() {
	if g.gz != nil {
		if g.wroteBytes {
			_ = g.gz.Close()
		}
		g.gz.Reset(io.Discard)
		gzipPool.Put(g.gz)
		g.gz = nil
	}
}

func isCompressibleExt(name string) bool {
	switch strings.ToLower(path.Ext(name)) {
	case ".js", ".css", ".svg", ".html", ".json":
		return true
	default:
		return false
	}
}

func acceptsGzip(r *http.Request) bool {
	for _, part := range strings.Split(r.Header.Get("Accept-Encoding"), ",") {
		fields := strings.Split(strings.TrimSpace(part), ";")
		enc := strings.ToLower(strings.TrimSpace(fields[0]))
		if enc != "gzip" {
			continue
		}
		q := 1.0
		for _, param := range fields[1:] {
			kv := strings.SplitN(strings.TrimSpace(param), "=", 2)
			if len(kv) == 2 && strings.EqualFold(strings.TrimSpace(kv[0]), "q") {
				var parsed float64
				if _, err := fmt.Sscanf(strings.TrimSpace(kv[1]), "%f", &parsed); err == nil {
					q = parsed
				}
			}
		}
		return q > 0
	}
	return false
}

func serveCompressedContent(w http.ResponseWriter, r *http.Request, name string, modTime time.Time, rs io.ReadSeeker) {
	if r.Method == http.MethodGet &&
		r.Header.Get("Range") == "" &&
		isCompressibleExt(name) &&
		acceptsGzip(r) {
		size, err := rs.Seek(0, io.SeekEnd)
		_, _ = rs.Seek(0, io.SeekStart)
		if err == nil && size > 0 {
			gw := &gzipResponseWriter{ResponseWriter: w}
			defer gw.Close()
			http.ServeContent(gw, r, name, modTime, rs)
			return
		}
	}
	http.ServeContent(w, r, name, modTime, rs)
}

func isLoopbackPeer(r *http.Request) bool {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func redirect(w http.ResponseWriter, r *http.Request) bool {
	conf, err := group.GetConfiguration()
	if err != nil || conf.CanonicalHost == "" {
		return false
	}

	if strings.EqualFold(r.Host, conf.CanonicalHost) {
		return false
	}

	u := url.URL{
		Scheme:   "https",
		Host:     conf.CanonicalHost,
		Path:     r.URL.Path,
		RawQuery: r.URL.RawQuery,
	}
	http.Redirect(w, r, u.String(), http.StatusMovedPermanently)
	return true
}

func makeCachable(w http.ResponseWriter, p string, fi os.FileInfo, cachable bool) {
	etag := fmt.Sprintf("\"%v-%v\"", fi.Size(), fi.ModTime().UnixNano())
	w.Header().Set("ETag", etag)
	if !cachable {
		w.Header().Set("cache-control", "no-cache")
		return
	}

	cc := normalCacheControl
	clean := "/" + strings.TrimPrefix(p, "/")
	if strings.HasSuffix(strings.ToLower(clean), ".woff2") {
		cc = immutableCacheControl
	} else if strings.HasPrefix(clean, "/third-party/") || strings.HasPrefix(clean, "/fonts/") || clean == "/icons.svg" {
		cc = veryCachableCacheControl
	}

	w.Header().Set("Cache-Control", cc)
}

// fileHandler is our custom reimplementation of http.FileServer
type fileHandler struct {
	root *os.Root
}

func (fh *fileHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if redirect(w, r) {
		return
	}

	cspHeader(w, r, "")
	if !strings.HasPrefix(r.URL.Path, "/") {
		http.Error(w,
			"internal server error", http.StatusInternalServerError)
		return
	}
	var p string
	if r.URL.Path == "/" {
		p = "."
	} else {
		p = r.URL.Path[1:]
	}

	f, err := fh.root.Open(p)
	if err != nil {
		httpError(w, err)
		return
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		httpError(w, err)
		return
	}

	if fi.IsDir() {
		u := r.URL.Path
		if u[len(u)-1] != '/' {
			http.Redirect(w, r, u+"/", http.StatusPermanentRedirect)
			return
		}

		index := path.Join(p, "index.html")
		ff, err := fh.root.Open(index)
		if err != nil {
			// return 403 if index.html doesn't exist
			if errors.Is(err, os.ErrNotExist) {
				http.Error(w, "Forbidden", http.StatusForbidden)
				return
			}
			httpError(w, err)
			return
		}
		defer ff.Close()
		dd, err := ff.Stat()
		if err != nil {
			httpError(w, err)
			return
		}
		if dd.IsDir() {
			httpError(w, ErrIsDirectory)
			return
		}
		f, fi = ff, dd
		p = index
	}

	makeCachable(w, p, fi, true)
	serveCompressedContent(w, r, fi.Name(), fi.ModTime(), f)
}

// serveFile is similar to http.ServeFile, except that it doesn't check
// for .. and adds cachability headers.
func serveFile(w http.ResponseWriter, r *http.Request, root *os.Root, p string) {
	f, err := root.Open(p)
	if err != nil {
		httpError(w, err)
		return
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		httpError(w, err)
		return
	}

	if fi.IsDir() {
		httpError(w, ErrIsDirectory)
		return
	}

	makeCachable(w, p, fi, true)
	serveCompressedContent(w, r, fi.Name(), fi.ModTime(), f)
}

func parseGroupName(prefix string, p string) string {
	if !strings.HasPrefix(p, prefix) {
		return ""
	}

	name := p[len(prefix):]
	if name == "" {
		return ""
	}

	if name[0] == '.' {
		return ""
	}

	if filepath.Separator != '/' &&
		strings.ContainsRune(name, filepath.Separator) {
		return ""
	}

	name = path.Clean("/" + name)
	return name[1:]
}

func splitPath(pth string) (string, string, string) {
	index := strings.Index(pth, "/.")
	if index < 0 {
		return pth, "", ""
	}

	index2 := strings.Index(pth[index+1:], "/")
	if index2 < 0 {
		return pth[:index], pth[index+1:], ""
	}
	return pth[:index], pth[index+1 : index+1+index2], pth[index+1+index2:]
}

func groupHandler(w http.ResponseWriter, r *http.Request) {
	if redirect(w, r) {
		return
	}

	dir, kind, rest := splitPath(r.URL.Path)
	if kind == ".status" && rest == "" {
		groupStatusHandler(w, r)
		return
	} else if kind == ".status.json" && rest == "" {
		http.Redirect(w, r, dir+"/"+".status",
			http.StatusPermanentRedirect)
		return
	} else if kind == ".whip" {
		if rest == "" {
			whipEndpointHandler(w, r)
		} else {
			whipResourceHandler(w, r)
		}
		return
	} else if kind != "" {
		notFound(w)
		return
	}

	name := parseGroupName("/group/", r.URL.Path)
	if name == "" {
		notFound(w)
		return
	}

	g, err := group.Add(name, nil)
	if err != nil {
		httpError(w, err)
		return
	}

	if r.URL.Path != "/group/"+name+"/" {
		target := "/group/" + name + "/"
		if r.URL.RawQuery != "" {
			target += "?" + r.URL.RawQuery
		}
		http.Redirect(w, r, target, http.StatusPermanentRedirect)
		return
	}

	if redirect := g.Description().Redirect; redirect != "" {
		http.Redirect(w, r, redirect, http.StatusPermanentRedirect)
		return
	}

	status := g.Status(false, nil)
	cspHeader(w, r, status.AuthServer)
	serveFile(w, r, staticRoot, "galene.html")
}

func baseURL(r *http.Request) (*url.URL, error) {
	conf, err := group.GetConfiguration()
	if err != nil {
		return nil, err
	}
	var pu *url.URL
	if conf.ProxyURL != "" {
		pu, err = url.Parse(conf.ProxyURL)
		if err != nil {
			return nil, err
		}
	}
	scheme := "https"
	if r.TLS == nil {
		if isHTTPSRequest(r) {
			scheme = "https"
		} else {
			scheme = "http"
		}
	}
	host := r.Host
	path := ""
	if pu != nil {
		if pu.Scheme != "" {
			scheme = pu.Scheme
		}
		if pu.Host != "" {
			host = pu.Host
		}
		path = pu.Path
	}
	base := url.URL{
		Scheme: scheme,
		Host:   host,
		Path:   path,
	}
	return &base, nil
}

func groupStatusHandler(w http.ResponseWriter, r *http.Request) {
	if ok, retry := statusRateLimiter.allow(reqClientIP(r)); !ok {
		w.Header().Set("Retry-After", fmt.Sprintf("%d", retry))
		http.Error(w, "تعداد درخواست‌ها زیاد است. لطفاً کمی صبر کنید.", http.StatusTooManyRequests)
		return
	}
	pth, kind, rest := splitPath(r.URL.Path)
	if kind != ".status" || rest != "" {
		internalError(w, "groupStatusHandler: this shouldn't happen")
		return
	}
	name := parseGroupName("/group/", pth)
	if name == "" {
		notFound(w)
		return
	}

	g, err := group.Add(name, nil)
	if err != nil {
		httpError(w, err)
		return
	}

	base, err := baseURL(r)
	if err != nil {
		internalError(w, "Parse ProxyURL: %v", err)
		return
	}
	d := g.Status(false, base)
	w.Header().Set("content-type", "application/json")
	w.Header().Set("cache-control", "no-cache")

	if r.Method == "HEAD" {
		return
	}

	e := json.NewEncoder(w)
	e.Encode(d)
}

func publicHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("content-type", "application/json")
	w.Header().Set("cache-control", "no-cache")

	if r.Method == "HEAD" {
		return
	}

	if ShowPublicRooms != nil && !ShowPublicRooms() {
		_, _ = w.Write([]byte("[]\n"))
		return
	}

	base, err := baseURL(r)
	if err != nil {
		log.Printf("couldn't determine group base: %v", err)
		httpError(w, err)
		return
	}

	g := group.GetPublic(base)
	e := json.NewEncoder(w)
	e.Encode(g)
}

// globalAdminMatch checks whether the given credentials match with an
// administrator entry in the global configuration file.
func globalAdminMatch(username, password string) (bool, error) {
	conf, err := group.GetConfiguration()
	if err != nil {
		return false, err
	}

	u, found := conf.Users[username]
	if found {
		ok, err := u.Password.Match(password)
		if err != nil {
			return false, err
		}
		if !ok {
			return false, nil
		}
		perms := u.Permissions.Permissions(nil)
		for _, p := range perms {
			if p == "admin" {
				return true, nil
			}
		}
		return false, nil
	}

	return false, nil
}

func failAuthentication(w http.ResponseWriter, realm string) {
	w.Header().Set("www-authenticate",
		fmt.Sprintf("basic realm=\"%v\"", realm))
	http.Error(w, "Haha!", http.StatusUnauthorized)
}

// CheckOrigin adds the CORS header to the reply.
// It obeys the AllowOrigin or AllowAdminOrigin field of the global
// configuration, depending on the value of admin.
// It returns true if the header was added, false otherwise.
func CheckOrigin(w http.ResponseWriter, r *http.Request, admin bool) bool {
	if w != nil {
		w.Header().Add("Vary", "Origin")
	}

	origins := r.Header["Origin"]
	if len(origins) == 0 {
		return true
	}
	origin := origins[0]

	ok := false
	reqScheme := "http"
	if isHTTPSRequest(r) {
		reqScheme = "https"
	}
	o, err := url.Parse(origin)
	if err == nil && strings.EqualFold(o.Host, r.Host) && strings.EqualFold(o.Scheme, reqScheme) {
		ok = true
	} else {
		conf, err := group.GetConfiguration()
		if err != nil {
			return false
		}

		allow := conf.AllowOrigin
		if admin {
			allow = conf.AllowAdminOrigin
		}
		for _, a := range allow {
			if strings.EqualFold(origin, a) {
				ok = true
				break
			}
		}
	}

	if !ok {
		return false
	}

	if w != nil {
		w.Header().Add("Access-Control-Allow-Origin", origin)
	}
	return true
}

var wsUpgrader = websocket.Upgrader{
	HandshakeTimeout:  30 * time.Second,
	EnableCompression: true,
	CheckOrigin: func(r *http.Request) bool {
		return CheckOrigin(nil, r, false)
	},
}

func wsHandler(w http.ResponseWriter, r *http.Request) {
	if ok, retry := wsRateLimiter.allow(reqClientIP(r)); !ok {
		w.Header().Set("Retry-After", fmt.Sprintf("%d", retry))
		http.Error(w, "تعداد درخواست‌های اتصال زیاد است. لطفاً کمی صبر کنید.", http.StatusTooManyRequests)
		return
	}
	conn, err := wsUpgrader.Upgrade(w, r, nil)
	if err != nil {
		log.Printf("Websocket upgrade: %v", err)
		return
	}

	var addr net.Addr
	if ip := net.ParseIP(reqClientIP(r)); ip != nil {
		addr = &net.TCPAddr{IP: ip}
	} else if tcpaddr, err := net.ResolveTCPAddr("tcp", r.RemoteAddr); err == nil {
		addr = tcpaddr
	}

	go func() {
		err := rtpconn.StartClient(conn, addr)
		if err != nil {
			log.Printf("client: %v", err)
		}
	}()
}

func recordingsHandler(w http.ResponseWriter, r *http.Request) {
	if redirect(w, r) {
		return
	}

	if len(r.URL.Path) < 12 || r.URL.Path[:12] != "/recordings/" {
		internalError(w, "reconrdingsHandler: this shouldn't happen")
		return
	}

	p := r.URL.Path[12:]
	if p == "" {
		http.Error(w, "Bad group name", http.StatusBadRequest)
		return
	}

	if filepath.Separator != '/' &&
		strings.ContainsRune(p, filepath.Separator) {
		http.Error(w, "Bad character in filename",
			http.StatusBadRequest)
		return
	}

	root, err := os.OpenRoot(diskwriter.Directory)
	if err != nil {
		httpError(w, err)
		return
	}
	defer root.Close()

	f, err := root.Open(p)
	if err != nil {
		httpError(w, err)
		return
	}
	defer f.Close()

	fi, err := f.Stat()
	if err != nil {
		httpError(w, err)
		return
	}

	var group, filename string
	if fi.IsDir() {
		for len(p) > 0 && p[len(p)-1] == '/' {
			p = p[:len(p)-1]
		}
		group = parseGroupName("", p)
		if group == "" {
			http.Error(w, "Bad group name", http.StatusBadRequest)
			return
		}
	} else {
		group, filename = path.Split(p)
		group = parseGroupName("", group)
		if group == "" {
			http.Error(w, "Bad group name", http.StatusBadRequest)
			return
		}
	}

	u := "/recordings/" + group + "/" + filename
	if r.URL.Path != u {
		http.Redirect(w, r, u, http.StatusPermanentRedirect)
		return
	}

	ok := checkRecordPermission(w, r, group)
	if !ok {
		failAuthentication(w, "recordings/"+group)
		return
	}

	if filename == "" {
		if r.Method == "POST" {
			handleGroupAction(w, r, group)
		} else {
			serveGroupRecordings(w, r, f, group)
		}
		return
	}

	// Ensure the file is uncachable if it's still recording
	cachable := time.Since(fi.ModTime()) > time.Minute
	makeCachable(w, path.Join("/recordings/", p), fi, cachable)
	http.ServeContent(w, r, fi.Name(), fi.ModTime(), f)
}

func handleGroupAction(w http.ResponseWriter, r *http.Request, group string) {
	if r.Method != "POST" {
		methodNotAllowed(w, "POST")
		return
	}
	if !CheckOrigin(w, r, false) {
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}

	err := r.ParseForm()
	if err != nil {
		http.Error(w, "Couldn't parse request", http.StatusBadRequest)
		return
	}

	q := r.Form.Get("q")

	switch q {
	case "delete":
		filename := r.Form.Get("filename")
		if group == "" || filename == "" {
			http.Error(w, "No filename provided",
				http.StatusBadRequest)
			return
		}
		if strings.ContainsRune(filename, '/') ||
			strings.ContainsRune(filename, filepath.Separator) {
			http.Error(w, "Bad character in filename",
				http.StatusBadRequest)
			return
		}
		root, err := os.OpenRoot(diskwriter.Directory)
		if err != nil {
			httpError(w, err)
			return
		}
		defer root.Close()

		err = root.Remove(
			filepath.Join(group, path.Clean("/"+filename)),
		)
		if err != nil {
			httpError(w, err)
			return
		}
		http.Redirect(w, r, "/recordings/"+group+"/",
			http.StatusSeeOther)
		return
	default:
		http.Error(w, "Unknown query", http.StatusBadRequest)
	}
}

func checkRecordPermission(w http.ResponseWriter, r *http.Request, groupname string) bool {
	user, pass, ok := r.BasicAuth()
	if !ok {
		return false
	}

	desc, err := group.GetDescription(groupname)
	if err != nil {
		return false
	}

	_, p, err := desc.GetPermission(
		groupname,
		group.ClientCredentials{
			Username: &user,
			Password: pass,
		},
	)
	record := false
	if err == nil {
		for _, v := range p {
			if v == "record" {
				record = true
				break
			}
		}
	}
	if err != nil || !record {
		var autherr *group.NotAuthorisedError
		if errors.As(err, &autherr) {
			time.Sleep(200 * time.Millisecond)
		}
		return false
	}

	return true
}

func serveGroupRecordings(w http.ResponseWriter, r *http.Request, f *os.File, group string) {
	if r.Method != "HEAD" && r.Method != "GET" {
		methodNotAllowed(w, "HEAD,GET")
		return
	}
	// read early, so we return permission errors to HEAD
	fis, err := f.Readdir(-1)
	if err != nil {
		httpError(w, err)
		return
	}

	sort.Slice(fis, func(i, j int) bool {
		return fis[i].Name() < fis[j].Name()
	})

	w.Header().Set("content-type", "text/html; charset=utf-8")
	w.Header().Set("cache-control", "no-cache")

	if r.Method == "HEAD" {
		return
	}

	fmt.Fprintf(w, "<!DOCTYPE html>\n<html><head>\n")
	fmt.Fprintf(w, "<title>Recordings for group %v</title>\n", html.EscapeString(group))
	fmt.Fprintf(w, "<link rel=\"stylesheet\" type=\"text/css\" href=\"/common.css\"/>")
	fmt.Fprintf(w, "</head><body>\n")

	fmt.Fprintf(w, "<table>\n")
	for _, fi := range fis {
		if fi.IsDir() {
			continue
		}
		fmt.Fprintf(w, "<tr><td><a href=\"./%v\">%v</a></td><td>%d</td>",
			html.EscapeString(fi.Name()),
			html.EscapeString(fi.Name()),
			fi.Size(),
		)
		fmt.Fprintf(w,
			"<td><form action=\"/recordings/%v/\" method=\"post\">"+
				"<input type=\"hidden\" name=\"filename\" value=\"%v\">"+
				"<button type=\"submit\" name=\"q\" value=\"delete\">Delete</button>"+
				"</form></td></tr>\n",
			url.PathEscape(group), html.EscapeString(fi.Name()))
	}
	fmt.Fprintf(w, "</table>\n")
	fmt.Fprintf(w, "</body></html>\n")
}

func Shutdown() {
	if server == nil {
		log.Printf("Shutting down nonexistent server")
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	server.Shutdown(ctx)
	// Allow brief grace window for WebSocket leave/attendance hooks to complete
	time.Sleep(150 * time.Millisecond)
	server = nil
}
