package engine

import (
	"context"
	"net/http"
)

// TrustedAuthor tells if login is the bot of the Mobius App appSlug, a trusted user or a trusted bot.
func (e *Engine) TrustedAuthor(ctx context.Context, appSlug, login string) (bool, error) {
	trusted, err := e.trustedAuthors(ctx, appSlug, []string{login})
	if err != nil {
		return false, err
	}
	return trusted(login), nil
}

// trustedAuthors checks logins against the Bun trust service and returns a predicate for them.
func (e *Engine) trustedAuthors(ctx context.Context, appSlug string, logins []string) (func(string) bool, error) {
	seen := make(map[string]bool, len(logins))
	unique := make([]string, 0, len(logins))
	for _, login := range logins {
		if !seen[login] {
			seen[login] = true
			unique = append(unique, login)
		}
	}
	if len(unique) == 0 {
		return func(string) bool { return false }, nil
	}
	var answer struct {
		Trusted []string `json:"trusted"`
	}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/trust/authors", map[string]any{"appSlug": appSlug, "logins": unique}, &answer); err != nil {
		return nil, err
	}
	allowed := make(map[string]bool, len(answer.Trusted))
	for _, login := range answer.Trusted {
		allowed[login] = true
	}
	return func(login string) bool { return allowed[login] }, nil
}
