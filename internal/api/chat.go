package api

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"github.com/gork-labs/gork/pkg/api"

	"github.com/Mobius-Toolkit/Mobius/internal/engine"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

// imageTypes are the MIME types of the images of a message.
var imageTypes = []string{"image/png", "image/jpeg", "image/gif", "image/webp"}

// ChatMessage is a message of a Lead chat or of the Coordinator chat.
type ChatMessage struct {
	// ID increases with each new message of all chats
	ID int64 `gork:"id"`
	// Organization is the owner of the repository, or the organization of the Coordinator chat
	Organization string `gork:"organization"`
	// Repository is the repository of the Workstream as "owner/name". It is empty for the Coordinator chat
	Repository string `gork:"repository"`
	// Workstream is the number of the Workstream issue. It is 0 for the Coordinator chat
	Workstream int64 `gork:"workstream"`
	// Author is Owner, Lead, Coordinator, tell_owner for a message of the Lead or of the Coordinator to the Owner, Mobius for a message of
	// Mobius, Event for a Lead event, which the chat shows as a muted entry, Action for the card of a pending action, or
	// Record for the line about an action of the Owner, or Question for the card of a question
	Author string `gork:"author" validate:"oneof=Owner Lead tell_owner Coordinator Mobius Event Action Record Question"`
	// Time is the time of the message
	Time time.Time `gork:"time"`
	// Text is the text of the message
	Text string `gork:"text"`
	// Images is the number of images of the message. GetChatImage gives each image by its position, from 0
	Images int64 `gork:"images"`
	// InboxItems are the Inbox items that the Owner sent with the message, in the order of the request
	InboxItems []ChatInboxItem `gork:"inboxItems"`
	// Selections are the text selections that the Owner sent with the message, in the order of the request
	Selections []ChatSelection `gork:"selections"`
	// Links are the links of parts of the text to objects. A message with no link has an empty array
	Links []ChatLink `gork:"links"`
	// Voice is true when the message came from a voice recording
	Voice bool `gork:"voice"`
	// VoiceSeconds is the length of the voice recording in seconds, or 0 when it is unknown
	VoiceSeconds int64 `gork:"voiceSeconds"`
	// DisplayOnly is true when the chat shows an Owner message from an Inbox action and no agent gets it through the chat
	DisplayOnly bool `gork:"displayOnly"`
	// BrowserID is the id that the browser gave to the message of the Owner. It is empty for another message
	BrowserID string `gork:"browserId"`
	// DeliveredAt is the time of the first thought or tool call of the agent for the message of the Owner, or of the
	// successful end of the turn, or null before that and for another message
	DeliveredAt *time.Time `gork:"deliveredAt"`
	// FailedAt is the time of the last failed try of the message, or null for a message that no try failed
	FailedAt *time.Time `gork:"failedAt"`
	// CancelledAt is the time when Send again cancelled the message and posted a copy, or null
	CancelledAt *time.Time `gork:"cancelledAt"`
	// StoppedAt is the time when a stop of the Owner dropped the message of the Owner before the turn of the agent
	// started, or null for a message that no stop dropped and for another message
	StoppedAt *time.Time `gork:"stoppedAt"`
	// Action is the action of a card, or null for another message
	Action *PendingAction `gork:"action"`
	// Question is the question item of a card, or null for another message
	Question *InboxItem `gork:"question"`
}

// ChatInboxItem is an Inbox item that the Owner sends with a chat message.
type ChatInboxItem struct {
	// Reference is #N or PR #N, or empty for an item with no issue
	Reference string `gork:"reference"`
	// Title is the title of the Inbox item
	Title string `gork:"title"`
	// Reason is the reason of the Inbox item
	Reason string `gork:"reason"`
	// Link is the GitHub URL of the issue or the pull request, or empty
	Link string `gork:"link"`
}

// ChatLink links a part of the text of a chat message to an object.
type ChatLink struct {
	// Text is the part of the message text that the link covers
	Text string `gork:"text"`
	// Kind is task for a task issue or a Project, pull_request, workstream, recurring for a recurring task, mcp_server,
	// role for a Role, an Implementer binding or a Harness, or checkup for a tool upgrade or Auto-upgrade
	Kind string `gork:"kind" validate:"oneof=task pull_request workstream recurring mcp_server role checkup"`
	// Repository is the repository of the object as "owner/name" for task, pull_request and workstream, or empty
	Repository string `gork:"repository"`
	// Number is the number of the issue or the pull request for task, pull_request and workstream, the id of the
	// recurring task for recurring, or 0
	Number int64 `gork:"number"`
	// Name is the name of the MCP server for mcp_server, the id of the Role for role, or empty
	Name string `gork:"name"`
}

// ChatSelection is a text selection that the Owner sends with a chat message.
type ChatSelection struct {
	// Source is the place of the selection
	Source string `gork:"source" validate:"oneof=task message brief inbox"`
	// Text is the selected text
	Text string `gork:"text" validate:"required"`
	// Context is the full paragraph or list item of the selection, or the full blocks when the selection spans more than one block
	Context string `gork:"context"`
	// Reference is the reference of the task (#N, or owner/name#N for a task in another repository) for task,
	// the reference of the Workstream (#N) for brief, the reference of the Inbox item (#N or PR #N, as ChatInboxItem.Reference,
	// or empty) for inbox, or empty for message
	Reference string `gork:"reference"`
	// Link is the GitHub URL of the task issue for task, the GitHub URL of the Workstream issue for brief, the GitHub URL of
	// the Inbox item or empty for inbox, or empty for message
	Link string `gork:"link"`
	// Part is the part of the view for task, the heading of the Brief section of the selection (or empty above the first heading) for brief,
	// the part of the Inbox item for inbox (the argument name of an action, for example brief, or question, or todo), or empty for message
	Part string `gork:"part"`
	// MessageID is the id of the quoted chat message for message, or 0 for the other sources
	MessageID int64 `gork:"messageId"`
	// MessageAuthor is the author of the quoted chat message for message, or empty for the other sources
	MessageAuthor string `gork:"messageAuthor"`
}

// Chat is a page of the messages of a Lead chat or of the Coordinator chat.
type Chat struct {
	// Messages are the messages of the page, the oldest first
	Messages []ChatMessage `gork:"messages"`
	// Older is true when the chat has an older message than the first message of the page
	Older bool `gork:"older"`
	// Writing is true while the agent has a turn that runs or a message that waits
	Writing bool `gork:"writing"`
	// Stoppable is true while a stop ends the turn that answers a message, or drops a message of the Owner that waits
	Stoppable bool `gork:"stoppable"`
	// PausedUntil is the end of the usage-limit pause that the agent waits for, or null while the agent does not wait for a pause
	PausedUntil *time.Time `gork:"pausedUntil"`
	// Harness is the Harness of the agent of the chat, for example claude-code
	Harness string `gork:"harness"`
}

// GetChatRequest is the request of GetChat.
type GetChatRequest struct {
	Query struct {
		// Organization is the owner of the repository, or the organization of the Coordinator chat
		Organization string `gork:"organization"`
		// Repository is the repository of the Workstream as "owner/name". It is empty for the Coordinator chat
		Repository string `gork:"repository"`
		// Workstream is the number of the Workstream issue. It is 0 for the Coordinator chat
		Workstream int64 `gork:"workstream"`
		// Before is the id of a message. The page has at most 20 messages with an id below Before. With no Before,
		// the page has the newest 20 messages
		Before int64 `gork:"before"`
	}
}

// GetChatResponse is the response of GetChat.
type GetChatResponse struct {
	Body Envelope[Chat]
}

// GetChat returns a page of the messages of the Lead chat of a Workstream, or of the Coordinator chat of an organization.
func (h *handlers) GetChat(ctx context.Context, req GetChatRequest) (*GetChatResponse, error) {
	query := req.Query
	view, err := h.engine.ChatView(ctx, engine.ChatKey{Organization: query.Organization, Repository: query.Repository, Workstream: query.Workstream}, query.Before)
	if err != nil {
		return nil, err
	}
	chat := Chat{Messages: make([]ChatMessage, 0, len(view.Messages)), Older: view.Older, Writing: view.Writing, Stoppable: view.Stoppable, PausedUntil: view.PausedUntil, Harness: string(view.Harness)}
	for _, message := range view.Messages {
		found, err := h.chatMessageOf(ctx, message)
		if err != nil {
			return nil, err
		}
		chat.Messages = append(chat.Messages, found)
	}
	return &GetChatResponse{Body: Envelope[Chat]{Data: chat}}, nil
}

// SendChatRequest is the request of SendChat.
type SendChatRequest struct {
	Body struct {
		// Organization is the owner of the repository, or the organization of the Coordinator chat
		Organization string `gork:"organization"`
		// Repository is the repository of the Workstream as "owner/name". It is empty for the Coordinator chat
		Repository string `gork:"repository"`
		// Workstream is the number of the Workstream issue. It is 0 for the Coordinator chat
		Workstream int64 `gork:"workstream"`
		// ID is the id that the browser gives to the message. A message with an id that another message has is not
		// stored again, and the response is the same
		ID string `gork:"id" validate:"required"`
		// Text is the message of the Owner. It is required when the message has no image, no Inbox item and no selection
		Text string `gork:"text" validate:"required_without_all=Images InboxItems Selections"`
		// Images are the images of the message, PNG, JPEG, GIF or WebP, each at most 5 MB
		Images []api.File `gork:"images" validate:"max=4,dive,max=5242880"`
		// InboxItems are the Inbox items of the message. The request has one part inboxItems for each item, in order,
		// and each part is one JSON object
		InboxItems []ChatInboxItem `gork:"inboxItems"`
		// Selections are the text selections of the message. The request has one part selections for each selection, in order,
		// and each part is one JSON object
		Selections []ChatSelection `gork:"selections" validate:"dive"`
		// Voice is true when the message came from a voice recording
		Voice bool `gork:"voice"`
		// VoiceSeconds is the length of the voice recording in seconds
		VoiceSeconds int64 `gork:"voiceSeconds" validate:"min=0"`
	}
}

// Validate checks the type of each image.
func (r *SendChatRequest) Validate() error {
	return validateImages(r.Body.Images)
}

// SendChat adds a message of the Owner with its images to the chat, and gives it to the Lead or to the Coordinator. Mobius
// starts the agent when none runs. A message with the id of a stored message changes nothing and returns the same
// status. It returns 400 when the request is larger than 4 images of 5 MB with the text. It
// returns 409 when the organization has no repository of Mobius, or while Mobius restarts for an upgrade.
func (h *handlers) SendChat(ctx context.Context, req SendChatRequest) error {
	body := req.Body
	attachments := attachmentsOf(body.Images, body.InboxItems, body.Selections, body.Voice, body.VoiceSeconds)
	err := h.engine.SendChat(ctx, engine.ChatKey{Organization: body.Organization, Repository: body.Repository, Workstream: body.Workstream}, body.ID, unixLines(body.Text), attachments.Images, attachments.InboxItems, attachments.Selections, attachments.Voice, attachments.VoiceSeconds)
	if engine.Refused(err) {
		return api.NewHTTPError(http.StatusConflict, err.Error())
	}
	return err
}

// GetChatImageRequest is the request of GetChatImage.
type GetChatImageRequest struct {
	Path struct {
		// ID is the id of the message
		ID int64 `gork:"id"`
		// Position is the position of the image in the message, from 0
		Position int64 `gork:"position"`
	}
}

// GetChatImageResponse is the response of GetChatImage.
type GetChatImageResponse struct {
	Body api.Binary
}

// GetChatImage returns an image of a message. It returns 404 when the message has no such image.
func (h *handlers) GetChatImage(_ context.Context, req GetChatImageRequest) (*GetChatImageResponse, error) {
	image, err := h.engine.MessageImage(req.Path.ID, int(req.Path.Position))
	if err != nil {
		return nil, err
	}
	if image == nil {
		return nil, api.NewHTTPError(http.StatusNotFound, "The message has no such image.")
	}
	return &GetChatImageResponse{Body: api.Binary{ContentType: image.MIMEType, Data: image.Data}}, nil
}

// StopChatRequest is the request of StopChat.
type StopChatRequest struct {
	Body struct {
		// Organization is the owner of the repository, or the organization of the Coordinator chat
		Organization string `gork:"organization"`
		// Repository is the repository of the Workstream as "owner/name". It is empty for the Coordinator chat
		Repository string `gork:"repository"`
		// Workstream is the number of the Workstream issue. It is 0 for the Coordinator chat
		Workstream int64 `gork:"workstream"`
	}
}

// StopChat stops the turn of the agent that answers a message of the Owner. A turn for a Lead event goes on. When the
// agent waits for its slot, its first message of the Owner gets no turn.
func (h *handlers) StopChat(ctx context.Context, req StopChatRequest) error {
	return h.engine.StopChat(ctx, engine.ChatKey(req.Body))
}

// SeeChatRequest is the request of SeeChat.
type SeeChatRequest struct {
	Body struct {
		// Organization is the owner of the repository, or the organization of the Coordinator chat
		Organization string `gork:"organization"`
		// Repository is the repository of the Workstream as "owner/name". It is empty for the Coordinator chat
		Repository string `gork:"repository"`
		// Workstream is the number of the Workstream issue. It is 0 for the Coordinator chat
		Workstream int64 `gork:"workstream"`
		// Message is the id of the last message that the Owner saw
		Message int64 `gork:"message"`
	}
}

// SeeChat records that the Owner saw the messages of the chat up to a message. An earlier message than the last
// seen message changes nothing.
func (h *handlers) SeeChat(ctx context.Context, req SeeChatRequest) error {
	body := req.Body
	return h.engine.SeeChat(ctx, engine.ChatKey{Organization: body.Organization, Repository: body.Repository, Workstream: body.Workstream}, body.Message)
}

// Unread is the number of unread messages of a chat. The messages of the Owner and the Lead events are never unread.
type Unread struct {
	// Organization is the owner of the repository, or the organization of the Coordinator chat
	Organization string `gork:"organization"`
	// Repository is the repository of the Workstream as "owner/name". It is empty for the Coordinator chat
	Repository string `gork:"repository"`
	// Workstream is the number of the Workstream issue. It is 0 for the Coordinator chat
	Workstream int64 `gork:"workstream"`
	// Count is the number of unread messages
	Count int64 `gork:"count"`
}

// ListUnreadRequest is the request of ListUnread.
type ListUnreadRequest struct{}

// ListUnreadResponse is the response of ListUnread.
type ListUnreadResponse struct {
	Body Envelope[[]Unread]
}

// ListUnread returns each chat with unread messages.
func (h *handlers) ListUnread(ctx context.Context, _ ListUnreadRequest) (*ListUnreadResponse, error) {
	found, err := h.engine.UnreadChats(ctx)
	if err != nil {
		return nil, err
	}
	unread := make([]Unread, 0, len(found))
	for _, chat := range found {
		unread = append(unread, unreadOf(chat))
	}
	return &ListUnreadResponse{Body: Envelope[[]Unread]{Data: unread}}, nil
}

func unreadOf(unread engine.Unread) Unread {
	return Unread{Organization: unread.Key.Organization, Repository: unread.Key.Repository, Workstream: unread.Key.Workstream, Count: unread.Count}
}

func (h *handlers) chatMessageOf(ctx context.Context, message store.ChatMessage) (ChatMessage, error) {
	t, err := time.Parse(time.RFC3339Nano, message.Time)
	if err != nil {
		return ChatMessage{}, err
	}
	images, err := h.engine.ImageCount(message.ID)
	if err != nil {
		return ChatMessage{}, err
	}
	var inboxItems []ChatInboxItem
	if err := json.Unmarshal([]byte(message.InboxItems), &inboxItems); err != nil {
		return ChatMessage{}, err
	}
	var selections []ChatSelection
	if err := json.Unmarshal([]byte(message.Selections), &selections); err != nil {
		return ChatMessage{}, err
	}
	var links []ChatLink
	if err := json.Unmarshal([]byte(message.Links), &links); err != nil {
		return ChatMessage{}, err
	}
	found := ChatMessage{
		Links:        links,
		ID:           message.ID,
		Organization: message.Organization,
		Repository:   message.Repository,
		Workstream:   message.Workstream,
		Author:       message.Author,
		Time:         t,
		Text:         message.Text,
		Images:       int64(images),
		InboxItems:   inboxItems,
		Selections:   selections,
		Voice:        message.Voice != 0,
		VoiceSeconds: message.VoiceSeconds,
		DisplayOnly:  message.DisplayOnly != 0,
		BrowserID:    message.BrowserID.String,
	}
	if message.DeliveredAt.Valid {
		deliveredAt, err := time.Parse(time.RFC3339Nano, message.DeliveredAt.String)
		if err != nil {
			return ChatMessage{}, err
		}
		found.DeliveredAt = &deliveredAt
	}
	if message.FailedAt.Valid {
		failedAt, err := time.Parse(time.RFC3339Nano, message.FailedAt.String)
		if err != nil {
			return ChatMessage{}, err
		}
		found.FailedAt = &failedAt
	}
	if message.CancelledAt.Valid {
		cancelledAt, err := time.Parse(time.RFC3339Nano, message.CancelledAt.String)
		if err != nil {
			return ChatMessage{}, err
		}
		found.CancelledAt = &cancelledAt
	}
	if message.StoppedAt.Valid {
		stoppedAt, err := time.Parse(time.RFC3339Nano, message.StoppedAt.String)
		if err != nil {
			return ChatMessage{}, err
		}
		found.StoppedAt = &stoppedAt
	}
	if message.Author == "Action" {
		if found.Action, err = h.actionOfMessage(ctx, message); err != nil {
			return ChatMessage{}, err
		}
	}
	if message.Author == "Question" {
		if found.Question, err = h.questionOfMessage(ctx, message); err != nil {
			return ChatMessage{}, err
		}
	}
	return found, err
}

// questionOfMessage gives the question item of a card, or nil when the call stopped before it linked the item.
func (h *handlers) questionOfMessage(ctx context.Context, message store.ChatMessage) (*InboxItem, error) {
	item, err := h.queries.GetQuestionByChatMessage(ctx, sql.NullInt64{Int64: message.ID, Valid: true})
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	found, err := h.inboxItemOf(ctx, item)
	return &found, err
}
