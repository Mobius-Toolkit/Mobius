package engine

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"html"
	"log"
	"maps"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

const (
	// assetsDir is the directory of the files of the attachments in the data directory.
	assetsDir = "issue-assets"
	// maxImageBlockSize is the largest image that a prompt sends as an image block.
	maxImageBlockSize = 5 << 20
	// maxImageBlocks is the largest number of image blocks in one prompt.
	maxImageBlocks = 10
	// maxAssetSize is the largest file that Mobius downloads.
	maxAssetSize = 100 << 20
	// maxAssetName is the longest file name of an attachment link that Mobius accepts.
	maxAssetName = 100
)

// assetFiles maps the link of each attachment that Mobius downloaded to the path of its file.
type assetFiles map[string]string

// assetError is a failed download of the attachments of a text. The text itself was read.
type assetError struct{ err error }

func (a *assetError) Error() string { return "download the attachments: " + a.err.Error() }

func (a *assetError) Unwrap() error { return a.err }

// attachment is a link to an attachment of GitHub in a text, or the name of a chat image (see chatImageName). name is ""
// for a link of the form assets/<id>. The id of a chat image is its file name without the extension.
type attachment struct {
	link, id, name string
	chat           bool
}

// issueItem, commentItem, reviewItem and reviewCommentItem give the API path of an item that has a text, relative to
// its repository.
func issueItem(number int64) string { return fmt.Sprintf("issues/%d", number) }

func commentItem(id int64) string { return fmt.Sprintf("issues/comments/%d", id) }

func reviewItem(pullRequest, id int64) string {
	return fmt.Sprintf("pulls/%d/reviews/%d", pullRequest, id)
}

func reviewCommentItem(id int64) string { return fmt.Sprintf("pulls/comments/%d", id) }

const assetIDPattern = `[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|[0-9]+`

// chatImagePattern matches the name of a chat image, and a name with a leading zero in a number. It takes each digit
// of a number, so a name never matches the start of a longer name. chatImageNamePattern tells the valid names.
var chatImagePattern = regexp.MustCompile(`chat-image ([0-9]+)/([0-9]+)`)

// attachments gives the links of the attachments of GitHub in text, and then the names of the chat images. A link with
// an id that is no UUID and no number, and a link with a file name that is long, has a leading dot or has a path
// separator, is absent: its file could land outside the directory of its repository.
func (e *Engine) attachments(text string) []attachment {
	pattern := regexp.MustCompile(regexp.QuoteMeta(e.github.WebURL()) + `/user-attachments/(?:assets/(` + assetIDPattern + `)|files/([0-9]+)/([^\x00-\x20/\\)\]>"'<]+))`)
	var found []attachment
	for _, match := range pattern.FindAllStringSubmatch(text, -1) {
		link := attachment{link: match[0], id: match[1], name: match[3]}
		if match[2] != "" {
			link.id = match[2]
		}
		if strings.HasPrefix(link.name, ".") || len(link.name) > maxAssetName || slices.ContainsFunc(found, func(other attachment) bool { return other.link == link.link }) {
			continue
		}
		found = append(found, link)
	}
	for _, match := range chatImagePattern.FindAllStringSubmatch(text, -1) {
		link := attachment{link: match[0], id: chatImageID(match[1], match[2]), chat: true}
		if !chatImageNamePattern.MatchString(link.link) {
			continue
		}
		if !slices.ContainsFunc(found, func(other attachment) bool { return other.link == link.link }) {
			found = append(found, link)
		}
	}
	return found
}

// downloadAssets downloads each attachment of GitHub in text that the data directory does not have yet, and adds the
// link and the file path of each attachment that the directory has to files. The owner of text is the item at path
// (see issueItem), which is in repository. GitHub gives a signed URL of an attachment only in the HTML of the item, and
// the URL works only for a short time, so the download follows the read of the HTML at once. A link with no usable
// signed URL stays out of files. A nil files makes no download.
func (e *Engine) downloadAssets(ctx context.Context, repository github.Repository, item, text string, files assetFiles) error {
	if err := e.fetchAssets(ctx, repository, item, text, files); err != nil {
		return &assetError{err}
	}
	return nil
}

func (e *Engine) fetchAssets(ctx context.Context, repository github.Repository, item, text string, files assetFiles) error {
	if files == nil {
		return nil
	}
	missing, err := e.knownAssets(repository, text, files)
	if err != nil {
		return err
	}
	if len(missing) == 0 {
		return nil
	}
	page, err := repository.BodyHTML(ctx, item)
	if github.NotFound(err) {
		log.Printf("the attachments of %s %s: the item is gone", repository.FullName, item)
		return nil
	}
	if err != nil {
		return err
	}
	dir := assetDir(e.config.DataDir, repository)
	urls := e.signedURLs(page)
	for _, found := range missing {
		path, err := downloadAsset(ctx, dir, found, urls)
		if err != nil {
			return err
		}
		if path == "" {
			log.Printf("the attachment %s of %s %s: no file", found.id, repository.FullName, item)
			continue
		}
		files[found.link] = path
	}
	return nil
}

func assetDir(dataDir string, repository github.Repository) string {
	return filepath.Join(dataDir, assetsDir, repository.Owner(), repository.Name())
}

// knownAssets adds the link and the file path of each attachment of GitHub in text that the directory of repository
// has to files, and gives the attachments that it does not have.
func (e *Engine) knownAssets(repository github.Repository, text string, files assetFiles) ([]attachment, error) {
	dir := assetDir(e.config.DataDir, repository)
	var missing []attachment
	for _, found := range e.attachments(text) {
		if _, ok := files[found.link]; ok {
			continue
		}
		path, err := existingAsset(dir, found.id)
		if err != nil {
			return nil, err
		}
		if path == "" {
			if !found.chat {
				missing = append(missing, found)
			}
			continue
		}
		files[found.link] = path
	}
	return missing, nil
}

// downloadBriefText downloads the attachments of the body of the Workstream issue into files.
func (e *Engine) downloadBriefText(ctx context.Context, workstreamRepository string, workstream int64, body string, files assetFiles) error {
	repository, ok := e.github.Repository(workstreamRepository)
	if !ok {
		return nil
	}
	return e.downloadAssets(ctx, repository, issueItem(workstream), body, files)
}

// findLeadAssets adds to files the attachments in text that the directory of the Workstream repository already has.
// The text comes from the Lead, so no GitHub item owns it and Mobius downloads nothing for it.
func (e *Engine) findLeadAssets(workstreamRepository, text string, files assetFiles) error {
	repository, ok := e.github.Repository(workstreamRepository)
	if !ok {
		return nil
	}
	_, err := e.knownAssets(repository, text, files)
	return err
}

// downloadBriefAssets downloads the attachments of the Brief and of the Project of the task into files.
func (e *Engine) downloadBriefAssets(ctx context.Context, task store.Task, files assetFiles) error {
	brief, err := e.brief(ctx, task.WorkstreamRepository, task.Workstream)
	if err != nil {
		return err
	}
	if err := e.downloadBriefText(ctx, task.WorkstreamRepository, task.Workstream, brief.Body, files); err != nil {
		return err
	}
	project, err := e.queries.GetIssueProject(ctx, store.GetIssueProjectParams{Repository: task.Repository, Number: task.Issue})
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if repository, ok := e.github.Repository(project.Repository); ok {
		return e.downloadAssets(ctx, repository, issueItem(project.Number.Int64), project.Body, files)
	}
	return nil
}

// existingAsset gives the path of the file of the attachment id in dir, or "" when dir has no such file.
func existingAsset(dir, id string) (string, error) {
	entries, err := os.ReadDir(dir)
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	for _, entry := range entries {
		if name := entry.Name(); !entry.IsDir() && (strings.HasPrefix(name, id+".") || strings.HasPrefix(name, id+"-")) {
			return filepath.Join(dir, name), nil
		}
	}
	return "", nil
}

var attributePattern = regexp.MustCompile(`(?:href|src)="([^"]+)"`)

// signedURLs gives the URLs of the attributes href and src of page that GitHub hosts and that give a file.
func (e *Engine) signedURLs(page string) []*url.URL {
	hosts := e.github.SignedHosts()
	var urls []*url.URL
	for _, match := range attributePattern.FindAllStringSubmatch(page, -1) {
		parsed, err := url.Parse(html.UnescapeString(match[1]))
		if err != nil || !slices.Contains(hosts, parsed.Host) || parsed.Scheme != "https" && parsed.Host == github.SignedImageHost {
			continue
		}
		urls = append(urls, parsed)
	}
	return urls
}

// downloadAsset writes the file of the attachment from the first of urls that gives it, and gives its path. It gives ""
// when no URL has the file. The data is untrusted: Mobius reads only its first bytes, to find the type of an image.
// The file gets its final name after the download ends, so a half file never has it.
func downloadAsset(ctx context.Context, dir string, found attachment, urls []*url.URL) (string, error) {
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return "", err
	}
	for _, signed := range urls {
		if !strings.Contains(signed.Path, found.id) {
			continue
		}
		path, err := writeAsset(ctx, dir, found, signed.String())
		if errors.Is(err, github.ErrAssetGone) {
			continue
		}
		return path, err
	}
	return "", nil
}

func writeAsset(ctx context.Context, dir string, found attachment, signed string) (string, error) {
	file, err := os.CreateTemp(dir, ".download-")
	if err != nil {
		return "", err
	}
	defer func() { _ = os.Remove(file.Name()) }()
	err = github.DownloadSigned(ctx, signed, file, maxAssetSize)
	head := make([]byte, 512)
	n, readErr := file.ReadAt(head, 0)
	if err != nil {
		return "", errors.Join(err, file.Close())
	}
	if err := file.Close(); err != nil {
		return "", err
	}
	if n == 0 && readErr != nil {
		return "", github.ErrAssetGone
	}
	name := found.id + ".bin"
	if kind := http.DetectContentType(head[:n]); slices.Contains(imageTypes, kind) {
		name = found.id + "." + strings.TrimPrefix(kind, "image/")
	} else if found.name != "" {
		name = found.id + "-" + found.name
	}
	path := filepath.Join(dir, name)
	return path, os.Rename(file.Name(), path)
}

// mark replaces each link of files in text with the mark "[attachment N: <path>]". A chat image name stays, and the mark
// follows it after a space. N counts from 1 in the order of the first place of each file in text. It gives the text and
// the paths in the order of the marks.
func (files assetFiles) mark(text string) (string, []string) {
	if len(files) == 0 {
		return text, nil
	}
	links := slices.SortedFunc(maps.Keys(files), func(a, b string) int { return len(b) - len(a) })
	patterns := make([]string, 0, len(links)+1)
	for _, link := range links {
		if !chatImageNamePattern.MatchString(link) {
			patterns = append(patterns, regexp.QuoteMeta(link))
		}
	}
	patterns = append(patterns, chatImagePattern.String())
	var paths []string
	marked := regexp.MustCompile(strings.Join(patterns, "|")).ReplaceAllStringFunc(text, func(link string) string {
		path, ok := files[link]
		if !ok {
			return link
		}
		number := slices.Index(paths, path) + 1
		if number == 0 {
			paths = append(paths, path)
			number = len(paths)
		}
		mark := fmt.Sprintf("[attachment %d: %s]", number, path)
		if chatImageNamePattern.MatchString(link) {
			return link + " " + mark
		}
		return mark
	})
	return marked, paths
}

var markPattern = regexp.MustCompile(`\[attachment [0-9]+: ([^\]\n]+)\]`)

// markedPaths gives the paths of the marks of a stored prompt, in the order of their first place. A path outside the
// directory of the files of the attachments is absent, because the text of a person can have a mark of its own.
func markedPaths(dataDir, prompt string) []string {
	root := filepath.Join(dataDir, assetsDir) + string(filepath.Separator)
	var paths []string
	for _, match := range markPattern.FindAllStringSubmatch(prompt, -1) {
		path := filepath.Clean(match[1])
		if strings.HasPrefix(path, root) && !slices.Contains(paths, path) {
			paths = append(paths, path)
		}
	}
	return paths
}

// assetImages reads the image blocks of a prompt from the files at paths, in their order. It leaves out a file that is
// no PNG, JPEG, GIF or WebP image, and a file above maxImageBlockSize. It stops at maxImageBlocks images.
func assetImages(paths []string) ([]Image, error) {
	var images []Image
	for _, path := range paths {
		if len(images) == maxImageBlocks {
			break
		}
		info, err := os.Stat(path)
		if err != nil {
			return nil, err
		}
		if info.Size() > maxImageBlockSize {
			continue
		}
		data, err := os.ReadFile(filepath.Clean(path))
		if err != nil {
			return nil, err
		}
		if kind := http.DetectContentType(data); slices.Contains(imageTypes, kind) {
			images = append(images, Image{MIMEType: kind, Data: data})
		}
	}
	return images, nil
}

// downloadEventAssets downloads the attachments of the comment of event into files. An event with no comment has none.
// An attachment is extra data of a prompt, so a failed download is only logged, and its link stays in the text.
func (e *Engine) downloadEventAssets(ctx context.Context, event store.LeadEvent, files assetFiles) {
	if !event.Comment.Valid {
		return
	}
	name := event.IssueRepository
	if name == "" {
		name = event.Repository
	}
	repository, ok := e.github.Repository(name)
	if !ok {
		return
	}
	item := commentItem(event.Comment.Int64)
	if event.Review.Bool {
		item = reviewCommentItem(event.Comment.Int64)
	}
	if err := e.downloadAssets(ctx, repository, item, event.Payload, files); err != nil {
		log.Printf("the attachments of %s %s: %v", repository.FullName, item, err)
	}
}

// markPrompt replaces each link of files in prompt with its mark, and adds the images of the marked files to images.
// It keeps each image of images. The result has at most maxImageBlocks images.
func markPrompt(prompt string, files assetFiles, images []Image) (string, []Image, error) {
	marked, paths := files.mark(prompt)
	found, err := assetImages(paths)
	if err != nil {
		return "", nil, err
	}
	room := max(0, maxImageBlocks-len(images))
	return marked, append(images, found[:min(len(found), room)]...), nil
}
