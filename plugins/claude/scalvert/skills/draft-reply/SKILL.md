---
name: draft-reply
description: Draft a reply or a post for a chat thread, an email or a comment, in your voice and ready to paste. Reads the whole thread, checks the facts before it writes, leads with the answer, formats for where the text will go, and delivers each message as a plain text file and on the clipboard so the line breaks survive. Use when asked to help me reply, help me respond, draft a message, write an update I can post, or answer this thread. Never sends anything.
---

# Draft a reply

Input: a thread or a message, and what the user wants to say. Output: one plain text file per message, with the first one on the clipboard.

The user sends it. Never send, post or schedule a message for the user, even when a tool can.

## Steps

### 1. Read the thread and the audience

Read every message in the thread, from the first one. Note who is in it: a team, an executive, a customer or the public. That decides the length and what can be said.

- An executive wants the answer and the decision they must make. Leave out how you found it.
- A customer or partner thread gets a professional tone and no internal detail.
- A team thread can be short and direct.

### 2. Check the facts first

Verify every fact the reply will state, and every claim in the thread that the reply answers. Use `check-claims` when the thread makes several. When the answer can be looked up, look it up and state it. Do not hedge about something you can check.

### 3. Find the user's voice

Read a few of the user's own messages in the same channel or thread. Match how they open, how long their messages are and how they format. When the user points to an earlier post of the same kind, such as the last release announcement, use it as the model.

### 4. Write

- Put the answer or the request first.
- Use a few short bullets for parallel points, and plain sentences for the rest.
- Keep it as short as the question allows.
- Use first person. Do not invent feelings, anecdotes, thanks or praise the user did not give you.
- Start with the content. Leave out an opener such as "In short" or "Quick update".
- Use no emoji, blockquotes or dashes, unless the user's own messages use them.
- Name things by what they are. A label from this conversation means nothing to the reader.

Follow `write-clearly`.

### 5. Format for the destination

| Destination | Format |
|---|---|
| Slack and similar chat | `*bold*` with single asterisks, `_italic_`, backticks for code, `- ` for bullets, full URLs. Leave out headings, tables, `**bold**` and `[text](url)` links, because chat shows them as typed. |
| Email | Plain paragraphs. No Markdown. |
| GitHub | GitHub Markdown, with code in backticks. |
| A document comment | Plain text. Quote the passage you reply to on its own line first. |

Put a blank line between paragraphs in every format.

### 6. Check the altitude

Text that other people read stays at the altitude of the pattern: the class of problem, what is now in place, and what comes next. The user's own messages carry examples, such as one test, one rule or one ticket, that show what they mean. Those examples stay in the conversation. The writer has read them and reuses them without noticing, so a reader who has not read the conversation checks the draft.

Start a subagent with a fresh context. Give it only:

- the draft,
- the audience, and what they should understand or do after reading it,
- the points the user asked the text to make, quoted from their messages, under the heading "Points the user asked for",
- the user's other messages that shaped the text, under the heading "Examples the user gave to explain what they mean".

Ask it to return every line of the draft that does one of these, with the line quoted, and to leave alone a line that makes one of the points the user asked for:

1. Repeats or closely paraphrases a specific case from the user's messages.
2. Names a detail the audience does not need in order to understand what is in place or what to do, such as a single rule, ticket, file, job name, count or tactic.
3. Draws the reader to one instance instead of the pattern it belongs to.

For each line, it proposes a rewrite at the level of the pattern, or says to cut the line.

Rewrite or cut every returned line, then run the check once more on the new draft. If the second run still returns lines, show them to the user beside the draft. Keep a detail the user asked for by name, and say in the delivery note that you kept it. Run the check once per draft, even when more than one skill asks for it.

The check is done when the fresh reader returns no lines, or when the user has seen the lines it still returns.

### 7. Deliver

Chat views and Markdown previews collapse line breaks, so text copied from them arrives as one block.

1. Write each message to its own plain text file, such as `reply-1.txt`.
2. On macOS, put the first one on the clipboard: `pbcopy < reply-1.txt`.
3. Check it: `pbpaste | wc -l` matches the file.
4. In chat, give the file paths and show each message in a fenced `text` block.

Below the drafts, list the lines that state an opinion or a feeling as the user's, so they can change them. Say which facts you checked and how.

## Done when

- Every fact in the reply was checked, or is marked as unchecked.
- The altitude check is done for each message.
- Each message is in its own plain text file, and the first is on the clipboard with its line breaks.
- Nothing was sent.
