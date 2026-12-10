package engine

import (
	"strings"
	"testing"
)

func TestTheNameOfARecurringTaskIsTheFirstLineOfItsTextCutAtSixtyCharacters(t *testing.T) {
	t.Parallel()
	long := strings.Repeat("é", 61)
	tests := []struct {
		name, text, want string
	}{
		{"a short first line", "Weekly dependency check", "Weekly dependency check"},
		{"a first line of exactly 60 characters", strings.Repeat("a", 60), strings.Repeat("a", 60)},
		{"a first line longer than 60 characters", long, strings.Repeat("é", 60) + "…"},
		{"a text with more lines", "Check the plans.\nTell me what changed.", "Check the plans."},
		{"a text with a blank line at the start", "\n  Check the plans.  \nTell me what changed.", "Check the plans."},
		{"a long first line and more lines", long + "\nMore.", strings.Repeat("é", 60) + "…"},
	}
	for _, test := range tests {
		if got := recurringName(test.text); got != test.want {
			t.Errorf("%s: recurringName = %q, want %q", test.name, got, test.want)
		}
	}
}
