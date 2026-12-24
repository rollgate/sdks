//go:build live

// Contract tests of one SDK against a real API.
//
//	CONTRACT_API_URL  base URL of the API (a throwaway one: users and projects are created)
//	CONTRACT_SERVICE  name=url of the SDK test service, e.g. sdk-go=http://localhost:8002
//
// The expected values are not written here: they are what the same API answers
// to a plain HTTP request with the full user context (Backend.Ask).
package live

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/rollgate/test-harness/internal/harness"
	"github.com/rollgate/test-harness/internal/protocol"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// streamDeadline excludes a poll passing for streaming: changes arrive in tens of ms.
const streamDeadline = 2 * time.Second

var (
	api   *Backend
	proxy *Proxy
	sdk   *harness.TestService
)

func TestMain(m *testing.M) {
	name, url, ok := strings.Cut(os.Getenv("CONTRACT_SERVICE"), "=")
	if !ok || os.Getenv("CONTRACT_API_URL") == "" {
		log.Fatal("set CONTRACT_API_URL and CONTRACT_SERVICE=name=url")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	sdk = harness.NewTestService(name, url)
	if err := sdk.Health(ctx); err != nil {
		log.Fatalf("test service %s: %v", name, err)
	}
	var err error
	if api, err = NewBackend(ctx, os.Getenv("CONTRACT_API_URL")); err != nil {
		log.Fatalf("API: %v", err)
	}
	if proxy, err = NewProxy(api.URL); err != nil {
		log.Fatalf("proxy: %v", err)
	}
	code := m.Run()
	proxy.Close()
	if err := api.Close(context.Background()); err != nil {
		log.Printf("project not deleted: %v", err)
		code = 1
	}
	os.Exit(code)
}

type contract struct {
	*testing.T
	ctx    context.Context
	failed []string
}

// Errorf makes contract a testify TestingT that collects failures, so that a
// known defect can be told apart from a new one at the end.
func (c *contract) Errorf(format string, args ...any) {
	c.failed = append(c.failed, fmt.Sprintf(format, args...))
}

// FailNow stops the test body; check decides the outcome.
func (c *contract) FailNow() { panic(stop{}) }

type stop struct{}

// check runs a contract test with a clean proxy and a closed client.
func check(t *testing.T, body func(c *contract)) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	proxy.Reset()
	c := &contract{T: t, ctx: ctx}
	func() {
		defer func() {
			if r := recover(); r != nil {
				if _, ok := r.(stop); !ok {
					panic(r)
				}
			}
		}()
		// Also when setup ends the test: a client left alive would disturb the next one.
		defer func() {
			resp, err := sdk.SendCommand(ctx, protocol.NewCloseCommand())
			if err != nil || resp.IsError() {
				c.Errorf("close: %v %s %s", err, resp.Error, resp.Message)
			}
		}()
		body(c)
	}()

	for _, e := range proxy.Errors() {
		t.Errorf("the API did not answer, the result says nothing about the SDK: %s", e)
	}
	k := knownDefect(sdk.Name, t.Name())
	if k != nil && len(c.failed) == 0 {
		t.Errorf("known defect no longer there, remove it from known_test.go: %s", k.why)
		return
	}
	for _, f := range c.failed {
		// Only the declared failure is excused: a crash or an error is a new defect.
		if k == nil || !k.fails.MatchString(f) {
			t.Error(f)
		}
	}
	if k != nil && !t.Failed() {
		t.Skipf("known defect: %s", k.why)
	}
}

func (c *contract) flag(f Flag) {
	if err := api.SetFlag(c.ctx, f); err != nil {
		c.T.Fatalf("setup: %v", err)
	}
}

func (c *contract) ask(user *protocol.UserContext) Answer {
	a, err := api.Ask(c.ctx, user)
	if err != nil {
		c.T.Fatalf("setup: %v", err)
	}
	return a
}

func (c *contract) send(cmd protocol.Command) protocol.Response {
	resp, err := sdk.SendCommand(c.ctx, cmd)
	require.NoError(c, err, "test service, command %s", cmd.Command)
	return resp
}

type option func(*protocol.Config)

func polling(every time.Duration) option {
	return func(p *protocol.Config) { p.RefreshInterval = int(every.Milliseconds()) }
}
func streaming(p *protocol.Config) { p.EnableStreaming = true }
func timeout(d time.Duration) option {
	return func(p *protocol.Config) { p.Timeout = int(d.Milliseconds()) }
}

func (c *contract) init(user *protocol.UserContext, opts ...option) protocol.Response {
	cfg := protocol.Config{APIKey: api.ServerKey, BaseURL: proxy.URL(), Timeout: 5000}
	for _, o := range opts {
		o(&cfg)
	}
	return c.send(protocol.NewInitCommand(cfg, user))
}

func (c *contract) mustInit(user *protocol.UserContext, opts ...option) {
	resp := c.init(user, opts...)
	require.False(c, resp.IsError(), "init: %s %s", resp.Error, resp.Message)
}

func (c *contract) identify(user protocol.UserContext) {
	resp := c.send(protocol.NewIdentifyCommand(user))
	require.False(c, resp.IsError(), "identify: %s %s", resp.Error, resp.Message)
}

func (c *contract) enabled(key string, def bool) bool {
	resp := c.send(protocol.NewIsEnabledCommand(key, def))
	require.False(c, resp.IsError(), "isEnabled(%s): %s %s", key, resp.Error, resp.Message)
	require.NotNil(c, resp.Value, "isEnabled(%s) gave no value", key)
	return *resp.Value
}

// becomes waits for the flag to take a value.
func (c *contract) becomes(key string, want bool, within time.Duration) {
	start := time.Now()
	for time.Since(start) < within {
		if c.enabled(key, !want) == want {
			c.Logf("%s=%v after %d ms", key, want, time.Since(start).Milliseconds())
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	assert.Fail(c, fmt.Sprintf("%s did not become %v within %s", key, want, within))
}

func (c *contract) waitStream() {
	assert.Eventually(c, func() bool { return proxy.OpenStreams() == 1 }, 5*time.Second, 20*time.Millisecond, "no open stream")
}

func rule(conditions ...Condition) []Rule {
	return []Rule{{ID: "r1", Name: "r1", Enabled: true, Rollout: 100, Conditions: conditions}}
}

func user(id string) *protocol.UserContext { return &protocol.UserContext{ID: id} }

// ── reading flags ───────────────────────────────────────────────

func TestFlagsMatchTheAPI(t *testing.T) {
	check(t, func(c *contract) {
		c.flag(Flag{Key: "on", Enabled: true, Rollout: 100})
		c.flag(Flag{Key: "off", Rollout: 100})
		c.flag(Flag{Key: "on-for-nobody", Enabled: true})
		c.flag(Flag{Key: "on-for-target", Enabled: true, TargetUsers: []string{"target"}})
		c.flag(Flag{Key: "text", Type: "string", Enabled: true, Rollout: 100, Value: "hello"})

		for _, u := range []*protocol.UserContext{nil, user("target"), user("other")} {
			want := c.ask(u).Flags
			// Without this, flags that were never written make SDK and API agree on nothing.
			for key, v := range map[string]bool{"on": true, "off": false, "on-for-nobody": false,
				"on-for-target": u != nil && u.ID == "target", "text": true} {
				require.Equal(c.T, v, want[key], "setup: %s for %+v", key, u)
			}
			c.mustInit(u)
			for key, v := range want {
				// The opposite default: a value that never arrived cannot look right.
				assert.Equal(c, v, c.enabled(key, !v), "%s for %+v", key, u)
			}
			assert.Equal(c, want, c.send(protocol.NewGetAllFlagsCommand()).Flags, "getAllFlags for %+v", u)
			c.send(protocol.NewCloseCommand())
		}
	})
}

func TestReasonsMatchTheAPI(t *testing.T) {
	check(t, func(c *contract) {
		c.flag(Flag{Key: "on", Enabled: true, Rollout: 100})
		c.flag(Flag{Key: "off", Rollout: 100})
		c.flag(Flag{Key: "on-for-target", Enabled: true, TargetUsers: []string{"target"}})
		want := c.ask(user("target"))
		c.mustInit(user("target"))
		for key, kind := range map[string]string{"on": "FALLTHROUGH", "off": "OFF", "on-for-target": "TARGET_MATCH"} {
			require.Equal(c.T, kind, want.Reasons[key].Kind, "setup")
			resp := c.send(protocol.NewIsEnabledDetailCommand(key, false))
			require.NotNil(c, resp.Reason, "no reason for %s", key)
			require.NotNil(c, resp.Value, "no value for %s", key)
			assert.Equal(c, kind, resp.Reason.Kind, "reason of %s", key)
			assert.Equal(c, want.Flags[key], *resp.Value, "value of %s", key)
		}
	})
}

func TestMissingFlagGivesTheDefault(t *testing.T) {
	check(t, func(c *contract) {
		c.mustInit(nil)
		assert.True(c, c.enabled("never-created", true))
		assert.False(c, c.enabled("never-created", false))
		resp := c.send(protocol.NewIsEnabledDetailCommand("never-created", true))
		require.NotNil(c, resp.Reason)
		assert.Equal(c, "UNKNOWN", resp.Reason.Kind)
	})
}

func TestTypedValuesMatchTheAPI(t *testing.T) {
	check(t, func(c *contract) {
		c.flag(Flag{Key: "text", Type: "string", Enabled: true, Rollout: 100, Value: "hello"})
		c.flag(Flag{Key: "number", Type: "number", Enabled: true, Rollout: 100, Value: 42.5})
		c.flag(Flag{Key: "object", Type: "json", Enabled: true, Rollout: 100, Value: map[string]any{"theme": "dark"}})
		want := c.ask(user("u1")).Values
		require.Equal(c.T, "hello", want["text"].Value, "setup")
		c.mustInit(user("u1"))
		text := c.send(protocol.NewGetStringCommand("text", "default"))
		if assert.NotNil(c, text.StringValue) {
			assert.Equal(c, want["text"].Value, *text.StringValue, "typed value")
		}
		number := c.send(protocol.NewGetNumberCommand("number", -1))
		if assert.NotNil(c, number.NumberValue) {
			assert.Equal(c, want["number"].Value, *number.NumberValue, "typed value")
		}
		assert.Equal(c, want["object"].Value, c.send(protocol.NewGetJSONCommand("object", map[string]any{"theme": "default"})).JSONValue, "typed value")
	})
}

// ── user context ────────────────────────────────────────────────

func TestIdentifyAndReset(t *testing.T) {
	check(t, func(c *contract) {
		c.flag(Flag{Key: "on-for-target", Enabled: true, TargetUsers: []string{"target"}})
		c.mustInit(user("other"))
		assert.False(c, c.enabled("on-for-target", true), "other user")
		c.identify(*user("target"))
		assert.True(c, c.enabled("on-for-target", false), "after identify")
		resp := c.send(protocol.NewResetCommand())
		require.False(c, resp.IsError(), "reset: %s", resp.Message)
		assert.False(c, c.enabled("on-for-target", true), "after reset")
	})
}

func TestUnusualUserIDs(t *testing.T) {
	check(t, func(c *contract) {
		ids := []string{"user@example.com", "a b&c=d?e#f/g%h+i", "utente-è-日本-🎉", strings.Repeat("x", 1000)}
		c.flag(Flag{Key: "on-for-odd-ids", Enabled: true, TargetUsers: ids})
		c.mustInit(user("nobody"))
		assert.False(c, c.enabled("on-for-odd-ids", true), "nobody")
		for _, id := range ids {
			// Back to nobody each time, or the previous id's true would do for this one.
			c.identify(*user("nobody"))
			assert.False(c, c.enabled("on-for-odd-ids", true), "nobody before %.40q", id)
			c.identify(*user(id))
			assert.True(c, c.enabled("on-for-odd-ids", false), "id %.40q", id)
		}
	})
}

func TestPercentageRolloutMatchesTheAPI(t *testing.T) {
	check(t, func(c *contract) {
		c.flag(Flag{Key: "half", Enabled: true, Rollout: 50})
		c.mustInit(user("u0"))
		seen := map[bool]int{}
		for i := 0; i < 20; i++ {
			u := user(fmt.Sprintf("u%d", i))
			want := c.ask(u).Flags["half"]
			c.identify(*u)
			assert.Equal(c, want, c.enabled("half", !want), "user %s", u.ID)
			seen[want]++
		}
		require.Len(c.T, seen, 2, "setup: 20 users must fall on both sides")
	})
}

// Whatever happens to the attributes, a user that has them is still targeted by id.
func TestUserWithAttributesIsTargetedByID(t *testing.T) {
	check(t, func(c *contract) {
		c.flag(Flag{Key: "on-for-target", Enabled: true, TargetUsers: []string{"target"}})
		u := protocol.UserContext{ID: "target", Email: "a+b@acme.com",
			Attributes: map[string]any{"plan": "pro", "beta": true, "age": 30.5, "city": "Forlì 日本"}}
		require.True(c.T, c.ask(&u).Flags["on-for-target"], "setup")
		c.mustInit(&u)
		assert.True(c, c.enabled("on-for-target", false), "from init")
		c.identify(*user("other"))
		assert.False(c, c.enabled("on-for-target", true), "other user")
		c.identify(u)
		assert.True(c, c.enabled("on-for-target", false), "from identify")
	})
}

// attributeCases: each user must match its rule only through the attribute.
var attributeCases = []struct {
	name string
	cond Condition
	user protocol.UserContext
}{
	{"string", Condition{"plan", "equals", "pro"}, protocol.UserContext{Attributes: map[string]any{"plan": "pro"}}},
	{"boolean", Condition{"beta", "equals", "true"}, protocol.UserContext{Attributes: map[string]any{"beta": true}}},
	{"number", Condition{"age", "gte", "18"}, protocol.UserContext{Attributes: map[string]any{"age": 30}}},
	{"unicode", Condition{"city", "equals", "Forlì 日本"}, protocol.UserContext{Attributes: map[string]any{"city": "Forlì 日本"}}},
	// Its base64 has "/" and "+" in it: the URL-safe alphabet is not accepted.
	{"base64", Condition{"plan", "equals", "?>?>~~?>?>"}, protocol.UserContext{Attributes: map[string]any{"plan": "?>?>~~?>?>"}}},
	{"email", Condition{"email", "ends_with", "@acme.com"}, protocol.UserContext{Email: "a@acme.com"}},
}

func attributes(t *testing.T, opts ...option) {
	for _, tt := range attributeCases {
		tt := tt
		t.Run(tt.name, func(t *testing.T) {
			check(t, func(c *contract) {
				key := "attribute-" + tt.name
				c.flag(Flag{Key: key, Enabled: true, Rules: rule(tt.cond)})
				u := tt.user
				u.ID = "u1"
				require.True(c.T, c.ask(&u).Flags[key], "setup: the API must match the rule")
				require.False(c.T, c.ask(user("u1")).Flags[key], "setup: only through the attribute")
				c.mustInit(user("someone-else"), opts...)
				assert.False(c, c.enabled(key, true), "before identify")
				c.identify(u)
				c.becomes(key, true, 500*time.Millisecond)
				c.identify(*user("u1"))
				c.becomes(key, false, 500*time.Millisecond)
				c.identify(u)
				c.becomes(key, true, 500*time.Millisecond)
				resp := c.send(protocol.NewResetCommand())
				require.False(c, resp.IsError(), "reset: %s", resp.Message)
				c.becomes(key, false, 500*time.Millisecond)
			})
		})
	}
}

func TestAttributeRules(t *testing.T)          { attributes(t) }
func TestAttributeRulesStreaming(t *testing.T) { attributes(t, streaming) }

// The attributes given at init are used, and still are in the refetches after a change.
func attributesFromInit(t *testing.T, opts ...option) {
	check(t, func(c *contract) {
		pro := Condition{"plan", "equals", "pro"}
		adult := Condition{"age", "gte", "18"}
		beta := Condition{"beta", "equals", "true"}
		c.flag(Flag{Key: "from-init", Enabled: true, Rules: rule(pro, adult, beta)})
		c.flag(Flag{Key: "later", Rules: rule(pro, adult, beta)})
		c.mustInit(&protocol.UserContext{ID: "u1", Attributes: map[string]any{"plan": "pro", "age": 30.5, "beta": true}}, opts...)
		assert.True(c, c.enabled("from-init", false), "from init")
		assert.False(c, c.enabled("later", true), "still off")
		c.flag(Flag{Key: "later", Enabled: true, Rules: rule(pro, adult, beta)})
		c.becomes("later", true, 2*time.Second)
		assert.True(c, c.enabled("from-init", false), "after the change")
	})
}

func TestAttributesFromInit(t *testing.T) {
	attributesFromInit(t, polling(300*time.Millisecond))
}
func TestAttributesFromInitStreaming(t *testing.T) { attributesFromInit(t, streaming) }

// Proxies in front of the API refuse a header line over 8 KiB, the API alone does
// not: too many attributes must cost the attributes, not every flag.
func TestTooManyAttributesStillTargetsByID(t *testing.T) {
	check(t, func(c *contract) {
		c.flag(Flag{Key: "on-for-target", Enabled: true, TargetUsers: []string{"target"}})
		c.mustInit(&protocol.UserContext{ID: "target", Attributes: map[string]any{"notes": strings.Repeat("x", 20000)}})
		assert.True(c, c.enabled("on-for-target", false))
		for _, e := range proxy.Traffic(FlagsPath) {
			assert.Less(c, e.LongestHeader, 8000)
		}
	})
}

func TestSegmentRule(t *testing.T)          { segment(t) }
func TestSegmentRuleStreaming(t *testing.T) { segment(t, streaming) }

func segment(t *testing.T, opts ...option) {
	check(t, func(c *contract) {
		id, err := api.CreateSegment(c.ctx, fmt.Sprint(c.Name(), time.Now().UnixNano()), []Condition{{"plan", "equals", "pro"}})
		require.NoError(c.T, err, "setup")
		r := rule()
		r[0].SegmentID = id
		c.flag(Flag{Key: "segment", Enabled: true, Rules: r})
		u := protocol.UserContext{ID: "u1", Attributes: map[string]any{"plan": "pro"}}
		require.True(c.T, c.ask(&u).Flags["segment"], "setup")
		c.mustInit(&u, opts...)
		assert.True(c, c.enabled("segment", false), "segment rule")
		c.identify(*user("u1"))
		c.becomes("segment", false, 500*time.Millisecond)
		c.identify(u)
		c.becomes("segment", true, 500*time.Millisecond)
	})
}

// ── polling and streaming ───────────────────────────────────────

func TestPollingSeesChanges(t *testing.T) {
	check(t, func(c *contract) {
		c.flag(Flag{Key: "polled", Enabled: true, Rollout: 100})
		c.mustInit(nil, polling(300*time.Millisecond))
		assert.True(c, c.enabled("polled", false))

		// Unchanged flags: the SDK revalidates and the value stays.
		assert.Eventually(c, func() bool {
			for _, e := range proxy.Traffic(FlagsPath) {
				if e.Status == http.StatusNotModified {
					return true
				}
			}
			return false
		}, 3*time.Second, 50*time.Millisecond, "no 304: the ETag is not sent back")
		assert.True(c, c.enabled("polled", false), "after a 304")

		c.flag(Flag{Key: "polled", Rollout: 100})
		c.becomes("polled", false, 2*time.Second)
		c.flag(Flag{Key: "polled", Enabled: true, Rollout: 100})
		c.becomes("polled", true, 2*time.Second)
	})
}

func TestStreamingSeesChanges(t *testing.T) {
	check(t, func(c *contract) {
		c.flag(Flag{Key: "streamed", Enabled: true, Rollout: 100})
		c.mustInit(user("u1"), streaming)
		c.waitStream()
		assert.True(c, c.enabled("streamed", false))
		c.flag(Flag{Key: "streamed", Rollout: 100})
		c.becomes("streamed", false, streamDeadline)
		c.flag(Flag{Key: "streamed", Enabled: true, Rollout: 100})
		c.becomes("streamed", true, streamDeadline)
	})
}

func TestStreamingReconnects(t *testing.T) {
	check(t, func(c *contract) {
		c.flag(Flag{Key: "streamed", Enabled: true, Rollout: 100})
		c.mustInit(user("u1"), streaming)
		c.waitStream()

		// Keep the stream down while the flag changes: the change is only visible
		// to a client that refetches after reconnecting.
		proxy.Inject(StreamPath, Fault{Drop: true})
		require.Equal(c.T, 1, proxy.CutStreams(), "setup")
		assert.True(c, c.enabled("streamed", false), "the last values stay while disconnected")
		c.flag(Flag{Key: "streamed", Rollout: 100})
		time.Sleep(time.Second)
		require.Zero(c.T, proxy.OpenStreams(), "setup: the stream must be down while the flag changes")
		proxy.Heal()
		c.becomes("streamed", false, 20*time.Second)

		// And the new stream works.
		c.waitStream()
		c.flag(Flag{Key: "streamed", Enabled: true, Rollout: 100})
		c.becomes("streamed", true, streamDeadline)
	})
}

// ── faults ──────────────────────────────────────────────────────

var faults = map[string]Fault{
	"500":       {Status: http.StatusInternalServerError},
	"502":       {Status: http.StatusBadGateway},
	"503":       {Status: http.StatusServiceUnavailable},
	"dropped":   {Drop: true},
	"truncated": {Truncate: true},
	"slow":      {Delay: 20 * time.Second, Status: http.StatusOK},
}

func TestAPIDownAtStart(t *testing.T) {
	for name, f := range faults {
		f := f
		t.Run(name, func(t *testing.T) {
			check(t, func(c *contract) {
				c.flag(Flag{Key: "on", Enabled: true, Rollout: 100})
				proxy.Inject(FlagsPath, f)
				c.init(nil, timeout(time.Second))
				got := proxy.Traffic(FlagsPath)
				assert.NotEmpty(c, got, "the SDK never asked for the flags")
				for _, e := range got {
					// Measured here: the test services have a deadline of their own on init.
					assert.Less(c, e.Waited, 3*time.Second, "a timeout of 1s is not respected")
				}
				// Nothing was read: only the default is right, whichever it is.
				assert.False(c, c.enabled("on", false), "default false")
				assert.True(c, c.enabled("on", true), "default true")
			})
		})
	}
}

func TestAPIDownKeepsTheValues(t *testing.T) {
	for name, f := range faults {
		f := f
		t.Run(name, func(t *testing.T) {
			check(t, func(c *contract) {
				c.flag(Flag{Key: "kept", Enabled: true, Rollout: 100})
				c.mustInit(nil, polling(300*time.Millisecond), timeout(time.Second))
				assert.True(c, c.enabled("kept", false))
				proxy.Inject(FlagsPath, f)
				// Changed meanwhile, so that a request slipping through would show.
				c.flag(Flag{Key: "kept", Rollout: 100})
				time.Sleep(2500 * time.Millisecond)
				met := 0
				for _, e := range proxy.Traffic(FlagsPath) {
					if e.Injected {
						met++
					}
				}
				assert.Positive(c, met, "no request met the fault")
				assert.True(c, c.enabled("kept", false), "value lost during the outage")

				proxy.Heal()
				c.becomes("kept", false, 40*time.Second)
			})
		})
	}
}

// An application that set no error handler must survive an outage.
func TestOutageWithoutErrorHandler(t *testing.T) {
	check(t, func(c *contract) {
		c.flag(Flag{Key: "kept", Enabled: true, Rollout: 100})
		c.mustInit(nil, polling(300*time.Millisecond), func(p *protocol.Config) { p.NoErrorHandler = true })
		proxy.Inject(FlagsPath, Fault{Status: http.StatusInternalServerError})
		// A Node client closed while it waits for a retry still sends it, and the next
		// test would count it: let it go now. Not a check: the circuit may be open.
		defer func() {
			proxy.Heal()
			for i := 0; i < 60 && !answered(FlagsPath); i++ {
				time.Sleep(50 * time.Millisecond)
			}
		}()
		time.Sleep(2500 * time.Millisecond)
		assert.True(c, c.enabled("kept", false))
	})
}

// answered tells whether the API, not a fault, gave the last answer on a path.
func answered(path string) bool {
	log := proxy.Traffic(path)
	return len(log) > 0 && !log[len(log)-1].Injected
}

func TestCloseStopsAndFlushes(t *testing.T) {
	check(t, func(c *contract) {
		c.flag(Flag{Key: "on", Enabled: true, Rollout: 100})
		c.mustInit(user("u1"), polling(300*time.Millisecond), streaming)
		c.waitStream()
		assert.True(c, c.enabled("on", false))
		c.send(protocol.NewTrackCommand("on", "click", "u1"))
		c.send(protocol.NewCloseCommand())

		assert.Eventually(c, func() bool { return proxy.OpenStreams() == 0 }, 2*time.Second, 20*time.Millisecond, "the stream stays open after close")
		assert.Eventually(c, func() bool { return len(proxy.Traffic(EventsPath)) > 0 }, 2*time.Second, 20*time.Millisecond, "events lost on close")
		assert.Eventually(c, func() bool { return len(proxy.Traffic(TelemetryPath)) > 0 }, 2*time.Second, 20*time.Millisecond, "telemetry lost on close")
		time.Sleep(300 * time.Millisecond) // a request already sent when close arrived may still end
		before := len(proxy.Traffic(FlagsPath))
		time.Sleep(1200 * time.Millisecond)
		assert.Len(c, proxy.Traffic(FlagsPath), before, "still polling after close")
	})
}

func TestOneFailureIsRetried(t *testing.T) {
	check(t, func(c *contract) {
		c.flag(Flag{Key: "on", Enabled: true, Rollout: 100})
		proxy.Inject(FlagsPath, Fault{Status: http.StatusServiceUnavailable, Times: 1})
		c.mustInit(nil)
		assert.True(c, c.enabled("on", false))
		got := proxy.Traffic(FlagsPath)
		require.GreaterOrEqual(c, len(got), 2)
		assert.True(c, got[0].Injected)
		assert.Equal(c, http.StatusOK, got[1].Status)
	})
}

func TestBadKeyIsNotRetried(t *testing.T) {
	check(t, func(c *contract) {
		c.flag(Flag{Key: "on", Enabled: true, Rollout: 100})
		resp := c.init(nil, func(p *protocol.Config) { p.APIKey = "rg_server_not_a_key" })
		// Node and Python never fail init: they tell the application with an event.
		byEvent := sdk.Name == "sdk-node" || sdk.Name == "sdk-python"
		assert.Equal(c, !byEvent, resp.IsError(), "how init reports a refused key: %s", resp.Message)
		got := proxy.Traffic(FlagsPath)
		require.Len(c, got, 1, "a refused key must not be retried")
		assert.Equal(c, http.StatusUnauthorized, got[0].Status, "this 401 comes from the API")
		assert.False(c, c.enabled("on", false), "default false")
		assert.True(c, c.enabled("on", true), "default true")
	})
}

// ── events and telemetry ────────────────────────────────────────

// received sums the "received" count of the API's answers: what it understood,
// not what the SDK sent. Events are stored by then, telemetry only later.
func (c *contract) received(path string) (n int, sent []json.RawMessage) {
	for _, e := range proxy.Traffic(path) {
		assert.Equal(c, http.StatusOK, e.Status, "%s refused: %.200s", path, e.ResponseBody)
		var r struct {
			Received int `json:"received"`
		}
		assert.NoError(c, json.Unmarshal(e.ResponseBody, &r), "%s", e.ResponseBody)
		n += r.Received
		sent = append(sent, e.RequestBody)
	}
	return n, sent
}

func TestEventsAreAccepted(t *testing.T) {
	check(t, func(c *contract) {
		c.flag(Flag{Key: "tracked", Enabled: true, Rollout: 100})
		c.mustInit(user("u1"))
		value := 42.5
		c.send(protocol.NewTrackCommandFull("tracked", "purchase", "u1", "v1", &value, map[string]any{"currency": "EUR"}))
		c.send(protocol.NewTrackCommand("tracked", "click", "u2"))
		c.send(protocol.NewFlushEventsCommand())
		assert.Eventually(c, func() bool { return len(proxy.Traffic(EventsPath)) > 0 }, 3*time.Second, 50*time.Millisecond)

		n, sent := c.received(EventsPath)
		assert.Equal(c, 2, n, "events stored by the API")
		require.NotEmpty(c, sent)
		var body struct {
			Events []map[string]any `json:"events"`
		}
		require.NoError(c, json.Unmarshal(sent[0], &body))
		require.NotEmpty(c, body.Events)
		first := body.Events[0]
		for k, v := range map[string]any{"flagKey": "tracked", "eventName": "purchase", "userId": "u1", "variationId": "v1",
			"value": 42.5, "metadata": map[string]any{"currency": "EUR"}} {
			assert.True(c, reflect.DeepEqual(v, first[k]), "%s = %v, want %v", k, first[k], v)
		}
	})
}

func TestTelemetryIsAccepted(t *testing.T) {
	check(t, func(c *contract) {
		c.flag(Flag{Key: "counted-on", Enabled: true, Rollout: 100})
		c.flag(Flag{Key: "counted-off", Rollout: 100})
		c.mustInit(user("u1"))
		for i := 0; i < 7; i++ {
			c.enabled("counted-on", false)
		}
		for i := 0; i < 3; i++ {
			c.enabled("counted-off", true)
		}
		c.send(protocol.NewFlushTelemetryCommand())
		assert.Eventually(c, func() bool { return len(proxy.Traffic(TelemetryPath)) > 0 }, 3*time.Second, 50*time.Millisecond)

		n, sent := c.received(TelemetryPath)
		assert.Equal(c, 2, n, "flags counted by the API")
		type stats struct{ Total, True, False int }
		total := map[string]stats{}
		for _, raw := range sent {
			var body struct {
				Evaluations map[string]stats `json:"evaluations"`
			}
			require.NoError(c, json.Unmarshal(raw, &body))
			for k, s := range body.Evaluations {
				t := total[k]
				total[k] = stats{t.Total + s.Total, t.True + s.True, t.False + s.False}
			}
		}
		assert.Equal(c, map[string]stats{"counted-on": {7, 7, 0}, "counted-off": {3, 0, 3}}, total)
	})
}
