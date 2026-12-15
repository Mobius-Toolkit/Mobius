package engine_test

import (
	"strings"
	"testing"

	"github.com/Mobius-Toolkit/Mobius/internal/engine"
	"github.com/Mobius-Toolkit/Mobius/internal/testkit"
)

const todosHeading = "# Deployment todos of the task"

func TestTheSecondReviewGetsTheSectionWithTheTodoThatTheFirstReviewAdded(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := optionalTodoOfAMandatoryNeed(t, fake, false)

	testkit.WaitFor(t, func() bool { return len(roleSessions(t, server, engine.ReviewerRole)) == 2 })
	reviewers := roleSessions(t, server, engine.ReviewerRole)
	first := strings.Join(promptTexts(t, server, reviewers[0].ID), "\n")
	second := strings.Join(promptTexts(t, server, reviewers[1].ID), "\n")
	if strings.Contains(first, todosHeading) {
		t.Errorf("first prompt has the section: %q", first)
	}
	want := todosHeading + "\n\n- config: plan.currency (optional, open)\n\n# Commits"
	if !strings.Contains(second, want) {
		t.Errorf("second prompt has no %q: %q", want, second)
	}
}

func TestTheSectionOfTheReviewerShowsTheStateOfADismissedTodo(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server, _ := optionalTodoOfAMandatoryNeed(t, fake, true)

	testkit.WaitFor(t, func() bool { return len(roleSessions(t, server, engine.ReviewerRole)) == 2 })
	reviewers := roleSessions(t, server, engine.ReviewerRole)
	second := strings.Join(promptTexts(t, server, reviewers[1].ID), "\n")
	want := todosHeading + "\n\n- config: plan.currency (optional, dismissed)\n\n# Commits"
	if !strings.Contains(second, want) {
		t.Errorf("second prompt has no %q: %q", want, second)
	}
}

func TestTheReviewOfATaskWithNoTodoHasNoSectionOfTodos(t *testing.T) {
	t.Parallel()
	fake := testkit.NewFakeGitHub(t)
	server := approvableWith(t, fake, "off", true, noNeedInRoundTwo+optionalNeed)

	testkit.WaitFor(t, func() bool { return len(roleSessions(t, server, engine.ReviewerRole)) == 1 })
	reviewers := roleSessions(t, server, engine.ReviewerRole)
	prompt := strings.Join(promptTexts(t, server, reviewers[0].ID), "\n")
	if !strings.Contains(prompt, "# Commits") || strings.Contains(prompt, todosHeading) {
		t.Errorf("prompt = %q", prompt)
	}
}
