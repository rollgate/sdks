package rollgate

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// streamServer imitates the API's SSE wire format as written in
// apps/api/internal/handlers/sse.go: ": ping", then "init" with evaluated
// booleans and "rules-full" with rule objects; on a change, "flag-changed"
// with only the key, then "rules-full". It runs against a fake, not the real
// API: the end-to-end check is the sdk-live matrix in the rollgate repo.
type streamServer struct {
	mu        sync.Mutex
	enabled   bool
	subs      []chan string
	streamHTS int32 // stream connections accepted
	refuse    bool  // answer the stream with 429, like an org over its SSE limit
	bigRules  bool  // pad rules-full beyond bufio.Scanner's 64 KiB default
}

func (s *streamServer) setEnabled(v bool) {
	s.mu.Lock()
	s.enabled = v
	subs := append([]chan string(nil), s.subs...)
	s.mu.Unlock()
	for _, ch := range subs {
		select {
		case ch <- "event: flag-changed\ndata: {\"key\":\"f\"}\n\n" + s.rulesFull():
		default:
		}
	}
}

func (s *streamServer) rulesFull() string {
	s.mu.Lock()
	enabled := s.enabled
	big := s.bigRules
	s.mu.Unlock()
	rule := map[string]any{"id": "x", "key": "f", "enabled": enabled, "rollout": 100}
	if big {
		rule["padding"] = strings.Repeat("a", 200*1024)
	}
	data, _ := json.Marshal(map[string]any{"version": "1", "flags": map[string]any{"f": rule}})
	return fmt.Sprintf("event: rules-full\ndata: %s\n\n", data)
}

func (s *streamServer) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/api/v1/sdk/flags", func(w http.ResponseWriter, r *http.Request) {
		s.mu.Lock()
		enabled := s.enabled
		s.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"flags": map[string]bool{"f": enabled}})
	})
	mux.HandleFunc("/api/v1/sdk/stream", func(w http.ResponseWriter, r *http.Request) {
		s.mu.Lock()
		refuse := s.refuse
		s.mu.Unlock()
		if refuse {
			w.Header().Set("Content-Type", "application/problem+json")
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = w.Write([]byte(`{"detail":"SSE connection limit exceeded"}`))
			return
		}
		atomic.AddInt32(&s.streamHTS, 1)
		ch := make(chan string, 8)
		s.mu.Lock()
		s.subs = append(s.subs, ch)
		enabled := s.enabled
		s.mu.Unlock()

		w.Header().Set("Content-Type", "text/event-stream")
		fl := w.(http.Flusher)
		fmt.Fprintf(w, ": ping\n\n")
		// Like the API without user_id: init carries the raw value.
		fmt.Fprintf(w, "event: init\ndata: {\"flags\":{\"f\":%t}}\n\n", enabled)
		fmt.Fprint(w, s.rulesFull())
		fl.Flush()
		for {
			select {
			case <-r.Context().Done():
				return
			case msg := <-ch:
				fmt.Fprint(w, msg)
				fl.Flush()
			}
		}
	})
	return mux
}

// startServer closes open streams before the server, so a client whose stream
// never ends cannot hang the test.
func startServer(t *testing.T, h http.Handler) *httptest.Server {
	t.Helper()
	hs := httptest.NewServer(h)
	t.Cleanup(func() { hs.CloseClientConnections(); hs.Close() })
	return hs
}

func newStreamingClient(t *testing.T, url string, refresh time.Duration) *Client {
	t.Helper()
	c, err := NewClient(Config{
		APIKey:          "test-key",
		BaseURL:         url,
		EnableStreaming: true,
		RefreshInterval: refresh,
		Timeout:         2 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	return c
}

func waitFor(t *testing.T, c *Client, want bool, within time.Duration) {
	t.Helper()
	deadline := time.Now().Add(within)
	for time.Now().Before(deadline) {
		if c.IsEnabled("f", !want) == want {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("flag f did not become %t within %s", want, within)
}

func waitStreams(t *testing.T, s *streamServer, n int32) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if atomic.LoadInt32(&s.streamHTS) >= n {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("stream connections: got %d, want %d", atomic.LoadInt32(&s.streamHTS), n)
}

// Polling is set to an hour, so only the stream can bring the change.
func TestStreamingFollowsFlagChanges(t *testing.T) {
	s := &streamServer{enabled: true}
	hs := startServer(t, s.handler())

	c := newStreamingClient(t, hs.URL, time.Hour)
	if err := c.Init(context.Background()); err != nil {
		t.Fatalf("Init: %v", err)
	}
	defer c.Close()
	waitStreams(t, s, 1)
	time.Sleep(100 * time.Millisecond)

	if !c.IsEnabled("f", false) {
		t.Fatal("initial value: want true")
	}
	s.setEnabled(false)
	waitFor(t, c, false, 2*time.Second)
	s.setEnabled(true)
	waitFor(t, c, true, 2*time.Second)
}

// Init's context had a short deadline: the stream must survive it.
func TestStreamingOutlivesInitDeadline(t *testing.T) {
	s := &streamServer{enabled: true}
	hs := startServer(t, s.handler())

	c := newStreamingClient(t, hs.URL, time.Hour)
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	if err := c.Init(ctx); err != nil {
		t.Fatalf("Init: %v", err)
	}
	defer c.Close()
	waitStreams(t, s, 1)
	<-ctx.Done()
	time.Sleep(200 * time.Millisecond)

	s.setEnabled(false)
	waitFor(t, c, false, 2*time.Second)
	if got := atomic.LoadInt32(&s.streamHTS); got != 1 {
		t.Fatalf("stream reconnected %d times, want one connection", got)
	}
}

// A rules-full line over 64 KiB must not break the stream.
func TestStreamingSurvivesLargeRulesFull(t *testing.T) {
	s := &streamServer{enabled: true, bigRules: true}
	hs := startServer(t, s.handler())

	c := newStreamingClient(t, hs.URL, time.Hour)
	if err := c.Init(context.Background()); err != nil {
		t.Fatalf("Init: %v", err)
	}
	defer c.Close()
	waitStreams(t, s, 1)
	time.Sleep(200 * time.Millisecond)

	s.setEnabled(false)
	waitFor(t, c, false, 2*time.Second)
	if got := atomic.LoadInt32(&s.streamHTS); got != 1 {
		t.Fatalf("stream reconnected (%d connections): a long line broke it", got)
	}
}

// The stream is refused (org over its SSE limit): polling must take over.
func TestStreamingRefusedFallsBackToPolling(t *testing.T) {
	s := &streamServer{enabled: true, refuse: true}
	hs := startServer(t, s.handler())

	c := newStreamingClient(t, hs.URL, 100*time.Millisecond)
	if err := c.Init(context.Background()); err != nil {
		t.Fatalf("Init: %v", err)
	}
	defer c.Close()

	s.mu.Lock()
	s.enabled = false
	s.mu.Unlock()
	waitFor(t, c, false, 2*time.Second)
}

// While the stream is live, polling must not run.
func TestStreamingPausesPollingWhileConnected(t *testing.T) {
	s := &streamServer{enabled: true}
	var fetches int32
	inner := s.handler()
	hs := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/sdk/flags" {
			atomic.AddInt32(&fetches, 1)
		}
		inner.ServeHTTP(w, r)
	}))
	t.Cleanup(func() { hs.CloseClientConnections(); hs.Close() })

	c := newStreamingClient(t, hs.URL, 50*time.Millisecond)
	if err := c.Init(context.Background()); err != nil {
		t.Fatalf("Init: %v", err)
	}
	defer c.Close()
	waitStreams(t, s, 1)
	time.Sleep(200 * time.Millisecond)
	before := atomic.LoadInt32(&fetches)
	time.Sleep(500 * time.Millisecond)
	if got := atomic.LoadInt32(&fetches) - before; got > 0 {
		t.Fatalf("polling ran %d times with the stream connected", got)
	}
}

// A slow fetch that read the state before a change must not overwrite the
// fresher answer fetched after flag-changed.
func TestStreamingStaleFetchDoesNotWin(t *testing.T) {
	s := &streamServer{enabled: true}
	inner := s.handler()
	var slow int32
	hs := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/sdk/flags" && atomic.LoadInt32(&slow) == 1 {
			s.mu.Lock()
			enabled := s.enabled
			s.mu.Unlock()
			time.Sleep(400 * time.Millisecond)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"flags": map[string]bool{"f": enabled}})
			return
		}
		inner.ServeHTTP(w, r)
	}))
	t.Cleanup(func() { hs.CloseClientConnections(); hs.Close() })

	c := newStreamingClient(t, hs.URL, time.Hour)
	if err := c.Init(context.Background()); err != nil {
		t.Fatalf("Init: %v", err)
	}
	defer c.Close()
	waitStreams(t, s, 1)
	time.Sleep(200 * time.Millisecond)

	atomic.StoreInt32(&slow, 1)
	go func() { _ = c.Refresh(context.Background()) }() // reads true, answers late
	time.Sleep(100 * time.Millisecond)
	atomic.StoreInt32(&slow, 0)
	s.setEnabled(false)
	time.Sleep(1500 * time.Millisecond)
	if c.IsEnabled("f", true) {
		t.Fatal("value still true 1.5 s after flag-changed: the older fetch won")
	}
}

// The refetch after flag-changed fails for a while (5xx): it must be retried,
// since polling is paused while the stream is up.
func TestStreamingRetriesFailedRefresh(t *testing.T) {
	s := &streamServer{enabled: true}
	inner := s.handler()
	var failUntil atomic.Int64
	hs := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/sdk/flags" && time.Now().UnixNano() < failUntil.Load() {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		inner.ServeHTTP(w, r)
	}))
	t.Cleanup(func() { hs.CloseClientConnections(); hs.Close() })

	c := newStreamingClient(t, hs.URL, time.Hour)
	if err := c.Init(context.Background()); err != nil {
		t.Fatalf("Init: %v", err)
	}
	defer c.Close()
	waitStreams(t, s, 1)
	time.Sleep(200 * time.Millisecond)

	failUntil.Store(time.Now().Add(1500 * time.Millisecond).UnixNano())
	s.setEnabled(false)
	waitFor(t, c, false, 6*time.Second)
}

// The stream answers 200 and then stays silent with the TCP connection open
// (dead upstream behind a proxy): it must be dropped, so polling resumes.
func TestStreamingSilentStreamIsDropped(t *testing.T) {
	old := sseIdleTimeout
	sseIdleTimeout = 300 * time.Millisecond
	t.Cleanup(func() { sseIdleTimeout = old })

	var enabled atomic.Bool
	enabled.Store(true)
	mux := http.NewServeMux()
	mux.HandleFunc("/api/v1/sdk/flags", func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"flags": map[string]bool{"f": enabled.Load()}})
	})
	mux.HandleFunc("/api/v1/sdk/stream", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	})
	hs := startServer(t, mux)

	c := newStreamingClient(t, hs.URL, 50*time.Millisecond)
	if err := c.Init(context.Background()); err != nil {
		t.Fatalf("Init: %v", err)
	}
	defer c.Close()
	time.Sleep(100 * time.Millisecond)
	enabled.Store(false)
	waitFor(t, c, false, 3*time.Second)
}

// A stream that only sends keepalives is healthy: the idle check must not drop it.
func TestStreamingKeepaliveKeepsStream(t *testing.T) {
	old := sseIdleTimeout
	sseIdleTimeout = 300 * time.Millisecond
	t.Cleanup(func() { sseIdleTimeout = old })

	var streams atomic.Int32
	mux := http.NewServeMux()
	mux.HandleFunc("/api/v1/sdk/flags", func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"flags": map[string]bool{"f": true}})
	})
	mux.HandleFunc("/api/v1/sdk/stream", func(w http.ResponseWriter, r *http.Request) {
		streams.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		fl := w.(http.Flusher)
		tick := time.NewTicker(100 * time.Millisecond)
		defer tick.Stop()
		for {
			fmt.Fprint(w, ": keepalive\n\n")
			fl.Flush()
			select {
			case <-r.Context().Done():
				return
			case <-tick.C:
			}
		}
	})
	hs := startServer(t, mux)

	c := newStreamingClient(t, hs.URL, time.Hour)
	if err := c.Init(context.Background()); err != nil {
		t.Fatalf("Init: %v", err)
	}
	defer c.Close()
	// Long enough for a drop at 300 ms plus the 1 s reconnect pause.
	time.Sleep(2 * time.Second)
	if got := streams.Load(); got != 1 {
		t.Fatalf("stream connections: got %d, want 1 (a healthy stream was dropped)", got)
	}
}

// Close before Init: Init must not open a stream that nothing can stop.
func TestStreamingInitAfterCloseOpensNoStream(t *testing.T) {
	s := &streamServer{enabled: true}
	hs := startServer(t, s.handler())

	c := newStreamingClient(t, hs.URL, time.Hour)
	c.Close()
	if err := c.Init(context.Background()); !errors.Is(err, ErrClientClosed) {
		t.Fatalf("Init after Close: got %v, want ErrClientClosed", err)
	}
	time.Sleep(300 * time.Millisecond)
	if got := atomic.LoadInt32(&s.streamHTS); got != 0 {
		t.Fatalf("stream opened after Close (%d connections)", got)
	}
	c.Close() // a second Close must not panic
}

// Close must end the stream on the server side too (it holds an SSE slot).
func TestStreamingCloseEndsServerStream(t *testing.T) {
	var open atomic.Int32
	ended := make(chan struct{}, 1)
	mux := http.NewServeMux()
	mux.HandleFunc("/api/v1/sdk/flags", func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"flags": map[string]bool{"f": true}})
	})
	mux.HandleFunc("/api/v1/sdk/stream", func(w http.ResponseWriter, r *http.Request) {
		open.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, ": ping\n\n")
		w.(http.Flusher).Flush()
		<-r.Context().Done()
		ended <- struct{}{}
	})
	hs := startServer(t, mux)

	c := newStreamingClient(t, hs.URL, time.Hour)
	if err := c.Init(context.Background()); err != nil {
		t.Fatalf("Init: %v", err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for open.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	c.Close()
	select {
	case <-ended:
	case <-time.After(2 * time.Second):
		t.Fatal("server stream still open 2 s after Close")
	}
}

// init carries raw values (unevaluated without user_id): REST decides.
func TestStreamingInitDoesNotOverrideREST(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/api/v1/sdk/flags", func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"flags": map[string]bool{"f": false}})
	})
	mux.HandleFunc("/api/v1/sdk/stream", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, ": ping\n\nevent: init\ndata: {\"flags\":{\"f\":true,\"g\":true}}\n\n")
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	})
	hs := startServer(t, mux)

	c := newStreamingClient(t, hs.URL, time.Hour)
	if err := c.Init(context.Background()); err != nil {
		t.Fatalf("Init: %v", err)
	}
	defer c.Close()
	time.Sleep(500 * time.Millisecond)
	if c.IsEnabled("f", false) {
		t.Fatal("init's raw value replaced the evaluated REST value")
	}
}

// Off then on again: a slow 200 that read "off" must lose to a newer fetch
// that got 304 for "on" (content-hash ETag, like the real API).
func TestStaleFullAnswerLosesToNewer304(t *testing.T) {
	var mu sync.Mutex
	enabled := true
	var slow int32
	hs := startServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		v := enabled
		mu.Unlock()
		etag := `"f"`
		if v {
			etag = `"t"`
		}
		if atomic.LoadInt32(&slow) == 1 {
			time.Sleep(400 * time.Millisecond)
		}
		if r.Header.Get("If-None-Match") == etag {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("ETag", etag)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"flags": map[string]bool{"f": v}})
	}))
	c, err := NewClient(Config{APIKey: "k", BaseURL: hs.URL, RefreshInterval: time.Hour, Timeout: 2 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Init(context.Background()); err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	if !c.IsEnabled("f", false) {
		t.Fatal("init")
	}
	mu.Lock()
	enabled = false
	mu.Unlock()
	atomic.StoreInt32(&slow, 1)
	done := make(chan struct{})
	go func() { _ = c.fetchFlags(context.Background()); close(done) }() // reads false, answers late
	time.Sleep(100 * time.Millisecond)
	atomic.StoreInt32(&slow, 0)
	mu.Lock()
	enabled = true
	mu.Unlock()
	if err := c.fetchFlags(context.Background()); err != nil { // newer: 304
		t.Fatal(err)
	}
	<-done
	if !c.IsEnabled("f", false) {
		t.Fatal("server says true, newer fetch got 304, but the older 200 (false) was applied")
	}
}

// A 304 confirms the state its ETag names; if an older answer was applied
// while it was in flight, the client must refetch instead of confirming.
func TestNotModifiedAfterOlderAnswerRefetches(t *testing.T) {
	var mu sync.Mutex
	enabled := true
	var delays []time.Duration // per request, consumed in order once armed
	hs := startServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		v := enabled
		var d time.Duration
		if len(delays) > 0 {
			d, delays = delays[0], delays[1:]
		}
		mu.Unlock()
		etag := `"f"`
		if v {
			etag = `"t"`
		}
		time.Sleep(d)
		if r.Header.Get("If-None-Match") == etag {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("ETag", etag)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"flags": map[string]bool{"f": v}})
	}))
	c, err := NewClient(Config{APIKey: "k", BaseURL: hs.URL, RefreshInterval: time.Hour, Timeout: 3 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Init(context.Background()); err != nil {
		t.Fatal(err)
	}
	defer c.Close()

	mu.Lock()
	enabled = false
	delays = []time.Duration{400 * time.Millisecond, 800 * time.Millisecond}
	mu.Unlock()
	done := make(chan struct{})
	go func() { _ = c.fetchFlags(context.Background()); close(done) }() // A: reads off, 200 at 400 ms
	time.Sleep(100 * time.Millisecond)
	mu.Lock()
	enabled = true
	mu.Unlock()
	// B: sent with the "on" ETag, its 304 lands at 900 ms, after A's "off" was applied.
	if err := c.fetchFlags(context.Background()); err != nil {
		t.Fatal(err)
	}
	<-done
	if !c.IsEnabled("f", false) {
		t.Fatal("the 304 confirmed \"on\" while the client held the older \"off\"")
	}
}

// A failed fetch falls back to the cache; once an answer has been applied the
// cache can only be the same or older (here forced older, as a race between
// reading the cache and a newer fetch would leave it), so it must not win.
func TestCacheFallbackDoesNotRollBack(t *testing.T) {
	var failing atomic.Bool
	hs := startServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if failing.Load() {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"flags": map[string]bool{"f": true}})
	}))
	c, err := NewClient(Config{APIKey: "k", BaseURL: hs.URL, RefreshInterval: time.Hour, Timeout: 2 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Init(context.Background()); err != nil {
		t.Fatal(err)
	}
	defer c.Close()

	c.cache.Set(map[string]bool{"f": false})
	failing.Store(true)
	if err := c.fetchFlags(context.Background()); err == nil {
		t.Fatal("expected the fetch to fail")
	}
	if !c.IsEnabled("f", false) {
		t.Fatal("the cache fallback replaced the newer applied value")
	}
}

// newBreakerClient has a circuit that opens after 2 failures and stays open
// for longer than any test.
func newBreakerClient(t *testing.T, url string) *Client {
	t.Helper()
	config := DefaultConfig("test-key")
	config.BaseURL = url
	config.EnableStreaming = true
	config.RefreshInterval = time.Hour
	config.Timeout = 2 * time.Second
	config.Retry.MaxRetries = 1 // 0 means the default: 2 requests per refetch
	config.Retry.BaseDelay = time.Millisecond
	config.CircuitBreaker.FailureThreshold = 2
	config.CircuitBreaker.RecoveryTimeout = time.Hour
	c, err := NewClient(config)
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	if err := c.Init(context.Background()); err != nil {
		t.Fatalf("Init: %v", err)
	}
	return c
}

// Refetches asked by the stream have their own backoff: their failures must
// not open the circuit, which would then hold back the change and Identify.
func TestStreamingFailedRefetchesDoNotOpenTheCircuit(t *testing.T) {
	s := &streamServer{enabled: true}
	inner := s.handler()
	var failing atomic.Bool
	var failed atomic.Int32
	hs := startServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/sdk/flags" && failing.Load() {
			failed.Add(1)
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		inner.ServeHTTP(w, r)
	}))
	c := newBreakerClient(t, hs.URL)
	defer c.Close()
	waitStreams(t, s, 1)
	time.Sleep(200 * time.Millisecond)

	failing.Store(true)
	s.setEnabled(false)
	deadline := time.Now().Add(4 * time.Second)
	for failed.Load() < 4 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if n := failed.Load(); n < 4 {
		t.Fatalf("failed requests: got %d, want 4 (2 refetches)", n)
	}
	// Checked while the server still fails: a success would close the circuit.
	time.Sleep(100 * time.Millisecond)
	if state := c.GetCircuitState(); state != CircuitStateClosed {
		t.Fatalf("circuit is %s after failed stream refetches, want closed", state)
	}
	failing.Store(false)
	waitFor(t, c, false, 4*time.Second)
}

// A circuit opened by other requests must not hide a change the server announces.
func TestStreamingChangeIsSeenWithTheCircuitOpen(t *testing.T) {
	s := &streamServer{enabled: true}
	hs := startServer(t, s.handler())
	c := newBreakerClient(t, hs.URL)
	defer c.Close()
	waitStreams(t, s, 1)
	time.Sleep(200 * time.Millisecond)

	c.circuitBreaker.ForceOpen()
	s.setEnabled(false)
	waitFor(t, c, false, 3*time.Second)

	// The answer proves the server is back: Identify must not be refused.
	deadline := time.Now().Add(time.Second)
	for c.GetCircuitState() != CircuitStateClosed && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if err := c.Identify(context.Background(), &UserContext{ID: "u"}); err != nil {
		t.Fatalf("Identify after a successful stream refetch: %v", err)
	}
}

// With the circuit closed, a stream refetch leaves the failures of other requests counted.
func TestStreamingSuccessKeepsOtherFailuresCounted(t *testing.T) {
	s := &streamServer{enabled: true}
	inner := s.handler()
	var failing atomic.Bool
	hs := startServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/sdk/flags" && failing.Load() {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		inner.ServeHTTP(w, r)
	}))
	c := newBreakerClient(t, hs.URL)
	defer c.Close()
	waitStreams(t, s, 1)
	time.Sleep(200 * time.Millisecond)

	failing.Store(true)
	_ = c.Refresh(context.Background())
	failing.Store(false)
	s.setEnabled(false)
	waitFor(t, c, false, 3*time.Second)
	time.Sleep(100 * time.Millisecond)
	failing.Store(true)
	_ = c.Refresh(context.Background())
	if state := c.GetCircuitState(); state != CircuitStateOpen {
		t.Fatalf("circuit is %s after 2 failed refreshes, want open", state)
	}
}

// Refresh, which Identify and polling call, still goes through the circuit breaker.
func TestRefreshStillUsesTheCircuit(t *testing.T) {
	var failing atomic.Bool
	var requests atomic.Int32
	s := &streamServer{enabled: true}
	inner := s.handler()
	hs := startServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/sdk/flags" && failing.Load() {
			requests.Add(1)
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		inner.ServeHTTP(w, r)
	}))
	c := newBreakerClient(t, hs.URL)
	defer c.Close()
	waitStreams(t, s, 1)
	time.Sleep(200 * time.Millisecond)

	failing.Store(true)
	for i := 0; i < 2; i++ {
		if err := c.Refresh(context.Background()); err == nil {
			t.Fatal("Refresh succeeded against a failing server")
		}
	}
	if state := c.GetCircuitState(); state != CircuitStateOpen {
		t.Fatalf("circuit is %s after 2 failed refreshes, want open", state)
	}
	before := requests.Load()
	if err := c.Refresh(context.Background()); !errors.Is(err, ErrCircuitOpen) {
		t.Fatalf("Refresh with the circuit open: got %v, want ErrCircuitOpen", err)
	}
	if n := requests.Load(); n != before {
		t.Fatalf("Refresh with the circuit open sent %d requests", n-before)
	}
}

// Half-open, a single failure would open the circuit again: the stream closes it too.
func TestStreamingSuccessClosesAHalfOpenCircuit(t *testing.T) {
	s := &streamServer{enabled: true}
	hs := startServer(t, s.handler())
	c := newBreakerClient(t, hs.URL)
	defer c.Close()
	waitStreams(t, s, 1)
	time.Sleep(200 * time.Millisecond)

	c.circuitBreaker.mu.Lock()
	c.circuitBreaker.transitionTo(CircuitStateHalfOpen)
	c.circuitBreaker.mu.Unlock()
	s.setEnabled(false)
	waitFor(t, c, false, 3*time.Second)
	time.Sleep(100 * time.Millisecond)
	if state := c.GetCircuitState(); state != CircuitStateClosed {
		t.Fatalf("circuit is %s after a successful stream refetch, want closed", state)
	}
}
