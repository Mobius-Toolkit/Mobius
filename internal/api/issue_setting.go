package api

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
