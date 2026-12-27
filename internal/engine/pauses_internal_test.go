package engine

import (
	"database/sql"
	"testing"
)

func TestTheSubjectOfASessionWithNoChatNamesTheRoleAndTheIssue(t *testing.T) {
	t.Parallel()
	issue := func(number int64) sql.NullInt64 { return sql.NullInt64{Int64: number, Valid: true} }
	tests := []struct {
		name string
		spec OpenRequest
		want string
	}{
		{"an issue of the Workstream repository", OpenRequest{Role: ResearcherRole, Repository: "owner/shop", WorkstreamRepository: "owner/shop", Issue: issue(41)}, "Researcher of #41"},
		{"an issue of another repository", OpenRequest{Role: ReviewerRole, Repository: "owner/api", WorkstreamRepository: "owner/shop", Issue: issue(7)}, "Reviewer of owner/api#7"},
		{"no issue", OpenRequest{Role: CuratorRole, Repository: "owner/shop", WorkstreamRepository: "owner/shop"}, "Curator"},
		{"a Role that is not in groups", OpenRequest{Role: "lead_event", Repository: "owner/shop", WorkstreamRepository: "owner/shop"}, "lead_event"},
	}
	for _, test := range tests {
		if got := pauseSubject(test.spec); got != test.want {
			t.Errorf("%s: %q, want %q", test.name, got, test.want)
		}
	}
}
