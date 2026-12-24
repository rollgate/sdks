package rollgate

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestEncodeUserContext(t *testing.T) {
	tests := []struct {
		name    string
		user    *UserContext
		want    string // decoded JSON, "" for no header
		wantErr bool
	}{
		{"nil", nil, "", false},
		{"no id", &UserContext{Email: "a@b.c"}, "", false},
		{"id only", &UserContext{ID: "u"}, "", false},
		{"empty attributes", &UserContext{ID: "u", Attributes: map[string]any{}}, "", false},
		{"email", &UserContext{ID: "u", Email: "a@b.c"}, `{"id":"u","email":"a@b.c"}`, false},
		{"attributes", &UserContext{ID: "u", Attributes: map[string]any{"city": "Forlì", "n": 1.5, "b": true}},
			`{"id":"u","attributes":{"b":true,"city":"Forlì","n":1.5}}`, false},
		{"too large", &UserContext{ID: "u", Attributes: map[string]any{"x": strings.Repeat("x", 6000)}}, "", true},
		{"not serialisable", &UserContext{ID: "u", Attributes: map[string]any{"x": func() {}}}, "", true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := encodeUserContext(tt.user)
			if (err != nil) != tt.wantErr {
				t.Fatalf("err = %v, wantErr %v", err, tt.wantErr)
			}
			raw, err := base64.StdEncoding.DecodeString(got)
			if err != nil || string(raw) != tt.want {
				t.Errorf("got %q (%v), want %q", raw, err, tt.want)
			}
		})
	}
}

// Polling reads the user from another goroutine: with the attributes encoded
// there, a caller changing its own map would crash the process.
func TestIdentify_CallerMayChangeItsMap(t *testing.T) {
	var last string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		last = r.Header.Get(userContextHeader)
		json.NewEncoder(w).Encode(map[string]any{"flags": map[string]bool{}})
	}))
	defer srv.Close()
	config := DefaultConfig("key")
	config.BaseURL = srv.URL
	config.RefreshInterval = time.Millisecond
	client, err := NewClient(config)
	if err != nil {
		t.Fatal(err)
	}
	user := &UserContext{ID: "u", Attributes: map[string]any{"plan": "pro"}}
	if err := client.Identify(context.Background(), user); err != nil {
		t.Fatal(err)
	}
	if err := client.Init(context.Background()); err != nil {
		t.Fatal(err)
	}
	for end := time.Now().Add(200 * time.Millisecond); time.Now().Before(end); {
		user.Attributes["plan"] = "free"
	}
	client.Close()
	srv.Close()
	raw, _ := base64.StdEncoding.DecodeString(last)
	if string(raw) != `{"id":"u","attributes":{"plan":"pro"}}` {
		t.Errorf("sent %s", raw)
	}
}
