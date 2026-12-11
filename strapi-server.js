'use strict';

const contentTypes = require('./server/content-types');
const services = require('./server/services');

// Login and logout endpoints whose outcome is recorded.
const AUTH_ROUTES = {
  '/admin/login': { userType: 'admin', kind: 'login' },
  '/admin/logout': { userType: 'admin', kind: 'logout' },
  '/api/auth/local': { userType: 'users-permissions', kind: 'login' },
};

const LOG_UID_MARKER = 'plugin::content-audit-log.log';

const safeDecode = (value) => {
  try {
    return decodeURIComponent(value);
  } catch (err) {
    return value;
  }
};

// Audit entries are read-only: block create, edit, delete and bulk actions in
// the Content Manager, including for Super Admins. Reads and export stay open.
const readOnlyGuard = async (ctx, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(ctx.method)) return next();

  const path = safeDecode(ctx.path);
  if (
    path.startsWith('/content-manager/') &&
    path.includes(LOG_UID_MARKER) &&
    !path.includes('/export')
  ) {
    ctx.status = 403;
    ctx.body = {
      error: {
        status: 403,
        name: 'ForbiddenError',
        message: 'Audit log entries are read-only',
      },
    };
    return;
  }

  return next();
};

const authLogging = (strapi) => async (ctx, next) => {
  const route = AUTH_ROUTES[ctx.path];
  if (!route || ctx.method !== 'POST') return next();

  let threw = false;
  let errorStatus;
  try {
    await next();
  } catch (err) {
    threw = true;
    // Strapi sets the real status after this hook runs, so read it from the error.
    errorStatus = err.status || err.statusCode || 400;
    throw err;
  } finally {
    try {
      const ok = !threw && ctx.status < 400;
      const isLogout = route.kind === 'logout';
      const body = ctx.body || {};
      const user = route.userType === 'admin' ? body.data?.user : body.user;
      const action = isLogout
        ? 'auth.logout'
        : ok
          ? 'auth.login.success'
          : 'auth.login.failure';

      strapi
        .plugin('content-audit-log')
        .service('content-audit-log')
        .recordAuth({
          ctx,
          action,
          userType: route.userType,
          identifier: ctx.request.body?.email || ctx.request.body?.identifier,
          user: isLogout ? ctx.state?.user : ok ? user : undefined,
          status: threw ? errorStatus : ctx.status,
        });
    } catch (err) {
      strapi.log.error(`[content-audit-log] failed to record auth event: ${err.message}`);
    }
  }
};

module.exports = {
  config: {
    default: {
      retentionDays: 90,
      maxPayloadKB: 50,
      retentionCron: '0 3 * * *',
      include: [],
      exclude: [],
      trackAdminUsers: false,
      trackAppUsers: false,
    },
    validator() {},
  },
  contentTypes,
  services,
  register() {},
  bootstrap({ strapi }) {
    const auditLog = strapi.plugin('content-audit-log').service('content-audit-log');
    const cfg = strapi.config.get('plugin.content-audit-log', {});
    const scope = cfg.include.length
      ? cfg.include.join(', ')
      : 'all api:: types and media';
    const userScope = [
      cfg.trackAdminUsers && 'admin users',
      cfg.trackAppUsers && 'app users',
    ].filter(Boolean);
    const adminScope = userScope.length
      ? `, ${userScope.join(' and ')} (admin panel changes only)`
      : '';

    auditLog.subscribe();
    auditLog.scheduleRetention();
    strapi.server.use(readOnlyGuard);
    strapi.server.use(authLogging(strapi));
    strapi.log.info(
      `[content-audit-log] loaded: tracking ${scope}${adminScope}, retention ${cfg.retentionDays} days`
    );
  },
  destroy() {},
};
