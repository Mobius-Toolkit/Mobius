package bun

import (
	"encoding/json"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
)

type role struct {
	Role    string `json:"role"`
	Harness string `json:"harness"`
	Model   string `json:"model"`
	Effort  string `json:"effort"`
	Context int    `json:"context"`
	Max     int    `json:"max"`
}

// RolesEnv gives the environment entry MOBIUS_ROLES with the Roles of config.toml, as the program reads them.
func RolesEnv(roles config.Roles) (string, error) {
	var list []role
	for _, b := range roles.Bindings() {
		list = append(list, role{b.Role, string(b.Binding.Harness), b.Binding.Model, b.Binding.Effort, b.Binding.Context, b.Binding.Max})
	}
	text, err := json.Marshal(list)
	if err != nil {
		return "", err
	}
	return "MOBIUS_ROLES=" + string(text), nil
}
