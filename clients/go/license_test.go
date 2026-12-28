package license

import (
	"encoding/json"
	"os"
	"strconv"
	"testing"
)

// Run by `npm test`, which supplies tokens signed by the real server.
func TestVerify(t *testing.T) {
	token, pub := os.Getenv("TEST_TOKEN"), os.Getenv("TEST_PUB")
	if token == "" {
		t.Skip("run through npm test")
	}
	claims, err := Verify(token, pub, "my-app", "pc")
	if err != nil {
		t.Fatal(err)
	}
	if claims.Mode == "" {
		t.Fatal("expected mode claim")
	}
	if _, err := Verify(token, pub, "my-app", "other"); err == nil {
		t.Fatal("accepted another machine")
	}
	if _, err := Verify(os.Getenv("TEST_FORGED"), pub, "my-app", "pc"); err == nil {
		t.Fatal("accepted a forged token")
	}

	if offline := os.Getenv("TEST_OFFLINE"); offline != "" {
		c, err := VerifyWithOptions(offline, VerifyOptions{
			PublicKeys: []PublicKey{{X: pub}},
			Product:    "my-app",
			MachineID:  "any-airgapped-box",
			Feature:    "ai",
		})
		if err != nil || !c.Offline || !c.HasFeature("ai") {
			t.Fatalf("offline verification failed: %v %+v", err, c)
		}
	}

	if fb := os.Getenv("TEST_FALLBACK"); fb != "" {
		cutoff, _ := strconv.ParseInt(os.Getenv("TEST_FALLBACK_CUTOFF"), 10, 64)
		if _, err := VerifyWithOptions(fb, VerifyOptions{PublicKey: pub, Product: "my-app", MachineID: "pc", ReleaseDate: cutoff - 10}); err != nil {
			t.Fatalf("expected fallback token to verify for older release: %v", err)
		}
		if _, err := VerifyWithOptions(fb, VerifyOptions{PublicKey: pub, Product: "my-app", MachineID: "pc", ReleaseDate: cutoff + 10}); err == nil {
			t.Fatal("accepted fallback token for newer release")
		}
	}
}

// Every client must agree on these tokens.
func TestSharedTokens(t *testing.T) {
	raw, err := os.ReadFile("../test-tokens.json")
	if err != nil {
		t.Fatal(err)
	}
	var data struct {
		PublicKey string `json:"public_key"`
		Product   string `json:"product"`
		MachineID string `json:"machine_id"`
		Cases     []struct {
			Name        string `json:"name"`
			Token       string `json:"token"`
			Feature     string `json:"feature"`
			ReleaseDate int64  `json:"release_date"`
			Valid       bool   `json:"valid"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(raw, &data); err != nil {
		t.Fatal(err)
	}
	for _, c := range data.Cases {
		_, err := VerifyWithOptions(c.Token, VerifyOptions{PublicKey: data.PublicKey, Product: data.Product,
			MachineID: data.MachineID, ReleaseDate: c.ReleaseDate, Feature: c.Feature})
		if (err == nil) != c.Valid {
			t.Errorf("%s: valid = %v, want %v", c.Name, err == nil, c.Valid)
		}
	}
}
