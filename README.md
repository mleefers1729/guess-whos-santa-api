# Guess Who's Santa API

Express API for a mobile Christmas party game. Requires Node.js 24 for the
deployment image; local Node.js 22.9+ remains supported.

## Development

```sh
npm ci
cp .env.example .env
docker compose up -d db   # local PostgreSQL 17
npm run dev
```

The default server is `http://127.0.0.1:3000` (the frontend's Vite dev server
proxies `/api`). Migrations run automatically at startup. Without
`DATABASE_HOST` the API starts but party routes are disabled.

Tests use Node's test runner. Party tests need PostgreSQL and are skipped
without `TEST_DATABASE_URL`; GitHub Actions provides one:

```sh
TEST_DATABASE_URL=postgres://santa:santa-local-only@127.0.0.1:5432/santa npm test
```

## Game API

Each party stores a disguise pack ID and version. Existing parties and requests
that omit `pack` on the Santa deployment use Santa version 1. Authenticated party
state includes `pack: { id, version }`. The Santa deployment only allows Santa
for new parties and does not add a selector to the Santa site.

The unfinished Mask prototype can use `SITE_BRAND=mask` on a **separate**
deployment with its own database, media storage, and client origin. It defaults
new parties to `year-round` version 1 (seven original disguises, defaulting to
the detective). Set
`ENABLED_SEASONAL_PACKS=santa` to offer the Santa pack to new Mask parties;
remove it and restart the API to stop offering it. Existing parties retain
their pack and remain playable. `GET /api/packs` returns the packs currently
available to new parties. Other pack IDs and disguises from the wrong pack are
rejected. The response is `{ packs: [{ id, version, label }] }`; clients must
support each offered version before allowing a host to create a party. These
settings do not isolate a shared database; do not point both
sites at the same database or storage. `SITE_BRAND` also selects the wording
for API errors, share previews, verification emails, and party notifications.
Mask remains a prototype and is not ready for launch.

### Traffic monitor

`/app-monitor` uses the normal email-code sign-in. `GET /api/monitor/stats`
requires a valid account session whose verified email is
`mitchell.leefers@gmail.com`; the API enforces this, not just the page. Sign out
to switch accounts. Existing sessions remain valid according to the account
session policy below. The API response is not cached.

`POST /api/monitor/visit` records a page load and sets a random, HttpOnly,
SameSite=Lax browser cookie (Secure in production, renewed for one year).
Only its SHA-256 hash and first/last seen times are stored, indefinitely, for
unique-browser estimates. Clearing the cookie, using another browser, blocked
cookies or automated traffic can inflate counts; blocked requests can reduce
them. These are not counts of individual people. Visits to the monitor itself
are excluded. The route has per-IP limits and rejects cross-site requests.
Visitor and party-creation totals start when the migration is deployed: earlier
visits and parties already deleted cannot be recovered. Active party and player
counts include only retained parties (including players added by others); they
decrease as players are removed or parties expire. A database trigger counts
successful new parties even after their records are deleted.

Party-creation totals and daily counts, active party/player counts, stage
breakdowns, and their history exclude parties hosted by
`mitchell.leefers@gmail.com`, `mitch@gettapweave.com`, or `mitch@cribbi.co`.
All players in those parties are excluded from active counts. Other hosts'
parties remain included, even if one of these accounts joins. Traffic and ads
are unchanged; excluding an email does not grant dashboard access. Host account IDs and
party membership IDs are retained in monitoring history so the exclusion
survives party deletion and applies when a legacy host links their account.
Migration backfills retained parties; already-deleted records whose ownership
or membership was never recorded cannot be retroactively classified. Creation
metrics subtract identifiable excluded parties from the stored aggregates only
when their creation falls within the corresponding tracking period; parties
created before tracking are not subtracted.

The admin response also includes `history_started_at` and `history`, an ordered
array of UTC daily values for every card. Browser values count unique browsers
visiting that day; page loads, parties created, and ad events are daily counts,
not cumulative totals. Active party/player and rolling seven-day browser values
represent the end of the day, or the current value for today. The ad series uses
existing daily aggregates. Daily browser, page load, party, active-count, and
rolling seven-day browser history begins with the history migration; its first
day may be partial. Earlier unavailable values are `null`, including seven-day
browser values for past days until a full seven days have been recorded. Today's
seven-day value uses existing last-seen timestamps.

To maintain this history after party cleanup, the database retains party and
player IDs with start, deletion, and party creation timestamps, without names
or photos. Daily visit records retain the existing anonymous browser hash and
last visit time for that day. These statistics have no automatic deletion
schedule. Active history applies the configured party retention period.

`POST /api/monitor/ad-events` accepts `{placement, event, destination?}` without
sign-in, but requires `X-Santa-Request: 1`, rejects cross-site requests, and is
limited to 120 events/minute/IP. Placements are `home`, `home-top`, `lobby`,
`guessing`, and `results`. Events are `impression` or `click`; clicks require `ios`, `android`,
or `website` as the destination. Impressions must omit the destination.
The browser counts an impression after at least 50% of the ad is visible in
a visible tab for one continuous second, once per placement per page load,
including across client-side navigation. Clicks include the brand, website,
and both store badges, including middle-clicks. Tracking does not block navigation;
failed requests are logged. These are client-reported estimates, not verified
human audiences or billing measurements.

Ad counts are atomically aggregated by UTC date and placement in
`monitor_ad_daily`, retained indefinitely without new visitor identifiers.
Admin-only stats include `ad_started_at`, all-time `ad_impressions` and
`ad_clicks`, and `ad_daily`: exactly 30 ascending `{day: "YYYY-MM-DD",
impressions, clicks}` rows through today in UTC, including zero-activity days.
Totals include older days outside the chart. Ad tracking begins on migration;
earlier impressions and clicks cannot be recovered. The chart includes a daily
counts table for exact values and accessibility.

`POST /api/monitor/funnel-events` records allowlisted event, source, campaign,
and viewport categories only. It requires the same request header and cross-site
check as ad events and shares its per-IP rate limit. Aggregate daily counts
contain no party, account, or visitor identifiers and are deleted after 90 UTC
days. Admin stats expose the last 30 UTC days, grouped by those dimensions.
These client-reported events include creator/test activity and are not unique
people or connected conversions; shares and the second-photo threshold are
estimates. Raw campaign values are not stored.

All routes are under `/api`, return `Cache-Control: no-store`, and use JSON
errors `{ "error": "message" }`. Players authenticate with
`Authorization: Bearer <token>`; the token is returned once on create/join and
only its SHA-256 hash is stored. Account-backed players instead use a persistent
HttpOnly session cookie; no player token is returned for them.
Guests may create parties without an account; creation is limited to five per IP
per 15 minutes per API instance, in addition to the general creation limit.
These in-memory limits are not a distributed abuse defense. Deploy the API
and complete its rollout before deploying the frontend that depends on guest
hosting and funnel events.

### Passwordless accounts

Configure `AUTH_EMAIL_FROM` with a SendGrid-authenticated email address (no display
name) and `SENDGRID_API_KEY` with Mail Send permission. ECS injects the key from
Secrets Manager; it is never stored in source or logged. Missing delivery
configuration returns an explicit `503`; there is no log-code or development
authentication bypass. Tests inject a fake mailer and do not send real email.
Sign-in emails include a Santa-themed HTML layout using the site's public Santa
icon, plus a plain-text alternative. The code and safety instructions remain
readable even when an email client blocks images.
Verification codes appear once per email part as six contiguous, selectable
digits, near the top of the branded email. Clients that support `user-select`
can select the whole code; touch-and-hold/select instructions work as the
fallback. Email scripts and fake clipboard buttons are not used. The website
retains `autocomplete="one-time-code"` and accepts pasted codes with whitespace
or hyphens while preserving leading zeros. Automatic email-code suggestions
depend on the user's Mail/browser setup and cannot be guaranteed by the template;
verify them on a real iPhone with the updated email.

| Route | Notes |
| --- | --- |
| `POST /auth/code` `{email}` | Sends a six-digit SendGrid code; browser-bound HttpOnly challenge cookie, 10-minute expiry, 60-second resend cooldown and 5 sends/hour/email in PostgreSQL, plus IP limits |
| `POST /auth/verify` `{code, parties?: [{code, token}]}` | Maximum 5 attempts; one use; creates/loads verified account and sets session cookie. Valid legacy tokens link their existing player records; returns `{user, parties, claimed, rejected}` |
| `GET /auth/session` | Returns `{user, parties}` from the database, or `{user: null, parties: []}`. Party records include code, name, phase, playerId, isHost |
| `POST /auth/logout` | Revokes the current database session and clears cookies; other devices remain signed in |

Sessions use random opaque tokens (only hashes stored), `HttpOnly`,
`SameSite=Lax`, path `/`, and `Secure`/`__Host-` names with HTTPS/production.
They renew at most daily, expire after 90 idle days, and have a one-year
absolute lifetime. Sign in again on another device or after cookies are cleared.
Non-read requests using account cookies and all `/auth/*` writes require
`X-Santa-Request: 1`; cross-site Fetch Metadata is rejected. Use the same-origin
`/api` proxy, not cross-origin cookies. Account session routes never cache.

Hosts must sign in before creating a party. Anonymous guests provide an email
for guessing notifications and use the existing bearer flow; they may
optionally link their saved parties on sign-in.
Signing in never grants access by party code or display name alone, never
moves a player already bound to another account, and preserves managed players,
photos and guesses. Once linked, a legacy token cannot bypass account sign-out.
Accounts/emails are independent of party retention; expired parties are not
recovered or extended by logging in. Expired sessions and code records are
cleaned hourly. Codes are salted by a random browser-only challenge token
before hashing and are never logged or returned by the API.

| Route | Who | Notes |
| --- | --- | --- |
| `POST /parties` `{name, partyName?}` | signed-in account | Creates a saved party and host; party name defaults to "<host>’s party" for members; returns `{code, name, playerId, account: true}` |
| `GET /parties/:code/invite` | anyone with the code | `{code, name, open}` for the join screen; `name` is null unless the host set one and the lobby is open (never exposes the host's name) |
| `PATCH /parties/:code` `{name}` | host | Renames the party (1-40 characters) |
| `POST /parties/:code/players` `{name, email}` | anyone with the code | Lobby only; email required for guests, signed-in accounts use their email; names unique per party (case-insensitive) |
| `GET /parties/:code` | members | Party state; supports `If-None-Match` (304) for 3 s polling |
| `POST /parties/:code/submission-notifications/seen` `{playerIds}` | host | Marks 1-100 submission updates seen; hides them across devices without affecting email delivery; repeated acknowledgements are safe |
| `GET /parties/:code/notification-access` | notification link bearer | Validates that link specifically and returns its member's party state, regardless of any account cookie |
| `PUT /parties/:code/media-consent` `{kind, granted}` | members | Lobby only; `kind` is `camera` or `photos`, `granted` is a boolean |
| `PUT /parties/:code/photo` | members | Multipart `photo` + `x`, `y`, `zoom`, `source` (`camera` or `photos`), `shareConsent` (`true`), and optional `disguise` (`happy`, `surprised`, `curious`, `mischievous`, `chill`, `winky`, or `starstruck`; defaults to `happy`); requires saved source consent; lobby only; replaces previous photo. Older disguise values remain accepted for existing clients. |
| `POST /parties/:code/added-players` `{name}` | members | Lobby only; adds a phone-less player managed by the caller |
| `DELETE /parties/:code/players/:id` | host, or the player's adder | Lobby only; deletes their photos and any players they added |
| `PUT /parties/:code/notification-email` `{email}` | member | Changes that member's notification address; revokes previous notification links. If called using a notification link, returns `replacementToken` for the current browser |
| `POST /parties/:code/start` | host | Lobby → guessing; needs ≥ 2 photos; queues notifications transactionally |
| `POST /parties/:code/reopen-submissions` | host | Guessing or reveal → lobby; resets all guesses and reveals and cancels queued guessing notifications |
| `POST /parties/:code/end-guessing` | host | Guessing → final reveal immediately; locks every player, preserves saved guesses, and treats unanswered Santas as no score |
| `PUT /parties/:code/guesses/:photoId` `{playerId}` | members | One guess per Santa (locked); no guessing your own photo or after your reveal |
| `POST /parties/:code/reveal` | members | Reveals and locks guesses for this player; party enters reveal phase after all players reveal |

Photo, media-consent, guess and reveal routes accept `?as=<playerId>` to act for a player you added.
Game state includes a stable, separately shuffled `views` entry for the member
and each player they manage. Each view exposes faces and scores only after that
player reveals. The adder can skip a local player's remaining guesses using
`POST /parties/:code/reveal?as=<playerId>` without saving additional guesses.
Saved guesses still count; skipping locks that player and counts them as finished,
even if they have no photo or guesses. The UI asks for confirmation before
skipping or ending guessing. Ending guessing ignores unsaved browser selections;
reveal selected picks first to save them. Scores are provisional until everyone
has revealed or the host ends guessing. Existing
parties already in the reveal phase remain revealed after migration.
Final leaderboard rows include `badges` IDs. Fastest and slowest compare the
average time between first and last guess for players who made at least two
guesses and guessed every eligible Santa; they require at least two qualifying
players with different times. Sneakiest Santa goes to the photo with the most
incorrect guesses (at least one). Perfect Detective requires at least two
guesses, all correct and complete. Master of Disguise requires at least two
guesses at a photo, none correct. Ties share badges. No badges are exposed
until the party is in the reveal phase.

### Guessing notifications

Each non-host player's first photo submission also queues an email to the
host's notification address and appears in the host-only `submissions` party
state, including delivery status. This includes players managed by the host;
replacing a photo and the host's own photo do not queue updates. The email has
a private host party link with the same access and expiry rules as guessing
links. Failed deliveries are retried, including after guessing starts; if the
host has no notification address, delivery waits until one is added. Updates
are removed with the submitting player or expired party. Existing photos are
not backfilled when this feature is deployed.

Starting guessing queues one email per direct member with an address. Managed
players are covered by the member who added them. Existing guests without an
address are shown a form and the host sees a warning; starting is not blocked.
An address added during guessing queues that member's notification.
Reopening submissions deletes queued guessing notifications, but emails
already sent or in flight can still arrive and their private links remain
valid. Starting guessing again queues fresh notifications for current players.
Email addresses are private to the member and are not independently verified
when entered by guests. SendGrid accepts the email for delivery; acceptance does
not guarantee delivery. A database-backed worker retries failed sends with
backoff and shows the host when a send is being retried. A crash or uncertain
provider response can result in duplicate emails.

Each notification has a random, party-scoped bearer link. Only its hash is
stored; the token is in the URL fragment, not the HTTP request or server access
logs, and SendGrid click tracking is disabled. The frontend removes the fragment
and saves the token in browser storage after validation. The link can be used
until the party expires or the member changes their notification email; anyone
with it can act as that member (including managed players), but it does not
grant access to their account or other parties. It can optionally be linked to
an account through the normal email-code verification flow. Email links may be
copied or forwarded, so recipients should keep them private.

### Photo privacy model

- Each player's `media_consent` stores the latest camera/photo-picker consent
  decisions, server timestamps, acting member ID and notice version (1).
  These are app consent records, not claims about browser/OS permission.
  Successful uploads atomically record party-sharing consent with the photo.
  State exposes `mediaConsent` only for the caller and players they added;
  records expire with their player/party. Consent is required for new uploads,
  including replacement photos for players created before this migration.
- On upload the server validates the image (JPEG/PNG/WebP, ≤ 10 MiB, ≤ 20 MP,
  single frame), auto-orients it and produces two metadata-stripped WebP files:
  - **eyes**: only the pixels inside the Santa eye window (420×96), computed from
    the same geometry as the frontend SVG. This is all anyone sees before reveal.
  - **face**: the full photo (≤ 1024 px) for the reveal.
- Object keys are random UUIDs (`media/<party>/<photo>.webp`,
  `reveals/<party>/<photo>.webp`); names never appear in keys or URLs.
- Before a player's reveal, their view contains no face URLs or Santa→player
  mapping (they only learn which Santa is their own). Face URLs are issued only
  to authenticated members for their own revealed view or a revealed player
  they manage. A shared device can access all of its managed players' views.
- Photo URLs are signed per object and expire in 10–15 minutes: CloudFront
  signed URLs in production; HMAC-signed `/api/local-media/...` URLs locally.
- Parties are inaccessible after 30 days and deleted hourly (cascading to
  players, photos and guesses); S3 lifecycle deletes objects after 30 days.
- Display names are stored in plain text in the encrypted RDS database. Hashing a
  name would not protect it (names are easy to guess) and would prevent showing
  it at the reveal; tokens are hashed instead.
- Party members can still screenshot a revealed face; no web app can prevent that.

### Social result previews

- `GET /api/capabilities` reports `serverGeneratedShareCards: 1` when this
  sharing API is installed. Deploy and wait for the entire API rollout before
  publishing a frontend that requires this capability.
- `POST /api/parties/:code/share-cards?as=:playerId` creates a card from the
  server's party snapshot and returns `{url, imageUrl, score, total, expiresAt}`.
  The caller must be a party member and the selected player must have revealed.
  It requires the same-site request header and is limited to 10 requests per IP
  per 15 minutes. Older clients may send one PNG upload up to 8 MiB, but its
  contents are ignored. Deploy the API before the new frontend.
- The signed link serves Open Graph metadata so Facebook and other social
  platforms can display the image preview. The server-generated image contains
  the party leaderboard and only the selected player's own eye strip in their
  disguise, or the default illustration when they have no photo. Cards made
  before everyone reveals label the leaderboard as scores so far.
- The link and CDN image are available for 30 days. The generated PNG is stored
  under a random `shares/<uuid>.png` key; an S3 lifecycle
  rule expires it after 30 days. Social platforms may cache or retain their
  preview longer than the link remains available.
- The versioned `src/share-artwork.json` is generated from the frontend pack
  artwork. Whenever pack artwork or versions change, run
  `node scripts/generate-share-artwork.js ../guess-whos-santa-api/src/share-artwork.json`
  from the frontend repository, review and deploy the API artifact with the
  corresponding frontend changes. Existing pack versions must remain available.

## Hosting foundation

- `GET /health`: process liveness for the container and ALB. Returns
  `{ "status": "ok", "name": "guess-whos-santa-api" }`. Does not check PostgreSQL.
- `GET /api/health`: uncached readiness. Reports `database: "connected"` when the
  database query succeeds, `database: "not-configured"` in local development,
  or a `503` with `database: "unavailable"` on connection/query failure.
- All routes except liveness require `X-Origin-Verify` when the origin secret is
  configured. In AWS, CloudFront injects it, the ALB checks it, and Express checks
  it again. The ALB permits ingress only from the CloudFront managed prefix list.
- Production explicitly trusts two proxy hops (CloudFront then ALB). Do not use
  this trust configuration on an origin reachable through a shorter proxy path.
- Production requires HTTPS client origin, origin secret, and database settings.
  PostgreSQL uses a bounded pool and verifies TLS with the regional AWS RDS CA
  bundle downloaded during the Docker build.
- The container runs as non-root on ARM64. No writable local photo store is
  needed. ECS receives DB credentials, the origin secret and the photo-signing
  private key from Secrets Manager.

| Variable | Local default | Purpose |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | ECS supplies `0.0.0.0` |
| `PORT` | `3000` | Listen port |
| `CLIENT_ORIGIN` | `http://localhost:5173` | Exact CORS origin; HTTPS required in production |
| `ENABLE_LOCAL_UPLOADS` | `false` | Legacy unmasked upload testing only; forbidden in production |
| `UPLOAD_DIR` | `./uploads` | Private directory, only created if legacy uploads enabled |
| `MAX_UPLOAD_BYTES` | `10485760` | Legacy upload byte limit |
| `ORIGIN_VERIFY_SECRET` | unset | Required in production |
| `DATABASE_HOST` | unset | Enables DB readiness; required in production |
| `DATABASE_PORT` | `5432` | PostgreSQL port |
| `DATABASE_NAME` | unset | Required when DB is configured |
| `DATABASE_USER` | unset | Supplied via Secrets Manager in ECS |
| `DATABASE_PASSWORD` | unset | Supplied via Secrets Manager in ECS |
| `DATABASE_CA_FILE` | unset | Trusted RDS CA PEM file; required in production (local DB may omit TLS) |
| `MEDIA_BUCKET` / `REVEAL_BUCKET` | unset | S3 buckets for eye strips / faces; required in production |
| `MEDIA_KEY_PAIR_ID` / `MEDIA_PRIVATE_KEY` | unset | CloudFront public key ID and private PEM for signed URLs; required in production |
| `LOCAL_MEDIA_DIR` / `LOCAL_MEDIA_SECRET` | `./media` / random | Local photo storage and URL-signing secret when S3 is not configured |
| `PHOTO_RETENTION_DAYS` | `30` | Party/photo lifetime |
| `AUTH_EMAIL_FROM` | unset | SendGrid-authenticated email address; required in production. The Santa infrastructure sets `signin@guesswhossanta.com`; the display name follows `SITE_BRAND` |
| `SENDGRID_API_KEY` | unset | SendGrid key with Mail Send permission; required in production, injected from Secrets Manager in ECS |
| `AWS_REGION` | `us-east-1` | S3 region |
| `RATE_LIMIT` | on | Set `off` only for tests |

## Legacy upload tests, not the game upload API

`POST /api/uploads` is **disabled by default** and responds with JSON `404`.
To test the pre-existing private disk pipeline locally only, set
`ENABLE_LOCAL_UPLOADS=true` in `.env`, then:

```sh
curl -F 'photo=@portrait.jpg' http://127.0.0.1:3000/api/uploads
```

It accepts one `photo` file and no fields: JPEG/PNG/WebP, 10 MiB maximum, single
frame, up to 20 megapixels. It validates decoded content, auto-orients, resizes to
fit 2048 x 2048, strips EXIF/GPS, and writes private WebP under a generated UUID.
Temporary inputs are cleaned after success or failure. Success returns `201`
with `{ "id", "contentType", "width", "height", "size" }`.

This legacy route does **not** disguise a face and is unrelated to the game's
`PUT /api/parties/:code/photo`. Do not enable it on a public server.

Errors use `{ "error": "message" }`: `400` invalid/missing fields, `413` too large,
`415` unsupported type, `422` invalid image content, `429` rate limit (20 local
upload attempts per IP per 15 minutes). Unexpected failures are logged and return
generic `500` messages.

## Not yet implemented

Host transfer if the host leaves, removing players after guessing starts,
pagination for very large parties, and per-party rate limits shared across
tasks (current limits are per task, per IP).

Infrastructure is versioned in [infra/](infra/README.md). After the one-time
GitHub OIDC setup, successful pushes to `main` deploy this API and infrastructure
with CDK; pull requests run checks only. The workflow uses the existing stack
and ARM64 image target rather than updating ECS outside CloudFormation.
GitHub Actions uses short-lived OIDC credentials, not long-lived AWS keys;
optional override variables are listed in the infrastructure README. For local infrastructure validation:

```sh
npm ci --prefix infra
npm --prefix infra test
```
