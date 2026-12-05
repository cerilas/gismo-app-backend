const crypto = require('crypto');
const pool = require('../db/pool');

const JWT_SECRET = process.env.JWT_SECRET || 'gismo_cerilas_jwt_secret_2026';
const activityListeners = new Set();

function registerUserActivityListener(fn) {
  if (typeof fn === 'function') {
    activityListeners.add(fn);
  }
}

function verifyJwtUserId(rawToken) {
  if (!rawToken || typeof rawToken !== 'string') return null;
  const token = rawToken.startsWith('Bearer ') ? rawToken.slice(7).trim() : rawToken.trim();
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const [encodedHeader, encodedBody, signature] = parts;
    const expectedSig = crypto
      .createHmac('sha256', JWT_SECRET)
      .update(`${encodedHeader}.${encodedBody}`)
      .digest('base64')
      .replace(/=/g, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_');
    if (signature !== expectedSig) return null;
    const payload = JSON.parse(
      Buffer.from(encodedBody.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
    );
    if (payload.exp && Math.floor(Date.now() / 1000) > payload.exp) return null;
    return payload.id || null;
  } catch {
    return null;
  }
}

function verifyBearerUserId(req) {
  const header = req?.headers?.authorization || '';
  if (!header.startsWith('Bearer ')) return null;
  return verifyJwtUserId(header);
}

function normalizeIp(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let ip = raw.split(',')[0].trim();
  if (ip.startsWith('::ffff:')) {
    ip = ip.slice(7);
  }
  if (ip === '::1') {
    ip = '127.0.0.1';
  }
  return ip || null;
}

function extractClientIp(req) {
  if (!req) return null;
  return normalizeIp(
    req.headers?.['cf-connecting-ip'] ||
      req.headers?.['x-forwarded-for'] ||
      req.ip ||
      req.socket?.remoteAddress ||
      null
  );
}

async function resolveUserIdByIp(clientIp) {
  const cleanIp = normalizeIp(clientIp);
  if (!cleanIp || cleanIp === '127.0.0.1') return null;
  try {
    const { rows } = await pool.query(
      `SELECT id
       FROM users
       WHERE last_app_ip = $1
       ORDER BY COALESCE(last_app_open_at, last_login_at, created_at) DESC
       LIMIT 1`,
      [cleanIp]
    );
    return rows[0]?.id || null;
  } catch {
    return null;
  }
}

async function resolveUserIdFromRequest(req) {
  const header = req?.headers?.authorization || '';
  if (header.startsWith('Bearer ')) {
    // Explicit Bearer header present: trust only verified JWT, never fall back to shared IP
    return verifyBearerUserId(req);
  }
  return resolveUserIdByIp(extractClientIp(req));
}

async function recordPassiveAppActivity(userId, clientIp = null, { isNewSignup = false } = {}) {
  if (!userId) return;
  try {
    const cleanIp = normalizeIp(clientIp);
    await pool.query(
      `UPDATE users
       SET
         last_app_open_at = NOW(),
         active_session_start = COALESCE(active_session_start, NOW()),
         last_app_ip = COALESCE($2, last_app_ip)
       WHERE id = $1`,
      [userId, cleanIp]
    );

    // Open a session row only if there is no open session updated recently
    const openSession = await pool.query(
      `SELECT id FROM user_app_sessions
       WHERE user_id = $1 AND ended_at IS NULL
       ORDER BY started_at DESC
       LIMIT 1`,
      [userId]
    );

    if (openSession.rows.length === 0) {
      await pool.query(
        `INSERT INTO user_app_sessions (user_id, ip_address, started_at)
         VALUES ($1, $2, NOW())`,
        [userId, cleanIp]
      );
    }

    // Never allow a brand-new signup on shared Wi-Fi to silently claim older unowned robots.
    if (!isNewSignup && cleanIp && cleanIp !== '127.0.0.1') {
      await pool.query(
        `UPDATE robots
         SET
           owner_user_id = $1,
           paired_at = COALESCE(paired_at, NOW())
         WHERE owner_user_id IS NULL
           AND last_ip = $2
           AND created_at >= (SELECT created_at - INTERVAL '2 minutes' FROM users WHERE id = $1)`,
        [userId, cleanIp]
      );
    }

    // Ensure the user has a default_robot_id pinned to their first paired robot if not already set
    await pool.query(
      `UPDATE users u
       SET default_robot_id = sub.id
       FROM (
         SELECT id
         FROM robots
         WHERE owner_user_id = $1
         ORDER BY COALESCE(paired_at, first_online_at, created_at) ASC
         LIMIT 1
       ) sub
       WHERE u.id = $1
         AND u.default_robot_id IS NULL`,
      [userId]
    );

    for (const listener of activityListeners) {
      Promise.resolve(listener({ userId, cleanIp, isNewSignup })).catch(() => {});
    }
  } catch (err) {
    console.warn('[Telemetry] passive open update skipped:', err.message);
  }
}

async function ensureDefaultRobotForUser(userId, robotId) {
  if (!userId || !robotId) return;
  try {
    await pool.query(
      `UPDATE users
       SET default_robot_id = COALESCE(default_robot_id, $2::uuid)
       WHERE id = $1`,
      [userId, String(robotId).toLowerCase()]
    );
  } catch (err) {
    console.warn('[Telemetry] default robot pin skipped:', err.message);
  }
}

async function associateRobotWithClientIp(robotId, clientIp) {
  const cleanIp = normalizeIp(clientIp);
  if (!robotId || !cleanIp || cleanIp === '127.0.0.1') return;
  const normalizedRobotId = String(robotId).toLowerCase();
  try {
    const userRes = await pool.query(
      `SELECT id
       FROM users
       WHERE last_app_ip = $1
       ORDER BY last_app_open_at DESC NULLS LAST, last_login_at DESC NULLS LAST
       LIMIT 1`,
      [cleanIp]
    );
    if (!userRes.rows.length) return;
    const userId = userRes.rows[0].id;

    const { rows } = await pool.query(
      `UPDATE robots
       SET
         owner_user_id = COALESCE(owner_user_id, $1),
         paired_at = COALESCE(paired_at, NOW())
       WHERE id = $2
       RETURNING id, owner_user_id`,
      [userId, normalizedRobotId]
    );

    if (rows[0]?.owner_user_id === userId) {
      await ensureDefaultRobotForUser(userId, rows[0].id);
    }
  } catch (err) {
    console.warn('[Telemetry] robot-IP association skipped:', err.message);
  }
}

async function recordPassiveAppCloseByIp(clientIp, durationSec) {
  const cleanIp = normalizeIp(clientIp);
  if (!cleanIp) return;
  const safeDuration = Math.max(1, Math.min(24 * 3600, Math.round(Number(durationSec) || 1)));
  try {
    const userRes = await pool.query(
      `SELECT id, active_session_start
       FROM users
       WHERE last_app_ip = $1
       ORDER BY last_app_open_at DESC NULLS LAST, last_login_at DESC NULLS LAST
       LIMIT 1`,
      [cleanIp]
    );
    if (!userRes.rows.length) return;
    const user = userRes.rows[0];

    let computedSec = safeDuration;
    if (user.active_session_start) {
      const startMs = new Date(user.active_session_start).getTime();
      if (Number.isFinite(startMs)) {
        const diffSec = Math.round((Date.now() - startMs) / 1000);
        if (diffSec >= 1 && diffSec <= 24 * 3600) {
          computedSec = Math.max(diffSec, safeDuration);
        }
      }
    }

    await pool.query(
      `UPDATE users
       SET
         last_app_close_at = NOW(),
         last_app_duration_sec = $2,
         active_session_start = NULL
       WHERE id = $1`,
      [user.id, computedSec]
    );

    await pool.query(
      `UPDATE user_app_sessions
       SET ended_at = NOW(), duration_sec = $2
       WHERE id = (
         SELECT id FROM user_app_sessions
         WHERE user_id = $1 AND ended_at IS NULL
         ORDER BY started_at DESC
         LIMIT 1
       )`,
      [user.id, computedSec]
    );
  } catch (err) {
    console.warn('[Telemetry] passive close update skipped:', err.message);
  }
}

async function recordPassiveAppCloseForUser(userId, durationSec) {
  if (!userId) return;
  const safeDuration = Math.max(1, Math.min(24 * 3600, Math.round(Number(durationSec) || 1)));
  try {
    const userRes = await pool.query(
      'SELECT id, active_session_start FROM users WHERE id = $1 LIMIT 1',
      [userId]
    );
    if (!userRes.rows.length) return;
    const user = userRes.rows[0];
    let computedSec = safeDuration;
    if (user.active_session_start) {
      const startMs = new Date(user.active_session_start).getTime();
      if (Number.isFinite(startMs)) {
        const diffSec = Math.round((Date.now() - startMs) / 1000);
        if (diffSec >= 1 && diffSec <= 24 * 3600) {
          computedSec = Math.max(diffSec, safeDuration);
        }
      }
    }
    await pool.query(
      `UPDATE users
       SET last_app_close_at = NOW(), last_app_duration_sec = $2, active_session_start = NULL
       WHERE id = $1`,
      [user.id, computedSec]
    );
    await pool.query(
      `UPDATE user_app_sessions
       SET ended_at = NOW(), duration_sec = $2
       WHERE id = (
         SELECT id FROM user_app_sessions
         WHERE user_id = $1 AND ended_at IS NULL
         ORDER BY started_at DESC
         LIMIT 1
       )`,
      [user.id, computedSec]
    );
  } catch (err) {
    console.warn('[Telemetry] passive user close update skipped:', err.message);
  }
}

module.exports = {
  normalizeIp,
  extractClientIp,
  verifyJwtUserId,
  verifyBearerUserId,
  registerUserActivityListener,
  resolveUserIdByIp,
  resolveUserIdFromRequest,
  recordPassiveAppActivity,
  recordPassiveAppCloseByIp,
  recordPassiveAppCloseForUser,
  ensureDefaultRobotForUser,
  associateRobotWithClientIp,
};
