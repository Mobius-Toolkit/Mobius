package testkit

import (
	"archive/tar"
	"compress/gzip"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
)

type assetJSON struct {
	ID   int64  `json:"id"`
	Name string `json:"name"`
}

type releaseJSON struct {
	TagName string      `json:"tag_name"`
	Assets  []assetJSON `json:"assets"`
}

// SetLatestRelease makes tag with the files assets the latest release of Mobius-Toolkit/Mobius. Each file is a
// tar.gz archive with the programs mobius and mobius-bun. The program mobius is the text "<tag>/<file name>", and
// mobius-bun is the text "<tag>/<file name>/bun". Each file has its own ID.
// With no SetLatestRelease, Mobius-Toolkit/Mobius has no release.
func (g *FakeGitHub) SetLatestRelease(tag string, assets ...string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.latestRelease = &releaseJSON{TagName: tag, Assets: []assetJSON{}}
	for _, asset := range assets {
		g.lastAssetID++
		g.latestRelease.Assets = append(g.latestRelease.Assets, assetJSON{g.lastAssetID, asset})
	}
}

// getLatestRelease needs no token, as on GitHub for a public repository, unless SetAnonymousRateLimited is on.
func (g *FakeGitHub) getLatestRelease(w http.ResponseWriter, r *http.Request) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.refuseAnonymous(w, r) {
		return
	}
	if repository(r) != "Mobius-Toolkit/Mobius" || g.latestRelease == nil {
		notFound(w)
		return
	}
	writeJSON(w, http.StatusOK, g.latestRelease)
}

// FailReleaseAssets makes each request to the asset route of the latest release give the status. The status 0 makes the
// asset route work.
func (g *FakeGitHub) FailReleaseAssets(status int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.releaseAssetFailure = status
}

// SetReleaseHasNoProgram makes each archive of the storage route have no program mobius.
func (g *FakeGitHub) SetReleaseHasNoProgram(on bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.releaseHasNoProgram = on
}

// SetReleaseHasNoBun makes each archive of the storage route have no program mobius-bun.
func (g *FakeGitHub) SetReleaseHasNoBun(on bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.releaseHasNoBun = on
}

// releaseAsset needs no token, as on GitHub for a public repository. With the media type application/octet-stream it
// redirects to the storage route, as GitHub does.
func (g *FakeGitHub) releaseAsset(w http.ResponseWriter, r *http.Request) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.releaseAssetFailure != 0 {
		message(w, g.releaseAssetFailure, "Release asset failure")
		return
	}
	if _, ok := g.findAsset(r); !ok || repository(r) != "Mobius-Toolkit/Mobius" || r.Header.Get("Accept") != "application/octet-stream" {
		notFound(w)
		return
	}
	http.Redirect(w, r, g.URL+"/release-storage/"+r.PathValue("id"), http.StatusFound)
}

// releaseStorage gives the archive of the asset, as the storage host of GitHub does. It gets no token.
func (g *FakeGitHub) releaseStorage(w http.ResponseWriter, r *http.Request) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if r.Header.Get("Authorization") != "" {
		g.t.Errorf("the storage route got a token")
	}
	asset, ok := g.findAsset(r)
	if !ok {
		notFound(w)
		return
	}
	program := g.latestRelease.TagName + "/" + asset.Name
	name, bunName := "mobius", "mobius-bun"
	if g.releaseHasNoProgram {
		name = "README"
	}
	if g.releaseHasNoBun {
		bunName = "README-bun"
	}
	zipped := gzip.NewWriter(w)
	archive := tar.NewWriter(zipped)
	for file, content := range map[string]string{name: program, bunName: program + "/bun"} {
		_ = archive.WriteHeader(&tar.Header{Name: file, Mode: 0o755, Size: int64(len(content))})
		_, _ = archive.Write([]byte(content))
	}
	_ = archive.Close()
	_ = zipped.Close()
}

// findAsset gives the asset of the latest release that the ID in the path of r names. The caller must hold the lock.
func (g *FakeGitHub) findAsset(r *http.Request) (assetJSON, bool) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || g.latestRelease == nil {
		return assetJSON{}, false
	}
	index := slices.IndexFunc(g.latestRelease.Assets, func(asset assetJSON) bool { return asset.ID == id })
	if index < 0 {
		return assetJSON{}, false
	}
	return g.latestRelease.Assets[index], true
}

type commitJSON struct {
	Commit struct {
		Message string `json:"message"`
	} `json:"commit"`
}

// SetComparedCommits makes each comparison of two commits of Mobius-Toolkit/Mobius give the commits with messages,
// the oldest first.
func (g *FakeGitHub) SetComparedCommits(messages ...string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.comparedCommits = messages
}

// compare needs no token, as on GitHub for a public repository, unless SetAnonymousRateLimited is on. For a repository
// with a git repository it gives the status, behind_by, ahead_by, the commits and the files of the comparison in the
// path of r. For Mobius-Toolkit/Mobius it gives the commits of SetComparedCommits.
func (g *FakeGitHub) compare(w http.ResponseWriter, r *http.Request) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.refuseAnonymous(w, r) {
		return
	}
	if repository(r) != "Mobius-Toolkit/Mobius" {
		g.compareGit(w, r)
		return
	}
	commits := make([]commitJSON, len(g.comparedCommits))
	for i, message := range g.comparedCommits {
		commits[i].Commit.Message = message
	}
	writeJSON(w, http.StatusOK, map[string][]commitJSON{"commits": page(w, r, commits)})
}

// SetClosingIssues makes the pull request number of Mobius-Toolkit/Mobius close the issues with the numbers closed.
func (g *FakeGitHub) SetClosingIssues(number int, closed ...int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.closingIssues == nil {
		g.closingIssues = map[int][]int{}
	}
	g.closingIssues[number] = closed
}

// SetNotPullRequest makes the number in Mobius-Toolkit/Mobius an issue: the query of its closing issues gives no node
// and the error NOT_FOUND, as GitHub does.
func (g *FakeGitHub) SetNotPullRequest(number int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.notPullRequests == nil {
		g.notPullRequests = map[int]bool{}
	}
	g.notPullRequests[number] = true
}

// closingIssuesNodes answers the query of the closing issues of the pull requests of Mobius-Toolkit/Mobius. The caller
// must hold the lock.
func (g *FakeGitHub) closingIssuesNodes(w http.ResponseWriter, aliases [][]string) {
	pulls := map[string]any{}
	var failures []map[string]string
	for _, alias := range aliases {
		number, _ := strconv.Atoi(alias[2])
		if g.notPullRequests[number] {
			pulls["pr"+alias[1]] = nil
			failures = append(failures, map[string]string{"type": "NOT_FOUND", "message": fmt.Sprintf("Could not resolve to a PullRequest with the number of %d.", number)})
			continue
		}
		nodes := []map[string]int{}
		for _, closed := range g.closingIssues[number] {
			nodes = append(nodes, map[string]int{"number": closed})
		}
		pulls["pr"+alias[1]] = map[string]any{"closingIssuesReferences": map[string]any{"nodes": nodes}}
	}
	response := map[string]any{"data": map[string]any{"repository": pulls}}
	if failures != nil {
		response["errors"] = failures
	}
	writeJSON(w, http.StatusOK, response)
}

// compareGit gives the comparison in the path of r, read from the git repository of the repository. The caller must
// hold the lock.
func (g *FakeGitHub) compareGit(w http.ResponseWriter, r *http.Request) {
	if !slices.Contains(g.repositories, repository(r)) {
		notFound(w)
		return
	}
	remote := g.Remote(repository(r))
	base, head, _ := strings.Cut(r.PathValue("basehead"), "...")
	counts, err := gitCommand(remote, "rev-list", "--left-right", "--count", base+"..."+head).Output()
	if err != nil {
		notFound(w)
		return
	}
	behindText, aheadText, _ := strings.Cut(strings.TrimSpace(string(counts)), "\t")
	behind, behindErr := strconv.Atoi(behindText)
	ahead, aheadErr := strconv.Atoi(aheadText)
	if behindErr != nil || aheadErr != nil {
		g.t.Errorf("rev-list counts %q", counts)
	}
	status := "diverged"
	switch {
	case behind == 0 && ahead == 0:
		status = "identical"
	case behind == 0:
		status = "ahead"
	case ahead == 0:
		status = "behind"
	}
	log, err := gitCommand(remote, "log", "--reverse", "--topo-order", "--format=%H%x00%P%x00%B%x1e", base+".."+head).Output()
	if err != nil {
		notFound(w)
		return
	}
	commits := []map[string]any{}
	for record := range strings.SplitSeq(string(log), "\x1e") {
		sha, rest, _ := strings.Cut(strings.TrimSpace(record), "\x00")
		parentText, message, _ := strings.Cut(rest, "\x00")
		if sha == "" {
			continue
		}
		parents := []map[string]string{}
		for parent := range strings.FieldsSeq(parentText) {
			parents = append(parents, map[string]string{"sha": parent})
		}
		commits = append(commits, map[string]any{"sha": sha, "parents": parents, "commit": map[string]any{"message": strings.TrimSpace(message)}})
	}
	names, err := gitCommand(remote, "diff", "--name-only", base+"..."+head).Output()
	if err != nil {
		notFound(w)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"status": status, "behind_by": behind, "ahead_by": ahead, "commits": commits, "files": fileList(string(names))})
}
