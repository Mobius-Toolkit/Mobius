package engine

import (
	"context"
	"database/sql"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"math"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/runner"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
)

var (
	//go:embed prompts/lead.md
	leadPrompt string
	//go:embed prompts/lead_maintenance.md
	leadMaintenancePrompt string
	//go:embed prompts/lead_skills.md
	leadSkillsPrompt string
	//go:embed prompts/coordinator.md
	coordinatorPrompt string
	//go:embed prompts/claude_code.md
	claudeCodePrompt string
)

const (
	// pingPrompt renews the cache of an open Lead session.
	pingPrompt = "This is a cache ping. Call no tool, write no memory, and reply with one word."
	// savePrompt is the last prompt of a Lead session.
	savePrompt = "Save in the Workstream memory only the facts of this session that a later session needs and that MEMORY.md does not have. Read no code, issue or pull request, and run no command for more data. When no fact is new, reply \"nothing\" with no tool call."
	// historySize is the number of chat messages in the history of a first prompt.
	historySize = 20
	// maxCrashes is the number of new sessions that a chat starts after crashes. After that, the item of the crash
	// goes to the Inbox.
	maxCrashes = 3
	// maxLeadStarts is the number of failed starts of a Lead session after which the poll gives the ready events of
	// the Workstream to the Owner and starts no new Lead session for them.
	maxLeadStarts = 3
	// memoryLines is the number of lines of MEMORY.md that a first prompt of the Lead shows.
	memoryLines = 200
	// leadFailedKind is the kind of the Inbox item of an item that the Lead did not take.
	leadFailedKind = "Lead failed"
	// failedRetry is the time after the last failed try of a waiting message when Mobius starts its chat again.
	failedRetry = 5 * time.Minute
	// quietEventsHeading is the heading of the section of a Lead prompt that holds the quiet events.
	quietEventsHeading = "# Events with no turn"
)

// quietEventKinds are the kinds of Lead events that need no decision. Such an event starts no turn and no session, and
// the next prompt of the Lead holds it in the section quietEventsHeading.
var quietEventKinds = []string{"autopilot", "approval_reminder", "approved_again", "auto_approved", recurringChangeKind, "owner_action", "owner_stopped"}

// isQuietEvent tells if the event needs no decision of the Lead.
func isQuietEvent(event store.LeadEvent) bool {
	return slices.Contains(quietEventKinds, event.Kind)
}

// The authors of the chat messages, as the chat_messages table names them.
const (
	ownerAuthor       = "Owner"
	leadAuthor        = "Lead"
	tellOwnerAuthor   = "tell_owner"
	researcherAuthor  = "Researcher"
	operatorAuthor    = "Operator"
	curatorAuthor     = "Curator"
	coordinatorAuthor = "Coordinator"
	mobiusAuthor      = "Mobius"
	changelogAuthor   = "Changelog"
	eventAuthor       = "Event"
	actionAuthor      = "Action"
	questionAuthor    = "Question"
	approvalAuthor    = "Approval"
	recordAuthor      = "Record"
)

// ChatKey names a chat: the Lead chat of a Workstream, or the Coordinator chat of an organization. The Coordinator chat has
// the empty repository and the Workstream 0.
type ChatKey struct {
	Organization string
	Repository   string
	Workstream   int64
}

// ChatInboxItem is an Inbox item that the Owner sends with a message. The keys of its JSON form are the keys of
// chat_messages.inbox_items.
type ChatInboxItem struct {
	Reference string `json:"reference"`
	Title     string `json:"title"`
	Reason    string `json:"reason"`
	Link      string `json:"link"`
}

// ChatSelection is a text selection that the Owner sends with a message. The keys of its JSON form are the keys of
// chat_messages.selections.
type ChatSelection struct {
	Source        string `json:"source"`
	Text          string `json:"text"`
	Context       string `json:"context"`
	Reference     string `json:"reference"`
	Link          string `json:"link"`
	Part          string `json:"part"`
	MessageID     int64  `json:"messageId"`
	MessageAuthor string `json:"messageAuthor"`
}

// The kinds of a ChatLink.
const (
	linkTask        = "task"
	linkPullRequest = "pull_request"
	linkWorkstream  = "workstream"
	linkRecurring   = "recurring"
	linkRole        = "role"
	linkCheckup     = "checkup"
)

// ChatLink links the part Text of a message text to an object. Repository and Number name a task, a pull request or a
// Workstream, or the id of a recurring task in Number. Name is the name of an MCP server, or the id of a Role. The keys
// of its JSON form are the keys of chat_messages.links.
type ChatLink struct {
	Text       string `json:"text"`
	Kind       string `json:"kind"`
	Repository string `json:"repository"`
	Number     int64  `json:"number"`
	Name       string `json:"name"`
}

// Attachments are the images, Inbox items and selections that the Owner sends with a text. Voice tells that the text came
// from a voice recording. VoiceSeconds is the length of that recording in seconds, or 0 when it is unknown.
type Attachments struct {
	Images       []Image
	InboxItems   []ChatInboxItem
	Selections   []ChatSelection
	Voice        bool
	VoiceSeconds int64
}

// Empty tells that there is no image, no Inbox item and no selection.
func (a Attachments) Empty() bool {
	return len(a.Images) == 0 && len(a.InboxItems) == 0 && len(a.Selections) == 0
}

func leadChat(repository string, workstream int64) ChatKey {
	organization, _, _ := strings.Cut(repository, "/")
	return ChatKey{organization, repository, workstream}
}

// Unread is the number of unread messages of a chat.
type Unread struct {
	Key   ChatKey
	Count int64
}

// ChatState is the state of a chat.
type ChatState struct {
	Key ChatKey
	// Writing is true while the agent of the chat has a turn that runs or an item that waits.
	Writing bool
	// Stoppable is true while a stop ends the turn that answers a message, or drops a message of the Owner that waits.
	Stoppable bool
	// Error is the error that ended the last session of the chat, or "".
	Error string
}

// chatPageSize is the number of messages in a page of a chat.
const chatPageSize = 20

// ChatView is a page of the messages of a chat.
type ChatView struct {
	// Messages are the messages of the page, the oldest first.
	Messages []store.ChatMessage
	// Older is true when the chat has a message before the first message of the page.
	Older     bool
	Writing   bool
	Stoppable bool
	// PausedUntil is the end of the usage-limit pause that the agent of the chat waits for, or nil.
	PausedUntil *time.Time
	// Harness is the Harness of the Lead, or of the Coordinator for the Coordinator chat.
	Harness config.Harness
}

// item is one turn of a chat: a chat message or a Lead event.
type item struct {
	message *store.ChatMessage
	event   *store.LeadEvent
	// ci tells that event is the event of a CI fix issue (the view ci_fix_issues).
	ci bool
}

// eventItems makes the items of events, the events of CI fix issues first. Each group keeps the order of events.
func (e *Engine) eventItems(ctx context.Context, events []store.LeadEvent) ([]item, error) {
	var fixes, others []item
	for _, event := range events {
		ci := false
		if event.Issue.Valid {
			var err error
			ci, err = e.queries.IsCIFixIssue(ctx, store.IsCIFixIssueParams{Repository: event.IssueRepository, Issue: event.Issue.Int64})
			if err != nil {
				return nil, err
			}
		}
		if ci {
			fixes = append(fixes, item{event: &event, ci: true})
		} else {
			others = append(others, item{event: &event})
		}
	}
	return append(fixes, others...), nil
}

// ciFix tells if the next turn of the chat is for a CI fix event: its first item, or else the first event of its queue.
// The caller holds e.chatsMu.
func (c *chat) ciFix() bool {
	if c.first.ci {
		return true
	}
	for _, queued := range c.queue {
		if queued.event != nil {
			return queued.ci
		}
	}
	return false
}

// leadCIFix tells if the Lead chat of the Lead session with spec has a next turn for a CI fix event. It gives false
// for a session with no chat.
func (e *Engine) leadCIFix(spec OpenRequest) (ci, ok bool) {
	e.chatsMu.Lock()
	defer e.chatsMu.Unlock()
	c, ok := e.chats[leadChat(spec.Repository, spec.Workstream)]
	if !ok {
		return false, false
	}
	return c.ciFix(), true
}

// chat is a running Lead chat or Coordinator chat. One goroutine runs its sessions, one after the other.
//
// The fields after wake are guarded by e.chatsMu.
type chat struct {
	key ChatKey
	// ctx ends at the stop of the Workstream, and halt ends it.
	ctx  context.Context
	halt context.CancelFunc
	// done closes when the chat ends.
	done chan struct{}
	// tracked tells that the drain counts the first session of the chat from a tryTrack.
	tracked bool
	// wake gets a value after each new item and each request to close.
	wake chan struct{}

	// first is the item of the first turn of the next session.
	first item
	queue []item
	// wait is the context of the start of the next session, and a stop ends it with stopWait. stopWait is nil after
	// the start.
	wait     context.Context
	stopWait context.CancelFunc
	agent    *Agent
	// current is the item of the turn that runs, or nil. A crash in this turn sends the item again in a new session.
	current *item
	// held tells that the Lead called hold_event in the turn that runs.
	held bool
	// stoppable tells that the turn that runs answers a message of the Owner, so a stop cancels the turn.
	stoppable bool
	// closing tells that the idle timeout or the drain started the close of the session, so no turn for an Owner
	// message runs until the close ends.
	closing bool
	// backgroundTurn tells that the wait turn of waitChatBackground runs.
	backgroundTurn bool
	// prompted tells that the first turn of the session started a prompt.
	prompted bool
	writing  bool
}

var (
	// firstPromptTimeout bounds the preparation between session start and the first prompt of a chat session.
	firstPromptTimeout = 2 * time.Minute
	beforeFirstPrompt  func(context.Context) error
)

type chatStepError struct {
	step string
	err  error
}

func (e *chatStepError) Error() string { return e.err.Error() }
func (e *chatStepError) Unwrap() error { return e.err }

// state gives the state of the chat. The caller holds e.chatsMu.
func (c *chat) state() ChatState {
	waitingFirst := !c.prompted && c.writing && (c.stopWait == nil || c.first.message != nil)
	queuedOwner := slices.ContainsFunc(c.queue, isOwnerMessage)
	return ChatState{Key: c.key, Writing: c.writing, Stoppable: waitingFirst || c.stoppable || queuedOwner}
}

func (c *chat) notify() {
	select {
	case c.wake <- struct{}{}:
	default:
	}
}

// addChatMessage adds a chat message and sends it to the listeners. A message of the Researcher, of the Operator, of the
// Curator and of an approval stays hidden. The card of an action goes to the listeners with its action (holdAction), and the card of a
// question goes to them with its Inbox item (addQuestion). A message
// that is not of the Owner, of a Researcher, of an Operator, of an event or of a record also changes the unread count of the chat. When
// images is not empty, it is the directory of saveImages. The message gets the images before the listeners see it, and
// Mobius does not add it when the move fails. When browserID is not empty and a message has it, Mobius adds nothing and
// the error is sql.ErrNoRows. voice tells that the message came from a voice recording, and voiceSeconds is the length of
// the recording in seconds, or 0 when it is unknown.
func (e *Engine) addChatMessage(ctx context.Context, key ChatKey, author, text, images, browserID string, inboxItems []ChatInboxItem, selections []ChatSelection, voice bool, voiceSeconds int64) (store.ChatMessage, error) {
	message, err := e.storeChatMessage(ctx, e.queries, key, author, text, images, browserID, inboxItems, selections, voice, voiceSeconds)
	if err != nil {
		return message, err
	}
	return message, e.announceChatMessage(ctx, key, author, message)
}

// addDisplayOnlyChatMessage stores an Owner message that the chat shows without giving it to an agent, and sends it
// to the listeners.
func (e *Engine) addDisplayOnlyChatMessage(ctx context.Context, key ChatKey, text string, inboxItems []ChatInboxItem, selections []ChatSelection, voice bool, voiceSeconds int64) (store.ChatMessage, error) {
	message, err := e.storeChatMessageRow(ctx, e.queries, key, ownerAuthor, text, "", "", inboxItems, selections, voice, voiceSeconds, true, nil)
	if err != nil {
		return message, err
	}
	return message, e.announceChatMessage(ctx, key, ownerAuthor, message)
}

// storeChatMessage writes the chat message of addChatMessage with q, and sends it to no listener.
func (e *Engine) storeChatMessage(ctx context.Context, q *store.Queries, key ChatKey, author, text, images, browserID string, inboxItems []ChatInboxItem, selections []ChatSelection, voice bool, voiceSeconds int64) (store.ChatMessage, error) {
	return e.storeChatMessageRow(ctx, q, key, author, text, images, browserID, inboxItems, selections, voice, voiceSeconds, false, nil)
}

func (e *Engine) storeChatMessageRow(ctx context.Context, q *store.Queries, key ChatKey, author, text, images, browserID string, inboxItems []ChatInboxItem, selections []ChatSelection, voice bool, voiceSeconds int64, displayOnly bool, links []ChatLink) (store.ChatMessage, error) {
	if inboxItems == nil {
		inboxItems = []ChatInboxItem{}
	}
	items, err := json.Marshal(inboxItems)
	if err != nil {
		return store.ChatMessage{}, err
	}
	if selections == nil {
		selections = []ChatSelection{}
	}
	storedSelections, err := json.Marshal(selections)
	if err != nil {
		return store.ChatMessage{}, err
	}
	if links == nil {
		links = []ChatLink{}
	}
	storedLinks, err := json.Marshal(links)
	if err != nil {
		return store.ChatMessage{}, err
	}
	var marked, display int64
	if voice {
		marked = 1
	}
	if displayOnly {
		display = 1
	}
	message, err := q.AddChatMessage(ctx, store.AddChatMessageParams{
		Organization: key.Organization,
		Repository:   key.Repository,
		Workstream:   key.Workstream,
		Author:       author,
		Time:         now(),
		Text:         text,
		BrowserID:    sql.NullString{String: browserID, Valid: browserID != ""},
		InboxItems:   string(items),
		Voice:        marked,
		VoiceSeconds: voiceSeconds,
		Selections:   string(storedSelections),
		DisplayOnly:  display,
		Links:        string(storedLinks),
	})
	if err != nil {
		return message, err
	}
	if images != "" {
		if err := e.moveImages(images, message.ID); err != nil {
			return message, errors.Join(err, q.DeleteChatMessage(ctx, message.ID))
		}
	}
	return message, nil
}

// announceChatMessage sends the stored message to the listeners, and its unread count when the author changes it.
func (e *Engine) announceChatMessage(ctx context.Context, key ChatKey, author string, message store.ChatMessage) error {
	if author == researcherAuthor || author == operatorAuthor || author == curatorAuthor || author == approvalAuthor || author == actionAuthor || author == questionAuthor || author == changelogAuthor {
		return nil
	}
	e.publish(Change{Message: &message})
	if author == ownerAuthor || author == eventAuthor || author == recordAuthor {
		return nil
	}
	return e.publishUnread(ctx, key)
}

// Record is the record line about an action. Chats are the chats that get the line. A Record with no chat tells that the
// action changed nothing.
type Record struct {
	Chats []ChatKey
	Text  string
	Links []ChatLink
}

func recordIn(text string, chats ...ChatKey) Record {
	return Record{Chats: chats, Text: text}
}

// withLinks gives record with links, each of which covers a part of its text.
func (r Record) withLinks(links ...ChatLink) Record {
	r.Links = links
	return r
}

// organizationRecord is a Record for the chat of each organization.
func (e *Engine) organizationRecord(text string) Record {
	record := Record{Text: text}
	for _, organization := range e.github.Organizations() {
		record.Chats = append(record.Chats, ChatKey{Organization: organization})
	}
	return record
}

// AddRecord adds the line of record to each chat of record, after its action succeeded. It is the only write of a Record
// message. No agent gets the line. A failed write only goes to the log, because the action has succeeded.
func (e *Engine) AddRecord(ctx context.Context, record Record) {
	ctx = context.WithoutCancel(ctx)
	for _, key := range record.Chats {
		message, err := e.storeChatMessageRow(ctx, e.queries, key, recordAuthor, record.Text, "", "", nil, nil, false, 0, false, record.Links)
		if err == nil {
			err = e.announceChatMessage(ctx, key, recordAuthor, message)
		}
		if err != nil {
			log.Printf("add a record to the chat of %s #%d: %v", key.Repository, key.Workstream, err)
		}
	}
}

func (e *Engine) publishUnread(ctx context.Context, key ChatKey) error {
	count, err := e.queries.CountUnread(ctx, store.CountUnreadParams{Organization: key.Organization, Repository: key.Repository, Workstream: key.Workstream})
	if err != nil {
		return err
	}
	e.publish(Change{Unread: &Unread{key, count}})
	return nil
}

// SendChat adds the message text of the Owner with its images, Inbox items and selections to the chat, and gives it to the agent of the chat. It
// starts the agent when none runs. The text can be empty when the message has an image, an Inbox item or a selection. When a message has the
// browserID already, it does nothing. voice tells that the message came from a voice recording, and voiceSeconds is the
// length of the recording in seconds.
func (e *Engine) SendChat(ctx context.Context, key ChatKey, browserID, text string, images []Image, inboxItems []ChatInboxItem, selections []ChatSelection, voice bool, voiceSeconds int64) error {
	if !slices.Contains(e.github.Organizations(), key.Organization) {
		return refuse("Mobius has no repository in the organization \"%s\".", key.Organization)
	}
	if text == "" && len(images) == 0 && len(inboxItems) == 0 && len(selections) == 0 {
		return refuse("A message must have text, an image or an Inbox item.")
	}
	return e.postChat(ctx, key, ownerAuthor, browserID, text, images, inboxItems, selections, voice, voiceSeconds)
}

// postChat adds the message text of author with its images to the chat, and gives it to the agent of the chat. It
// starts the agent when none runs. A message that has images is not added when Mobius cannot keep them. A message
// with a browserID that another message has is not added, and its images are removed.
func (e *Engine) postChat(ctx context.Context, key ChatKey, author, browserID, text string, images []Image, inboxItems []ChatInboxItem, selections []ChatSelection, voice bool, voiceSeconds int64) error {
	if e.sealed() {
		return refuse("Mobius restarts for an upgrade. Send the message after the restart.")
	}
	return e.storeChat(ctx, key, author, browserID, text, images, inboxItems, selections, voice, voiceSeconds)
}

// postApproval adds the message text of the Approval author with the attachments to the chat. While Mobius is sealed, it
// only stores the message, and the restart gives it to the agent.
func (e *Engine) postApproval(ctx context.Context, key ChatKey, text string, attachments Attachments) error {
	return e.storeChat(ctx, key, approvalAuthor, "", text, attachments.Images, attachments.InboxItems, attachments.Selections, attachments.Voice, attachments.VoiceSeconds)
}

func (e *Engine) storeChat(ctx context.Context, key ChatKey, author, browserID, text string, images []Image, inboxItems []ChatInboxItem, selections []ChatSelection, voice bool, voiceSeconds int64) error {
	var saved string
	if len(images) > 0 {
		var err error
		if saved, err = e.saveImages(images); err != nil {
			return err
		}
	}
	e.chatOrder.Lock()
	defer e.chatOrder.Unlock()
	earlier, err := e.earlierMessages(ctx, key.Organization, key.Repository, key)
	var message store.ChatMessage
	if err == nil {
		message, err = e.addChatMessage(ctx, key, author, text, saved, browserID, inboxItems, selections, voice, voiceSeconds)
	}
	if err != nil {
		if saved != "" {
			_ = os.RemoveAll(saved)
		}
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		return err
	}
	if author == approvalAuthor && e.sealed() {
		e.sealedApprovals[key] = append(e.sealedApprovals[key], item{message: &message})
		return nil
	}
	e.handedChats[key] = true
	e.give(key, false, append(earlier[key], item{message: &message})...)
	return nil
}

func isOwnerMessage(i item) bool {
	return i.message != nil && i.message.Author == ownerAuthor
}

// afterOwnerMessages returns the index after the last message of the Owner in queue.
func afterOwnerMessages(queue []item) int {
	for index := len(queue); index > 0; index-- {
		if isOwnerMessage(queue[index-1]) {
			return index
		}
	}
	return 0
}

// afterCIEvents returns the index after the last message of the Owner or CI fix event in queue.
func afterCIEvents(queue []item) int {
	for index := len(queue); index > 0; index-- {
		if isOwnerMessage(queue[index-1]) || queue[index-1].ci {
			return index
		}
	}
	return 0
}

// give gives the items to the chat of key, and starts the chat when none runs. A new chat gets the messages of the
// chat that wait after a failure first. A running chat puts a message of the Owner after its earlier messages of the
// Owner, and a CI fix event after the messages of the Owner and the earlier CI fix events. tracked tells that the drain counts the first session of a new chat from a
// tryTrack of the caller. The caller holds e.chatOrder.
func (e *Engine) give(key ChatKey, tracked bool, items ...item) {
	e.chatsMu.Lock()
	_, ok := e.chats[key]
	e.chatsMu.Unlock()
	if !ok {
		waiting, err := e.waitingMessages(context.Background(), key)
		if err != nil {
			log.Printf("read the waiting messages of the chat %v: %v", key, err)
		}
		items = appendWaiting(waiting, items)
	}
	e.chatsMu.Lock()
	c, ok := e.chats[key]
	var agent *Agent
	if ok {
		for _, queued := range items {
			switch {
			case isOwnerMessage(queued):
				c.queue = slices.Insert(c.queue, afterOwnerMessages(c.queue), queued)
			case queued.ci:
				c.queue = slices.Insert(c.queue, afterCIEvents(c.queue), queued)
			default:
				c.queue = append(c.queue, queued)
			}
		}
		c.writing = true
		agent = c.agent
		c.notify()
		if tracked {
			e.untrack()
		}
	} else {
		ctx, halt := context.WithCancel(context.Background())
		c = &chat{key: key, ctx: ctx, halt: halt, wake: make(chan struct{}, 1), done: make(chan struct{}), first: items[0], queue: items[1:], writing: true, tracked: tracked}
		c.wait, c.stopWait = context.WithCancel(ctx)
		e.chats[key] = c
		go e.runChat(c)
	}
	state := c.state()
	e.chatsMu.Unlock()
	if slices.ContainsFunc(items, func(queued item) bool { return queued.ci }) {
		e.WakeQueue()
	}
	e.publish(Change{Chat: &state})
	e.publishSession(agent)
}

// appendWaiting puts the waiting messages before items and keeps each message one time, in the order of waiting and
// then items.
func appendWaiting(waiting, items []item) []item {
	seen := map[int64]bool{}
	result := make([]item, 0, len(waiting)+len(items))
	for _, queued := range append(slices.Clone(waiting), items...) {
		if queued.message != nil {
			if seen[queued.message.ID] {
				continue
			}
			seen[queued.message.ID] = true
		}
		result = append(result, queued)
	}
	return result
}

// publishSession sends the session of agent, so the clients read its working state again. It does nothing for nil.
func (e *Engine) publishSession(agent *Agent) {
	if agent == nil {
		return
	}
	session, err := e.queries.GetSession(context.Background(), agent.id)
	if err != nil {
		log.Printf("read the chat session %d: %v", agent.id, err)
		return
	}
	e.publish(Change{Node: new(e.node(session))})
}

// addLeadEvent adds an event of kind about the issue for the Lead of the Workstream, with its entry in the chat, and
// gives the ready events to the Lead. Each of links covers a part of the first line of text.
func (e *Engine) addLeadEvent(ctx context.Context, repository string, workstream int64, issueRepository string, issue sql.NullInt64, kind, text string, links ...ChatLink) error {
	_, err := e.addLeadEventAt(ctx, repository, workstream, issueRepository, issue, kind, text, now(), commentRef{}, links...)
	return err
}

// commentRef names a conversation comment or a review comment. The zero value names no comment.
type commentRef struct {
	id     int64
	review bool
}

// addCommentLeadEvent adds an event like addLeadEvent. The event keeps comment, so the turn of the event can add its
// reaction to the comment.
func (e *Engine) addCommentLeadEvent(ctx context.Context, repository string, workstream int64, issueRepository string, issue sql.NullInt64, kind, text string, comment commentRef, links ...ChatLink) error {
	_, err := e.addLeadEventAt(ctx, repository, workstream, issueRepository, issue, kind, text, now(), comment, links...)
	return err
}

// addLeadEventAt adds an event like addCommentLeadEvent, with the time at as its time. It gives the id of the new
// event, which is not zero when the event exists, also when the error is not nil.
func (e *Engine) addLeadEventAt(ctx context.Context, repository string, workstream int64, issueRepository string, issue sql.NullInt64, kind, text, at string, comment commentRef, links ...ChatLink) (int64, error) {
	e.chatOrder.Lock()
	defer e.chatOrder.Unlock()
	message, id, err := e.storeLeadEvent(ctx, e.queries, repository, workstream, issueRepository, issue, kind, text, at, comment, links)
	if err != nil {
		return id, err
	}
	if err := e.announceChatMessage(ctx, leadChat(repository, workstream), eventAuthor, message); err != nil {
		return id, err
	}
	return id, e.sendEvents(ctx, repository, workstream)
}

// addLeadEventWith adds an event like addLeadEvent, and runs write in the same transaction. When write or a write of
// the event fails, Mobius keeps no write. The listeners and the Lead get the event after the commit.
func (e *Engine) addLeadEventWith(ctx context.Context, repository string, workstream int64, issueRepository string, issue sql.NullInt64, kind, text string, links []ChatLink, write func(*store.Queries) error) error {
	e.chatOrder.Lock()
	defer e.chatOrder.Unlock()
	var message store.ChatMessage
	err := e.inTx(ctx, func(q *store.Queries) error {
		if err := write(q); err != nil {
			return err
		}
		var err error
		message, _, err = e.storeLeadEvent(ctx, q, repository, workstream, issueRepository, issue, kind, text, now(), commentRef{}, links)
		return err
	})
	if err != nil {
		return err
	}
	if err := e.announceChatMessage(ctx, leadChat(repository, workstream), eventAuthor, message); err != nil {
		return err
	}
	return e.sendEvents(ctx, repository, workstream)
}

// storeLeadEvent writes the chat message and the row of a Lead event with q, and gives them. The caller holds
// e.chatOrder.
func (e *Engine) storeLeadEvent(ctx context.Context, q *store.Queries, repository string, workstream int64, issueRepository string, issue sql.NullInt64, kind, text, at string, comment commentRef, links []ChatLink) (store.ChatMessage, int64, error) {
	message, err := e.storeChatMessageRow(ctx, q, leadChat(repository, workstream), eventAuthor, text, "", "", nil, nil, false, 0, false, links)
	if err != nil {
		return message, 0, err
	}
	id, err := q.AddLeadEvent(ctx, store.AddLeadEventParams{
		Repository:      repository,
		Workstream:      workstream,
		IssueRepository: issueRepository,
		Issue:           issue,
		Kind:            kind,
		Payload:         text,
		Time:            at,
		ChatMessage:     sql.NullInt64{Int64: message.ID, Valid: true},
		Comment:         sql.NullInt64{Int64: comment.id, Valid: comment.id != 0},
		Review:          sql.NullBool{Bool: comment.review, Valid: comment.id != 0},
	})
	return message, id, err
}

// wakeEvents gives the ready events of the Workstream to its Lead.
func (e *Engine) wakeEvents(ctx context.Context, repository string, workstream int64) error {
	e.chatOrder.Lock()
	defer e.chatOrder.Unlock()
	return e.sendEvents(ctx, repository, workstream)
}

// wakeAllEvents gives the ready events of each Workstream to its Lead.
func (e *Engine) wakeAllEvents(ctx context.Context) error {
	waiting, err := e.queries.ListWaitingLeadWorkstreams(ctx)
	if err != nil {
		return err
	}
	for _, workstream := range waiting {
		if err := e.wakeEvents(ctx, workstream.Repository, workstream.Workstream); err != nil {
			return err
		}
	}
	return nil
}

// sendEvents gives each ready non-quiet event of the Workstream to its Lead. A quiet event starts no turn, so it stays
// ready for the next prompt. A Lead that already has an event skips the copy at its turn. The drain holds each new
// Lead, so the events of a Workstream with no Lead stay undelivered. The caller holds e.chatOrder.
func (e *Engine) sendEvents(ctx context.Context, repository string, workstream int64) error {
	events, err := e.queries.ListReadyLeadEvents(ctx, store.ListReadyLeadEventsParams{Repository: repository, Workstream: workstream})
	if err != nil || len(events) == 0 {
		return err
	}
	items, err := e.eventItems(ctx, slices.DeleteFunc(events, isQuietEvent))
	if err != nil || len(items) == 0 {
		return err
	}
	key := leadChat(repository, workstream)
	e.chatsMu.Lock()
	_, running := e.chats[key]
	e.chatsMu.Unlock()
	if !running && !e.tryTrack(chatRole) {
		return nil
	}
	e.give(key, !running, items...)
	return nil
}

// giveEarlierMessages gives the messages of the Owner that the earlier run of the server stored and did not deliver
// to the chats of organization and repository that no message of this run reached, in the order of their ids. Like
// postChat, it does not wait for the drain.
func (e *Engine) giveEarlierMessages(ctx context.Context, organization, repository string) error {
	e.chatOrder.Lock()
	defer e.chatOrder.Unlock()
	chats, err := e.earlierMessages(ctx, organization, repository, ChatKey{})
	if err != nil {
		return err
	}
	for key, items := range chats {
		e.handedChats[key] = true
		e.give(key, false, items...)
	}
	return nil
}

// earlierMessages lists the undelivered messages of the Owner that the earlier run of the server stored in the chats
// of organization and repository, for each chat whose messages the poll or postChat did not give yet. A message with
// no browser id is from before the browser ids, so the agent does not get it again. It lists only the chat of only,
// unless only is the zero value. The caller holds e.chatOrder.
func (e *Engine) earlierMessages(ctx context.Context, organization, repository string, only ChatKey) (map[ChatKey][]item, error) {
	messages, err := e.queries.ListUndeliveredOwnerMessages(ctx, store.ListUndeliveredOwnerMessagesParams{Organization: organization, Repository: repository, ID: e.earlierMessage})
	if err != nil {
		return nil, err
	}
	chats := map[ChatKey][]item{}
	for _, message := range messages {
		key := ChatKey{message.Organization, message.Repository, message.Workstream}
		if !e.handedChats[key] && (only == ChatKey{} || key == only) {
			chats[key] = append(chats[key], item{message: &message})
		}
	}
	return chats, nil
}

// waitingMessages lists the messages of the chat that wait after a failure, in the order of their ids.
func (e *Engine) waitingMessages(ctx context.Context, key ChatKey) ([]item, error) {
	messages, err := e.queries.ListFailedChatMessages(ctx, store.ListFailedChatMessagesParams{
		Organization: key.Organization,
		Repository:   key.Repository,
		Workstream:   key.Workstream,
	})
	if err != nil {
		return nil, err
	}
	items := make([]item, 0, len(messages))
	for _, message := range messages {
		items = append(items, item{message: &message})
	}
	return items, nil
}

// messageCancelled tells if "Send again" cancelled the message. A cancelled message gets no turn.
func (e *Engine) messageCancelled(ctx context.Context, id int64) (bool, error) {
	message, err := e.queries.GetChatMessage(ctx, id)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return message.CancelledAt.Valid, nil
}

// forgetChatMessage removes the message from the running chat of key before its turn, so "Send again" gives the text
// only through the copy. While the session waits for its start, the next item takes its place. With no next item, the
// chat ends.
func (e *Engine) forgetChatMessage(key ChatKey, id int64) {
	e.chatsMu.Lock()
	defer e.chatsMu.Unlock()
	c, ok := e.chats[key]
	if !ok {
		return
	}
	if c.stopWait != nil && c.first.message != nil && c.first.message.ID == id {
		if len(c.queue) > 0 {
			c.first, c.queue = c.queue[0], c.queue[1:]
			e.WakeQueue()
		} else {
			delete(e.chats, key)
			c.stopWait()
			c.first = item{}
		}
	}
	c.queue = slices.DeleteFunc(c.queue, func(queued item) bool {
		return queued.message != nil && queued.message.ID == id
	})
	c.notify()
}

// StopChat stops the turn of the chat that answers a message of the Owner. A turn for an event goes on, and a stop
// drops each queued message of the Owner. A chat whose session waits for its slot drops its first message, and it
// ends when no later item waits. A chat whose session has not started its first prompt yet ends, stops any waiting
// messages of the Owner and leaves any event for a later session.
func (e *Engine) StopChat(ctx context.Context, key ChatKey) error {
	e.chatsMu.Lock()
	c, ok := e.chats[key]
	if !ok {
		e.chatsMu.Unlock()
		return nil
	}
	var err error
	switch {
	case c.stopWait != nil && c.first.event != nil:
		err = e.dropQueuedOwnerMessages(ctx, c)
	case c.stopWait != nil && len(c.queue) > 0:
		dropped := c.first
		c.first, c.queue = c.queue[0], c.queue[1:]
		err = e.stopMessage(ctx, dropped.message)
	case c.stopWait != nil:
		delete(e.chats, key)
		c.stopWait()
		err = e.stopMessage(ctx, c.first.message)
	case !c.prompted:
		delete(e.chats, key)
		c.halt()
		var errs []error
		if c.first.message != nil {
			errs = append(errs, e.stopMessage(ctx, c.first.message))
		}
		errs = append(errs, e.dropQueuedOwnerMessages(ctx, c))
		err = errors.Join(errs...)
	case !c.stoppable:
		err = e.dropQueuedOwnerMessages(ctx, c)
	default:
		err = c.agent.stop(ctx)
	}
	stoppedWriting := c.writing && c.closing && len(c.queue) == 0
	if stoppedWriting {
		c.writing = false
	}
	state := c.state()
	ended := e.chats[key] != c
	e.chatsMu.Unlock()
	if !ended {
		e.publish(Change{Chat: &state})
	}
	if stoppedWriting {
		e.publishSession(c.agent)
	}
	return err
}

// dropQueuedOwnerMessages removes each message of the Owner from the queue of c and stops it. It wakes idle, because
// the chat loop can wait there with a queue that is now empty. The caller holds e.chatsMu.
func (e *Engine) dropQueuedOwnerMessages(ctx context.Context, c *chat) error {
	var errs []error
	c.notify()
	c.queue = slices.DeleteFunc(c.queue, func(queued item) bool {
		if !isOwnerMessage(queued) {
			return false
		}
		errs = append(errs, e.stopMessage(ctx, queued.message))
		return true
	})
	return errors.Join(errs...)
}

// stopMessage sets the stop time of a message of the Owner that a stop dropped before its turn, and sends the
// message to the listeners. A message that has a delivery time stays unmarked.
func (e *Engine) stopMessage(ctx context.Context, message *store.ChatMessage) error {
	if message.Author != ownerAuthor {
		return nil
	}
	stopped, err := e.queries.StopChatMessage(ctx, store.StopChatMessageParams{StoppedAt: sql.NullString{String: now(), Valid: true}, ID: message.ID})
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	e.publish(Change{Message: &stopped})
	return nil
}

// stopLead ends the Lead chat of the Workstream, its Researchers and its Operators at once.
func (e *Engine) stopLead(repository string, workstream int64) {
	ctx, cancel := context.WithTimeout(context.Background(), bunCloseTimeout)
	defer cancel()
	if err := e.stopResearchers(ctx, repository, workstream); err != nil {
		log.Printf("stop the Researchers of %s#%d: %v", repository, workstream, err)
	}
	if err := e.stopOperators(ctx, repository, workstream); err != nil {
		log.Printf("stop the Operators of %s#%d: %v", repository, workstream, err)
	}
	key := leadChat(repository, workstream)
	e.chatsMu.Lock()
	defer e.chatsMu.Unlock()
	if c, ok := e.chats[key]; ok {
		delete(e.chats, key)
		c.halt()
		e.dropWaitingMessages(c)
	}
}

// dropWaitingMessages stops each message of the Owner that a chat which ends for good did not take: its first
// message and its queued messages. A restart of Mobius gives such a message again only when the chat ends in a
// drain. The caller holds e.chatsMu.
func (e *Engine) dropWaitingMessages(c *chat) {
	ctx := context.Background()
	if c.first.message != nil {
		if err := e.stopMessage(ctx, c.first.message); err != nil {
			log.Printf("stop the first message of the chat %v: %v", c.key, err)
		}
	}
	if err := e.dropQueuedOwnerMessages(ctx, c); err != nil {
		log.Printf("stop the queued messages of the chat %v: %v", c.key, err)
	}
}

// stopAgents ends each chat and each Triager at once, and waits for their ends.
func (e *Engine) stopAgents() {
	var done []chan struct{}
	e.chatsMu.Lock()
	for key, c := range e.chats {
		delete(e.chats, key)
		c.halt()
		done = append(done, c.done)
	}
	e.chatsMu.Unlock()
	e.triagesMu.Lock()
	for _, triage := range e.triages {
		triage.stop()
		done = append(done, triage.done)
	}
	e.triagesMu.Unlock()
	for _, ch := range done {
		<-ch
	}
}

// hasLead tells if the Workstream has a Lead chat.
func (e *Engine) hasLead(repository string, workstream int64) bool {
	e.chatsMu.Lock()
	defer e.chatsMu.Unlock()
	_, ok := e.chats[leadChat(repository, workstream)]
	return ok
}

// closeChats asks each chat to close when its work ends. A Lead saves its memory before the close.
func (e *Engine) closeChats() {
	e.chatsMu.Lock()
	defer e.chatsMu.Unlock()
	for _, c := range e.chats {
		c.notify()
	}
}

// ChatView gives the page of the chat of key with the messages before the message id before, or with the newest
// messages when before is 0.
func (e *Engine) ChatView(ctx context.Context, key ChatKey, before int64) (ChatView, error) {
	if before == 0 {
		before = math.MaxInt64
	}
	// One more message than the page tells if older messages exist.
	messages, err := e.queries.ListChatMessagesPage(ctx, store.ListChatMessagesPageParams{Organization: key.Organization, Repository: key.Repository, Workstream: key.Workstream, ID: before, Limit: chatPageSize + 1})
	if err != nil {
		return ChatView{}, err
	}
	// The Harness is only a label of the view, so the view shows the Harness of config.toml when the Roles are not readable.
	roles, err := e.mergedRoles(ctx)
	if err != nil {
		log.Printf("read the Roles for the chat view: %v", err)
		roles = e.config.Roles
	}
	view := ChatView{Older: len(messages) > chatPageSize, Harness: roles.Lead.Harness}
	if view.Older {
		messages = messages[:chatPageSize]
	}
	slices.Reverse(messages)
	view.Messages = messages
	if key.Workstream == 0 {
		view.Harness = roles.Coordinator.Harness
	}
	e.chatsMu.Lock()
	if c, ok := e.chats[key]; ok {
		state := c.state()
		view.Writing, view.Stoppable = state.Writing, state.Stoppable
	}
	e.chatsMu.Unlock()
	view.PausedUntil, err = e.ChatPausedUntil(ctx, key)
	return view, err
}

// ChatPausedUntil gives the end of the usage-limit pause that the agent of the chat of key waits for, or nil when the
// agent does not wait for a pause.
func (e *Engine) ChatPausedUntil(ctx context.Context, key ChatKey) (*time.Time, error) {
	e.chatsMu.Lock()
	var agent *Agent
	if c, ok := e.chats[key]; ok {
		agent = c.agent
	}
	e.chatsMu.Unlock()
	if agent == nil {
		return nil, nil
	}
	session, err := e.queries.GetSession(ctx, agent.id)
	if err != nil {
		return nil, err
	}
	return e.PausedUntil(ctx, session)
}

// publishChat sends the state of the chat of a, so the clients read its pause again. It does nothing for a session
// that is not of a chat.
func (e *Engine) publishChat(a *Agent) {
	if a.spec.Role != LeadRole && a.spec.Role != CoordinatorRole {
		return
	}
	key := ChatKey{a.spec.Organization, a.spec.Repository, a.spec.Workstream}
	e.chatsMu.Lock()
	state := ChatState{Key: key}
	if c, ok := e.chats[key]; ok {
		state = c.state()
	}
	e.chatsMu.Unlock()
	e.publish(Change{Chat: &state})
}

// SeeChat records that the Owner saw the messages of the chat up to the message id.
func (e *Engine) SeeChat(ctx context.Context, key ChatKey, message int64) error {
	err := e.queries.SetChatSeen(ctx, store.SetChatSeenParams{Organization: key.Organization, Repository: key.Repository, Workstream: key.Workstream, Message: message})
	if err != nil {
		return err
	}
	return e.publishUnread(ctx, key)
}

// UnreadChats gives each chat with unread messages.
func (e *Engine) UnreadChats(ctx context.Context) ([]Unread, error) {
	rows, err := e.queries.ListUnread(ctx)
	if err != nil {
		return nil, err
	}
	unread := make([]Unread, 0, len(rows))
	for _, row := range rows {
		unread = append(unread, Unread{ChatKey{row.Organization, row.Repository, row.Workstream}, row.Count})
	}
	return unread, nil
}

// runChat runs the sessions of the chat. After a failure, a new session gets the item of the failed turn or start as
// its first item, at most maxCrashes times. A crash on a full context does not count. The loss of the network does not
// count too: it starts the network pause, and the new session waits for its end.
func (e *Engine) runChat(c *chat) {
	defer close(c.done)
	background := context.Background()
	crashes := 0
	spec, err := e.chatSpec(c.key)
	spec.Tracked = c.tracked
	if err != nil {
		if c.tracked {
			e.untrack()
		}
		e.failChat(c, err.Error(), false)
		return
	}
	for {
		e.chatsMu.Lock()
		wait := c.wait
		spec.CIFix = c.first.ci
		e.chatsMu.Unlock()
		a, err := e.Start(wait, spec)
		spec.Tracked = false
		e.chatsMu.Lock()
		stopWait := c.stopWait
		c.stopWait = nil
		c.agent = a
		first := c.first
		started := c.state()
		e.chatsMu.Unlock()
		stopped := wait.Err() != nil
		stopWait()
		if stopped {
			if err == nil {
				if err := a.End(background, "stopped"); err != nil {
					log.Printf("end the chat session %d: %v", a.ID(), err)
				}
			}
			e.finishChat(c, "")
			return
		}
		if err != nil {
			log.Printf("start the chat session of %s %d: %v", c.key.Repository, c.key.Workstream, err)
			if Refused(err) {
				e.failChat(c, err.Error(), false)
				return
			}
			if !contextError(err) {
				crashes++
			}
			e.chatsMu.Lock()
			if crashes <= maxCrashes {
				c.wait, c.stopWait = context.WithCancel(c.ctx)
			}
			e.chatsMu.Unlock()
			if crashes <= maxCrashes {
				continue
			}
			e.failChat(c, err.Error(), false)
			return
		}
		e.publish(Change{Chat: &started})
		err = e.chat(c, a, first)
		if err == nil || c.ctx.Err() != nil {
			reason := "idle"
			if c.ctx.Err() != nil {
				reason = "stopped"
				e.finishChat(c, "")
			}
			if err := a.End(background, reason); err != nil {
				log.Printf("end the chat session %d: %v", a.ID(), err)
			}
			return
		}
		if errors.Is(err, errMoved) {
			if err := a.End(background, "moved"); err != nil {
				log.Printf("end the chat session %d: %v", a.ID(), err)
			}
			if e.moveChat(c) {
				continue
			}
			return
		}
		var stepErr *chatStepError
		if errors.As(err, &stepErr) {
			log.Printf("prepare the first prompt of the chat %v in session %d at step %s: %v", c.key, a.ID(), stepErr.step, stepErr.err)
		}
		var failure error
		if errors.Is(err, errHung) {
			failure = errors.Join(err, a.endHung(background))
			crashes = maxCrashes + 1
		} else {
			failure = a.Fail(background, err)
			lost, lostErr := e.lostNetwork(background, err)
			if lostErr != nil {
				log.Printf("start the network pause after the chat session %d failed: %v", a.ID(), lostErr)
			}
			if !lost && !contextError(err) {
				crashes++
			}
		}
		e.chatsMu.Lock()
		current := c.current
		c.current = nil
		if current != nil {
			c.first = *current
			c.prompted = false
			if crashes <= maxCrashes {
				c.wait, c.stopWait = context.WithCancel(c.ctx)
			}
		}
		e.chatsMu.Unlock()
		if current != nil && crashes <= maxCrashes {
			continue
		}
		// A failure with no item of a turn must leave the ready events for a new session. So must a failure after the
		// subscription error of Claude Code: the Lead never read the events.
		e.failChat(c, failure.Error(), current != nil && !a.endedWithSubscriptionError())
		return
	}
}

// moveChat prepares the next session of the chat after the session ended with the reason "moved". The item of the
// turn that ran, or else the first queued item, is the first item of the next session, and moveChat gives true. The
// turn of a moved session with no item, the memory save turn or the wait turn for a background task, is lost: with no
// queued item the chat closes as at an idle end, and moveChat gives false.
func (e *Engine) moveChat(c *chat) bool {
	e.chatsMu.Lock()
	defer e.chatsMu.Unlock()
	current := c.current
	c.current, c.held, c.closing, c.prompted = nil, false, false, false
	switch {
	case current != nil:
		c.first = *current
	case len(c.queue) > 0:
		c.first, c.queue = c.queue[0], c.queue[1:]
	default:
		if e.chats[c.key] == c {
			delete(e.chats, c.key)
		}
		return false
	}
	c.wait, c.stopWait = context.WithCancel(c.ctx)
	return true
}

// chatSpec gives the session of the chat of key. It makes the directory of a Coordinator or of a Lead.
func (e *Engine) chatSpec(key ChatKey) (OpenRequest, error) {
	if key.Workstream == 0 {
		dir := coordinatorDir(e.config.DataDir, key.Organization)
		return OpenRequest{Role: CoordinatorRole, Organization: key.Organization, Dir: dir}, os.MkdirAll(dir, 0o750)
	}
	dir := leadDir(e.config.DataDir, key.Repository, key.Workstream)
	spec := OpenRequest{Role: LeadRole, Organization: key.Organization, Repository: key.Repository, Workstream: key.Workstream, Dir: dir}
	return spec, os.MkdirAll(dir, 0o750)
}

// coordinatorDir gives the directory of the Coordinator of the organization. The directory keeps the memory of the
// Coordinator.
func coordinatorDir(dataDir, organization string) string {
	return filepath.Join(dataDir, "coordinators", organization)
}

// leadDir gives the directory of the Lead of the Workstream. The directory keeps the memory of the Lead.
func leadDir(dataDir, repository string, workstream int64) string {
	return filepath.Join(dataDir, "leads", repository, strconv.FormatInt(workstream, 10))
}

// contextError tells if err of a turn is a full context of the agent. Then a new session starts with a new first
// prompt, and the crash does not count.
func contextError(err error) bool {
	text := strings.ToLower(err.Error())
	return strings.Contains(text, "prompt is too long") || strings.Contains(text, "context window") || strings.Contains(text, "context length")
}

// finishChat removes the chat, and sends its end with the error of its last session.
func (e *Engine) finishChat(c *chat, failure string) {
	e.chatsMu.Lock()
	if e.chats[c.key] == c {
		delete(e.chats, c.key)
	}
	e.chatsMu.Unlock()
	e.publish(Change{Chat: &ChatState{Key: c.key, Error: failure}})
}

// failChat keeps each message of the chat that the agent did not get after the last failed try, adds one Inbox item
// for each, and ends the chat. It sets no stop time: the message waits for the next try. A failed event of a turn
// counts as delivered. A failure with no item of a turn, for example the save turn of an idle close, takes no event:
// the ready events of the Workstream wait for a new session.
func (e *Engine) failChat(c *chat, failure string, failedEvent bool) {
	ctx := context.Background()
	e.chatOrder.Lock()
	defer e.chatOrder.Unlock()
	e.chatsMu.Lock()
	first := c.first
	queue := slices.Clone(c.queue)
	c.current = nil
	if e.chats[c.key] == c {
		delete(e.chats, c.key)
	}
	e.chatsMu.Unlock()
	switch {
	case first.event != nil && failedEvent:
		if err := e.leadFailed(ctx, first); err != nil {
			log.Printf("mark the failed events of the chat %v as delivered: %v", c.key, err)
		}
	case first.event == nil:
		e.failMessage(ctx, first.message)
	}
	for _, queued := range queue {
		if isOwnerMessage(queued) {
			e.failMessage(ctx, queued.message)
		}
	}
	e.publish(Change{Chat: &ChatState{Key: c.key, Error: failure}})
}

// failMessage keeps the message as not delivered after the last failed try, sends it to the listeners, and adds one
// Inbox item for it unless it has an open item.
func (e *Engine) failMessage(ctx context.Context, message *store.ChatMessage) {
	if message == nil || message.Author != ownerAuthor && message.Author != approvalAuthor {
		return
	}
	failed, err := e.queries.FailChatMessage(ctx, store.FailChatMessageParams{
		FailedAt: sql.NullString{String: e.timeNow().UTC().Format(time.RFC3339Nano), Valid: true},
		ID:       message.ID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return
	}
	if err != nil {
		log.Printf("mark the failed message %d: %v", message.ID, err)
		return
	}
	if failed.Author != approvalAuthor {
		e.publish(Change{Message: &failed})
	}
	if err := e.addFailedItem(ctx, failed); err != nil {
		log.Printf("add the failed item of the message %d: %v", message.ID, err)
	}
}

// addFailedItem adds the Inbox item of a message that the agent did not get, unless the message has an open item.
func (e *Engine) addFailedItem(ctx context.Context, message store.ChatMessage) error {
	_, err := e.queries.GetOpenFailedItemOfMessage(ctx, sql.NullInt64{Int64: message.ID, Valid: true})
	if err == nil {
		return nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	chat, lead := "Coordinator", false
	if message.Workstream != 0 {
		name, err := e.workstreamName(ctx, message.Repository, message.Workstream)
		if err != nil {
			return err
		}
		chat, lead = "Lead of "+name, true
	}
	title := chat + " did not get your message"
	if start := failedMessageStart(message.Text); start != "" {
		title = fmt.Sprintf("%s did not get: \"%s\"", chat, start)
	}
	reason := "The Coordinator did not get your message"
	if lead {
		reason = "The Lead did not get your message"
	}
	return e.addInboxItem(ctx, store.AddInboxItemParams{
		Kind:                 leadFailedKind,
		Organization:         message.Organization,
		Repository:           message.Repository,
		WorkstreamRepository: message.Repository,
		Workstream:           message.Workstream,
		Issue:                message.Workstream,
		Title:                title,
		Reason:               reason,
		Text:                 message.Text,
		ChatMessage:          sql.NullInt64{Int64: message.ID, Valid: true},
	})
}

// leadFailed marks the ready events of the Workstream as delivered, because the Lead did not take them.
func (e *Engine) leadFailed(ctx context.Context, failed item) error {
	repository, workstream := failed.event.Repository, failed.event.Workstream
	events, err := e.queries.ListReadyLeadEvents(ctx, store.ListReadyLeadEventsParams{Repository: repository, Workstream: workstream})
	if err != nil {
		return err
	}
	return e.inTx(ctx, func(q *store.Queries) error {
		for _, event := range events {
			if err := q.DeliverLeadEvent(ctx, store.DeliverLeadEventParams{DeliveredAt: sql.NullString{String: now(), Valid: true}, ID: event.ID}); err != nil {
				return err
			}
		}
		return nil
	})
}

// chat runs the turns of the session a: first the item first, and then each queued item. When the chat is idle for
// lead_idle_timeout or the drain asks it to close, the Lead saves its memory and the session ends.
func (e *Engine) chat(c *chat, a *Agent, first item) error {
	ctx := c.ctx
	prepCtx, stopPrep := context.WithTimeout(ctx, firstPromptTimeout)
	defer stopPrep()
	quiet, err := e.quietEvents(prepCtx, c.key)
	if err != nil {
		return &chatStepError{step: "quiet events", err: err}
	}
	first, closed, err := e.firstItem(prepCtx, c, first)
	if err != nil {
		return &chatStepError{step: "first item", err: err}
	}
	if closed {
		return nil
	}
	if beforeFirstPrompt != nil {
		if err := beforeFirstPrompt(prepCtx); err != nil {
			return &chatStepError{step: "first prompt", err: err}
		}
	}
	prompt, images, step, err := e.firstPrompt(prepCtx, c.key, a.binding.Harness, first, quiet)
	if err != nil {
		return &chatStepError{step: step, err: err}
	}
	if err := e.itemTurn(prepCtx, stopPrep, c, a, first, prompt, images, quiet); err != nil {
		return err
	}
	var backgroundStart time.Time
	for {
		next, ok := e.next(c)
		if ok {
			var prompt string
			var images []Image
			var quiet []store.LeadEvent
			if next.message != nil {
				prompt, images, err = e.messagePrompt(*next.message)
				if err != nil {
					return err
				}
			} else {
				// The drain holds each event. The event stays undelivered until the drain ends.
				pending, err := e.pending(ctx, next.event)
				if err != nil {
					return err
				}
				if e.draining() || !pending {
					continue
				}
				if stale, err := e.deliverStaleReminder(ctx, next.event); err != nil {
					return err
				} else if stale {
					continue
				}
				files := assetFiles{}
				e.downloadEventAssets(ctx, *next.event, files)
				if prompt, images, err = markPrompt("# Event\n\n"+next.event.Payload, files, nil); err != nil {
					return err
				}
			}
			if quiet, err = e.quietEvents(ctx, c.key); err != nil {
				return err
			}
			prompt = quietEventsText(quiet) + e.leadTurnLines(ctx, c.key, next) + prompt
			if err := e.itemTurn(ctx, nil, c, a, next, prompt, images, quiet); err != nil {
				return err
			}
			continue
		}
		closing, err := e.idle(c)
		if err != nil {
			return err
		}
		if closing && !e.draining() {
			running, err := a.backgroundRunning(c.ctx)
			if err != nil {
				return err
			}
			if running {
				closing, err = e.waitChatBackground(c, a, &backgroundStart)
				if err != nil {
					return err
				}
			}
		}
		if !closing {
			continue
		}
		e.chatsMu.Lock()
		c.closing = true
		e.chatsMu.Unlock()
		if c.key.Workstream != 0 {
			a.setAuthor("")
			a.setSaving(true)
			saveErr := e.turn(c, a, savePrompt, nil, false)
			a.setSaving(false)
			if saveErr != nil {
				return saveErr
			}
			if !e.draining() {
				e.chatsMu.Lock()
				c.closing = false
				e.chatsMu.Unlock()
				if err := e.keepWarm(c, a); err != nil {
					return err
				}
			}
		}
		e.chatsMu.Lock()
		closed := len(c.queue) == 0
		if closed && e.chats[c.key] == c {
			delete(e.chats, c.key)
		}
		c.closing = false
		e.chatsMu.Unlock()
		if closed {
			return nil
		}
	}
}

// next takes the next queued item. With no item, the chat is not writing.
func (e *Engine) next(c *chat) (item, bool) {
	e.chatsMu.Lock()
	if len(c.queue) == 0 {
		e.chatsMu.Unlock()
		e.stopWriting(c)
		return item{}, false
	}
	defer e.chatsMu.Unlock()
	next := c.queue[0]
	c.queue = c.queue[1:]
	return next, true
}

// stopWriting sets writing to false when no item waits.
func (e *Engine) stopWriting(c *chat) {
	e.chatsMu.Lock()
	if len(c.queue) > 0 || !c.writing {
		e.chatsMu.Unlock()
		return
	}
	c.writing = false
	agent := c.agent
	e.chatsMu.Unlock()
	e.publish(Change{Chat: &ChatState{Key: c.key}})
	e.publishSession(agent)
}

// idle waits for a new item, and gives true when the chat must close: after lead_idle_timeout, or at once while
// the drain is on. A stop that drops the queued messages wakes idle, so idle sets writing to false.
func (e *Engine) idle(c *chat) (bool, error) {
	timeout := time.NewTimer(e.config.LeadIdleTimeout)
	defer timeout.Stop()
	for {
		e.chatsMu.Lock()
		queued := len(c.queue) > 0
		e.chatsMu.Unlock()
		if !queued {
			e.stopWriting(c)
		}
		switch {
		case queued:
			return false, nil
		case e.draining():
			return true, nil
		}
		select {
		case <-c.ctx.Done():
			return false, c.ctx.Err()
		case <-timeout.C:
			return true, nil
		case <-c.wake:
		}
	}
}

// keepWarm waits after the save turn. At the end of each warm wait with no item, it runs a ping turn when the
// Workstream has an active task. It returns when an item waits, when the drain starts, when no task is active, or when
// lead_warm_limit ends. The timer also ends the limit when a test fixes e.timeNow.
func (e *Engine) keepWarm(c *chat, a *Agent) error {
	limit := e.timeNow().Add(e.config.LeadWarmLimit)
	limitTimer := time.NewTimer(e.config.LeadWarmLimit)
	defer limitTimer.Stop()
	for {
		timedOut, err := e.warm(c)
		if err != nil || !timedOut || !e.timeNow().Before(limit) {
			return err
		}
		select {
		case <-limitTimer.C:
			return nil
		default:
		}
		active, err := e.queries.HasActiveWorkstreamTask(c.ctx, store.HasActiveWorkstreamTaskParams{WorkstreamRepository: c.key.Repository, Workstream: c.key.Workstream})
		if err != nil || !active {
			return err
		}
		a.setSaving(true)
		err = e.turn(c, a, pingPrompt, nil, false)
		a.setSaving(false)
		if err != nil {
			return err
		}
	}
}

// warm keeps the session open after the save turn, so that the cache of the Harness stays warm. It gives true when
// lead_warm_timeout ends with no item, and false when an item waits or the drain starts. The end time is a wall-clock
// time, because a timer stops while the Mac sleeps. The timer also ends the wait when a test fixes e.timeNow.
func (e *Engine) warm(c *chat) (bool, error) {
	timeout := time.NewTimer(e.config.LeadWarmTimeout)
	defer timeout.Stop()
	end := e.timeNow().Add(e.config.LeadWarmTimeout)
	poll := time.NewTicker(time.Second)
	defer poll.Stop()
	for {
		e.chatsMu.Lock()
		queued := len(c.queue) > 0
		e.chatsMu.Unlock()
		if !queued {
			e.stopWriting(c)
		}
		if queued || e.draining() {
			return false, nil
		}
		if !e.timeNow().Before(end) {
			return true, nil
		}
		select {
		case <-c.ctx.Done():
			return false, c.ctx.Err()
		case <-timeout.C:
			return true, nil
		case <-poll.C:
		case <-c.wake:
		}
	}
}

// pending tells if the event is ready: an earlier turn did not deliver or hold it.
func (e *Engine) pending(ctx context.Context, event *store.LeadEvent) (bool, error) {
	ready, err := e.queries.ListReadyLeadEvents(ctx, store.ListReadyLeadEventsParams{Repository: event.Repository, Workstream: event.Workstream})
	return slices.ContainsFunc(ready, func(other store.LeadEvent) bool { return other.ID == event.ID }), err
}

// deliverStaleReminder marks the event as delivered, and gives true, when it is a dispatch_reminder of a task that is
// not in dispatched. The Lead gets no turn for such an event.
func (e *Engine) deliverStaleReminder(ctx context.Context, event *store.LeadEvent) (bool, error) {
	if event == nil || event.Kind != "dispatch_reminder" {
		return false, nil
	}
	task, err := e.queries.GetLiveTask(ctx, store.GetLiveTaskParams{Repository: event.IssueRepository, Issue: event.Issue.Int64})
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return false, err
	}
	if err == nil && task.State == "dispatched" {
		return false, nil
	}
	return true, e.queries.DeliverLeadEvent(ctx, store.DeliverLeadEventParams{DeliveredAt: sql.NullString{String: now(), Valid: true}, ID: event.ID})
}

// firstItem gives the first item of a new session that needs a turn, and delivers each stale reminder before it.
// With no such item, the chat ends like an idle chat, and firstItem gives true.
func (e *Engine) firstItem(ctx context.Context, c *chat, first item) (item, bool, error) {
	for {
		stale, err := e.deliverStaleReminder(ctx, first.event)
		if err != nil || !stale {
			return first, false, err
		}
		e.stopWriting(c)
		e.chatsMu.Lock()
		if len(c.queue) == 0 {
			if e.chats[c.key] == c {
				delete(e.chats, c.key)
			}
			e.chatsMu.Unlock()
			return first, true, nil
		}
		first, c.queue = c.queue[0], c.queue[1:]
		c.first = first
		e.chatsMu.Unlock()
	}
}

// quietEvents lists the ready quiet events of the Workstream in id order. The drain takes no event, so it gives no
// quiet event.
func (e *Engine) quietEvents(ctx context.Context, key ChatKey) ([]store.LeadEvent, error) {
	if key.Workstream == 0 || e.draining() {
		return nil, nil
	}
	events, err := e.queries.ListReadyLeadEvents(ctx, store.ListReadyLeadEventsParams{Repository: key.Repository, Workstream: key.Workstream})
	if err != nil {
		return nil, err
	}
	return slices.DeleteFunc(events, func(event store.LeadEvent) bool { return !isQuietEvent(event) }), nil
}

// quietEventsText gives the section of a prompt that holds the quiet events, or "" with no event.
func quietEventsText(events []store.LeadEvent) string {
	if len(events) == 0 {
		return ""
	}
	payloads := make([]string, 0, len(events))
	for _, event := range events {
		payloads = append(payloads, event.Payload)
	}
	return quietEventsHeading + "\n\n" + strings.Join(payloads, "\n\n") + "\n\n"
}

// itemTurn runs the turn of the item, and then ends the turn. The reply text of a turn for an event, for an Operator
// message or for a Changelog message goes only to the Transcript, and a stop does not cancel that turn: the Owner
// cannot see it. The Lead uses tell_owner to write to the Owner. The Coordinator uses it only in a turn for a Changelog
// message. After a tell_owner call, the reply text of a turn for a message goes only to the Transcript. quiet holds the
// quiet events of the prompt.
func (e *Engine) itemTurn(ctx context.Context, stopPrep context.CancelFunc, c *chat, a *Agent, current item, prompt string, images []Image, quiet []store.LeadEvent) error {
	if current.message != nil {
		cancelled, err := e.messageCancelled(ctx, current.message.ID)
		if err != nil {
			if stopPrep != nil {
				return &chatStepError{step: "first item", err: err}
			}
			return err
		}
		if cancelled {
			if stopPrep != nil {
				stopPrep()
			}
			return nil
		}
	}
	if stopPrep != nil {
		stopPrep()
	}
	e.chatsMu.Lock()
	c.current = &current
	e.chatsMu.Unlock()
	author := ""
	if current.message != nil && current.message.Author != operatorAuthor && current.message.Author != changelogAuthor {
		author = leadAuthor
		if c.key.Workstream == 0 {
			author = coordinatorAuthor
		}
	}
	a.setAuthor(author)
	if current.event != nil && current.event.Comment.Valid {
		e.launchEventComment(c.ctx, current.event)
	}
	a.setDelivery(0)
	if current.message != nil && (current.message.Author == ownerAuthor || current.message.Author == approvalAuthor) {
		a.setDelivery(current.message.ID)
	}
	turnErr := e.turn(c, a, prompt, images, author != "")
	if turnErr != nil {
		if current.message != nil && (current.message.Author == ownerAuthor || current.message.Author == approvalAuthor) {
			turnErr = errors.Join(turnErr, e.undeliverMessage(c.ctx, current.message.ID))
		}
		return turnErr
	}
	if err := a.deliver(c.ctx); err != nil {
		return err
	}
	return e.endTurn(c, current, quiet)
}

// undeliverMessage clears the delivery time of a message whose turn failed, and sends the message to the listeners,
// unless it is hidden. A message with no delivery time changes nothing.
func (e *Engine) undeliverMessage(ctx context.Context, id int64) error {
	message, err := e.queries.UndeliverChatMessage(ctx, id)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if message.Author != approvalAuthor {
		e.publish(Change{Message: &message})
	}
	return nil
}

// deliverMessage sets the delivery time of a message of the Owner or of an approval, clears its failure time, closes
// its failed items, and sends the message to the listeners, unless it is hidden. A message that has a delivery time
// keeps it.
func (e *Engine) deliverMessage(ctx context.Context, id int64) error {
	message, err := e.queries.DeliverChatMessage(ctx, store.DeliverChatMessageParams{DeliveredAt: sql.NullString{String: now(), Valid: true}, ID: id})
	switch {
	case errors.Is(err, sql.ErrNoRows):
	case err != nil:
		return err
	default:
		if message.Author != approvalAuthor {
			e.publish(Change{Message: &message})
		}
	}
	if err := e.queries.ClearChatMessageFailure(ctx, id); err != nil {
		return err
	}
	items, err := e.queries.ListOpenFailedItemsOfMessage(ctx, sql.NullInt64{Int64: id, Valid: true})
	if err != nil {
		return err
	}
	for _, item := range items {
		if err := e.Dismiss(ctx, item.ID); err != nil {
			return err
		}
	}
	return nil
}

// turn sends prompt and images to the agent and holds until the turn ends. A stop cancels a stoppable turn.
func (e *Engine) turn(c *chat, a *Agent, prompt string, images []Image, stoppable bool) error {
	e.chatsMu.Lock()
	if c.ctx.Err() != nil {
		e.chatsMu.Unlock()
		return c.ctx.Err()
	}
	c.prompted = true
	c.stoppable = stoppable
	started := c.state()
	e.chatsMu.Unlock()
	e.publish(Change{Chat: &started})
	defer func() {
		e.chatsMu.Lock()
		c.stoppable = false
		a.takeStop()
		ended := c.state()
		e.chatsMu.Unlock()
		e.publish(Change{Chat: &ended})
	}()
	return a.Prompt(c.ctx, prompt, images)
}

// endTurn delivers the event of the turn, or holds it when the Lead called hold_event. It also delivers each quiet
// event of the prompt, also when the Lead holds the event of the turn: a quiet event starts no turn of its own. The
// end of a turn for a message of the Owner frees each held event. The freed events and the ready events of their task
// issues go after the queued messages of the Owner and replace their queued copies. Each other queued item keeps its
// place.
func (e *Engine) endTurn(c *chat, current item, quiet []store.LeadEvent) error {
	ctx := c.ctx
	e.chatsMu.Lock()
	held := c.held
	c.current, c.held = nil, false
	e.chatsMu.Unlock()
	for _, event := range quiet {
		if err := e.queries.DeliverLeadEvent(ctx, store.DeliverLeadEventParams{DeliveredAt: sql.NullString{String: now(), Valid: true}, ID: event.ID}); err != nil {
			return err
		}
	}
	switch {
	case current.event != nil && held:
		if err := e.queries.HoldLeadEvent(ctx, store.HoldLeadEventParams{HeldAt: sql.NullString{String: now(), Valid: true}, ID: current.event.ID}); err != nil {
			return err
		}
		return e.tellHold(ctx, c.key, *current.event)
	case current.event != nil:
		return e.queries.DeliverLeadEvent(ctx, store.DeliverLeadEventParams{DeliveredAt: sql.NullString{String: now(), Valid: true}, ID: current.event.ID})
	case current.message.Author != ownerAuthor:
		return nil
	}
	affected, err := e.freeEvents(ctx, c.key.Repository, c.key.Workstream)
	if err != nil || len(affected) == 0 {
		return err
	}
	e.chatsMu.Lock()
	defer e.chatsMu.Unlock()
	c.queueEvents(affected)
	return nil
}

// tellHold tells on the task issue of a held event that the task waits for the Owner. The issue of an open question
// gets no comment, because the question is already there.
func (e *Engine) tellHold(ctx context.Context, key ChatKey, event store.LeadEvent) error {
	if !event.Issue.Valid {
		return nil
	}
	if _, err := e.queries.GetLiveTask(ctx, store.GetLiveTaskParams{Repository: key.Repository, Issue: event.Issue.Int64}); errors.Is(err, sql.ErrNoRows) {
		return nil
	} else if err != nil {
		return err
	}
	items, err := e.queries.ListOpenInboxItems(ctx)
	if err != nil {
		return err
	}
	var question *store.InboxItem
	for _, item := range items {
		if item.Kind == questionKind && item.WorkstreamRepository == key.Repository && item.Workstream == key.Workstream {
			question = &item
		}
	}
	body := "This task waits for a message of the Owner in the Lead chat. The Lead gets the later events of this task after that message."
	if question != nil {
		if question.Issue == event.Issue.Int64 {
			return nil
		}
		body = fmt.Sprintf("This task waits for the answer of the Owner to the question on #%d: %s\n\nThe Lead gets the later events of this task after the answer.", question.Issue, question.Link)
	}
	repository, err := e.repository(key.Repository)
	if err != nil {
		return err
	}
	return e.postComment(ctx, repository, event.Issue.Int64, body)
}

// freeEvents frees each held event of the Workstream. It returns the freed events and the ready events of their task
// issues, the events of CI fix issues first and each group in id order.
func (e *Engine) freeEvents(ctx context.Context, repository string, workstream int64) ([]item, error) {
	freed, err := e.queries.FreeLeadEvents(ctx, store.FreeLeadEventsParams{Repository: repository, Workstream: workstream})
	if err != nil || len(freed) == 0 {
		return nil, err
	}
	ready, err := e.queries.ListReadyLeadEvents(ctx, store.ListReadyLeadEventsParams{Repository: repository, Workstream: workstream})
	if err != nil {
		return nil, err
	}
	return e.eventItems(ctx, slices.DeleteFunc(ready, func(event store.LeadEvent) bool {
		return !slices.ContainsFunc(freed, func(other store.LeadEvent) bool {
			return other.ID == event.ID || other.Issue.Valid && other.Issue == event.Issue
		})
	}))
}

// queueEvents removes the queued copies of the events. It puts the CI fix events after the queued messages of the
// Owner and the queued CI fix events, and then the other events after them. Each other queued item keeps its place.
// The caller holds e.chatsMu.
func (c *chat) queueEvents(events []item) {
	c.queue = slices.DeleteFunc(c.queue, func(queued item) bool {
		return queued.event != nil && slices.ContainsFunc(events, func(other item) bool { return other.event.ID == queued.event.ID })
	})
	var fixes, others []item
	for _, event := range events {
		if event.ci {
			fixes = append(fixes, event)
		} else {
			others = append(others, event)
		}
	}
	c.queue = slices.Insert(c.queue, afterCIEvents(c.queue), fixes...)
	c.queue = slices.Insert(c.queue, afterCIEvents(c.queue), others...)
}

// releaseEvents frees the held events of the Workstream after the Owner answered a question on GitHub. A running Lead
// chat gets them as endTurn gives them. Else a new Lead chat gets the ready events. A hold of the turn that runs is
// not stored yet, so the answer cancels it and endTurn delivers the event. The close of the answered question comes
// before the free, so a hold of the Lead after the free is later than that close.
func (e *Engine) releaseEvents(ctx context.Context, repository string, workstream int64) error {
	source, err := e.repository(repository)
	if err != nil {
		return err
	}
	if err := e.closeInboxItems(ctx, source.FullName); err != nil {
		return err
	}
	e.chatOrder.Lock()
	defer e.chatOrder.Unlock()
	e.chatsMu.Lock()
	if running, ok := e.chats[leadChat(repository, workstream)]; ok {
		running.held = false
	}
	e.chatsMu.Unlock()
	return e.freeAndSend(ctx, repository, workstream)
}

// freeClosedQuestionHolds frees the held events of each Workstream of the repository whose question closed after the
// hold. The Workstream has no open question item, and a question item closed after
// the hold of a held event. A hold that came after the close waits for a message of the Owner. The hold of a Lead turn
// that runs now stays, because it is not stored yet.
func (e *Engine) freeClosedQuestionHolds(ctx context.Context, repository string) error {
	events, err := e.queries.ListHeldLeadEventsWithoutQuestion(ctx, repository)
	if err != nil || len(events) == 0 {
		return err
	}
	items, err := e.queries.ListDismissedQuestionItems(ctx, repository)
	if err != nil {
		return err
	}
	freed := map[int64]bool{}
	for _, event := range events {
		if freed[event.Workstream] {
			continue
		}
		heldAt := event.Time
		if event.HeldAt.Valid {
			heldAt = event.HeldAt.String
		}
		held, err := time.Parse(time.RFC3339Nano, heldAt)
		if err != nil {
			return err
		}
		for _, item := range items {
			closed, err := time.Parse(time.RFC3339Nano, item.DismissedAt.String)
			if err != nil {
				return err
			}
			if item.Workstream == event.Workstream && closed.After(held) {
				freed[event.Workstream] = true
				break
			}
		}
	}
	for workstream := range freed {
		e.chatOrder.Lock()
		err := e.freeAndSend(ctx, repository, workstream)
		e.chatOrder.Unlock()
		if err != nil {
			return err
		}
	}
	return nil
}

// startIdleLeads gives the ready events of each Workstream of the repository that has no running Lead chat to a new
// Lead chat. A Lead chat that ended with a failed start leaves its ready events undelivered. After maxLeadStarts
// failed starts since the oldest ready event, leadFailed takes the events instead.
func (e *Engine) startIdleLeads(ctx context.Context, repository string) error {
	workstreams, err := e.queries.ListWorkstreamsWithReadyLeadEvents(ctx, repository)
	if err != nil {
		return err
	}
	for _, workstream := range workstreams {
		if err := e.startIdleLead(ctx, repository, workstream); err != nil {
			return err
		}
	}
	return nil
}

// retryFailedChats starts the chat of each key with a message that waits after a failure, when the last failure is
// failedRetry old or older. It starts no second chat of a key.
func (e *Engine) retryFailedChats(ctx context.Context, repository, organization string) error {
	last := map[ChatKey]time.Time{}
	add := func(messages []store.ChatMessage) error {
		for _, message := range messages {
			key := ChatKey{message.Organization, message.Repository, message.Workstream}
			at, err := time.Parse(time.RFC3339Nano, message.FailedAt.String)
			if err != nil {
				return err
			}
			if known, ok := last[key]; !ok || at.After(known) {
				last[key] = at
			}
		}
		return nil
	}
	messages, err := e.queries.ListFailedChatMessagesOfRepository(ctx, store.ListFailedChatMessagesOfRepositoryParams{Organization: organization, Repository: repository})
	if err != nil {
		return err
	}
	if err := add(messages); err != nil {
		return err
	}
	coordinator, err := e.queries.ListFailedCoordinatorMessages(ctx, organization)
	if err != nil {
		return err
	}
	if err := add(coordinator); err != nil {
		return err
	}
	for key, at := range last {
		if e.timeNow().Sub(at) < failedRetry {
			continue
		}
		if err := e.startWaitingChat(ctx, key); err != nil {
			return err
		}
	}
	return nil
}

// startWaitingChat gives the messages that wait after a failure to a new chat of key, unless a chat of key runs.
func (e *Engine) startWaitingChat(ctx context.Context, key ChatKey) error {
	e.chatOrder.Lock()
	defer e.chatOrder.Unlock()
	e.chatsMu.Lock()
	_, running := e.chats[key]
	e.chatsMu.Unlock()
	if running {
		return nil
	}
	items, err := e.waitingMessages(ctx, key)
	if err != nil || len(items) == 0 {
		return err
	}
	if !e.tryTrack(chatRole) {
		return nil
	}
	e.give(key, true, items...)
	return nil
}

// startIdleLead wakes the Lead of the Workstream, or calls leadFailed after maxLeadStarts failed starts. A quiet event
// starts no session. It holds e.chatOrder from the read of the ready events to their delivery, so a new event cannot
// join the events that the count used.
func (e *Engine) startIdleLead(ctx context.Context, repository string, workstream int64) error {
	e.chatOrder.Lock()
	defer e.chatOrder.Unlock()
	e.chatsMu.Lock()
	_, running := e.chats[leadChat(repository, workstream)]
	e.chatsMu.Unlock()
	if running {
		return nil
	}
	events, err := e.queries.ListReadyLeadEvents(ctx, store.ListReadyLeadEventsParams{Repository: repository, Workstream: workstream})
	if err != nil || len(events) == 0 {
		return err
	}
	events = slices.DeleteFunc(events, isQuietEvent)
	if len(events) == 0 {
		return nil
	}
	failed, err := e.failedLeadStarts(ctx, repository, workstream, events)
	if err != nil {
		return err
	}
	if failed >= maxLeadStarts {
		return e.leadFailed(ctx, item{event: &events[0]})
	}
	return e.sendEvents(ctx, repository, workstream)
}

// failedLeadStarts counts the Lead sessions of the Workstream that failed before their first prompt and started after
// the oldest of events and after the last delivery of a Lead event of the Workstream.
func (e *Engine) failedLeadStarts(ctx context.Context, repository string, workstream int64, events []store.LeadEvent) (int, error) {
	since := time.Time{}
	for _, event := range events {
		eventTime, err := time.Parse(time.RFC3339Nano, event.Time)
		if err != nil {
			return 0, err
		}
		if since.IsZero() || eventTime.Before(since) {
			since = eventTime
		}
	}
	delivery, err := e.queries.GetLastLeadEventDelivery(ctx, store.GetLastLeadEventDeliveryParams{Repository: repository, Workstream: workstream})
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return 0, err
	}
	if delivery.Valid {
		deliveredAt, err := time.Parse(time.RFC3339Nano, delivery.String)
		if err != nil {
			return 0, err
		}
		if deliveredAt.After(since) {
			since = deliveredAt
		}
	}
	starts, err := e.queries.ListFailedLeadStarts(ctx, store.ListFailedLeadStartsParams{
		Repository: repository,
		Workstream: workstream,
		Since:      since.UTC().Format("2006-01-02T15:04:05"),
	})
	if err != nil {
		return 0, err
	}
	failed := 0
	for _, start := range starts {
		startedAt, err := time.Parse(time.RFC3339Nano, start)
		if err != nil {
			return 0, err
		}
		if !startedAt.Before(since) {
			failed++
		}
	}
	return failed, nil
}

// freeAndSend frees the held events of the Workstream and gives them to its running Lead chat. Else a new Lead chat
// gets the ready events. The caller holds e.chatOrder.
func (e *Engine) freeAndSend(ctx context.Context, repository string, workstream int64) error {
	affected, err := e.freeEvents(ctx, repository, workstream)
	if err != nil || len(affected) == 0 {
		return err
	}
	e.chatsMu.Lock()
	c, running := e.chats[leadChat(repository, workstream)]
	if !running {
		e.chatsMu.Unlock()
		return e.sendEvents(ctx, repository, workstream)
	}
	c.queueEvents(affected)
	c.writing = true
	c.notify()
	state := c.state()
	agent := c.agent
	e.chatsMu.Unlock()
	if slices.ContainsFunc(affected, func(queued item) bool { return queued.ci }) {
		e.WakeQueue()
	}
	e.publish(Change{Chat: &state})
	e.publishSession(agent)
	return nil
}

// holdEvent holds the event of the turn of the Lead session of c until the end of the next turn for a message of the
// Owner, or until the Owner answers a question on an issue of the Workstream.
func (e *Engine) holdEvent(_ context.Context, c caller, _ github.Repository, _ noInput) (string, error) {
	e.chatsMu.Lock()
	defer e.chatsMu.Unlock()
	running, ok := e.chats[ChatKey{c.organization, c.repository, c.workstream}]
	if !ok || running.agent == nil || running.agent.ID() != c.session || running.current == nil || running.current.event == nil {
		return "", refuse("hold_event works only in a turn for an event.")
	}
	running.held = true
	return "Mobius holds the event. It sends the event again after your next reply to a chat message of the Owner, or after the Owner answers a question on an issue of the Workstream.", nil
}

// tellOwner adds text to the chat as a message to the Owner. The reply text after the call, in the same turn, goes only
// to the Transcript. The Coordinator can call it only in a turn for a Changelog message.
func (e *Engine) tellOwner(ctx context.Context, c caller, _ github.Repository, input tellInput) (string, error) {
	if empty(input.Text) {
		return "", refuse("text must not be empty.")
	}
	if c.role == CoordinatorRole && !e.changelogTurn(c) {
		return "", refuse("tell_owner works only in a turn for a changelog.")
	}
	if _, err := e.addChatMessage(ctx, ChatKey{c.organization, c.repository, c.workstream}, tellOwnerAuthor, input.Text, "", "", nil, nil, false, 0); err != nil {
		return "", err
	}
	c.agent.setAuthor("")
	return "Sent to the Owner.", nil
}

// changelogTurn tells if the running turn of the chat of c is a turn for a Changelog message.
func (e *Engine) changelogTurn(c caller) bool {
	e.chatsMu.Lock()
	defer e.chatsMu.Unlock()
	running, ok := e.chats[ChatKey{c.organization, c.repository, c.workstream}]
	return ok && running.agent != nil && running.agent.ID() == c.session && running.current != nil &&
		running.current.message != nil && running.current.message.Author == changelogAuthor
}

// firstPrompt gives the first prompt of a session with the item first: the Role prompt, the context and the chat
// history before the item. quiet holds the quiet events, which the prompt shows once in their own section. It also
// gives the images of the item, and names the failed step when an error occurs.
func (e *Engine) firstPrompt(ctx context.Context, key ChatKey, harness config.Harness, first item, quiet []store.LeadEvent) (string, []Image, string, error) {
	var images []Image
	browser := ""
	if harness == config.ClaudeCode {
		browser = claudeCodePrompt + "\n"
	}
	if first.message != nil {
		var err error
		if images, err = e.messageImages(first.message.ID); err != nil {
			return "", nil, "first prompt", err
		}
	}
	if key.Workstream == 0 {
		history, err := e.history(ctx, key, first.message.ID, nil)
		if err != nil {
			return "", nil, "chat history", err
		}
		workstreams, err := e.openWorkstreams(ctx, e.organizationRepositories(key.Organization))
		if err != nil {
			return "", nil, "open workstreams", err
		}
		memory, err := readMemory(coordinatorDir(e.config.DataDir, key.Organization))
		if err != nil {
			return "", nil, "coordinator memory", err
		}
		requests, err := e.openRequests(ctx, key)
		if err != nil {
			return "", nil, "open requests", err
		}
		text, err := promptText(*first.message)
		if err != nil {
			return "", nil, "first prompt", err
		}
		return fmt.Sprintf("%s\n%s%s%s\n# MEMORY.md\n\n%s\n\n%s%s# %s message\n\n%s", coordinatorPrompt, browser, serverSection(), workstreams, memory, requests, history, first.message.Author, text), images, "", nil
	}
	repository, err := e.repository(key.Repository)
	if err != nil {
		return "", nil, "repository", err
	}
	files := assetFiles{}
	lead, maintenance, skills, err := e.leadContext(ctx, repository, key.Workstream, files)
	if err != nil {
		return "", nil, "lead context", err
	}
	sections, fetched, err := e.repositorySections(ctx, repository, "lead")
	if err != nil {
		return "", nil, "repository sections", err
	}
	before, heading, text := int64(math.MaxInt64), "Event", ""
	if first.message != nil {
		before, heading = first.message.ID, first.message.Author+" message"
		if text, err = promptText(*first.message); err != nil {
			return "", nil, "first prompt", err
		}
		if first.message.Author == ownerAuthor || first.message.Author == approvalAuthor {
			if text, err = e.withImagesLine(text, first.message.ID); err != nil {
				return "", nil, "first prompt", err
			}
		}
	} else {
		text = first.event.Payload
		if first.event.ChatMessage.Valid {
			before = first.event.ChatMessage.Int64
		}
		e.downloadEventAssets(ctx, *first.event, files)
	}
	requests, err := e.openRequests(ctx, key)
	if err != nil {
		return "", nil, "open requests", err
	}
	skip := make(map[int64]bool, len(quiet))
	for _, event := range quiet {
		if event.ChatMessage.Valid {
			skip[event.ChatMessage.Int64] = true
		}
	}
	history, err := e.history(ctx, key, before, skip)
	if err != nil {
		return "", nil, "chat history", err
	}
	rules := browser
	if skills {
		rules += leadSkillsPrompt + "\n"
	}
	if maintenance {
		rules += leadMaintenancePrompt + "\n"
	}
	var fetchLine string
	if fetched && (first.event != nil || (first.message != nil && first.message.Author == ownerAuthor)) {
		fetchLine = e.leadFetchLine(ctx, repository)
		if ctx.Err() != nil {
			return "", nil, "lead fetch", ctx.Err()
		}
		if fetchLine != "" {
			fetchLine += "\n\n"
		}
	}
	prompt, images, err := markPrompt(fmt.Sprintf("%s\n%s%s%s%s%s%s%s# %s\n\n%s", leadPrompt, rules, sections, lead, requests, history, quietEventsText(quiet), fetchLine, heading, text), files, images)
	if err != nil {
		return "", nil, "attachments", err
	}
	return prompt, images, "", nil
}

// leadFetchLine gives the prompt line that names the commit of origin/defaultBranch of repository.
func (e *Engine) leadFetchLine(ctx context.Context, repository github.Repository) string {
	if err := e.gitMu.LockContext(ctx); err != nil {
		log.Printf("rev-parse of %s for the Lead failed: %v", repository.FullName, err)
		return ""
	}
	defer e.gitMu.Unlock()
	commit, err := runner.BareRevParse(ctx, e.config.DataDir, repository.FullName, "origin/"+repository.DefaultBranch)
	if err != nil {
		log.Printf("rev-parse of %s for the Lead failed: %v", repository.FullName, err)
		return ""
	}
	return fmt.Sprintf("Mobius fetched the bare clone of %s at %s: origin/%s is at %.8s. Read its files with `git --git-dir=%s show origin/%s:<file>`.", repository.FullName, e.timeNow().UTC().Format(timeFormat), repository.DefaultBranch, commit, runner.BareDir(e.config.DataDir, repository.FullName), repository.DefaultBranch)
}

// leadTurnLines gives the prompt lines of a turn of a Workstream chat for an event or an Owner message: the fetch line
// of the bare clone of the repository of key, and the section "# Open todos". A failed fetch or read logs the error and
// leaves out its part.
func (e *Engine) leadTurnLines(ctx context.Context, key ChatKey, it item) string {
	if key.Workstream == 0 || (it.event == nil && (it.message == nil || it.message.Author != ownerAuthor)) {
		return ""
	}
	todos, err := e.openTodosSection(ctx, key.Repository, key.Workstream)
	if err != nil {
		log.Printf("read of the open todos of %s#%d for the Lead failed: %v", key.Repository, key.Workstream, err)
	}
	return e.fetchLeadTurn(ctx, key) + todos
}

// fetchLeadTurn fetches the bare clone of the repository of key, and gives the prompt line with a blank line after it.
// A failed fetch logs the error and gives "".
func (e *Engine) fetchLeadTurn(ctx context.Context, key ChatKey) string {
	repository, err := e.repository(key.Repository)
	if err != nil {
		log.Printf("fetch of %s for the Lead failed: %v", key.Repository, err)
		return ""
	}
	if err := e.fetchRepository(ctx, repository); err != nil {
		log.Printf("fetch of %s for the Lead failed: %v", repository.FullName, err)
		return ""
	}
	if line := e.leadFetchLine(ctx, repository); line != "" {
		return line + "\n\n"
	}
	return ""
}

// leadContext gives the Brief, the memory and the task list of the Workstream, and tells if the Workstream is a
// maintenance Workstream and if it is a skills Workstream.
func (e *Engine) leadContext(ctx context.Context, repository github.Repository, workstream int64, files assetFiles) (string, bool, bool, error) {
	row, err := e.brief(ctx, repository.FullName, workstream)
	if err != nil {
		return "", false, false, err
	}
	if err := e.downloadAssets(ctx, repository, issueItem(workstream), row.Body, files); err != nil {
		log.Printf("the attachments of the Brief of %s#%d: %v", repository.FullName, workstream, err)
	}
	memory, err := readMemory(leadDir(e.config.DataDir, repository.FullName, workstream))
	if err != nil {
		return "", false, false, err
	}
	lines, err := e.taskLines(ctx, repository, workstream)
	if err != nil {
		return "", false, false, err
	}
	recurring, err := e.RecurringTasks(ctx, repository.FullName, workstream)
	if err != nil {
		return "", false, false, err
	}
	evergreenText := ""
	if row.Evergreen {
		evergreenText = "This Workstream is evergreen: it has no end.\n\n"
	}
	level, err := e.workstreamLevel(ctx, repository.FullName, workstream)
	if err != nil {
		return "", false, false, err
	}
	off, err := e.switchesOff(ctx)
	if err != nil {
		return "", false, false, err
	}
	autopilotText := levelContexts[level] + "\n\n"
	for _, held := range []struct {
		kind string
		off  bool
	}{{"start", off.Start}, {"merge", off.Merge}, {"repairs", off.Repairs}} {
		if held.off {
			autopilotText += switchContexts[held.kind] + "\n\n"
		}
	}
	todos, err := e.openTodosSection(ctx, repository.FullName, workstream)
	if err != nil {
		return "", false, false, err
	}
	return fmt.Sprintf("# Brief\n\n%s\n\n%s%s# MEMORY.md\n\n%s\n\n# Repositories\n\n%s\n\n# Task list\n\n%s\n\n%s# Recurring tasks\n\n%s\n\n", row.Body, evergreenText, autopilotText, memory, e.repositoriesText(ctx, repository.Owner()), taskText(repository.FullName, lines), todos, recurringText(recurring)), row.Maintenance, row.Skills, nil
}

func recurringText(tasks []RecurringTask) string {
	var b strings.Builder
	for _, task := range tasks {
		next := "paused"
		if !task.Paused {
			next = "next " + task.Next.UTC().Format(timeFormat)
		}
		last := "no time yet"
		if len(task.Runs) > 0 {
			run := task.Runs[0]
			last = "last " + run.Time.UTC().Format(timeFormat) + " " + run.Result
			if run.Reason != "" {
				last += " (" + run.Reason + ")"
			}
		}
		project := ""
		if task.Project != 0 {
			project = projectName(task.Project, task.ProjectTitle) + ", "
		}
		fmt.Fprintf(&b, "- %d: `%s`, %s, %s, %s%q\n", task.ID, task.Cron, next, last, project, task.Text)
	}
	return b.String()
}

// levelContexts gives the text of the first prompt of the Lead for each Autopilot level.
var levelContexts = map[string]string{
	levelOff:           "Autopilot is off: a task starts only after `mark_ready` or a start of the Owner.",
	levelStart:         "Autopilot is \"Start tasks\": Mobius starts each open sub-issue with no blocker and no earlier task at the next poll.",
	levelMerge:         "Autopilot is \"Merge only\": a task starts only after `mark_ready` or a start of the Owner. " + mergeContext,
	levelStartAndMerge: "Autopilot is \"Start and merge\": Mobius starts each open sub-issue with no blocker and no earlier task at the next poll. " + mergeContext,
}

// switchContexts gives the text of the first prompt of the Lead for each global switch that is off.
var switchContexts = map[string]string{
	"start":   "The Owner turned Start off on the Settings page: Mobius starts no task and no session of a task in each Workstream. `start_implementer`, `mark_ready` and `start_fix_round` refuse.",
	"merge":   "The Owner turned Merge off on the Settings page: Mobius merges no pull request automatically in each Workstream. Your approval does not merge. The Owner merges with the Inbox \"Merge\" button.",
	"repairs": "The Owner turned Repairs off on the Settings page: Mobius starts no task for a CI break, a check timeout or a CI failure. `start_implementer` and `mark_ready` refuse for such an issue. During a hard break of the CI, the CI stop still holds each other task of its repository.",
}

const mergeContext = "Mobius merges each pull request after your approval, when the branch contains the current default branch and the checks passed. A deployment need that the Reviewer reports keeps the pull request a draft and blocks the merge until the Owner closes its todo. A mandatory todo closes with \"Complete\", and an optional todo closes with \"Complete\" or \"Dismiss\". An after-merge todo does not block."

// repositoriesText names the repositories of the organization, and its issue repository when the organization has one.
func (e *Engine) repositoriesText(ctx context.Context, organization string) string {
	var names []string
	for _, repository := range e.github.Repositories() {
		if repository.Owner() == organization {
			names = append(names, repository.FullName)
		}
	}
	slices.Sort(names)
	text := "The repositories of the organization:\n- " + strings.Join(names, "\n- ")
	if issueRepository, err := e.workstreamRepository(ctx, organization); err == nil {
		text += "\n\nThe issue repository of the organization: " + issueRepository.FullName
	}
	return text
}

// brief gives the Brief of the Workstream and its evergreen, maintenance and skills settings from the table
// workstreams. It reads a closed Workstream too.
func (e *Engine) brief(ctx context.Context, repository string, workstream int64) (store.GetWorkstreamBriefRow, error) {
	row, err := e.queries.GetWorkstreamBrief(ctx, store.GetWorkstreamBriefParams{Repository: repository, Number: workstream})
	if errors.Is(err, sql.ErrNoRows) {
		return row, errors.New("the Workstream does not exist")
	}
	return row, err
}

// readMemory gives MEMORY.md of the Lead directory dir, or "" when the file does not exist. A longer file than
// memoryLines lines gives its first lines and a request to make it shorter.
func readMemory(dir string) (string, error) {
	text, err := fs.ReadFile(os.DirFS(dir), "MEMORY.md")
	if errors.Is(err, fs.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	lines := strings.Split(strings.TrimSuffix(string(text), "\n"), "\n")
	if len(lines) <= memoryLines {
		return string(text), nil
	}
	return strings.Join(lines[:memoryLines], "\n") + "\nMEMORY.md is too long. Make it shorter.\n", nil
}

// history gives the last historySize messages of the chat before the message id before. skip holds the chat messages
// that the quiet events section of the prompt already shows.
func (e *Engine) history(ctx context.Context, key ChatKey, before int64, skip map[int64]bool) (string, error) {
	messages, err := e.queries.ListChatMessagesBefore(ctx, store.ListChatMessagesBeforeParams{
		Organization: key.Organization,
		Repository:   key.Repository,
		Workstream:   key.Workstream,
		ID:           before,
		Limit:        historySize,
	})
	if err != nil {
		return "", err
	}
	var history strings.Builder
	history.WriteString("# Chat history\n\n")
	for _, message := range slices.Backward(messages) {
		if skip[message.ID] {
			continue
		}
		t, err := time.Parse(time.RFC3339Nano, message.Time)
		if err != nil {
			return "", err
		}
		text, err := promptText(message)
		if err != nil {
			return "", err
		}
		if (message.Author == ownerAuthor || message.Author == approvalAuthor) && key.Workstream != 0 {
			if text, err = e.withImagesLine(text, message.ID); err != nil {
				return "", err
			}
		} else if message.Author == ownerAuthor || message.Author == approvalAuthor {
			count, err := e.ImageCount(message.ID)
			if err != nil {
				return "", err
			}
			if count > 0 && text != "" {
				text += "\n"
			}
			if count > 0 {
				text += "[" + imagesText(count) + "]"
			}
		}
		fmt.Fprintf(&history, "%s (%s):\n%s\n\n", message.Author, t.UTC().Format(timeFormat), text)
	}
	return history.String(), nil
}

// messagePrompt gives the prompt of a message and its images. A message of the Owner is its text.
func (e *Engine) messagePrompt(message store.ChatMessage) (string, []Image, error) {
	text, err := promptText(message)
	if err != nil {
		return "", nil, err
	}
	var images []Image
	if message.Author == ownerAuthor || message.Author == approvalAuthor {
		if images, err = e.messageImages(message.ID); err != nil {
			return "", nil, err
		}
		if message.Workstream != 0 {
			if text, err = e.withImagesLine(text, message.ID); err != nil {
				return "", nil, err
			}
		}
	}
	if message.Author == ownerAuthor {
		return text, images, nil
	}
	return fmt.Sprintf("# %s message\n\n%s", message.Author, text), images, nil
}

// promptText gives the text of a message for the agent. A message of the Owner has the block of each of its Inbox items
// and selections before its text. A message of the Approval author has them after its text.
func promptText(message store.ChatMessage) (string, error) {
	if message.Author != ownerAuthor && message.Author != approvalAuthor {
		return message.Text, nil
	}
	items, err := inboxItemsOf(message)
	if err != nil {
		return "", err
	}
	selections, err := selectionsOf(message)
	if err != nil {
		return "", err
	}
	blocks := make([]string, 0, len(items)+len(selections)+1)
	for _, item := range items {
		block := "Inbox item: " + inboxItemTitle(item) + "\nReason: " + item.Reason
		if item.Link != "" {
			block += "\nLink: " + item.Link
		}
		blocks = append(blocks, block)
	}
	for _, selection := range selections {
		blocks = append(blocks, selectionBlock(selection))
	}
	if message.Author == approvalAuthor {
		return strings.Join(append([]string{message.Text}, blocks...), "\n\n"), nil
	}
	if message.Text != "" {
		blocks = append(blocks, message.Text)
	}
	return strings.Join(blocks, "\n\n"), nil
}

func inboxItemTitle(item ChatInboxItem) string {
	if item.Reference == "" {
		return item.Title
	}
	return item.Reference + " " + item.Title
}

// attachmentsMarkdown gives the Markdown of the Inbox items and the selections of attachments, for a comment on GitHub,
// which has no image. An empty line separates two blocks.
func attachmentsMarkdown(attachments Attachments) string {
	blocks := make([]string, 0, len(attachments.InboxItems)+len(attachments.Selections))
	for _, item := range attachments.InboxItems {
		block := "Inbox item: " + inboxItemTitle(item)
		if item.Link != "" {
			block += " (" + item.Link + ")"
		}
		blocks = append(blocks, block)
	}
	for _, selection := range attachments.Selections {
		source := "_" + selectionSource(selection) + "_"
		if selection.Link != "" {
			source += " (" + selection.Link + ")"
		}
		blocks = append(blocks, source+"\n\n"+quoteLines(selection.Text))
	}
	return strings.Join(blocks, "\n\n")
}

// selectionSource gives the source line of a selection, as sourceLine of web/src/ui/selection.ts does.
func selectionSource(s ChatSelection) string {
	part := ""
	if s.Part != "" {
		part = " · " + s.Part
	}
	switch s.Source {
	case "task":
		return s.Reference + part
	case "message":
		return s.MessageAuthor + " message"
	case "brief":
		return "Brief of " + s.Reference + part
	}
	reference := ""
	if s.Reference != "" {
		reference = " " + s.Reference
	}
	return "Inbox item" + reference + part
}

func selectionBlock(s ChatSelection) string {
	var firstLine string
	switch s.Source {
	case "task":
		firstLine = "Selection from task " + s.Reference
	case "message":
		firstLine = fmt.Sprintf("Selection from chat message %d of %s", s.MessageID, s.MessageAuthor)
	case "brief":
		firstLine = "Selection from the Brief of " + s.Reference
	case "inbox":
		firstLine = "Selection from an Inbox item"
		if s.Reference != "" {
			firstLine = "Selection from Inbox item " + s.Reference
		}
	}
	if s.Part != "" {
		firstLine += " (" + s.Part + ")"
	}
	lines := []string{firstLine}
	if s.Link != "" {
		lines = append(lines, "Link: "+s.Link)
	}
	lines = append(lines, "Selected text:", quoteLines(s.Text))
	if s.Context != "" {
		lines = append(lines, "Context:", quoteLines(s.Context))
	}
	return strings.Join(lines, "\n")
}

func quoteLines(text string) string {
	lines := strings.Split(text, "\n")
	for i, line := range lines {
		lines[i] = "> " + line
	}
	return strings.Join(lines, "\n")
}

func inboxItemsOf(message store.ChatMessage) ([]ChatInboxItem, error) {
	var items []ChatInboxItem
	err := json.Unmarshal([]byte(message.InboxItems), &items)
	return items, err
}

func selectionsOf(message store.ChatMessage) ([]ChatSelection, error) {
	var selections []ChatSelection
	err := json.Unmarshal([]byte(message.Selections), &selections)
	return selections, err
}
