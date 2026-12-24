package live

import (
	"bytes"
	"compress/gzip"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"strings"
	"sync"
	"time"
)

// Paths of the SDK endpoints.
const (
	FlagsPath     = "/api/v1/sdk/flags"
	StreamPath    = "/api/v1/sdk/stream"
	EventsPath    = "/api/v1/sdk/events"
	TelemetryPath = "/api/v1/sdk/telemetry"
)

// Fault is a network or infrastructure failure on one path. Errors the API can
// produce by itself (a bad key, for instance) are not simulated here.
type Fault struct {
	Status   int           // answer with this status and a body that is not JSON, like a load balancer
	Drop     bool          // close the connection without answering
	Truncate bool          // send the API's answer cut in half
	Delay    time.Duration // wait before anything else
	Times    int           // requests to hit, 0 = all
}

// Exchange is one request that went through the proxy.
type Exchange struct {
	Method        string
	Path          string
	Status        int // 0 when the connection was dropped
	Injected      bool
	Waited        time.Duration // of the fault's delay: the client may give up before
	LongestHeader int           // of the request, name and value
	RequestBody   []byte
	ResponseBody  []byte // events and telemetry only
}

// Proxy forwards everything to the API unless a fault is set. Only Host changes.
type Proxy struct {
	server *httptest.Server
	target *url.URL
	// Plain transport: the default one asks for gzip by itself and unpacks the answer.
	transport *http.Transport

	mu       sync.Mutex
	faults   map[string]*Fault
	hits     map[string]int
	log      []Exchange
	streams  map[int]context.CancelFunc
	streamID int
}

// NewProxy starts a proxy in front of target.
func NewProxy(target string) (*Proxy, error) {
	u, err := url.Parse(target)
	if err != nil {
		return nil, err
	}
	p := &Proxy{target: u, transport: &http.Transport{DisableCompression: true}, faults: map[string]*Fault{}, hits: map[string]int{}, streams: map[int]context.CancelFunc{}}
	p.server = httptest.NewServer(http.HandlerFunc(p.serve))
	return p, nil
}

// URL is the base URL to give to the SDKs.
func (p *Proxy) URL() string { return p.server.URL }

// Close stops the proxy and its open streams.
func (p *Proxy) Close() {
	p.CutStreams()
	p.server.CloseClientConnections()
	p.server.Close()
}

// Inject sets the fault for a path, replacing the previous one.
func (p *Proxy) Inject(path string, f Fault) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.faults[path] = &f
	p.hits[path] = 0
}

// Reset removes every fault, cuts the streams left open and forgets the traffic.
func (p *Proxy) Reset() {
	p.CutStreams()
	p.mu.Lock()
	defer p.mu.Unlock()
	p.faults, p.hits, p.log = map[string]*Fault{}, map[string]int{}, nil
}

// Heal removes the faults and keeps the traffic.
func (p *Proxy) Heal() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.faults = map[string]*Fault{}
}

// Traffic returns the finished requests on a path.
func (p *Proxy) Traffic(path string) []Exchange {
	p.mu.Lock()
	defer p.mu.Unlock()
	var out []Exchange
	for _, e := range p.log {
		if e.Path == path {
			out = append(out, e)
		}
	}
	return out
}

// OpenStreams counts the streams the API has accepted and that are still open.
func (p *Proxy) OpenStreams() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.streams)
}

// CutStreams drops the open streams, as a network failure would.
func (p *Proxy) CutStreams() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	n := len(p.streams)
	for id, cancel := range p.streams {
		cancel()
		delete(p.streams, id)
	}
	return n
}

func (p *Proxy) takeFault(path string) *Fault {
	p.mu.Lock()
	defer p.mu.Unlock()
	f := p.faults[path]
	if f == nil || (f.Times > 0 && p.hits[path] >= f.Times) {
		return nil
	}
	p.hits[path]++
	return f
}

func (p *Proxy) record(e Exchange) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.log = append(p.log, e)
}

func (p *Proxy) serve(w http.ResponseWriter, r *http.Request) {
	e := Exchange{Method: r.Method, Path: r.URL.Path}
	for name, values := range r.Header {
		e.LongestHeader = max(e.LongestHeader, len(name)+len(strings.Join(values, ", ")))
	}
	if r.Body != nil {
		e.RequestBody, _ = io.ReadAll(r.Body)
		r.Body = io.NopCloser(bytes.NewReader(e.RequestBody))
	}

	truncate := false
	if f := p.takeFault(r.URL.Path); f != nil {
		if f.Delay > 0 {
			start := time.Now()
			select {
			case <-time.After(f.Delay):
			case <-r.Context().Done():
			}
			e.Waited = time.Since(start)
		}
		switch {
		case f.Drop:
			e.Injected = true
			p.record(e)
			panic(http.ErrAbortHandler)
		case f.Status != 0:
			e.Injected, e.Status = true, f.Status
			p.record(e)
			w.Header().Set("Content-Type", "text/html")
			w.WriteHeader(f.Status)
			io.WriteString(w, "<html><body>"+http.StatusText(f.Status)+"</body></html>")
			return
		case f.Truncate:
			e.Injected, truncate = true, true
		}
	}

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	isStream := r.URL.Path == StreamPath
	keepBody := r.URL.Path == EventsPath || r.URL.Path == TelemetryPath

	rp := &httputil.ReverseProxy{
		Transport:     p.transport,
		FlushInterval: -1,
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.SetURL(p.target)
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, err error) {
			// The API itself is unreachable: drop, never invent an answer.
			if ctx.Err() == nil {
				p.record(Exchange{Method: e.Method, Path: "proxy-error: " + err.Error()})
			}
			panic(http.ErrAbortHandler)
		},
		ModifyResponse: func(resp *http.Response) error {
			e.Status = resp.StatusCode
			if isStream {
				if resp.StatusCode == http.StatusOK {
					p.mu.Lock()
					p.streamID++
					id := p.streamID
					p.streams[id] = cancel
					p.mu.Unlock()
					go func() {
						<-ctx.Done()
						p.mu.Lock()
						delete(p.streams, id)
						p.mu.Unlock()
					}()
				}
				p.record(e)
				return nil
			}
			if !keepBody && !truncate {
				p.record(e)
				return nil
			}
			raw, err := io.ReadAll(resp.Body)
			resp.Body.Close()
			if err != nil {
				return err
			}
			if truncate {
				// Content-Length stays: the client sees a body shorter than announced.
				raw = raw[:len(raw)/2]
			} else {
				e.ResponseBody = plain(resp.Header, raw)
			}
			p.record(e)
			resp.Body = io.NopCloser(bytes.NewReader(raw))
			return nil
		},
	}
	rp.ServeHTTP(w, r.WithContext(ctx))
}

// plain is the readable copy for the log; the client gets the original bytes.
func plain(h http.Header, raw []byte) []byte {
	if h.Get("Content-Encoding") != "gzip" {
		return raw
	}
	zr, err := gzip.NewReader(bytes.NewReader(raw))
	if err != nil {
		return raw
	}
	out, err := io.ReadAll(zr)
	if err != nil {
		return raw
	}
	return out
}

// Errors returns the failures to reach the API itself.
func (p *Proxy) Errors() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	var out []string
	for _, e := range p.log {
		if strings.HasPrefix(e.Path, "proxy-error: ") {
			out = append(out, e.Path)
		}
	}
	return out
}
