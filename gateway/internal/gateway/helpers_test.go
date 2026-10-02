package gateway

import "github.com/mumble-neo/gateway/internal/auth"

func authConfigForTest() auth.Config {
	return auth.Config{
		Mode:        auth.ModeOptional,
		Issuer:      "https://id.invalid",
		ClientID:    "c",
		RedirectURL: "http://127.0.0.1/auth/callback",
	}
}
