# Inbound receipts

A host can record decisions and outcomes on the local IO item for a queued
channel message or webhook. Recording an observation does not send a reply,
schedule work, notify anyone or grant permission.

## Dedicated intake backend

Configure a separate backend with `{"backends":{"reports":{"intakeOnly":true}}}`
and route inputs to it with a host binding's `to`. The setting defaults to
false. Give the consumer its own write key (`aiob_`) and socket access.
Keep the host token private. The local Unix socket also accepts client
frames as the configured local principal on a separate connection without
hello. Share it only with processes trusted with that access. The key
restricts authenticated backend connections. Check that `host.hello` advertises
`inbound.receipt` on this key. Its only other requests are `inbound.read`
and `inbound.ack`. Use the exact registered consumer `backend:reports`,
including for push. The short name is rejected. An ack must name an
existing cursor for that target. Delivery, blobs, optional read features
and administrative operations are unavailable. Read keys are unchanged.

## Record before acknowledging

Use the host token with a registered consumer and the exact cursor from
`inbound.read`. For example, given cursor 42 for backend `reports`, run

```sh
aio ack --consumer backend:reports 42 --file - --json <<'JSON'
{"routing":[{"sourceKey":"channel/account/chat/report-3","sourceRef":"report-3","site":"office","personalInbox":true,"handler":null,"operationId":"report-3/archive","action":"archive","status":"pending"}]}
JSON
```

The CLI reads one UTF-8 JSON object (up to 64 KiB from stdin or a file).
It calls `LocalClient.inboundReceipt(consumer, cursor, routing)` first.
The wire request is `{v:1,id,type:"inbound.receipt",consumer,cursor,routing}`.
The CLI adds `requireQueued:true` when it will ack, so a pruned cursor fails
before any correction or ack.
A successful result carries `ok:true,value:{recorded:true,inputId}`. The server
gets the input ID from the queue row. It checks the configured backend, the
consumer's registered target and the queued target. This frame leaves the
consumer cursor alone.

Only after confirmation does the CLI send `inbound.ack` and print
`{consumer,acked}`. The two operations are separate. Retry with the same
operation IDs after an interruption. To correct a status without advancing
the queue, supply `--record-only --file -` and the full updated record.
The JSON output is then `{recorded:true,inputId}`. Omitting both options
keeps plain ack behavior. An unsupported receipt, invalid input or storage
failure stops the sequence.

For `--record-only --file - --json` only, a daemon receipt error with code
`not_found` prints `{"recorded":false,"code":"not_found"}` on stdout and
exits 65. The caller can mark the correction unpublished locally. Other
errors retain their normal handling.

## Record fields and limits

Use plain text identifiers and short explanations. Keep message content,
prompts, credentials and permissions out of these records. The object and
each record reject extra keys.

| Field | Type and limit |
| --- | --- |
| sourceKey, sourceRef, operationId | Required nonblank strings up to 1024 characters each |
| site, action | Required nonblank strings up to 256 each |
| personalInbox | Required boolean |
| status | pending, queued, delivered, handled, unknown, failed or skipped |
| handler | Optional nonblank label up to 256 or null |
| attention | Optional reference, request or incident |
| policyVersion, replyPolicy | Optional nonblank strings up to 256 each |
| reason, receiptRef, error | Optional strings up to 1024 each. Reason and error undergo credential redaction. |

Supply 1–16 records. Each item holds up to 16 operations and 16 KiB of encoded
routing JSON. The consumer name is at most 256 characters and the cursor a
positive safe integer. Within an item each operation ID fixes its source key,
source reference, site and action. A later accepted record replaces the entire
operation in place. Pending with a nonempty `receiptRef` can follow queued
or unknown. Retrying queued or pending without a reference cannot undo that
acceptance. Delivered can advance only to explicitly reported handled.
Handled stays final. Other non-pending updates follow write order. A batch succeeds or fails together.

Missing authentication returns `unauthorized`. Ordinary backend keys, read
keys, wrong targets and operations belonging to another cursor get
`forbidden`. An unregistered consumer on the host connection gets
`unknown_backend`. An unavailable source gets `not_found`.
Malformed frames get `invalid_frame`, conflicting operation identity gets
`bad_request`, cumulative overflow gets `too_large`. Treat any other error
(including `unsupported` and `internal`) or missing confirmation as failure.

## Quoted replies

For an authorized `open-lark` reply, keep the original account, conversation
and message ID. For example, on an isolated test daemon run

```sh
printf '%s\n' '{"text":"Example reply"}' | \
  aio send --socket "${FAKE_SOCKET:?set the isolated test socket}" --operation-id demo-1 --file - \
  --route '{"channel":"open-lark","account":"default","conversationId":"c1","replyTo":"source"}'
```

Supply the message JSON on stdin. The CLI and host `deliver` accept legacy
`replyTo` as an alias for `replyToMessageId`. Empty or conflicting IDs fail.
Check for `deliver.replyCheck` in `host.hello` before using the host API.

An inbound receipt with `replyPolicy` set to `auto_verify_and_reply` for that
source activates the check even for older commands like the one above.
A backend can match only its own feed. Other policies leave sends unchanged.
Use `--if-unanswered` (`ifUnanswered: true`) to request the same check without
a receipt. At send time the provider skips only if this account explicitly
replied to the exact quoted message in that conversation.
Other messages in the chat or thread, including similar text, do not count.

If the provider cannot read reply history, it sends the quoted reply normally
and reports `unverified` on success. A write failure is still a delivery
failure. A guarded send requires a valid quote and an adapter that declares
`supportsReplyCheck: true`. Otherwise the request fails before sending.

| CLI `status` / `replyCheck` | What to do |
| --- | --- |
| `skipped` / `already_replied` (exit 0) | The account already replied to this source. No new message was sent. |
| `delivered` / `checked` (exit 0) | The check completed and the reply was sent. Do not resend. |
| `delivered` / `unverified` (exit 0) | The reply was sent despite unavailable history. Do not resend. |
| `rejected` (exit 1) | The send failed. Inspect the error. |
| `unknown` (exit 1) | The reply may have arrived. Inspect the conversation before taking further action. |

Reusing an operation ID returns the original outcome without sending again.
To read it after a restart, prefix the CLI operation ID with `host:` and
check `result` and `replyCheck` on the same daemon. The host delivery index
is retained for 30 days by default.

```sh
aio explain host:demo-1 --socket "${FAKE_SOCKET:?set the isolated test socket}"
```

For a deliberate follow-up use the same quote with `--manual-reply`
(`manualReply: true`) and a new operation ID. This bypasses the check.
Both flags require a quote, are mutually exclusive and cannot be used with
`--update`. Neither grants access. Message `channelData` cannot change the policy.

## Owner reads

`items.list`, `KernelContext.items.list` and `items.onChange` expose optional
top-level `routing` on the same `in:<inputId>` row. No body appears on a list
or stream. The bounded summary and original timestamp still apply. A change
produces an update for that item only. Use `{personalInbox:true}` or
`aio items --personal-inbox --json` for items with any personal record.
Existing filters, descending order and `nextCursor` apply (default 50, max
500). This filter selects inbound items only and cannot accompany `askId`
or a `li:` original. Sessions with a matching route keep the bounded
explanation summary. Sessions get no body fields or routing data and receive `forbidden` for the personal filter or inbound originals.

Use `{originalId:"in:<inputId>"}` for one item. When `hasBody:true`, the
owner receives a redacted text projection in `body`. Blocks appear in order,
separated by newlines. Text is preserved, quotes and transcripts are labeled,
and media, references and events appear as markers with safe names or titles
when available. The reader omits pointers, declared identities and event data
and never fetches media. An empty block list yields an empty string.

Repeat the query with `bodyOffset`
set to the returned `bodyNext` until omitted (up to 49152 UTF-16 units per
page). Invalid offsets get `bad_request`. The CLI joins pages with
`aio items --original in:<inputId> --json`. Reads never claim the input.
The first receipt pins the source cursor. Before a receipt, the earliest
retained copy supplies the original.

### Original retention

Acknowledged queue items normally become eligible for pruning after 24 hours
of age. The local router keeps one copy of the redacted owner text projection
when any current operation has `personalInbox: true` or a nonblank `handler`.
An assignment qualifies immediately, including queued or pending operations.
Status and `receiptRef` alone never qualify. A skipped operation with a null
handler and no personal flag therefore keeps no text.

The decision uses the accepted operations after merging each successful batch.
Removing the last qualifying selection removes the copy. The first receipt
also stores a SHA-256 digest of the account, channel reference and serialized
envelope, even for an ordinary observation. This lets another backend select
the same input after the first queue row expires. The digest must match
exactly, including envelope metadata. Target, binding, tag and queue time
are outside the envelope. A shared input ID or channel reference alone
never proves a match. Incomplete legacy identities qualify only at their
own cursor.

On upgrade the router checks existing pins once, before queue pruning.
A missing pinned row cannot establish a digest from a later copy. An
existing saved projection remains readable. A missing or malformed source
with no usable projection leaves the owner item without body fields.

The copy expires when the router removes or replaces the explanation
(default seven days, swept every 1000 records). Updating an explanation in
place keeps the original pin. Forgetting a backend excludes its old cursors
even if a separate queue still holds the rows. Another backend with an
independently verified receipt for the same envelope can keep the projection.
Forgetting the last such source removes it. Queue and receipt cleanup commit
together when they share SQLite. Separate databases cannot roll back together.
The projection adds no queue history, backend access, reply or media grants.
Lists and streams validate queue content when needed and omit bodies. Only
an authorized original lookup returns the saved text.

Each operation retains its own cursor and backend with the explanation.
After queue pruning, only existing operations on that exact copy can be
corrected. Forgetting a backend removes these links. Older receipts can be
linked on upgrade only when a single routed backend and the queue's retained
cursor reference agree. If the explanation expired first, an unacked queue
item can still receive a receipt. The daemon reconstructs limited metadata
from the queue, retaining the original timestamp. The explanation itself
contains no body. The same selection rule applies to the new receipt.
An expired explanation for an already acknowledged item stays expired.
