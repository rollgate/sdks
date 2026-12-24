package rollgate

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
)

const (
	userContextHeader = "X-User-Context"
	// Proxies in front of the API refuse header lines over 8 KiB with a 400,
	// which would fail the whole request.
	maxUserContextHeader = 7000
)

// encodeUserContext returns the value of userContextHeader, or "" when the
// user_id parameter is enough. On error the user can still be sent by ID.
func encodeUserContext(user *UserContext) (string, error) {
	if user == nil || user.ID == "" || (user.Email == "" && len(user.Attributes) == 0) {
		return "", nil
	}
	raw, err := json.Marshal(struct {
		ID         string         `json:"id"`
		Email      string         `json:"email,omitempty"`
		Attributes map[string]any `json:"attributes,omitempty"`
	}{user.ID, user.Email, user.Attributes})
	if err != nil {
		return "", err
	}
	header := base64.StdEncoding.EncodeToString(raw)
	if len(header) > maxUserContextHeader {
		return "", fmt.Errorf("user context is %d characters once encoded, the limit is %d", len(header), maxUserContextHeader)
	}
	return header, nil
}
