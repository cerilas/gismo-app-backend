const pool = require('../db/pool');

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

async function recordPassiveAppActivity(userId, clientIp = null) {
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

    // Passively associate any unowned robot sharing the exact same client IP
    if (cleanIp && cleanIp !== '127.0.0.1') {
      await pool.query(
        `UPDATE robots
         SET owner_user_id = $1
         WHERE owner_user_id IS NULL
           AND last_ip = $2`,
        [userId, cleanIp]
      );
    }
  } catch (err) {
    console.warn('[Telemetry] passive open update skipped:', err.message);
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

module.exports = {
  normalizeIp,
  extractClientIp,
  recordPassiveAppActivity,
  recordPassiveAppCloseByIp,
};
