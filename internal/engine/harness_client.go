package engine

import (
	"context"
	"fmt"
	"log"
	"net/http"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
)

// ReadHarnessChoices asks the Bun server program to start a read of the models of each Harness. The reads run there at
// the same time, and the method returns before they end.
func (e *Engine) ReadHarnessChoices(ctx context.Context) {
	if err := e.bunCall(ctx, http.MethodPost, "/internal/harnesses/read", map[string]any{}, nil); err != nil {
		log.Printf("start the read of the Harness models: %v", err)
	}
}

// checkEffort refuses the effort of binding for the Role role when the read of the Harness of binding ended with
// success, has the model of binding, and does not give the effort for it. It starts no read and waits for none.
func (e *Engine) checkEffort(ctx context.Context, role string, binding config.RoleBinding) error {
	if binding.Effort == "" {
		return nil
	}
	var answer struct {
		Refused bool `json:"refused"`
	}
	request := map[string]string{"harness": string(binding.Harness), "model": binding.Model, "effort": binding.Effort}
	if err := e.bunCall(ctx, http.MethodPost, "/internal/harnesses/check-effort", request, &answer); err != nil {
		log.Printf("check the effort of %s: %v", role, err)
		return nil
	}
	if answer.Refused {
		return fmt.Errorf("roles.%s.effort: %s gives no effort %s for the model %s", role, binding.Harness, binding.Effort, binding.Model)
	}
	return nil
}
