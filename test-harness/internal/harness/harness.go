// Package harness talks to the SDK test services.
package harness

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"time"

	"github.com/rollgate/test-harness/internal/protocol"
)

// TestService represents an SDK test service.
type TestService struct {
	Name   string // e.g., "sdk-node", "sdk-go"
	URL    string // e.g., "http://localhost:8001"
	client *http.Client
}

// NewTestService creates a new test service client.
func NewTestService(name, url string) *TestService {
	return &TestService{
		Name: name,
		URL:  url,
		client: &http.Client{
			Timeout: 30 * time.Second,
		},
	}
}

// Health checks if the service is available.
func (ts *TestService) Health(ctx context.Context) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, ts.URL, nil)
	if err != nil {
		return err
	}

	resp, err := ts.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("health check failed: status %d", resp.StatusCode)
	}

	return nil
}

// SendCommand sends a command to the test service.
func (ts *TestService) SendCommand(ctx context.Context, cmd protocol.Command) (protocol.Response, error) {
	data, err := json.Marshal(cmd)
	if err != nil {
		return protocol.Response{}, fmt.Errorf("marshal command: %w", err)
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, ts.URL, bytes.NewReader(data))
	if err != nil {
		return protocol.Response{}, err
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := ts.client.Do(req)
	if err != nil {
		return protocol.Response{}, err
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return protocol.Response{}, fmt.Errorf("read response: %w", err)
	}

	var response protocol.Response
	if err := json.Unmarshal(body, &response); err != nil {
		return protocol.Response{}, fmt.Errorf("unmarshal response: %w (body: %s)", err, string(body))
	}

	return response, nil
}

// Cleanup sends DELETE to clean up the service.
func (ts *TestService) Cleanup(ctx context.Context) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodDelete, ts.URL, nil)
	if err != nil {
		return err
	}

	resp, err := ts.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	return nil
}
