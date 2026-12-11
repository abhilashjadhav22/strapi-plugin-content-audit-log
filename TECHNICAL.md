# Content Audit Log: technical documentation

Strapi v4 plugin (`strapi-plugin-content-audit-log`), tested on Strapi v4.12.1 (Community Edition). It records content, media and login activity into the `plugin::content-audit-log.log` collection. For setup and config, see [README.md](./README.md). This document describes how it works.

## 1. Files

| File | Purpose |
| --- | --- |
| `package.json` | Plugin identity (`strapi.name: content-audit-log`, `kind: plugin`). Strapi needs it to load a local plugin. |
| `strapi-server.js` | Entry point. Declares default config, registers the content type and service, and in `bootstrap` subscribes to events, schedules retention and mounts the login middleware. |
| `server/content-types/index.js` | Exports the `log` content type. |
| `server/content-types/log/schema.json` | Schema of the log collection. |
| `server/services/content-audit-log.js` | All logic: event handling, request context, write, login recording, retention. |
| `server/utils/sanitize.js` | Removes sensitive keys and truncates large payloads. |

## 2. Content type

Collection `plugin::content-audit-log.log` (table `content_audit_log_entries`).

| Field | Type | Notes |
| --- | --- | --- |
| `action` | string, required | `entry.create`, `entry.update`, `entry.delete`, `entry.publish`, `entry.unpublish`, `media.create`, `media.update`, `media.delete`, `auth.login.success`, `auth.login.failure`, `auth.logout` |
| `model` | string | Content type uid, or `file` for media, `admin::user` or `plugin::users-permissions.user` for auth |
| `entryId` | string | Record id |
| `userId` | string | Id of the acting user or API token |
| `username` | string | Username, or email if the user has no username. For failed logins, the identifier that was typed |
| `userType` | enumeration | `admin`, `users-permissions`, `api-token`, `system`, `anonymous` |
| `ip`, `method`, `route` | string | From the HTTP request |
| `payload` | json | Sanitized record, or auth details (`identifier`, `status`) |
| `createdAt`, `updatedAt` | datetime | Added by Strapi |

Settings: `draftAndPublish: false`. Hidden from the Content-Type Builder (`pluginOptions.content-type-builder.visible: false`). Visible in the Content Manager. The plugin registers no Content API routes, so the log is not reachable over REST.

## 3. Configuration

Defaults in `strapi-server.js`, overridable in `config/plugins.js`:

| Key | Default | Effect |
| --- | --- | --- |
| `retentionDays` | 90 | Rows older than this are deleted by the retention job |
| `maxPayloadKB` | 50 | Larger payloads are replaced (see section 6) |
| `include` | `[]` | If non-empty, only these uids are tracked for entries and media |
| `exclude` | `[]` | These uids are never tracked. Takes priority over `include` |

Tracking rule (`isTracked`): `exclude` wins. Otherwise, when `include` is set, only listed uids are tracked. When it is empty, every `api::*` type and `plugin::upload.file` (media) is tracked.

## 4. Event capture

### 4.1 Content and media events

In `bootstrap`, `subscribe()` registers a listener on `strapi.eventHub`. For each event:

1. Ignore events not in `ENTRY_EVENTS` or `MEDIA_EVENTS`.
2. Resolve the uid: `payload.uid` for entries, or, if that is missing, the content type whose `modelName` equals `payload.model`. Media uses `plugin::upload.file`. Ignore if the uid is missing or equal to the log's own uid (prevents recursion).
3. Ignore if the uid is not tracked (section 3).
4. Build the row: `model`, `entryId` from the record id, the request info (section 5), and the sanitized, truncated record as `payload`.
5. Write it (section 7).

Event payload shapes, as emitted by Strapi 4.12.1:
- Entries from the entity service (create, update, delete): `{ model, uid, entry }`.
- Entries from the Content Manager (publish, unpublish): `{ model, entry }`, with no `uid`. The uid is resolved from `model` (step 2 above). Publishing also emits `entry.update` from the entity service, so one publish writes two rows.
- Media: `{ media }`. Emitted by the upload plugin.

Listener errors are caught and logged, so a bad event cannot break the request that caused it.

### 4.2 Login and logout events

Admin login, admin logout and app login are not in the event hub. They are captured by a Koa middleware (`authLogging`, section 8).

## 5. Who did it: request context

`strapi.requestContext.get()` returns the Koa context of the current request (set for every HTTP request). It's read when the event fires, so the listener sees the same request as the caller.

| Auth strategy on the request | `userType` | `userId` source |
| --- | --- | --- |
| `admin` | `admin` | `ctx.state.user.id` |
| `users-permissions` | `users-permissions` | `ctx.state.user.id` |
| `api-token` | `api-token` | `ctx.state.auth.credentials.id` |
| Any other, or unauthenticated HTTP | `anonymous` | none |
| No request context (cron, scripts, bootstrap) | `system` | none |

`username` is `user.username`, or `user.email` if there's no username. `ip`, `method` and `route` (path only, no query string) come from `ctx.request`.

## 6. Sanitization and truncation

**Sanitize** (`sanitize.js`):
- Recursively removes, at any depth, keys named `password`, `resetPasswordToken`, `confirmationToken`, `token` or `accessKey` (case-insensitive).
- Removes top-level fields whose schema has `private: true`.
- Stops at depth 20 to protect against very deep or cyclic data.
- Limitation: `private` fields inside components, dynamic zones and relations are not detected. Only the key-name rules apply there.

**Truncate**: if the JSON size exceeds `maxPayloadKB`, the payload becomes:
```json
{ "truncated": true, "originalBytes": 61451, "maxBytes": 51200, "preview": "<first maxBytes of the JSON>" }
```
Payloads within the limit are stored unchanged.

## 7. Writing

`write(data)` calls `strapi.db.query(LOG_UID).create(...)`. This goes straight to the database, so it creates no events. The call is fire-and-forget: the promise is not awaited, and a failure is logged with `strapi.log.error`. A failed write never fails the original request, but the row is lost.

## 8. Login and logout recording

`authLogging` is a Koa middleware added with `strapi.server.use` in `bootstrap`. It applies only to:

| Path | Method | `userType` | Recorded as |
| --- | --- | --- | --- |
| `/admin/login` | POST | `admin` | `auth.login.success` or `auth.login.failure` |
| `/admin/logout` | POST | `admin` | `auth.logout` |
| `/api/auth/local` | POST | `users-permissions` | `auth.login.success` or `auth.login.failure` |

Outcome rules:
- **Success:** no error thrown and response status below 400. The user comes from the response body: `body.data.user` for admin, `body.user` for app users.
- **Failure:** an error is thrown, or the status is 400 or higher (for example wrong password, rate limiting).
- **Logout:** the user comes from `ctx.state.user`.
- `identifier` is `body.email` or `body.identifier`, as typed. **The password is never read or stored.**

The row's `model` is `admin::user` or `plugin::users-permissions.user`. `payload` holds `{ identifier, status }`.

The middleware re-throws any error after recording, so Strapi's normal error handling still applies. Recording itself is wrapped in try/catch.

## 9. Retention

- Scheduled with `strapi.cron.add` at `0 3 * * *` (03:00 daily), under the name `content-audit-log-retention`.
- `purgeExpired()` deletes rows with `createdAt` before `now − retentionDays`. It works in batches of 1000: select up to 1000 ids, delete them, repeat until none are left.
- The job logs how many rows it deleted, or the error if it failed.
- **Cron must be enabled.** `config/server.js` sets `cron: { enabled: true }`. If cron is disabled, `scheduleRetention` logs a warning at startup and the job never runs.

## 10. Startup sequence

1. Strapi loads `config/plugins.js` and the plugin's `strapi-server.js`.
2. `register` (no-op).
3. `bootstrap`:
   a. Read the effective config and log `[content-audit-log] loaded: tracking <scope>, retention <n> days`.
   b. `subscribe()` to the event hub.
   c. `scheduleRetention()`.
   d. `strapi.server.use(authLogging)`.

Expected log line on a healthy start: `[content-audit-log] loaded: tracking <scope>, retention <n> days`.

## 11. Verified behavior

Tested on a fresh Strapi 4.12.1 app (Node 20, SQLite), with the plugin installed from the packed tarball.

| Check | Result |
| --- | --- |
| Sanitizer removes sensitive keys at any depth and top-level `private` fields | Verified (Node script) |
| Truncation replaces oversized payloads and leaves small ones unchanged | Verified (Node script) |
| Plugin loads at startup | Verified (startup log line) |
| Entry create, update and delete rows | Verified |
| Publish writes `entry.publish` (and `entry.update`) rows | Verified after the uid fallback in section 4.1 |
| Media create and delete rows | Verified |
| Admin login success, failure and logout rows | Verified |
| App user (`/api/auth/local`) login success and failure rows | Verified |
| Typed identifier stored for failed admin login | Verified |
| Passwords and private or token values never stored | Verified |
| Audit rows cannot be edited or deleted in the Content Manager (403) | Verified |
| Retention job deletes expired rows and logs the count | Verified (short test window, per-minute cron) |

## 12. Limits

- **Limited coverage.** Writes made with `strapi.db.query()` or raw SQL are not recorded. Only entity-service, Content Manager and upload events, plus the three auth endpoints, are captured.
- **No admin UI of its own.** Logs are read through the Content Manager. Access is controlled by the Content Manager permissions for the log type.
- **Not the Enterprise feature.** This is a community plugin. It makes no compliance claims.

## 13. Maintenance notes

- Strapi upgrades: the login hook depends on the URL paths and response shapes of `/admin/login`, `/admin/logout` and `/api/auth/local` in Strapi 4.12.1. Recheck these paths after any upgrade.
- Event names and payload shapes (section 4.1) are from Strapi 4.12.1. Recheck them after upgrades. The publish payload differs from the entity-service payload, so do not rely on `payload.uid` being present.
- The retention cron relies on `strapi.cron`. If Strapi changes the cron API, update `scheduleRetention`.
