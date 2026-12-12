package engine

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/Mobius-Toolkit/Mobius/internal/github"
)

var (
	chatImageNamePattern = regexp.MustCompile(`^chat-image (0|[1-9][0-9]*)/(0|[1-9][0-9]*)$`)
	imagesHeading        = regexp.MustCompile(`(?m)^## Images[ \t]*$`)
	nextHeading          = regexp.MustCompile(`(?m)^## `)
)

// chatImageID gives the file name, with no extension, of the copy of a chat image in the directory of its repository.
func chatImageID(message, position string) string { return "chat-" + message + "-" + position }

// imageLine is the line of a chat image in the section "## Images" of an issue body.
type imageLine struct {
	name, text string
}

// chatImageSource is a chat image that a Lead tool names. file is its file name in the directory of its message.
type chatImageSource struct {
	name, file string
	message    int64
	position   int
}

// copyChatImages copies each chat image of names to the directory of the attachments of repository, and gives the
// line of each image for the section "## Images". It copies nothing when a name has the wrong form or names no chat
// image. A name that occurs two times gives one line.
func (e *Engine) copyChatImages(repository github.Repository, names []string) ([]imageLine, error) {
	var sources []chatImageSource
	for _, name := range names {
		match := chatImageNamePattern.FindStringSubmatch(name)
		if match == nil {
			return nil, refuse("%q is not a chat image name. A name has the form chat-image <message id>/<position>.", name)
		}
		message, messageErr := strconv.ParseInt(match[1], 10, 64)
		position, positionErr := strconv.Atoi(match[2])
		if messageErr != nil || positionErr != nil {
			return nil, refuse("%q names no chat image.", name)
		}
		files, err := e.imageNames(message)
		if err != nil {
			return nil, err
		}
		if position >= len(files) {
			return nil, refuse("%q names no chat image.", name)
		}
		if !slices.ContainsFunc(sources, func(other chatImageSource) bool { return other.name == name }) {
			sources = append(sources, chatImageSource{name: name, file: files[position], message: message, position: position})
		}
	}
	lines := make([]imageLine, 0, len(sources))
	for _, source := range sources {
		image, err := e.readImage(source.message, source.file)
		if err != nil {
			return nil, err
		}
		message, position := strconv.FormatInt(source.message, 10), strconv.Itoa(source.position)
		if err := writeChatImage(assetDir(e.config.DataDir, repository), chatImageID(message, position)+filepath.Ext(source.file), image.Data); err != nil {
			return nil, err
		}
		text := "- " + source.name
		if e.config.UIURL != "" {
			text += fmt.Sprintf(": %s/api/chat/messages/%s/images/%s", e.config.UIURL, message, position)
		}
		lines = append(lines, imageLine{source.name, text})
	}
	return lines, nil
}

// writeChatImage writes data to the file name of dir. The file gets its name after the write ends, so a half file never
// has it.
func writeChatImage(dir, name string, data []byte) error {
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return err
	}
	file, err := os.CreateTemp(dir, ".copy-")
	if err != nil {
		return err
	}
	defer func() { _ = os.Remove(file.Name()) }()
	if _, err := file.Write(data); err != nil {
		_ = file.Close()
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	return os.Rename(file.Name(), filepath.Join(dir, name))
}

// withImageLines gives body with the line of each image of lines at the end of its section "## Images". It adds the
// section at the end of body when body has none. It adds no line for a name that body has already.
func withImageLines(body string, lines []imageLine) string {
	var added []string
	for _, line := range lines {
		if !regexp.MustCompile(regexp.QuoteMeta(line.name) + `(?:[^0-9]|$)`).MatchString(body) {
			added = append(added, line.text)
		}
	}
	if len(added) == 0 {
		return body
	}
	list := strings.Join(added, "\n")
	heading := imagesHeading.FindStringIndex(body)
	if heading == nil {
		if strings.TrimSpace(body) == "" {
			return "## Images\n\n" + list
		}
		return strings.TrimRight(body, "\n") + "\n\n## Images\n\n" + list
	}
	end := len(body)
	if next := nextHeading.FindStringIndex(body[heading[1]:]); next != nil {
		end = heading[1] + next[0]
	}
	section := strings.TrimRight(body[heading[1]:end], "\n")
	separator := "\n"
	if section == "" {
		separator = "\n\n"
	}
	rest := ""
	if end < len(body) {
		rest = "\n\n" + body[end:]
	}
	return body[:heading[1]] + section + separator + list + rest
}
