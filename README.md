# Postset

Postset is an open-source workspace for preparing, approving, scheduling, and publishing social posts. It includes a calendar, a Social Inbox for supported accounts, scoped API keys and remote MCP access. Each installation keeps its data, provider credentials, and media in the infrastructure you configure.

## Self-host with Docker

You need Docker with Compose and Node.js 22.23 or later in the Node 22 series for the setup command.

```sh
npm run setup:docker
docker compose --profile bundled up -d --build
docker compose exec web node --experimental-transform-types scripts/docker-entrypoint.ts maintenance bootstrap
```

Open the one-time setup link in your browser within 30 minutes. Use the same Compose project and `.env` file for upgrades and restarts. The included PostgreSQL instance has no published host port. Local media lives on a separate persistent volume. Compose also starts the publishing scheduler, WebSocket server, and private FFmpeg service.

Edit `.env` to configure the public origin, email, or S3-compatible storage. For an external database, set `DATABASE_URL` first and omit `--profile bundled`. Use a database dedicated to Postset, with TLS for off-host connections and a role allowed to create and modify the application's schema. The configured database and object store must be reachable from the containers.

The default proxy serves HTTP on `127.0.0.1:3000`. For HTTPS, set `APP_URL=https://your-domain.example`, `POSTSET_CADDY_ADDRESS=your-domain.example`, `POSTSET_HTTP_ADDRESS=0.0.0.0:80`, and `POSTSET_HTTPS_ADDRESS=0.0.0.0:443`. Point the domain at the host and allow inbound HTTP/HTTPS so Caddy can issue a certificate.

Run `npm run setup:docker` again after switching to HTTPS to generate the installation’s Bluesky signing key. The command keeps existing secrets and backs up generated values in `.env.local`.

People sign in with a passkey, Google or a 6-digit code sent by email. Email codes need SMTP; without it, sign-in falls back to a password. To offer Google sign-in, create an OAuth client, register `<APP_URL>/api/auth/callback/google`, and set `GOOGLE_LOGIN_CLIENT_ID` and `GOOGLE_LOGIN_CLIENT_SECRET`. Set `POSTSET_TERMS_URL` and `POSTSET_PRIVACY_URL` to show your terms on the sign-up page. Set `POSTSET_GTM_ID` (for example `GTM-XXXXXXX`) to load Google Tag Manager; leave it empty to load nothing. Postset sends no Content-Security-Policy, so tags added in GTM run unchanged; if you add a CSP in front of Postset, allow the domains your tags need. Consent/cookie banners are configured inside GTM.

Without SMTP, an operator can issue a one-time reset link.

```sh
docker compose exec web node --experimental-transform-types scripts/docker-entrypoint.ts maintenance reset user@example.com
```

Keep `.env` and any `.env.local` backup private. Back up PostgreSQL and the media volume or bucket, and keep a separate protected backup of `POSTSET_ENCRYPTION_KEY`. Restore the original key alongside the corresponding database. The application rejects a key that cannot decrypt the database's validation record.

## Self-host on Cloudflare Workers

Build the web assets with `npm run build`. Set up an HTTPS domain, a dedicated S3-compatible bucket, a TLS-enabled PostgreSQL instance reachable via Cloudflare Tunnel and a Workers VPC service, and a Hyperdrive configuration for that service. Run the migrations from an environment with private database access. The Worker uses the `HYPERDRIVE` binding to connect.

Keep `APP_URL`, `POSTSET_WORKER_NAME`, `POSTSET_HYPERDRIVE_ID`, and application settings in an ignored configuration file. Generate a dedicated `AUTH_SECRET` of at least 32 characters and a base64url-encoded 32-byte `POSTSET_ENCRYPTION_KEY`. Retain both across redeployments. Use S3 keys scoped to the bucket and configure the complete group listed in [.env.example](.env.example).

Authorize Wrangler in the target account. The publishing queue name is the Worker name followed by `-publish`. These commands use the default Worker name.

```sh
npx wrangler queues create postset-self-hosted-publish
node --env-file=.env.local infra/cloudflare/configure.mjs
node --env-file=.env.local infra/cloudflare/upload-secrets.mjs
npx wrangler deploy --config .wrangler/postset.json
```

Wrangler may ask you to create an empty Worker when uploading secrets to a new name. The generated configuration attaches the custom domain on the deploy step. PostgreSQL operator credentials belong in the migration environment, and Cloudflare management credentials belong in the provisioning environment.

Set `POSTSET_MEDIA_CONTAINERS=true` when you want the Worker to normalize oversized supported images. Wrangler uses Docker to build the media image. Compatible originals work directly with the supported providers.

Set `POSTSET_PLACEMENT_REGION` to a cloud region hint in `provider:region` form (for example `gcp:northamerica-northeast1`) to emit targeted placement in the generated Worker configuration. Leave it unset for no placement.

To enable outbound webhooks and OAuth client metadata discovery on Workers, run `apps/worker/egress.ts` on a private host accessible through a Workers VPC HTTP service. Put its service ID in `POSTSET_EGRESS_VPC_SERVICE_ID` and give the relay and Worker the same `POSTSET_EGRESS_SECRET`. The relay validates public HTTPS destinations and connects to the validated address.

If Workers cannot reach your SMTP server directly, set `POSTSET_MAIL_VIA_RELAY=true` in the Worker deployment configuration. Supply the SMTP settings and HTTPS `APP_URL` to the private relay as well. You can verify SMTP authentication from the Worker through the relay without sending a message.

## Social providers

| Provider | Publishing | Inbox | OAuth settings |
| --- | --- | --- | --- |
| X | Text and up to four supported images | Public mentions and replies; optional one-to-one [X Chat](X-INBOX.md) | `X_CLIENT_ID`, `X_CLIENT_SECRET` |
| LinkedIn | Text to a member profile with Share on LinkedIn | Unavailable | `LINKEDIN_CLIENT_ID`, `LINKEDIN_CLIENT_SECRET` |
| Facebook Pages | Text and an optional JPG or PNG on a selected Page | Public comments and replies on recent posts, optional Messenger DMs | `META_APP_ID`, `META_APP_SECRET`, optional `META_INBOX_PERMISSIONS` and `META_MESSAGING_PERMISSIONS` |
| Instagram | One JPG or a carousel of 2–10 JPGs with an optional caption on a professional account linked to a Page | Public comments and replies on recent posts, optional Instagram DMs | `META_APP_ID`, `META_APP_SECRET`, `META_INSTAGRAM_CONFIG_ID`, optional `META_INBOX_PERMISSIONS` and `META_MESSAGING_PERMISSIONS` |
| Threads | Text | Public mentions and replies with advanced app access | `THREADS_APP_ID`, `THREADS_APP_SECRET`, optional `THREADS_INBOX_PERMISSIONS` |
| Bluesky | Text and optionally up to four images on Bluesky-hosted accounts | Optional Chat DMs | HTTPS `APP_URL`, an installation-specific ES256 `BLUESKY_PRIVATE_JWK`, optional `BLUESKY_IMAGE_PERMISSIONS` and `BLUESKY_MESSAGING_PERMISSIONS` |
| Pinterest | One JPG or PNG, or an optional MP4 video Pin, on a selected board | Unavailable | `PINTEREST_APP_ID`, `PINTEREST_APP_SECRET`, optional `PINTEREST_SANDBOX` and `PINTEREST_VIDEO_PINS` |
| YouTube | One MP4 with title, visibility and audience | Unavailable | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, optional `YOUTUBE_PUBLIC_UPLOADS` |
| Google Business Profile | Standard updates on a selected self-hosted location | Reviews and replies | `GOOGLE_BUSINESS_CLIENT_ID`, `GOOGLE_BUSINESS_CLIENT_SECRET` |
| TikTok | One MP4 via Direct Post or a draft to complete in TikTok | Unavailable | `TIKTOK_CLIENT_KEY`, `TIKTOK_CLIENT_SECRET`, `TIKTOK_DIRECT_POST` or `TIKTOK_DRAFT_UPLOAD` |

Register the exact OAuth redirect `<APP_URL>/api/v1/social/callback/<provider>` for each app. Connect the account in Workspace Settings. Provider scopes, account permissions, and review status determine which operations are available. For X Activity, configure the existing `<APP_URL>/webhooks/x` ID. Review [migrations 0036–0037, subscription ownership, X Chat setup, MCP permissions and rollback](X-INBOX.md) before upgrading. Chat is off by default. Public mentions use polling when managed subscriptions are not available.

Direct messaging is off by default. Set `META_MESSAGING_PERMISSIONS=true` only after your Meta app is approved for the messaging permissions of the accounts you connect. Facebook Pages require `pages_messaging`, and Instagram requires `instagram_manage_messages`. Both require `pages_manage_metadata`. `META_INBOX_PERMISSIONS` controls public comments independently. Set `BLUESKY_MESSAGING_PERMISSIONS=true` to request Bluesky Chat scopes. Reconnect existing accounts to grant the new permissions and enable Inbox for the accounts you want to sync.

Set `BLUESKY_IMAGE_PERMISSIONS=true` to request `blob:image/*`, then reconnect Bluesky. This setting defaults to false. The Postset media engine converts JPG, PNG and WebP attachments to JPG and removes metadata before upload. A Bluesky post can include 1–4 images, up to 2 MB per image, with or without text.

Instagram carousels use the existing publishing permission and the HTTPS Postset origin for media delivery. Attach 2–10 JPGs up to 8 MB each. Postset sends them in attachment order, with the caption on the carousel.

Set `PINTEREST_VIDEO_PINS=true` to request `pins:read` alongside the existing publishing scopes, then reconnect Pinterest. This setting defaults to false. Attach one MP4 up to 25 MiB. Pinterest uses its first frame as the cover. Postset waits for Pinterest to finish processing the upload before creating the Pin. If processing exceeds the retry window, the destination fails before the worker calls Create Pin. A Pin is published once Pinterest returns its ID. If the create request has an uncertain outcome, verify the board before resolving the destination in Postset. Pinterest Trial access restricts Pin visibility to the creator. Public production Pins require Standard access.

Run `npm run db:migrate` before updating the Worker or Node services to this release. The new nullable column lets the worker resume checking an uploaded video after a retry. Docker Compose applies the migration through its `migrate` service. [Migration 0033](packages/database/migrations/0033_provider_media_upload.sql)

Run `npm run db:migrate` before updating the Worker or Node services to this release. Inbox conversations can now be assigned to an authorized agent as well as to a workspace member, from the app, the REST API and MCP. The new nullable column holds the assigned agent and is cleared when that agent is revoked. Docker Compose applies the migration through its `migrate` service. To roll back, stop processes running this version and apply its rollback SQL while it is the latest applied migration. [Migration 0034](packages/database/migrations/0034_inbox_agent_assignee.sql) · [Rollback](packages/database/migrations/rollback/0034_inbox_agent_assignee.sql)

Run `npm run db:migrate` before updating the Worker or Node services to this release. The new nullable `credential_id` column records which agent credential reviewed a post. Docker Compose applies the migration through its `migrate` service. To roll back, stop processes running this version and apply its rollback SQL while it is the latest applied migration. [Migration 0035](packages/database/migrations/0035_agent_review_credentials.sql) · [Rollback](packages/database/migrations/rollback/0035_agent_review_credentials.sql)

Run `npm run db:migrate` before updating the Worker or Node services to this release. Postset now keeps a small copy of each connected account’s profile picture in a new table and shows it to signed-in people who can see the account. The worker refreshes pictures every six hours. Docker Compose applies the migration through its `migrate` service. To roll back, stop processes running this version and apply its rollback SQL while it is the latest applied migration. [Migration 0039](packages/database/migrations/0039_account_avatars.sql) · [Rollback](packages/database/migrations/rollback/0039_account_avatars.sql)

For TikTok, verify ownership of the HTTPS origin or the `<APP_URL>/api/provider-media/` URL prefix in TikTok for Developers. Enable the operations approved for your app. Set `TIKTOK_PUBLIC_POSTS=true` once the app passes the Direct Post audit. A signed-in person confirms each video. Drafts uploaded to TikTok show as sent to the TikTok inbox until TikTok confirms publication. Google Business Profile requires the self-hosted operator’s approved Google project and a signed-in person for updates and replies.

## API, agents, and webhooks

Health and OpenAPI are available at `/api/v1/health` and `/api/v1/openapi.json`. An organization administrator creates a scoped API key under Settings. Send it as a bearer token.

To publish these formats through REST or MCP, attach uploaded media IDs to the draft in display order, then schedule or publish with `includeMedia` enabled for the destination. Pass optional `mediaAlt` entries (`{ id, alt }`) when creating or updating a draft to describe attached images for X and Bluesky; an empty string clears the description and omitted attachments keep their current one. The account capabilities endpoint and `postset.get_social_capabilities` return `publishingFormats` with availability and denial reasons for Bluesky images, Instagram carousels and Pinterest video Pins.

Send a fresh `Idempotency-Key` when you create a draft, schedule or publish a post, retry a failed destination, queue an Inbox reply, start a media upload, register a webhook, or issue a credential. For other writes that accept the header, OpenAPI marks it as optional. Resend the same key with the same JSON when retrying a request. Postset replays the original successful result and returns `409 idempotency_key_conflict` if you change the payload. This implementation keeps replay records for 24 hours and removes expired records through the existing background worker. Temporary authorizations in replayed responses keep their original expiry.

Use `limit` (50 by default, up to 100) on `GET /api/v1/publications` or `postset.list_posts`. Keep your workspace and date filters when passing `pagination.next_cursor` back as `cursor`. A null cursor marks the final page. The `from` boundary is inclusive and `to` is exclusive.

Remote agents use Streamable HTTP at `<APP_URL>/mcp` and discover OAuth endpoints through `/.well-known/oauth-protected-resource/mcp`. Register the agent's exact callback and choose its workspace roles, accounts, and scopes. Clients may use an HTTPS client metadata document when discovery is enabled. Access tokens expire after 15 minutes. Refresh tokens rotate and revocation also ends grants to queued operations. Agent media tools transfer media without credentials in tool output: `postset.create_media_upload` returns an upload URL that accepts only the declared file bytes, `postset.get_media` returns small images inline, and `postset.get_media_link` returns a temporary read authorization separate from the OAuth access token. Supply `idempotencyKey` in the arguments to draft creation, scheduling, Inbox reply, and upload-intent tools.

Admins can register outbound webhooks and view delivery history in Settings. Validate `Postset-Signature` against the HMAC-SHA256 of `Postset-Timestamp`, a period, and the original body bytes. Reject stale timestamps and deduplicate using `Postset-Event-Id`. Endpoint secrets appear at creation and rotation. An idempotent retry of creation can replay its original response.

## Develop and verify

```sh
npm ci
npm run db:migrate
npm run build
npm run dev:api
```

Set `APP_URL`, `AUTH_SECRET`, `POSTSET_ENCRYPTION_KEY`, and `DATABASE_URL` in `.env.local` before running the local API. Use `npm run dev:worker` to run background jobs. The Node application serves the compiled web assets and HTTP API on the configured origin. For hot reload, use `APP_URL=http://localhost:5173 PORT=3000 npm run dev:api` in one terminal and `npm run dev` in another.

```sh
npm run lint
npm run typecheck
npm test
npm run build:worker
```

Set `POSTSET_TEST_DATABASE_URL` to a disposable PostgreSQL instance for the integration test. The test role needs permission to create a temporary database. The test removes only the database it creates.

Postset is licensed under the [GNU Affero General Public License](LICENSE). Manrope is distributed under the [SIL Open Font License](apps/web/public/licenses/manrope-OFL.txt).

## Request limits

Postset uses shared PostgreSQL counters for technical request limits. The same settings apply to all callers regardless of billing plan. An exhausted bucket returns HTTP 429 with `Retry-After` in whole seconds. A window starts with its first request, and blocked requests leave its expiry intact. Health checks at `/api/v1/health` are exempt. The rate limit applies before idempotency, including to replays. After a 429, wait for `Retry-After` and retry with the same idempotency key and payload.

| Environment variable | Default | Scope |
| --- | ---: | --- |
| `POSTSET_RATE_LIMIT_WINDOW_SECONDS` | 60 | Length of each window, up to 3,600 seconds |
| `POSTSET_RATE_LIMIT_IP` | 1200 | REST and MCP ingress per client network, including unauthenticated traffic |
| `POSTSET_RATE_LIMIT_AUTH` | 30 | Authentication actions and OAuth token exchange per client network |
| `POSTSET_RATE_LIMIT_AUTH_READ` | 120 | Authentication reads per client network |
| `POSTSET_RATE_LIMIT_READ` | 300 | REST reads per user or API key |
| `POSTSET_RATE_LIMIT_WRITE` | 120 | REST writes per user or API key |
| `POSTSET_RATE_LIMIT_PUBLISH` | 60 | Publication actions per user or API key |
| `POSTSET_RATE_LIMIT_INBOX` | 180 | Inbox requests per user or API key |
| `POSTSET_RATE_LIMIT_WEBHOOK` | 60 | Webhook management requests per user or API key |
| `POSTSET_RATE_LIMIT_MCP` | 180 | MCP HTTP requests per agent grant, including requests using refreshed tokens |
| `POSTSET_RATE_LIMIT_ORG_MULTIPLIER` | 5 | Organization allowance as a multiple of the corresponding principal limit |
| `POSTSET_RATE_LIMIT_WORKSPACE_MULTIPLIER` | 2 | Shared allowance for an accessible workspace targeted in the REST path |

Use the same positive integer settings across replicas. Authentication also applies endpoint-specific protections for operations such as sign-in and sending recovery email. Docker's bundled proxy sets the client address. In a separate Node deployment, enable `POSTSET_TRUST_PROXY=true` only when the trusted proxy replaces `X-Postset-Client-IP` on every request and the application cannot be reached directly. Workers use Cloudflare's visitor address. IPv6 requests are grouped by /64. Requests without a trusted address share a fallback bucket.

Apply `npm run db:migrate` before starting this version. Docker Compose applies migrations through its `migrate` service. To roll back the request counter migration, stop processes running this version and apply [its rollback SQL](packages/database/migrations/rollback/0032_request_rate_limits.sql) while it is the latest applied migration. The counters are disposable, and the forward migration can be applied again.

## Rotate the deployment encryption key

When upgrading from a release that only reads the legacy encryption format, stop its web and background processes before starting this version.

1. Back up PostgreSQL and retain the current encryption key separately in your secret store. Generate a fresh, random 32-byte key encoded as unpadded base64url. Store the fresh key as `POSTSET_ENCRYPTION_KEY` and the former key as `POSTSET_PREVIOUS_ENCRYPTION_KEY`. The latter is optional during regular operation.
2. Switch every web and background process, including Workers serving queues and scheduled jobs, to the new configuration. Drain all old instances and in-flight work before continuing so that only the fresh key is used for new writes. Install this release across all processes before enabling rotation. Its encryption code reads both the legacy format and the versioned format it writes.
3. Run the command from a private operator environment with access to PostgreSQL. For Node or Workers, inject the two keys and the direct `DATABASE_URL` into that environment and run:

   ```sh
   npm run secrets:rotate
   ```

   On Docker Compose, use the same project and protected environment file as the running services:

   ```sh
   docker compose run --rm --no-deps web rotate-secrets
   ```

   The command updates social credentials, webhook signing secrets, queued email payloads, active OAuth state including Bluesky sessions, and encrypted idempotency responses. It commits batches separately and only replaces the database key check after the scan finishes. After an interruption, rerun with the same pair of keys. Rerunning after success reports zero reciphered records.
4. After the command succeeds, allow 15 minutes from the last use of the former write key for any outstanding signed media links to expire. Remove `POSTSET_PREVIOUS_ENCRYPTION_KEY` from all runtimes and restart or redeploy. On Workers, explicitly delete the old key binding using `npx wrangler secret delete POSTSET_PREVIOUS_ENCRYPTION_KEY --config .wrangler/postset.json`. Keep the old key in protected offline storage as long as any database backup may require it. Start a fresh publication listing if a cursor issued under the former key returns `invalid_cursor` after that key is removed. A binary rollback to a version that only supports the legacy encryption format requires restoring the corresponding database backup and key together.
