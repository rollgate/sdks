// Package live drives the contract tests against a real Rollgate API: Backend
// configures flags through the admin API, Proxy sits between the SDKs and the
// API to inject faults and record traffic. Nothing here imitates the API.
package live

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/rollgate/test-harness/internal/protocol"
)

// Condition, Rule and Variation use the admin API's own field names.
type Condition struct {
	Attribute string `json:"attribute"`
	Operator  string `json:"operator"`
	Value     string `json:"value"`
}

type Rule struct {
	ID         string      `json:"id"`
	Name       string      `json:"name"`
	Enabled    bool        `json:"enabled"`
	Rollout    int         `json:"rollout"`
	Conditions []Condition `json:"conditions"`
	SegmentID  string      `json:"segment_id,omitempty"`
}

// Flag is the desired state of a flag. Type defaults to boolean.
type Flag struct {
	Key         string
	Type        string
	Enabled     bool
	Rollout     int
	TargetUsers []string
	Rules       []Rule
	Value       any // served value of non-boolean flags
}

// Reason is the evaluation reason in the API's response.
type Reason struct {
	Kind string `json:"kind"`
}

// Answer is what the API itself says for a user, read without any SDK.
type Answer struct {
	Flags   map[string]bool   `json:"flags"`
	Reasons map[string]Reason `json:"reasons"`
	Values  map[string]struct {
		Value any `json:"value"`
	} `json:"values"`
}

// Backend is a throwaway project on a real API.
type Backend struct {
	URL       string
	ServerKey string

	http      *http.Client
	token     string
	project   string
	env       string
	flags     map[string]string
	operators map[string]bool
}

// NewBackend registers a throwaway user on the API at url and creates an
// organization, a project, an environment and a server key.
func NewBackend(ctx context.Context, url string) (*Backend, error) {
	b := &Backend{
		URL:       strings.TrimRight(url, "/"),
		http:      &http.Client{Timeout: 15 * time.Second},
		flags:     map[string]string{},
		operators: map[string]bool{},
	}
	raw := make([]byte, 12)
	if _, err := rand.Read(raw); err != nil {
		return nil, err
	}
	id := hex.EncodeToString(raw)
	slug := "contract-" + id[:8]
	cred := map[string]string{"email": slug + "@example.com", "password": "Aa1!" + id, "name": "contract"}

	if err := b.call(ctx, http.MethodPost, "/auth/register", cred, nil); err != nil {
		return nil, err
	}
	var login struct {
		Token string `json:"token"`
	}
	if err := b.call(ctx, http.MethodPost, "/auth/login", cred, &login); err != nil {
		return nil, err
	}
	b.token = login.Token

	named := map[string]string{"name": slug, "slug": slug}
	var org, project, env, key struct {
		ID  string `json:"id"`
		Key string `json:"key"`
	}
	if err := b.call(ctx, http.MethodPost, "/organizations", named, &org); err != nil {
		return nil, err
	}
	projects := "/organizations/" + org.ID + "/projects"
	if err := b.call(ctx, http.MethodPost, projects, named, &project); err != nil {
		return nil, err
	}
	b.project = projects + "/" + project.ID
	if err := b.call(ctx, http.MethodPost, b.project+"/environments", named, &env); err != nil {
		return nil, err
	}
	b.env = env.ID
	if err := b.call(ctx, http.MethodPost, b.project+"/environments/"+b.env+"/keys",
		map[string]string{"name": "contract", "key_type": "server"}, &key); err != nil {
		return nil, err
	}
	b.ServerKey = key.Key

	var ops struct {
		Operators []struct {
			Key string `json:"key"`
		} `json:"operators"`
	}
	if err := b.call(ctx, http.MethodGet, "/operators", nil, &ops); err != nil {
		return nil, err
	}
	for _, op := range ops.Operators {
		b.operators[op.Key] = true
	}
	if b.ServerKey == "" || len(b.operators) == 0 {
		return nil, fmt.Errorf("unexpected admin API answers: key empty=%v, operators=%d", b.ServerKey == "", len(b.operators))
	}
	return b, nil
}

// SetFlag creates the flag if needed and writes its whole state.
func (b *Backend) SetFlag(ctx context.Context, f Flag) error {
	for _, r := range f.Rules {
		for _, c := range r.Conditions {
			// The API stores unknown operators without complaint and they never match.
			if !b.operators[c.Operator] {
				return fmt.Errorf("flag %s: %q is not an operator of this API", f.Key, c.Operator)
			}
		}
	}
	id, ok := b.flags[f.Key]
	if !ok {
		var created struct {
			ID string `json:"id"`
		}
		body := map[string]any{"key": f.Key, "name": f.Key}
		if f.Type != "" {
			body["flag_type"] = f.Type
			body["default_value"] = f.Value
		}
		if err := b.call(ctx, http.MethodPost, b.project+"/flags", body, &created); err != nil {
			return err
		}
		id = created.ID
		b.flags[f.Key] = id
	}
	// Empty lists, not null: null means "leave as it is" to the API.
	state := map[string]any{
		"enabled": f.Enabled, "rollout": f.Rollout,
		"target_users": append([]string{}, f.TargetUsers...),
		"rules":        append([]Rule{}, f.Rules...),
	}
	if f.Type != "" {
		state["default_value"] = f.Value
	}
	return b.call(ctx, http.MethodPut, b.project+"/flags/"+id+"/environments/"+b.env, state, nil)
}

// CreateSegment creates a rule-based segment and returns its id.
func (b *Backend) CreateSegment(ctx context.Context, name string, conditions []Condition) (string, error) {
	var out struct {
		ID string `json:"id"`
	}
	err := b.call(ctx, http.MethodPost, b.project+"/segments",
		map[string]any{"name": name, "segment_type": "rule_based", "conditions": conditions}, &out)
	return out.ID, err
}

// Ask reads the flags for user straight from the API, sending the whole context
// the way the API documents it (X-User-Context).
func (b *Backend) Ask(ctx context.Context, user *protocol.UserContext) (Answer, error) {
	var a Answer
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, b.URL+"/api/v1/sdk/flags?withReasons=true", nil)
	if err != nil {
		return a, err
	}
	req.Header.Set("Authorization", "Bearer "+b.ServerKey)
	if user != nil {
		raw, err := json.Marshal(user)
		if err != nil {
			return a, err
		}
		req.Header.Set("X-User-Context", base64.StdEncoding.EncodeToString(raw))
	}
	return a, b.do(req, &a)
}

// Close deletes the project. The user and the organization stay: the API is a throwaway one.
func (b *Backend) Close(ctx context.Context) error {
	return b.call(ctx, http.MethodDelete, b.project, nil, nil)
}

func (b *Backend) call(ctx context.Context, method, path string, in, out any) error {
	var body io.Reader
	if in != nil {
		raw, err := json.Marshal(in)
		if err != nil {
			return err
		}
		body = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, b.URL+"/api/v1"+path, body)
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if b.token != "" {
		req.Header.Set("Authorization", "Bearer "+b.token)
	}
	return b.do(req, out)
}

func (b *Backend) do(req *http.Request, out any) error {
	resp, err := b.http.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return err
	}
	if resp.StatusCode >= 300 {
		return fmt.Errorf("%s %s: %d %.200s", req.Method, req.URL.Path, resp.StatusCode, raw)
	}
	if out == nil {
		return nil
	}
	return json.Unmarshal(raw, out)
}
