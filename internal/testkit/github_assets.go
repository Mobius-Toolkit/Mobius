package testkit

import (
	"crypto/rand"
	"encoding/hex"
	"html"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// signedURLLife is the time that a signed URL of an attachment works, as on GitHub.
const signedURLLife = 5 * time.Minute

// attachmentLink finds the link of an attachment in text that html.EscapeString escaped.
var attachmentLink = regexp.MustCompile(`/user-attachments/(?:assets/([0-9a-fA-F-]+)|files/([0-9]+)/([^/\s)<>"'\]]+))`)

type asset struct {
	data []byte
}

// signedURL is a URL that GitHub gives for an attachment in body_html.
type signedURL struct {
	id      string
	expires time.Time
}

// AddAsset stores the file data of the attachment id, a UUID or a number. The link of an image is AssetURL(id), and
// the link of another file is FileURL(id, name).
func (g *FakeGitHub) AddAsset(id string, data []byte) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.assets[id] = asset{data: data}
}

// AssetURL gives the link of the image attachment id, as a user pastes it into a text.
func (g *FakeGitHub) AssetURL(id string) string {
	return g.URL + "/user-attachments/assets/" + id
}

// FileURL gives the link of the file attachment id with name.
func (g *FakeGitHub) FileURL(id, name string) string {
	return g.URL + "/user-attachments/files/" + id + "/" + name
}

// SetSignedURLLife sets the time that the signed URLs that the next reads of body_html give work.
func (g *FakeGitHub) SetSignedURLLife(life time.Duration) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.signedLife = life
}

// ExpiredAssetReads gives the number of the requests that used a signed URL after its time.
func (g *FakeGitHub) ExpiredAssetReads() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.expiredAssetReads
}

// AssetReads gives the number of the requests that got the file of an attachment through a signed URL.
func (g *FakeGitHub) AssetReads() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.assetReads
}

// BodyHTMLReads gives the number of the items that the fake GitHub rendered with body_html.
func (g *FakeGitHub) BodyHTMLReads() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.htmlReads
}

// FailBodyHTML makes each read with body_html answer status. The status 0 stops the failure.
func (g *FakeGitHub) FailBodyHTML(status int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.htmlFailure = status
}

// FailAssetReads makes each request of a signed URL answer status. The status 0 stops the failure.
func (g *FakeGitHub) FailAssetReads(status int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.assetFailure = status
}

// refusedHTML answers a read with body_html with the status of FailBodyHTML, and tells if it did. The caller must hold
// the lock.
func (g *FakeGitHub) refusedHTML(w http.ResponseWriter, r *http.Request) bool {
	if g.htmlFailure == 0 || !wantsHTML(r) {
		return false
	}
	message(w, g.htmlFailure, "Failed")
	return true
}

// wantsHTML tells if the media type of r asks for the field body_html.
func wantsHTML(r *http.Request) bool {
	accept := r.Header.Get("Accept")
	return strings.Contains(accept, "html+json") || strings.Contains(accept, "full+json")
}

// bodyHTML gives the HTML of text. Each link of a stored attachment becomes an element with a signed URL. The caller
// must hold the lock.
func (g *FakeGitHub) bodyHTML(text string) string {
	g.htmlReads++
	rendered := attachmentLink.ReplaceAllStringFunc(html.EscapeString(text), func(link string) string {
		match := attachmentLink.FindStringSubmatch(link)
		id, name := match[1], match[3]
		if id == "" {
			id = match[2]
		}
		if _, ok := g.assets[id]; !ok {
			return link
		}
		url := g.signedURL(id, name)
		if match[1] != "" {
			return `<a target="_blank" href="` + url + `"><img src="` + url + `" alt="image"></a>`
		}
		return `<a href="` + url + `">` + name + `</a>`
	})
	return "<p>" + rendered + "</p>"
}

// signedURL gives a new URL that works for the life of the signed URLs. The caller must hold the lock.
func (g *FakeGitHub) signedURL(id, name string) string {
	secret := make([]byte, 8)
	_, _ = rand.Read(secret)
	jwt := hex.EncodeToString(secret)
	g.signedURLs[jwt] = signedURL{id: id, expires: time.Now().Add(g.signedLife)}
	return html.EscapeString(g.URL + "/signed/" + id + "/" + name + "?jwt=" + jwt)
}

// signedAsset gives the file of the attachment that the signed URL names. It needs no token, as the storage host of
// GitHub.
func (g *FakeGitHub) signedAsset(w http.ResponseWriter, r *http.Request) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if r.Header.Get("Authorization") != "" {
		g.t.Errorf("the route of a signed URL got a token")
	}
	if g.assetFailure != 0 {
		message(w, g.assetFailure, "Failed")
		return
	}
	url, ok := g.signedURLs[r.URL.Query().Get("jwt")]
	if !ok || url.id != r.PathValue("id") {
		notFound(w)
		return
	}
	if time.Now().After(url.expires) {
		g.expiredAssetReads++
		message(w, http.StatusForbidden, "The signed URL expired")
		return
	}
	g.assetReads++
	w.Header().Set("Content-Length", strconv.Itoa(len(g.assets[url.id].data)))
	_, _ = w.Write(g.assets[url.id].data)
}

var singleItem = regexp.MustCompile(`^/repos/([^/]+)/([^/]+)/(?:issues/comments/(\d+)|pulls/comments/(\d+)|pulls/(\d+)/reviews/(\d+))$`)

// singleItems serves the routes of one comment, one review comment and one review. A ServeMux cannot hold them, because
// each overlaps a route of an issue or a pull request with a number that is a word, for example
// /issues/comments/{id} and /issues/{number}/comments.
func (g *FakeGitHub) singleItems(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		match := singleItem.FindStringSubmatch(r.URL.Path)
		if r.Method != http.MethodGet || match == nil {
			next.ServeHTTP(w, r)
			return
		}
		r.SetPathValue("owner", match[1])
		r.SetPathValue("repo", match[2])
		handler := g.getIssueComment
		switch {
		case match[4] != "":
			handler = g.getReviewComment
		case match[5] != "":
			handler = g.getReview
		}
		r.SetPathValue("number", match[5])
		r.SetPathValue("id", match[3]+match[4]+match[6])
		g.withToken(handler)(w, r)
	})
}

// getIssueComment gives the comment of any issue or pull request of the repository, with body_html when the media type
// asks for it.
func (g *FakeGitHub) getIssueComment(w http.ResponseWriter, r *http.Request) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.refusedHTML(w, r) {
		return
	}
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	for key, found := range g.issues {
		for _, comment := range found.comments {
			if key.repository == repository(r) && comment.ID == id {
				result := struct {
					commentJSON
					BodyHTML string `json:"body_html,omitempty"`
				}{commentJSON: comment}
				if wantsHTML(r) {
					result.BodyHTML = g.bodyHTML(comment.Body)
				}
				writeJSON(w, http.StatusOK, result)
				return
			}
		}
	}
	notFound(w)
}

// getReviewComment gives the review comment of any pull request of the repository, with body_html when the media type
// asks for it.
func (g *FakeGitHub) getReviewComment(w http.ResponseWriter, r *http.Request) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.refusedHTML(w, r) {
		return
	}
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	for key, found := range g.issues {
		for _, comment := range found.reviewComments {
			if key.repository == repository(r) && comment.ID == id {
				result := struct {
					reviewCommentJSON
					BodyHTML string `json:"body_html,omitempty"`
				}{reviewCommentJSON: comment}
				if wantsHTML(r) {
					result.BodyHTML = g.bodyHTML(comment.Body)
				}
				writeJSON(w, http.StatusOK, result)
				return
			}
		}
	}
	notFound(w)
}

// getReview gives the review of the pull request with body_html when the media type asks for it.
func (g *FakeGitHub) getReview(w http.ResponseWriter, r *http.Request) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.refusedHTML(w, r) {
		return
	}
	key, ok := g.issue(w, r)
	if !ok {
		return
	}
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	for _, found := range g.issues[key].reviews {
		if found.ID == id {
			result := struct {
				reviewJSON
				BodyHTML string `json:"body_html,omitempty"`
			}{reviewJSON: found}
			if wantsHTML(r) {
				result.BodyHTML = g.bodyHTML(found.Body)
			}
			writeJSON(w, http.StatusOK, result)
			return
		}
	}
	notFound(w)
}
