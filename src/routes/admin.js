const express = require('express');
const pool = require('../db/pool');

const router = express.Router();
const UUID_RE = /^[0-9a-fA-F-]{36}$/;

function formatPublicPhone(cleanPhone) {
  if (!cleanPhone) return '';
  return cleanPhone.startsWith('0') ? cleanPhone : `0${cleanPhone}`;
}

// GET /api/admin/overview
router.get('/overview', async (_req, res) => {
  try {
    const [usersAgg, robotsAgg, issuesAgg, activeAgg] = await Promise.all([
      pool.query('SELECT COUNT(*)::int AS total FROM users'),
      pool.query(
        `SELECT
           COUNT(*)::int AS total,
           COUNT(*) FILTER (WHERE is_online = TRUE AND last_seen >= NOW() - INTERVAL '15 seconds')::int AS online
         FROM robots`
      ),
      pool.query(
        `SELECT COUNT(*)::int AS open_issues
         FROM admin_user_issues
         WHERE status IN ('open', 'in_progress')`
      ),
      pool.query(
        `SELECT COUNT(*)::int AS active_24h
         FROM users
         WHERE COALESCE(last_app_open_at, last_login_at) >= NOW() - INTERVAL '24 hours'`
      ),
    ]);

    return res.json({
      ok: true,
      overview: {
        totalUsers: usersAgg.rows[0]?.total || 0,
        activeUsers24h: activeAgg.rows[0]?.active_24h || 0,
        totalRobots: robotsAgg.rows[0]?.total || 0,
        onlineRobots: robotsAgg.rows[0]?.online || 0,
        openIssues: issuesAgg.rows[0]?.open_issues || 0,
      },
    });
  } catch (err) {
    console.error('[Admin] overview error:', err.message);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// GET /api/admin/users?q=...
router.get('/users', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim().toLowerCase();
    const { rows: userRows } = await pool.query(
      `SELECT
         u.id,
         u.full_name,
         u.email,
         u.phone,
         u.phone_verified,
         u.auth_provider,
         u.google_id,
         u.apple_id,
         u.created_at,
         u.last_login_at,
         u.last_app_open_at,
         u.last_app_close_at,
         u.last_app_duration_sec,
         u.last_app_ip,
         (SELECT COUNT(*)::int FROM user_memories m WHERE m.user_id = u.id) AS memories_count,
         (SELECT COUNT(*)::int FROM admin_user_notes n WHERE n.user_id = u.id) AS notes_count,
         (SELECT COUNT(*)::int FROM admin_user_issues i WHERE i.user_id = u.id AND i.status IN ('open', 'in_progress')) AS open_issues_count
       FROM users u
       ORDER BY COALESCE(u.last_app_open_at, u.last_login_at, u.created_at) DESC`
    );

    const { rows: robotRows } = await pool.query(
      `SELECT
         r.id,
         r.name,
         r.last_ip,
         r.is_online,
         r.battery_percent,
         r.battery_voltage,
         r.last_seen,
         r.created_at AS first_setup_at,
         r.first_online_at,
         r.owner_user_id,
         (SELECT COUNT(*)::int FROM commands c WHERE c.robot_id = r.id) AS commands_count
       FROM robots r
       ORDER BY COALESCE(r.last_seen, r.created_at) DESC`
    );

    const users = userRows.map((u) => {
      const linkedRobots = robotRows.filter(
        (r) =>
          (r.owner_user_id && r.owner_user_id === u.id) ||
          (!r.owner_user_id && u.last_app_ip && r.last_ip && u.last_app_ip === r.last_ip && u.last_app_ip !== '127.0.0.1')
      );

      const primaryRobot = linkedRobots[0] || null;
      const effectiveOnline = Boolean(
        primaryRobot &&
          primaryRobot.is_online &&
          primaryRobot.last_seen &&
          Date.now() - new Date(primaryRobot.last_seen).getTime() <= 15000
      );

      return {
        id: u.id,
        fullName: (u.full_name || '').trim() || (u.email ? u.email.split('@')[0] : 'Milo Kullanıcısı'),
        email: u.email || '',
        phone: formatPublicPhone(u.phone),
        phoneVerified: Boolean(u.phone_verified && u.phone),
        authProvider: u.auth_provider || 'phone_email',
        createdAt: u.created_at,
        lastLoginAt: u.last_login_at,
        lastAppOpenAt: u.last_app_open_at || u.last_login_at,
        lastAppCloseAt: u.last_app_close_at,
        lastAppDurationSec: u.last_app_duration_sec,
        lastAppIp: u.last_app_ip,
        memoriesCount: u.memories_count || 0,
        notesCount: u.notes_count || 0,
        openIssuesCount: u.open_issues_count || 0,
        robot: primaryRobot
          ? {
              id: primaryRobot.id,
              name: primaryRobot.name,
              isOnline: effectiveOnline,
              batteryPercent: primaryRobot.battery_percent,
              batteryVoltage: primaryRobot.battery_voltage,
              firstSetupAt: primaryRobot.first_setup_at,
              firstOnlineAt: primaryRobot.first_online_at || primaryRobot.last_seen,
              lastSeen: primaryRobot.last_seen,
              lastIp: primaryRobot.last_ip,
              commandsCount: primaryRobot.commands_count || 0,
              linkedExplicitly: Boolean(primaryRobot.owner_user_id === u.id),
            }
          : null,
        robots: linkedRobots.map((r) => ({
          id: r.id,
          name: r.name,
          isOnline: Boolean(
            r.is_online && r.last_seen && Date.now() - new Date(r.last_seen).getTime() <= 15000
          ),
          batteryPercent: r.battery_percent,
          batteryVoltage: r.battery_voltage,
          firstSetupAt: r.first_setup_at,
          firstOnlineAt: r.first_online_at || r.last_seen,
          lastSeen: r.last_seen,
          lastIp: r.last_ip,
          commandsCount: r.commands_count || 0,
        })),
      };
    });

    const filtered = q
      ? users.filter((u) => {
          const hay = [
            u.fullName,
            u.email,
            u.phone,
            u.authProvider,
            u.robot?.name || '',
            u.robot?.id || '',
          ]
            .join(' ')
            .toLowerCase();
          return hay.includes(q);
        })
      : users;

    // Also include unlinked robots summary so admin can attach orphan ESP32s if needed
    const unassignedRobots = robotRows
      .filter((r) => !r.owner_user_id)
      .map((r) => ({
        id: r.id,
        name: r.name,
        lastSeen: r.last_seen,
        batteryPercent: r.battery_percent,
        firstSetupAt: r.first_setup_at,
      }));

    return res.json({
      ok: true,
      users: filtered,
      unassignedRobots,
      totalUsers: users.length,
    });
  } catch (err) {
    console.error('[Admin] users list error:', err.message);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// GET /api/admin/users/:id
router.get('/users/:id', async (req, res) => {
  const userId = String(req.params.id || '').trim();
  if (!UUID_RE.test(userId)) {
    return res.status(400).json({ ok: false, error: 'Geçersiz kullanıcı ID' });
  }

  try {
    const userRes = await pool.query('SELECT * FROM users WHERE id = $1 LIMIT 1', [userId]);
    if (!userRes.rows.length) {
      return res.status(404).json({ ok: false, error: 'Kullanıcı bulunamadı' });
    }
    const u = userRes.rows[0];

    const [robotsRes, unassignedRes, memoriesRes, notesRes, issuesRes, sessionsRes] = await Promise.all([
      pool.query(
        `SELECT id, name, last_ip, is_online, battery_percent, battery_voltage,
                last_seen, created_at AS first_setup_at, first_online_at, owner_user_id
         FROM robots
         WHERE owner_user_id = $1
            OR (owner_user_id IS NULL AND $2::text IS NOT NULL AND last_ip = $2 AND $2 <> '127.0.0.1')
         ORDER BY COALESCE(last_seen, created_at) DESC`,
        [userId, u.last_app_ip || null]
      ),
      pool.query(
        `SELECT id, name, last_ip, battery_percent, last_seen, created_at AS first_setup_at
         FROM robots
         WHERE owner_user_id IS NULL
         ORDER BY COALESCE(last_seen, created_at) DESC
         LIMIT 50`
      ),
      pool.query(
        `SELECT id, category, subject, content, created_at, updated_at
         FROM user_memories
         WHERE user_id = $1
         ORDER BY updated_at DESC
         LIMIT 200`,
        [userId]
      ),
      pool.query(
        `SELECT id, author, content, created_at
         FROM admin_user_notes
         WHERE user_id = $1
         ORDER BY created_at DESC`,
        [userId]
      ),
      pool.query(
        `SELECT id, title, description, severity, status, resolution_note, created_at, updated_at, resolved_at
         FROM admin_user_issues
         WHERE user_id = $1
         ORDER BY
           CASE status WHEN 'open' THEN 0 WHEN 'in_progress' THEN 1 ELSE 2 END,
           created_at DESC`,
        [userId]
      ),
      pool.query(
        `SELECT id, ip_address, started_at, ended_at, duration_sec
         FROM user_app_sessions
         WHERE user_id = $1
         ORDER BY started_at DESC
         LIMIT 20`,
        [userId]
      ),
    ]);

    const robotIds = robotsRes.rows.map((r) => r.id);
    let commands = [];
    if (robotIds.length > 0) {
      const cmdRes = await pool.query(
        `SELECT c.id, c.robot_id, r.name AS robot_name, c.command, c.executed, c.created_at, c.executed_at
         FROM commands c
         JOIN robots r ON r.id = c.robot_id
         WHERE c.robot_id = ANY($1::uuid[])
         ORDER BY c.created_at DESC
         LIMIT 60`,
        [robotIds]
      );
      commands = cmdRes.rows;
    }

    return res.json({
      ok: true,
      user: {
        id: u.id,
        fullName: (u.full_name || '').trim() || (u.email ? u.email.split('@')[0] : 'Milo Kullanıcısı'),
        email: u.email || '',
        phone: formatPublicPhone(u.phone),
        phoneVerified: Boolean(u.phone_verified && u.phone),
        authProvider: u.auth_provider || 'phone_email',
        createdAt: u.created_at,
        lastLoginAt: u.last_login_at,
        lastAppOpenAt: u.last_app_open_at || u.last_login_at,
        lastAppCloseAt: u.last_app_close_at,
        lastAppDurationSec: u.last_app_duration_sec,
        lastAppIp: u.last_app_ip,
      },
      robots: robotsRes.rows.map((r) => ({
        id: r.id,
        name: r.name,
        isOnline: Boolean(
          r.is_online && r.last_seen && Date.now() - new Date(r.last_seen).getTime() <= 15000
        ),
        batteryPercent: r.battery_percent,
        batteryVoltage: r.battery_voltage,
        lastIp: r.last_ip,
        firstSetupAt: r.first_setup_at,
        firstOnlineAt: r.first_online_at || r.last_seen,
        lastSeen: r.last_seen,
        linkedExplicitly: r.owner_user_id === userId,
      })),
      unassignedRobots: unassignedRes.rows,
      memories: memoriesRes.rows,
      commands,
      sessions: sessionsRes.rows,
      notes: notesRes.rows,
      issues: issuesRes.rows,
      telemetryCapabilities: {
        memoriesStoredOnServer: true,
        hardwareCommandsStoredOnServer: true,
        voiceTranscriptsStoredOnServer: false,
        voiceTranscriptNote:
          'Sesli Gemini sohbetleri mobil uygulamadan doğrudan Google sunucularına aktığı için (ve uygulama kodu değiştirilmediği için) konuşma dökümleri sunucuda yer almaz; kalıcı tanıma hafızaları ve donanım talimatları listelenir.',
      },
    });
  } catch (err) {
    console.error('[Admin] user detail error:', err.message);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// POST /api/admin/users/:id/link-robot
router.post('/users/:id/link-robot', async (req, res) => {
  const userId = String(req.params.id || '').trim();
  const robotId = String(req.body?.robot_id || '').trim();
  if (!UUID_RE.test(userId) || !UUID_RE.test(robotId)) {
    return res.status(400).json({ ok: false, error: 'Geçersiz kullanıcı veya robot ID' });
  }
  try {
    const { rows } = await pool.query(
      `UPDATE robots SET owner_user_id = $1 WHERE id = $2 RETURNING id, name, owner_user_id`,
      [userId, robotId]
    );
    if (!rows.length) {
      return res.status(404).json({ ok: false, error: 'Robot bulunamadı' });
    }
    return res.json({ ok: true, robot: rows[0] });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// POST /api/admin/users/:id/notes
router.post('/users/:id/notes', async (req, res) => {
  const userId = String(req.params.id || '').trim();
  const content = String(req.body?.content || '').trim();
  const author = String(req.body?.author || 'Admin').trim().slice(0, 60);
  if (!UUID_RE.test(userId) || !content) {
    return res.status(400).json({ ok: false, error: 'Geçerli kullanıcı ve not metni gereklidir.' });
  }
  try {
    const { rows } = await pool.query(
      `INSERT INTO admin_user_notes (user_id, author, content)
       VALUES ($1, $2, $3)
       RETURNING id, user_id, author, content, created_at`,
      [userId, author, content.slice(0, 2000)]
    );
    return res.status(201).json({ ok: true, note: rows[0] });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// DELETE /api/admin/notes/:noteId
router.delete('/notes/:noteId', async (req, res) => {
  const noteId = String(req.params.noteId || '').trim();
  if (!UUID_RE.test(noteId)) {
    return res.status(400).json({ ok: false, error: 'Geçersiz not ID' });
  }
  try {
    await pool.query('DELETE FROM admin_user_notes WHERE id = $1', [noteId]);
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// POST /api/admin/users/:id/issues
router.post('/users/:id/issues', async (req, res) => {
  const userId = String(req.params.id || '').trim();
  const title = String(req.body?.title || '').trim();
  const description = String(req.body?.description || '').trim();
  const severity = ['low', 'medium', 'high', 'critical'].includes(req.body?.severity)
    ? req.body.severity
    : 'medium';

  if (!UUID_RE.test(userId) || title.length < 2) {
    return res.status(400).json({ ok: false, error: 'Sorun başlığı gereklidir.' });
  }
  try {
    const { rows } = await pool.query(
      `INSERT INTO admin_user_issues (user_id, title, description, severity, status)
       VALUES ($1, $2, $3, $4, 'open')
       RETURNING id, user_id, title, description, severity, status, resolution_note, created_at, updated_at, resolved_at`,
      [userId, title.slice(0, 160), description.slice(0, 2000), severity]
    );
    return res.status(201).json({ ok: true, issue: rows[0] });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// PATCH /api/admin/issues/:issueId
router.patch('/issues/:issueId', async (req, res) => {
  const issueId = String(req.params.issueId || '').trim();
  if (!UUID_RE.test(issueId)) {
    return res.status(400).json({ ok: false, error: 'Geçersiz sorun ID' });
  }
  const status = ['open', 'in_progress', 'resolved'].includes(req.body?.status)
    ? req.body.status
    : null;
  const resolutionNote =
    req.body?.resolution_note !== undefined ? String(req.body.resolution_note || '').trim().slice(0, 1000) : null;

  try {
    const { rows } = await pool.query(
      `UPDATE admin_user_issues
       SET
         status = COALESCE($2, status),
         resolution_note = COALESCE($3, resolution_note),
         resolved_at = CASE WHEN $2 = 'resolved' THEN NOW() WHEN $2 IN ('open', 'in_progress') THEN NULL ELSE resolved_at END,
         updated_at = NOW()
       WHERE id = $1
       RETURNING id, user_id, title, description, severity, status, resolution_note, created_at, updated_at, resolved_at`,
      [issueId, status, resolutionNote]
    );
    if (!rows.length) {
      return res.status(404).json({ ok: false, error: 'Sorun bulunamadı' });
    }
    return res.json({ ok: true, issue: rows[0] });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// DELETE /api/admin/issues/:issueId
router.delete('/issues/:issueId', async (req, res) => {
  const issueId = String(req.params.issueId || '').trim();
  if (!UUID_RE.test(issueId)) {
    return res.status(400).json({ ok: false, error: 'Geçersiz sorun ID' });
  }
  try {
    await pool.query('DELETE FROM admin_user_issues WHERE id = $1', [issueId]);
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

module.exports = router;
