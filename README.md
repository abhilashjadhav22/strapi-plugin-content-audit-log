# Content Audit Log for Strapi

A read-only audit trail for Strapi v4 (Community Edition). It records content changes, publishing, media changes and admin and app-user logins in a `Content Audit Log` collection. You view it in the Content Manager.

Strapi's Enterprise audit log isn't available on Community Edition. This plugin fills that gap for teams that need a record of who changed what.

For how it works internally, see [TECHNICAL.md](./TECHNICAL.md).

## Compatibility

- Strapi **v4** (tested on 4.12.1, Node 20). Strapi v5 is not supported.
- Node 16 to 20.

## Installation

```bash
npm install strapi-plugin-content-audit-log
```

Enable the plugin in `config/plugins.js`:

```js
module.exports = {
  'content-audit-log': {
    enabled: true,
    config: {},
  },
};
```

Enable cron in `config/server.js`. The retention job depends on it:

```js
module.exports = ({ env }) => ({
  // ...your existing settings
  cron: { enabled: true },
});
```

Restart Strapi. The server log should show:

```
[content-audit-log] loaded: tracking all api:: types and media, retention 90 days
```

## What gets logged

| Activity | Action names | How it is captured |
| --- | --- | --- |
| Content changes | `entry.create`, `entry.update`, `entry.delete` | Strapi event hub (entity service) |
| Publishing | `entry.publish`, `entry.unpublish` | Strapi event hub (Content Manager) |
| Media changes | `media.create`, `media.update`, `media.delete` | Strapi event hub (upload plugin) |
| Admin login | `auth.login.success`, `auth.login.failure` | Request hook on `/admin/login` |
| Admin logout | `auth.logout` | Request hook on `/admin/logout` |
| App user login | `auth.login.success`, `auth.login.failure` | Request hook on `/api/auth/local` |

Publishing an entry writes two rows: an `entry.update` row for the save, then an `entry.publish` row.

Each row stores `action`, `model`, `entryId`, `userId`, `username`, `userType`, `ip`, `method`, `route`, `payload` and timestamps.

- `username` is the username, or the email if the user has no username. For failed logins, it is the identifier that was typed.
- `payload` is the sanitized record for content and media changes, or `{ identifier, status }` for login events.
- **Passwords are never stored**, including for failed logins.

By default, every `api::*` content type and media files are tracked. Login and logout events are always recorded.

## Configuration

All options are optional. Defaults are shown.

```js
'content-audit-log': {
  enabled: true,
  config: {
    retentionDays: 90,        // rows older than this are deleted
    retentionCron: '0 3 * * *', // when the retention job runs (daily at 03:00)
    maxPayloadKB: 50,         // larger payloads are replaced with a short preview
    include: [],              // if set, only these content type uids are tracked
    exclude: [],              // these content type uids are never tracked
    trackAdminUsers: false,   // record admin user changes made in the admin panel
    trackAppUsers: false,     // record app user changes made in Content Manager → User
  },
},
```

- `include` and `exclude` use content type uids, such as `api::article.article`. For media, use `plugin::upload.file`.
- `exclude` takes priority over `include`.
- Setting `enabled: false` turns the plugin off completely. Nothing is recorded.

### Admin user changes

With `trackAdminUsers: true`, the plugin records creates, updates and deletes of Strapi admin users (`admin::user`). Only changes made through the admin panel are recorded. Changes made by scripts, cron jobs or API calls are ignored.

| Action | When |
| --- | --- |
| `admin-user.create` | An admin user is created in the admin panel |
| `admin-user.update` | An admin user is edited, including roles and their own profile |
| `admin-user.delete` | An admin user is deleted, including bulk deletes |

Each row's `entryId` is the id of the admin user that changed, and `payload` is that user's sanitized record after the change. The row's `username` is the admin who made the change. Passwords and reset tokens are never stored.

The payload shows the state after the change, not what was changed before it.

### App user changes

With `trackAppUsers: true`, the plugin records creates, updates and deletes of app users (`plugin::users-permissions.user`) made in **Content Manager → User** by admin users. Changes made by the app users themselves, through the public API, are not recorded.

Rows use the actions `entry.create`, `entry.update` and `entry.delete`, with `model` set to `plugin::users-permissions.user`. Passwords and tokens are never stored.

## Viewing the log

Open **Content Manager → Content Audit Log** in the admin panel. The collection is read-only: nobody can create, edit, delete or publish entries, including Super Admins. Export is still allowed.

### Access control

To let auditors read the log without changing anything:

1. Go to **Settings → Users & Permissions → Roles** (or **Settings → Roles** for admin roles) and open the role.
2. Under **Content Audit Log**, tick **Read** only.
3. Do not grant the Content Audit Log type to any Content API role (public or authenticated). The plugin registers no Content API routes, so the log can't be reached over REST by default.

## Privacy and data notice

This plugin stores personal data in your own database: usernames, email addresses typed at login, IP addresses and the request path. It does not send any data outside your Strapi instance.

- To stop recording, set `enabled: false`, or remove the plugin.
- Rows older than `retentionDays` are deleted automatically.
- Failed login attempts store the identifier that was typed, which may be someone else's email address. Plan your retention and access rules with that in mind.

## Sanitization

Before saving, these keys are removed at any depth, matched case-insensitively: `password`, `resetPasswordToken`, `confirmationToken`, `token`, `accessKey`. Top-level fields marked `private: true` in the model schema are also removed.

## Known limits

- The log is written fire-and-forget. If a write fails, the error goes to the server log and the row is lost.
- Changes made with `strapi.db.query()` or raw SQL are not captured. Only events from the entity service, Content Manager, upload plugin and the three auth endpoints are.
- Changes made by scripts, cron jobs or bootstrap code are recorded as `system`.
- Private fields inside components, dynamic zones and relations are not detected. Only top-level `private: true` fields are removed. Key-based removal still applies at any depth.
- Login recording depends on the paths and response shapes of Strapi 4.12.1. Recheck it after any Strapi upgrade.
- This is a community plugin. It is not Strapi's Enterprise audit log and makes no compliance claims.

## Reporting issues

Open an issue at [github.com/dataorchestration/strapi-plugin-content-audit-log/issues](https://github.com/dataorchestration/strapi-plugin-content-audit-log/issues). Include your Strapi version, Node version, the relevant server log lines and the steps to reproduce. Do not include passwords, tokens or personal data.

## Contributing

Pull requests are welcome. Keep changes focused, and test against a fresh Strapi 4.12.1 app before opening one.

## License

[MIT](./LICENSE)
