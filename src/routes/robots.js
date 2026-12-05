const express = require('express');
const router = express.Router();
const pool = require('../db/pool');
const {
  extractClientIp,
  verifyBearerUserId,
  resolveUserIdFromRequest,
} = require('../services/telemetry');
const {
  fetchRobotsForUser,
  registerRobot,
  deleteRobot,
  isRobotOnline,
} = require('../ws/hub');

// ─────────────────────────────────────────────
// GET /api/robots — List robots owned by current user
// ─────────────────────────────────────────────
router.get('/', async (req, res) => {
  try {
    const userId = await resolveUserIdFromRequest(req);
    if (!userId) {
      return res.json({ success: true, data: [] });
    }
    const robots = await fetchRobotsForUser(userId);
    res.json({ success: true, data: robots });
  } catch (err) {
    console.error('GET /robots error:', err.message);
    res.status(500).json({ error: 'Database error', message: err.message });
  }
});

// ─────────────────────────────────────────────
// GET /api/robots/:id — Get single robot
// ─────────────────────────────────────────────
router.get('/:id', async (req, res) => {
  try {
    const userId = await resolveUserIdFromRequest(req);
    const { rows } = await pool.query(
      `SELECT id, name, last_ip, is_online, battery_percent, battery_voltage, last_seen, created_at, owner_user_id
       FROM robots WHERE id = $1`,
      [req.params.id]
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: 'Not found', message: 'Robot not found' });
    }
    const row = rows[0];
    if (row.owner_user_id && row.owner_user_id !== userId) {
      return res.status(404).json({ error: 'Not found', message: 'Robot not found' });
    }
    const { owner_user_id, ...publicRow } = row;
    publicRow.is_online = isRobotOnline(publicRow.id) || Boolean(publicRow.is_online);
    res.json({ success: true, data: publicRow });
  } catch (err) {
    console.error('GET /robots/:id error:', err.message);
    res.status(500).json({ error: 'Database error', message: err.message });
  }
});

// ─────────────────────────────────────────────
// POST /api/robots — Register a new robot
// Body: { name: string, id?: string (UUID), reclaim_physical?: boolean }
// ─────────────────────────────────────────────
router.post('/', async (req, res) => {
  const { name, id, reclaim_physical } = req.body || {};

  if (!name || typeof name !== 'string' || name.trim().length === 0) {
    return res.status(400).json({ error: 'Validation error', message: 'name is required' });
  }

  try {
    const userId = await resolveUserIdFromRequest(req);
    const explicitAuth = Boolean((req.headers.authorization || '').startsWith('Bearer '));
    const verifiedJwtUserId = verifyBearerUserId(req);
    const robot = await registerRobot(name, id || null, extractClientIp(req), userId, {
      allowPhysicalReclaim: Boolean(reclaim_physical && verifiedJwtUserId),
      explicitAuth,
    });
    res.status(201).json({ success: true, data: robot });
  } catch (err) {
    console.error('POST /robots error:', err.message);
    if (err.message === 'Unauthorized robot access') {
      return res.status(403).json({ error: 'Forbidden', message: 'Robot belongs to another user' });
    }
    res.status(500).json({ error: 'Database error', message: err.message });
  }
});

// ─────────────────────────────────────────────
// PUT /api/robots/:id — Update robot status
// Body: { last_ip?: string, is_online?: boolean, battery_percent?: number, battery_voltage?: number }
// Called by ESP32 on connect/heartbeat
// ─────────────────────────────────────────────
router.put('/:id', async (req, res) => {
  const { last_ip, is_online, battery_percent, battery_voltage } = req.body;

  try {
    const { rows } = await pool.query(
      `UPDATE robots
       SET
         last_ip         = COALESCE($2, last_ip),
         is_online       = COALESCE($3, is_online),
         battery_percent = COALESCE($4, battery_percent),
         battery_voltage = COALESCE($5, battery_voltage),
         last_seen       = NOW()
       WHERE id = $1
       RETURNING *`,
      [
        req.params.id,
        last_ip ?? null,
        is_online ?? null,
        battery_percent ?? null,
        battery_voltage ?? null,
      ]
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: 'Not found', message: 'Robot not found' });
    }
    res.json({ success: true, data: rows[0] });
  } catch (err) {
    console.error('PUT /robots/:id error:', err.message);
    res.status(500).json({ error: 'Database error', message: err.message });
  }
});

// ─────────────────────────────────────────────
// PUT /api/robots/:id/ap_mode — Command robot to switch to AP mode
// ─────────────────────────────────────────────
router.put('/:id/ap_mode', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `UPDATE robots
       SET switch_to_ap = TRUE
       WHERE id = $1
       RETURNING *`,
      [req.params.id]
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: 'Not found', message: 'Robot not found' });
    }
    res.json({ success: true, data: rows[0] });
  } catch (err) {
    console.error('PUT /robots/:id/ap_mode error:', err.message);
    res.status(500).json({ error: 'Database error', message: err.message });
  }
});

// ─────────────────────────────────────────────
// DELETE /api/robots/:id — Remove robot
// ─────────────────────────────────────────────
router.delete('/:id', async (req, res) => {
  try {
    const userId = await resolveUserIdFromRequest(req);
    await deleteRobot(req.params.id, userId);
    res.json({ success: true, message: 'Robot deleted' });
  } catch (err) {
    console.error('DELETE /robots/:id error:', err.message);
    if (err.message === 'Robot not found') {
      return res.status(404).json({ error: 'Not found', message: 'Robot not found' });
    }
    if (err.message === 'Unauthorized robot access') {
      return res.status(403).json({ error: 'Forbidden', message: 'Robot belongs to another user' });
    }
    res.status(500).json({ error: 'Database error', message: err.message });
  }
});

module.exports = router;
