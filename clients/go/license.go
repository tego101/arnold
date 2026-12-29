// Package license talks to the license server and checks its tokens offline.
package license

import (
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"
	"time"
)

type Claims struct {
	LicenseID     string   `json:"sub"`
	Product       string   `json:"product"`
	Machine       string   `json:"machine"`
	Mode          string   `json:"mode,omitempty"`
	Plan          string   `json:"plan,omitempty"`
	Features      []string `json:"features,omitempty"`
	FallbackUntil int64    `json:"fallback_until,omitempty"`
	FallbackOnly  bool     `json:"fallback_only,omitempty"`
	Offline       bool     `json:"offline,omitempty"`
	IssuedAt      int64    `json:"iat"`
	ExpiresAt     int64    `json:"exp"`
}

// HasFeature reports whether the token grants the given feature flag.
func (c *Claims) HasFeature(name string) bool {
	return c != nil && slices.Contains(c.Features, name)
}

type PublicKey struct {
	X   string `json:"x"`
	Kid string `json:"kid,omitempty"`
}

type VerifyOptions struct {
	PublicKey   string
	PublicKeys  []PublicKey
	Product     string
	MachineID   string
	ReleaseDate int64  // Optional unix seconds of this app version's release date (for perpetual fallback)
	Feature     string // Optional required feature flag
	LastSeen    int64  // Optional highest previously observed unix timestamp (detects clock rollback)
}

var ErrInvalid = errors.New("license token is not valid on this machine")

// Verify checks a token offline. publicKey is the "x" value from /v1/public-key;
// embed it in your binary rather than fetching it.
func Verify(token, publicKey, product, machineID string) (*Claims, error) {
	return VerifyWithOptions(token, VerifyOptions{
		PublicKey: publicKey,
		Product:   product,
		MachineID: machineID,
	})
}

// VerifyWithOptions supports Ed25519 key rotation (PublicKeys), wildcard offline .lic files,
// perpetual fallback (ReleaseDate), and feature flag checks.
func VerifyWithOptions(token string, opts VerifyOptions) (*Claims, error) {
	keys := make([]PublicKey, 0, 1+len(opts.PublicKeys))
	if opts.PublicKey != "" {
		keys = append(keys, PublicKey{X: opts.PublicKey})
	}
	keys = append(keys, opts.PublicKeys...)
	if len(keys) == 0 {
		return nil, errors.New("bad public key")
	}

	i := strings.LastIndexByte(token, '.')
	if i < 0 {
		return nil, ErrInvalid
	}
	head, payload, ok := strings.Cut(token[:i], ".")
	if !ok {
		return nil, ErrInvalid
	}
	sig, err := base64.RawURLEncoding.DecodeString(token[i+1:])
	if err != nil {
		return nil, ErrInvalid
	}

	var hdr struct {
		Alg string `json:"alg"`
		Kid string `json:"kid"`
	}
	rawHead, err := base64.RawURLEncoding.DecodeString(head)
	if err != nil || json.Unmarshal(rawHead, &hdr) != nil || hdr.Alg != "EdDSA" {
		return nil, ErrInvalid
	}

	// Try matching kid first, then remaining keys.
	ordered := make([]PublicKey, 0, len(keys))
	for _, k := range keys {
		if hdr.Kid != "" && k.Kid == hdr.Kid {
			ordered = append(ordered, k)
		}
	}
	for _, k := range keys {
		if hdr.Kid == "" || k.Kid != hdr.Kid {
			ordered = append(ordered, k)
		}
	}

	verified := false
	signed := []byte(token[:i])
	for _, k := range ordered {
		pub, err := base64.RawURLEncoding.DecodeString(k.X)
		if err != nil || len(pub) != ed25519.PublicKeySize {
			return nil, errors.New("bad public key")
		}
		if ed25519.Verify(pub, signed, sig) {
			verified = true
			break
		}
	}
	if !verified {
		return nil, ErrInvalid
	}

	raw, err := base64.RawURLEncoding.DecodeString(payload)
	if err != nil {
		return nil, ErrInvalid
	}
	var c Claims
	if json.Unmarshal(raw, &c) != nil {
		return nil, ErrInvalid
	}
	if c.Product != opts.Product {
		return nil, ErrInvalid
	}
	if c.Machine != "*" && c.Machine != opts.MachineID {
		return nil, ErrInvalid
	}

	now := time.Now().Unix()
	if c.IssuedAt > now+300 || (opts.LastSeen > 0 && now+300 < opts.LastSeen) {
		return nil, ErrInvalid
	}
	inFallback := c.FallbackUntil > 0 && opts.ReleaseDate > 0 && opts.ReleaseDate <= c.FallbackUntil
	if c.FallbackOnly {
		if c.ExpiresAt <= now || !inFallback {
			return nil, ErrInvalid
		}
	} else if c.ExpiresAt <= now {
		if !(c.Offline && inFallback) {
			return nil, ErrInvalid
		}
	}
	if opts.Feature != "" && !c.HasFeature(opts.Feature) {
		return nil, ErrInvalid
	}
	return &c, nil
}

// APIError is a refusal from the server, such as Code "limit_reached".
type APIError struct {
	Code    string `json:"error"`
	Message string `json:"message"`
}

func (e *APIError) Error() string { return e.Message }

type Request struct {
	Key       string `json:"key,omitempty"`
	Product   string `json:"product"`
	MachineID string `json:"machine_id"`
	Name      string `json:"name,omitempty"`
	Email     string `json:"email,omitempty"`
}

// Call runs "activate", "refresh", "heartbeat", "deactivate", "release", or "trial"
// and returns the new token, if any.
func Call(server, action string, r Request) (string, error) {
	body, err := json.Marshal(r)
	if err != nil {
		return "", err
	}
	client := http.Client{Timeout: 10 * time.Second}
	res, err := client.Post(server+"/v1/"+action, "application/json", bytes.NewReader(body))
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	var out struct {
		APIError
		Token string `json:"token"`
	}
	if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
		return "", err
	}
	if res.StatusCode != http.StatusOK && res.StatusCode != http.StatusCreated {
		return "", &out.APIError
	}
	return out.Token, nil
}
