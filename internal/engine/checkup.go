package engine

import (
	"cmp"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
)

// Checkup is the status of the App permissions and of the Mobius labels in an organization.
type Checkup struct {
	Repositories []RepositoryCheckup
	Permissions  []PermissionCheck
	// PermissionsError is the error of the permission check. The label status does not depend on it.
	PermissionsError string
	// IssueRepository is the repository of the Workstream issues, or "" when IssueRepositoryError is set.
	IssueRepository      string
	IssueRepositoryError string
	// IssueRepositorySource is config, choice or default, or none when IssueRepositoryError is set.
	IssueRepositorySource string
	// MaintenanceWorkstream is the number of the maintenance Workstream of IssueRepository, or 0 when it has none.
	MaintenanceWorkstream int64
	// SkillRepository is the skill repository of the organization, or "" when it has none.
	SkillRepository string
	// SkillsWorkstreamRepository and SkillsWorkstream are the repository and the number of the Skills Workstream, or ""
	// and 0 when the organization has none.
	SkillsWorkstreamRepository string
	SkillsWorkstream           int64
}

// RepositoryCheckup is the status of each Mobius label in a repository.
type RepositoryCheckup struct {
	Repository string
	Labels     []LabelCheck
}

// PermissionCheck is the status of a permission that the Mobius App needs.
type PermissionCheck struct {
	Name string
	// Level is the required level.
	Level string
	// Status is Present, NotAccepted or Missing.
	Status string
	// URL is the page of GitHub where the Owner accepts a NotAccepted permission or adds a Missing permission.
	URL string
}

// managed gives the repositories of the organization, in name order.
func (e *Engine) managed(organization string) []github.Repository {
	repositories := slices.DeleteFunc(e.github.Repositories(), func(r github.Repository) bool {
		owner, _, _ := strings.Cut(r.FullName, "/")
		return owner != organization
	})
	slices.SortFunc(repositories, func(a, b github.Repository) int { return cmp.Compare(a.FullName, b.FullName) })
	return repositories
}

// Checkup gives the status of the App permissions, of each Mobius label in each repository of the organization, of the
// maintenance Workstream and of the Skills Workstream.
func (e *Engine) Checkup(ctx context.Context, organization string) (Checkup, error) {
	repositories := e.managed(organization)
	var checkup Checkup
	if len(repositories) > 0 {
		permissions, err := e.permissions(ctx, repositories[0].AppID, organization)
		if err != nil {
			checkup.PermissionsError = err.Error()
		}
		checkup.Permissions = permissions
	}
	for _, repository := range repositories {
		labels, err := e.CheckLabels(ctx, repository.FullName)
		if err != nil {
			return Checkup{}, err
		}
		checkup.Repositories = append(checkup.Repositories, RepositoryCheckup{Repository: repository.FullName, Labels: labels})
	}
	issueRepository, source, err := e.findIssueRepository(ctx, organization)
	switch {
	case Refused(err):
		checkup.IssueRepositoryError = err.Error()
		checkup.IssueRepositorySource = issueRepositoryNone
	case err != nil:
		return Checkup{}, err
	default:
		checkup.IssueRepository, checkup.IssueRepositorySource = issueRepository.FullName, source
		maintenance, err := e.organizationMaintenance(ctx, organization)
		if err != nil {
			return Checkup{}, err
		}
		checkup.MaintenanceWorkstream = maintenance.number
	}
	if skills, ok := e.github.SkillRepository(organization); ok {
		checkup.SkillRepository = skills.FullName
	}
	skills, err := e.queries.GetSkillsWorkstream(ctx, organization)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return Checkup{}, err
	}
	checkup.SkillsWorkstreamRepository, checkup.SkillsWorkstream = skills.Repository, skills.Number
	return checkup, nil
}

func (e *Engine) permissions(ctx context.Context, appID int64, organization string) ([]PermissionCheck, error) {
	access, err := e.github.AppAccess(ctx, appID, organization)
	if err != nil {
		return nil, err
	}
	checks := make([]PermissionCheck, 0, len(github.RequiredPermissions))
	for _, permission := range github.RequiredPermissions {
		check := PermissionCheck{Name: permission.Name, Level: permission.Level, Status: Present}
		switch {
		case github.Grants(access.InstallationPermissions, permission.Name, permission.Level):
		case github.Grants(access.AppPermissions, permission.Name, permission.Level):
			check.Status, check.URL = NotAccepted, access.InstallationURL
		default:
			check.Status, check.URL = Missing, access.AppPermissionsURL
		}
		checks = append(checks, check)
	}
	return checks, nil
}

// FixOrganizationLabels runs FixLabels on each repository of the organization. An organization with no repository gives
// a Record with no chat.
func (e *Engine) FixOrganizationLabels(ctx context.Context, organization string) (Record, error) {
	repositories := e.managed(organization)
	for _, repository := range repositories {
		if err := e.FixLabels(ctx, repository.FullName); err != nil {
			return Record{}, err
		}
	}
	if len(repositories) == 0 {
		return Record{}, nil
	}
	return recordIn(fmt.Sprintf("You fixed the Mobius labels of %s.", organization), ChatKey{Organization: organization}), nil
}
