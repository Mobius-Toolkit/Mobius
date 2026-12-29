package api

import "github.com/Mobius-Toolkit/Mobius/internal/engine"

// IssueSetting is the Harness, the model and the effort that the Owner sets for the sessions of a Role in a task or a
// Workstream.
type IssueSetting struct {
	// Harness is the agent program
	Harness string `gork:"harness"`
	// Model is the model
	Model string `gork:"model"`
	// Effort is the effort level. It is empty when the Harness uses its own default or the model has no effort levels.
	Effort string `gork:"effort"`
}

// NextSetting is the binding of the next session of a Role in a Workstream.
type NextSetting struct {
	// Harness is the agent program
	Harness string `gork:"harness"`
	// Model is the model
	Model string `gork:"model"`
	// Effort is the effort level, or empty when the Harness uses its own default or the model has no effort levels
	Effort string `gork:"effort"`
	// Own is true when the Workstream has its own setting, and false when the binding comes from the Role
	Own bool `gork:"own"`
}

func nextSetting(setting engine.NextSetting) NextSetting {
	return NextSetting(setting)
}
