package github

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"time"
)

// ErrAssetGone tells that the file of an attachment is not available: the signed URL gave a 4xx answer, or the file
// is too large.
var ErrAssetGone = errors.New("the attachment is not available")

// WebURL gives the URL of the website of GitHub, for example https://github.com. The links of the attachments start
// with it.
func (g *GitHub) WebURL() string {
	return g.webURL
}

// SignedImageHost is the host of the signed URLs that GitHub gives for the attachments of a private repository.
const SignedImageHost = "private-user-images.githubusercontent.com"

// SignedHosts gives the hosts that give the file of an attachment through a signed URL.
func (g *GitHub) SignedHosts() []string {
	hosts := []string{SignedImageHost}
	if parsed, err := url.Parse(g.webURL); err == nil {
		hosts = append(hosts, parsed.Host)
	}
	return hosts
}

// BodyHTML gives the rendered HTML of the body of the item at path, for example "issues/12" or "issues/comments/5".
// The path is relative to the repository. A signed URL in the HTML works for a short time, so the request skips the
// ETag cache.
func (r Repository) BodyHTML(ctx context.Context, path string) (string, error) {
	request, err := r.Client.NewRequest(ctx, http.MethodGet, "repos/"+r.FullName+"/"+path, nil)
	if err != nil {
		return "", err
	}
	request.Header.Set("Accept", "application/vnd.github.full+json")
	request.Header.Set("Cache-Control", "no-cache")
	var item struct {
		BodyHTML string `json:"body_html"`
	}
	if _, err := r.Client.Do(request, &item); err != nil {
		return "", err
	}
	return item.BodyHTML, nil
}

// DownloadSigned writes the body of the signed URL to w, with no token. A 4xx answer, and a body with more than limit
// bytes, give ErrAssetGone. A server that gives no byte within DownloadStallLimit ends the download with an error. An
// error never has the URL, because a signed URL is a secret for its life.
func DownloadSigned(ctx context.Context, signedURL string, w io.Writer, limit int64) error {
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	stall := time.AfterFunc(DownloadStallLimit, func() { cancel(errDownloadStalled) })
	defer stall.Stop()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, signedURL, nil)
	if err != nil {
		return err
	}
	response, err := http.DefaultClient.Do(request)
	if err == nil {
		err = copyBody(response, w, limit, stall)
		_ = response.Body.Close()
	}
	if cause := context.Cause(ctx); errors.Is(cause, errDownloadStalled) {
		return cause
	}
	var failed *url.Error
	if errors.As(err, &failed) {
		return failed.Err
	}
	return err
}

func copyBody(response *http.Response, w io.Writer, limit int64, stall *time.Timer) error {
	switch {
	case response.StatusCode >= 400 && response.StatusCode < 500:
		return ErrAssetGone
	case response.StatusCode != http.StatusOK:
		return fmt.Errorf("the download gave the status %d", response.StatusCode)
	}
	written, err := io.Copy(w, io.LimitReader(&stallReader{response.Body, stall}, limit+1))
	if err == nil && written > limit {
		return ErrAssetGone
	}
	return err
}
