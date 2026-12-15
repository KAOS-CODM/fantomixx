# Account and engagement schema

## Existing PocketBase state verified

The local `pocketbase-local/pb_data/data.db` and `pocketbase-server/pb_data/data.db`
databases were inspected read-only. Their collection names, fields, access rules,
and auth options match for the relevant collections:

- `users` is a public-registration auth collection with password auth enabled.
  Its `role` and `active` fields are protected. Its current auth rule is empty,
  so email verification is not currently required for login.
- `admins` is a separate auth collection with its own `role` and `active` fields.
  It has no public collection rules.
- `comics` records use native 15-character PocketBase IDs and are publicly
  readable; create, update, and delete rules are locked to superusers.
- `chapters.comic_id` is a relation to the existing `comics` collection.
  Chapter writes are likewise locked to superusers.
- `role_audit` is server-only.
- No reading-list, favorites, comic-like, comment, or comment-like collection
  currently exists.

Existing comics, chapters, CBZ files, user records, administrator records, role
fields, and access rules will be preserved. The new migration is additive and
reversible; its down migration removes only the collections it creates.

## Proposed collections

All collection API rules (`listRule`, `viewRule`, `createRule`, `updateRule`,
`deleteRule`) are `null` (superuser-only). Express endpoints perform the
authorization and validation; no new public PocketBase rule is introduced.

| Collection | Fields and relationships | Indexes / uniqueness |
| --- | --- | --- |
| `reading_list` | `user` (optional cascading relation to `users`), `admin` (optional cascading relation to `admins`), `comic` (required relation to `comics`, cascade delete), PocketBase `id` / timestamps. Exactly one account relation is written by the server. | Unique `(user, comic)` and unique `(admin, comic)` |
| `favorites` | Same ownership and comic references as `reading_list`, stored independently. | Unique `(user, comic)` and unique `(admin, comic)` |
| `comic_likes` | `comic` (required relation to `comics`, cascade delete), optional cascading `user` and `admin` account relations, `identity` (server-derived key). | Unique `(comic, identity)` |
| `comic_comments` | `comic` (required relation to `comics`, cascade delete), optional cascading `author_user` / `author_admin` relations, optional `parent_comment` relation to another comment, `content` (plain text, 2,000-character maximum), PocketBase timestamps. Exactly one author relation is written by the server. Deleting a parent clears the reply relationship so replies remain in the discussion. | Comic + creation-time index |
| `comment_likes` | `comment` (required relation to `comic_comments`, cascade delete), optional cascading `user` and `admin` relations, `identity` (server-derived key). | Unique `(comment, identity)` |
| `password_reset_tokens` | Server-only hashed one-time token, account collection and ID, expiry. The plaintext token is sent only to the account email and never stored. | Unique token hash; account lookup index |

PocketBase-generated 15-character IDs remain the IDs for comics, comments, and
all new records. The API accepts only existing comic/comment IDs and always
resolves them against PocketBase before writing.

## Authentication and authorization decisions

- Reader login tries the `users` and `admins` auth collections independently.
  The selected collection name and ID are stored in the server-side session;
  the role is never accepted from the browser.
- `/api/auth/session` re-fetches the account from the stored collection and
  derives `role` and `active` from that authoritative record. Admin status means
  `role === "admin"` and `active === true`. Stale, missing, or disabled accounts
  lose their authenticated state.
- The existing admin login continues to use both collections. `/api/admin/*`
  and `/admin` keep their independent `requireAdmin` check, which revalidates
  the account with the server-only PocketBase client on every protected request.
  Existing role management and last-active-admin protection remain in place.
- The public navigation is derived from the validated session: guests get
  Login / Sign up; active accounts get account/library links; only active
  administrators get the Admin link.
- Role and active state are refreshed from PocketBase for each protected
  request. The role-change queue prevents concurrent last-admin changes within
  one Express process; a multi-instance deployment needs a shared lock or
  transactional coordination.
- Account-owned reads and mutations are scoped to the account ID and collection
  in the server session. Users cannot choose an owner ID in request bodies.
- Comments require an authenticated account. Author ownership is checked on
  edit/delete. Public responses include only the author's ID and display name,
  never email or other private fields.

## Guest likes

The server issues a random opaque guest ID in a signed, `HttpOnly`, `SameSite`
cookie (`Secure` on HTTPS). The signature uses the configured session secret;
the browser never submits an identity field. The server verifies the signature,
hashes the opaque ID, and stores only that derived identity in the like record.
Invalid/missing cookies are replaced with a fresh server-issued identity.
Per-IP rate limits apply to guest like mutations; same-site cookie policy
reduces cross-site request risk. Comic and comment likes use distinct target
relations and uniqueness constraints.

## Express API shape

- `POST /api/auth/login`, `POST /api/auth/register`, `GET /api/auth/session`,
  and `POST /api/auth/logout`. Password-reset request and confirmation use
  PocketBase's native auth-collection endpoints directly from the frontend.
- `GET/POST/DELETE /api/account/library...` and
  `GET/POST/DELETE /api/account/favorites...`.
- `GET/POST /api/comics/:id/comments`; replies are posted with a validated
  `parentComment` ID that must belong to the same comic. Owner-only `PATCH` and
  `DELETE` for individual comments.
- `GET /api/engagement/comics?ids=...` for comic like counts and viewer state.
- Idempotent desired-state like endpoints for comics and comments; the database
  unique indexes are the final duplicate-like guard.

Verification and password-reset requests use PocketBase's configured auth
collection templates and SMTP settings. Password reset uses PocketBase's
native request/confirm endpoints for the `users` and `admins` collections.
Their reset email templates should link to the Fantomixx reset page with the
matching collection name and PocketBase `{TOKEN}` value. EmailJS is used only
by the public contact and recommendation forms through its browser SDK; the
service ID, template ID, and public key are runtime public config, and no
private key is used. The existing `password_reset_tokens` collection is
legacy schema and is no longer read or written by the app. Guest-like and
authentication rate limits are in-memory and per IP; deployments with
multiple Express instances should use a shared rate-limit store.

The account-engagement, comment-reply, and password-reset-token migrations are
applied to the active local `pocketbase-local` database. The separate
`pocketbase-server/pb_data` database is not migrated.
