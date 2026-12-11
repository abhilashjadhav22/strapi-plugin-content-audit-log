'use strict';

const { sanitize, truncatePayload } = require('../utils/sanitize');

const LOG_UID = 'plugin::content-audit-log.log';
const MEDIA_UID = 'plugin::upload.file';
const ENTRY_EVENTS = [
  'entry.create',
  'entry.update',
  'entry.delete',
  'entry.publish',
  'entry.unpublish',
];
const MEDIA_EVENTS = ['media.create', 'media.update', 'media.delete'];
const ADMIN_USER_UID = 'admin::user';
const APP_USER_UID = 'plugin::users-permissions.user';
const ADMIN_USER_EVENTS = {
  'user.create': 'admin-user.create',
  'user.update': 'admin-user.update',
  'user.delete': 'admin-user.delete',
};
const DEFAULT_RETENTION_CRON = '0 3 * * *';
const DELETE_BATCH_SIZE = 1000;

const USER_TYPES = {
  admin: 'admin',
  'users-permissions': 'users-permissions',
  'api-token': 'api-token',
};

module.exports = ({ strapi }) => {
  const getConfig = () => strapi.config.get('plugin.content-audit-log', {});

  const isTracked = (uid, cfg) => {
    if (cfg.exclude.includes(uid)) return false;
    if (cfg.include.length > 0) return cfg.include.includes(uid);
    return uid.startsWith('api::') || uid === MEDIA_UID;
  };

  // Reads who made the change from the current HTTP request, if there is one.
  const getRequestInfo = () => {
    const ctx = strapi.requestContext.get();
    if (!ctx) return { userType: 'system' };

    const strategy = ctx.state?.auth?.strategy?.name;
    const userType = USER_TYPES[strategy] || 'anonymous';
    const isApiToken = userType === 'api-token';
    const user = isApiToken ? undefined : ctx.state?.user;
    const rawId = isApiToken ? ctx.state?.auth?.credentials?.id : user?.id;

    return {
      userType,
      userId: rawId != null ? String(rawId) : undefined,
      username: user ? user.username || user.email : undefined,
      ip: ctx.request?.ip,
      method: ctx.request?.method,
      route: ctx.request?.path,
    };
  };

  // Fire-and-forget: a failed write is logged and never reaches the request.
  const write = (data) => {
    strapi.db
      .query(LOG_UID)
      .create({ data })
      .catch((err) =>
        strapi.log.error(`[content-audit-log] failed to write log: ${err.message}`)
      );
  };

  // Strapi's Content Manager publish and unpublish events carry only `model`
  // (the model name), not `uid`. Resolve the uid from the model name then.
  const resolveEntryUid = (payload) => {
    if (payload?.uid) return payload.uid;
    if (!payload?.model) return undefined;
    return Object.keys(strapi.contentTypes).find(
      (uid) => strapi.contentTypes[uid].modelName === payload.model
    );
  };

  // Strapi's event payload holds relations as `{ count }` only. Re-read the
  // saved entry with its relations populated so the log shows what is linked.
  // Each related item keeps its id and scalar fields; nested relations are not
  // expanded. Delete events are not expanded: the row is gone by then.
  const RELATION_TYPES = ['relation', 'media'];
  const SCALAR_SKIP = ['relation', 'media', 'component', 'dynamiczone'];

  const shallowRelated = (item, targetUid) => {
    const def = targetUid ? strapi.getModel(targetUid) : undefined;
    const out = { id: item.id };
    for (const [key, attr] of Object.entries(def?.attributes || {})) {
      if (SCALAR_SKIP.includes(attr.type)) continue;
      if (item[key] !== undefined) out[key] = item[key];
    }
    return sanitize(out, def);
  };

  const expandRelations = async (uid, record) => {
    const modelDef = strapi.getModel(uid);
    const relations = Object.entries(modelDef?.attributes || {}).filter(
      ([, attr]) => RELATION_TYPES.includes(attr.type) && attr.target
    );
    if (relations.length === 0 || record?.id == null) return record;

    const populate = relations.map(([name]) => name);
    const fresh = await strapi.db.query(uid).findOne({
      where: { id: record.id },
      populate,
    });
    if (!fresh) return record;

    const expanded = { ...record };
    for (const [name, attr] of relations) {
      const value = fresh[name];
      if (Array.isArray(value)) {
        expanded[name] = value.map((item) => shallowRelated(item, attr.target));
      } else if (value && typeof value === 'object') {
        expanded[name] = shallowRelated(value, attr.target);
      } else {
        expanded[name] = null;
      }
    }
    return expanded;
  };

  // Admin-only changes are recorded only when made through the admin panel:
  // the request must use the admin auth strategy and an /admin/ or
  // /content-manager/ path. Changes from scripts, cron or other API callers
  // (including app users) are ignored.
  const isAdminPortalRequest = () => {
    const ctx = strapi.requestContext.get();
    if (!ctx) return false;
    const isPortalPath =
      ctx.path.startsWith('/admin/') || ctx.path.startsWith('/content-manager/');
    return getRequestInfo().userType === 'admin' && isPortalPath;
  };

  const handleAdminUserEvent = (eventName, payload) => {
    const cfg = getConfig();
    if (!cfg.trackAdminUsers || !isAdminPortalRequest()) return;

    const modelDef = strapi.getModel(ADMIN_USER_UID);
    const users = payload?.users || [payload?.user];
    for (const user of users) {
      if (!user || user.id == null) continue;
      write({
        action: ADMIN_USER_EVENTS[eventName],
        model: ADMIN_USER_UID,
        entryId: String(user.id),
        payload: truncatePayload(sanitize(user, modelDef), cfg.maxPayloadKB),
        ...getRequestInfo(),
      });
    }
  };

  const handleEvent = async (eventName, payload) => {
    if (ADMIN_USER_EVENTS[eventName]) {
      handleAdminUserEvent(eventName, payload);
      return;
    }

    const isEntry = ENTRY_EVENTS.includes(eventName);
    const isMedia = MEDIA_EVENTS.includes(eventName);
    if (!isEntry && !isMedia) return;

    const uid = isEntry ? resolveEntryUid(payload) : MEDIA_UID;
    if (!uid || uid === LOG_UID) return;

    const cfg = getConfig();
    if (uid === APP_USER_UID) {
      // App users (Content Manager → User) are opt-in and admin-portal only.
      if (!cfg.trackAppUsers || !isAdminPortalRequest()) return;
    } else if (!isTracked(uid, cfg)) {
      return;
    }

    // Capture the request context before any await below.
    const requestInfo = getRequestInfo();
    const rawRecord = isEntry ? payload.entry : payload.media;
    const record =
      isEntry && eventName !== 'entry.delete'
        ? await expandRelations(uid, rawRecord)
        : rawRecord;
    const modelDef = strapi.getModel(uid);
    const cleanPayload = truncatePayload(
      sanitize(record, modelDef),
      cfg.maxPayloadKB
    );

    let model = 'file';
    if (isEntry) model = uid === APP_USER_UID ? APP_USER_UID : payload.model;

    write({
      action: eventName,
      model,
      entryId: record?.id != null ? String(record.id) : undefined,
      payload: cleanPayload,
      ...requestInfo,
    });
  };

  const purgeExpired = async () => {
    const { retentionDays } = getConfig();
    const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
    let deleted = 0;

    for (;;) {
      const rows = await strapi.db.query(LOG_UID).findMany({
        select: ['id'],
        where: { createdAt: { $lt: cutoff } },
        limit: DELETE_BATCH_SIZE,
      });
      if (rows.length === 0) break;

      await strapi.db.query(LOG_UID).deleteMany({
        where: { id: { $in: rows.map((row) => row.id) } },
      });
      deleted += rows.length;
    }

    return deleted;
  };

  return {
    // Writes a login success, login failure, or logout row. Passwords are never stored.
    recordAuth({ ctx, action, userType, identifier, user, status }) {
      const userId = user?.id != null ? String(user.id) : undefined;
      write({
        action,
        model: userType === 'admin' ? 'admin::user' : 'plugin::users-permissions.user',
        entryId: userId,
        userId,
        username: user ? user.username || user.email : identifier,
        userType,
        ip: ctx.request?.ip,
        method: ctx.request?.method,
        route: ctx.request?.path,
        payload: { identifier, status },
      });
    },

    subscribe() {
      strapi.eventHub.subscribe((eventName, payload) => {
        handleEvent(eventName, payload).catch((err) =>
          strapi.log.error(
            `[content-audit-log] failed to handle ${eventName}: ${err.message}`
          )
        );
      });
    },

    scheduleRetention() {
      if (!strapi.config.get('server.cron.enabled')) {
        strapi.log.warn(
          '[content-audit-log] cron is disabled, so retention purge will not run'
        );
      }

      strapi.cron.add({
        'content-audit-log-retention': {
          task: async () => {
            try {
              const deleted = await purgeExpired();
              strapi.log.info(`[content-audit-log] purged ${deleted} expired rows`);
            } catch (err) {
              strapi.log.error(`[content-audit-log] retention purge failed: ${err.message}`);
            }
          },
          options: getConfig().retentionCron || DEFAULT_RETENTION_CRON,
        },
      });
    },

    purgeExpired,
  };
};
