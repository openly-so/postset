# X Activity and direct messages

## Installation

Use one installation per X app and webhook. Keep the existing OAuth client (`X_CLIENT_ID`, `X_CLIENT_SECRET`), redirect `<APP_URL>/api/v1/social/callback/x`, and signed `<APP_URL>/webhooks/x` including CRC. Do not recreate the webhook or provision keys during this upgrade. Run `npm ci` and `npm run db:migrate` before starting the new API and workers. [0036](packages/database/migrations/0036_x_inbox.sql) does not activate Chat for existing accounts.

- **Self-hosted:** follow the [Docker or Worker instructions](README.md). Run both Node services, or the Worker with its scheduled handler. No Stripe setup, plan or credits required. Supply server settings to both processes; for Workers use secret bindings. Keep the deployment encryption key stable and follow the README rotation procedure, including the private inbox and cancellation envelopes.
- **Cloud:** keep Chat disabled until the gates below are met. An Inbox plan and an explicit `costs.x.publish` in `POSTSET_CREDIT_POLICY` are required. No extra Chat balance or rate. Each received DM costs one X publication per organization per external account and message, even if nobody replies. Every manual reply sent by Postset costs one X publication in its originating organization. External sends and echoes are free. The local rule is not a statement of [X pricing](https://docs.x.com/x-api/getting-started/pricing).

| Setting | Source |
| --- | --- |
| `X_ACTIVITY_WEBHOOK_ID` | Numeric string identifying the existing X Activity webhook. Required for managed delivery. |
| `X_CHAT_ENABLED` | `false` by default. `true` permits an admin to start consent, not automatic enrollment. |
| `X_CHAT_CLIENT_APP_ID` | Numeric application ID as a string, not the OAuth client ID. |
| `X_CHAT_OWNER_USER_ID` | App owner's numeric X user ID as a string. |
| `X_CHAT_OWNER_SIGNING_KEY_VERSION` | Registered owner signing key version as a string. |
| `X_CHAT_OWNER_KEYS_BASE64` | Base64 of the matching server XDK `exportKeys()` bytes, from a server secret manager. Base64 is not encryption. Never share between installations, log, put in browser config, or ask users for a PIN or private keys. |

## Authorization and delivery

Public Inbox and publishing work independently of Chat. Enable public Inbox in Accounts for `post.mention.create` and `post.reply.create`. Public polling stops when both subscriptions are verified. The baseline OAuth grant remains `tweet.read users.read tweet.write offline.access media.write`. Only an interactive admin can confirm the cost notice for the selected account and add `dm.read dm.write` using PKCE. The callback must return the same identity and all scopes. A standard reconnect is not private consent.

[Activity](https://docs.x.com/x-api/activity/introduction) uses user OAuth for all four events. The two private events are `chat.received` and `chat.sent` filtered to `conversation_type=direct`. The installation persists a random ownership tag before creation, then verifies the inventory, webhook, event and filter. Chat requires a matching installation tag. Early deliveries wait encrypted for inventory confirmation. Signed legacy public events without tags are supported when no managed webhook ID is configured; they cannot create a DM or a charge. Do not adopt another app's or operator's subscriptions. Existing manually owned overlaps require operator review; public polling remains the fallback. Each workspace has its own activation period. There is no background DM history poll or gap recovery.

Open X DMs in Inbox to choose a conversation. Only authorized human members with Inbox access can read; manual replies also require compose access. Pending [requests](https://docs.x.com/xchat/message-requests) may be plaintext at source. Explicit acceptance precedes an encrypted reply. No group, self, plaintext-send or automated messaging support. The [Connected App](https://docs.x.com/xchat/chat-xdk/connected-apps) uses the pinned server SDK's verified key resolvers, not a local crypto implementation. Unverifiable or missing keys block processing. The app does not [register or replace user keys](https://docs.x.com/xchat/set-up-keys-for-a-user). Attachments are not downloaded or sent: the [OpenAPI](https://docs.x.com/openapi.json) Chat media permission is not the publishing `media.write` permission. Check recent history requests up to 50 events for verified edits/deletions to local messages only. This may mark messages delivered; old history may not decrypt. No promise of complete deletion coverage from the four event types.

Private bodies and pending events are sealed with organization, workspace, connection and item context, outside general Inbox tables. The worker purges expired content after at most seven days of local retention (or sooner for supported expiry), not billing history. Outbox and realtime signals contain no text. Disabling cuts off access immediately and removes local history including unsettled message bodies. Minimal operation records remain for reconciliation. Pausing stops new deliveries and replies; top-up alone never resumes access. Review [X policy](https://docs.x.com/developer-terms/policy) and handle deletion requests promptly, including copies and backups.

## API and MCP

- Browser session: `GET /api/v1/workspaces/{workspaceId}/accounts/{accountId}/x-chat` returns state, synchronization status and, when eligible, a short-lived single-use consent challenge. `POST` to the same URL with `action` and the confirmed `consent` for `enable` or `reactivate`; follow the OAuth URL only if returned. A usable existing grant requires confirmation but not another OAuth exchange. `disable` requires the current `period` from status, not a consent challenge. The `/messages` GET and `/reply`, `/accept`, `/history` POST children are interactive only. Reply requires an incoming local `id`, `text` and a unique UUID `requestId`; use the same ID after a lost response. Acceptance and history require `id` and `confirm: true`.
- MCP: grant `inbox:x_manage` explicitly for selected workspaces and accounts. Call `postset.manage_x_chat` with `workspaceId`, `accountId`, `action` (`status`, `enable`, `disable`, `reactivate`). Supervisor management can disable or request authorization. Hand the returned same-origin Accounts link to an administrator; it carries no consent, token or OAuth verifier. Management cannot authorize itself or read or send messages. Existing Inbox scopes do not expose X Chat. States are `off`, `pending`, `active`, `paused`; sync is `off`, `syncing`, `active`, `removing`, or `error`.
- For MCP `disable`, include the `period` returned by `status`. Replaying an old period cannot turn off a new one. For interactive conversation selection use `POST /conversations` with `period` and optional `filter` (`request` or `message`); `POST /messages` takes `period`, `conversation` and optionally `before` (last displayed local ID). Show the first 50 results; a 51st signals another page. These are local reads. Checking history may incur provider usage and only updates retained events from this period.

## Operations and rollback

Disable before disconnecting when possible. Keep the OAuth client, webhook and server vault available until the last reference is removed and both private subscriptions show verified absence. A remaining authorized workspace keeps the shared resource alive. Reconciliation lists before mutating, verifies deletion, backs off after failures, honors rate resets, and refreshes the 72-hour expiry by repeating the same create. Revocation can prevent user-token inventory; never report absence based on a 401/403. Investigate pending age, orphaned subscriptions and aggregate reservations without inspecting payloads:

```sql
SELECT event, desired, observed, count(*), max(now() - pending_at) AS oldest, max(attempts)
FROM x_subscriptions GROUP BY event, desired, observed;
SELECT operation, status, count(*), sum(cost) FROM credit_reservations
WHERE operation IN ('x_receive','x_send') GROUP BY operation, status;
```

The worker reports aggregate delayed and orphaned subscriptions, unresolved sends over an hour old and bursts above 1,000 reservations per minute. Never retry an ambiguous send. An authenticated echo with the original subscription tag and an exact match to the signed XDK event can settle even after pause or content purge. If X rewrites the envelope, this offline match is unavailable. While still active a verified decrypted message ID can also settle the send. Otherwise an administrator of the originating organization must verify the result in X, open the account's X DMs and explicitly confirm sent or not sent. `GET /unresolved` lists local receipt IDs and times. `POST /reconcile` takes `id`, `outcome` (`sent` or `failed`), `evidence: "verified_in_x"` and `confirm: true`. This records an audit event and settles or releases the original reservation without sending. Expiry is not confirmation of cancellation.

To roll back, turn off both Inbox features, let reconciliation finish, resolve pending operations, stop all writers, back up PostgreSQL and apply [0037 rollback](packages/database/migrations/rollback/0037_x_delivery.sql) before [0036 rollback](packages/database/migrations/rollback/0036_x_inbox.sql). This removes private tables and pending Chat OAuth attempts, preserves settled accounting and refuses unresolved subscriptions or sends. Then restore the prior application version.

## Offline checks

Apply [0037](packages/database/migrations/0037_x_delivery.sql) after 0036. It adds claims, subscription leases and content-independent receipts. Run `node scripts/test-x-worker.mjs` after the dry-run Worker build. For a synthetic visual check run `node tests/x-chat-preview.mjs`, open `http://127.0.0.1:49182/` and use Tab and Enter to open Studio. Type a draft, then press F2 to add a newer conversation and F3 to remove the original one. The draft must stay with the original and never move to the new sender.

## Required before real use

Review the Cloud privacy notice and X scope approval; validate owner provisioning and Connected App bindings on an authorized sandbox account. Verify payload tags, key versions and rotation, request acceptance, media access, pagination, inventory after revocation (including whether app bearer inventory is needed), actual subscription creation and removal, timing and rate limits. Compare real usage in the X console to expected costs. Check production Worker CPU, memory, bundle and subrequest limits with the target plan. [Workers require precompiled Wasm](https://developers.cloudflare.com/workers/runtime-apis/webassembly/); Wrangler's custom build shares the SDK glue with the static module. The Node path uses the official package directly. Local tests do not establish any external approval or charge.
