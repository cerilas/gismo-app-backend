const express = require('express');
const router = express.Router();
const pool = require('../db/pool');
const {
  extractClientIp,
  resolveUserIdFromRequest,
  ensureDefaultRobotForUser,
  associateRobotWithClientIp,
} = require('../services/telemetry');

// ─────────────────────────────────────────────
// GET /api/robots — List robots owned by current user
// ─────────────────────────────────────────────
router.get('/', async (req, res) => {
  try {
    const userId = await resolveUserIdFromRequest(req);
    if (!userId) {
      return res.json({ success: true, data: [] });
    }
    const { rows } = await pool.query(
      `SELECT id, name, last_ip, is_online, battery_percent, battery_voltage, last_seen, created_at
       FROM robots
       WHERE owner_user_id = $1
       ORDER BY created_at DESC`,
      [userId]
    );
    res.json({ success: true, data: rows });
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
    res.json({ success: true, data: publicRow });
  } catch (err) {
    console.error('GET /robots/:id error:', err.message);
    res.status(500).json({ error: 'Database error', message: err.message });
  }
});

// ─────────────────────────────────────────────
// POST /api/robots — Register a new robot
// Body: { name: string, id?: string (UUID) }
// ─────────────────────────────────────────────
router.post('/', async (req, res) => {
  const { name, id } = req.body;

  if (!name || typeof name !== 'string' || name.trim().length === 0) {
    return res.status(400).json({ error: 'Validation error', message: 'name is required' });
  }

  try {
    const userId = await resolveUserIdFromRequest(req);
    const normalizedId = id ? String(id).trim().toLowerCase() : null;

    if (normalizedId) {
      const existing = await pool.query('SELECT owner_user_id FROM robots WHERE id = $1 LIMIT 1', [normalizedId]);
      if (existing.rows[0]?.owner_user_id && existing.rows[0].owner_user_id !== userId) {
        return res.status(403).json({ error: 'Forbidden', message: 'Robot belongs to another user' });
      }
    }

    let query, params;
    const pairedAt = userId ? new Date() : null;

    if (normalizedId) {
      // Client provides its own UUID (iOS generates it)
      query = `
        INSERT INTO robots (id, name, owner_user_id, paired_at)
        VALUES ($1::uuid, $2::text, $3::uuid, $4::timestamptz)
        ON CONFLICT (id) DO UPDATE SET
          name = EXCLUDED.name,
          owner_user_id = COALESCE(robots.owner_user_id, EXCLUDED.owner_user_id),
          paired_at = COALESCE(robots.paired_at, EXCLUDED.paired_at)
        RETURNING *`;
      params = [normalizedId, name.trim(), userId, pairedAt];
    } else {
      query = `
        INSERT INTO robots (name, owner_user_id, paired_at)
        VALUES ($1::text, $2::uuid, $3::timestamptz)
        RETURNING *`;
      params = [name.trim(), userId, pairedAt];
    }

    const { rows } = await pool.query(query, params);
    if (rows[0]?.owner_user_id) {
      await ensureDefaultRobotForUser(rows[0].owner_user_id, rows[0].id);
    } else if (rows[0]?.id) {
      await associateRobotWithClientIp(rows[0].id, extractClientIp(req));
    }
    res.status(201).json({ success: true, data: rows[0] });
  } catch (err) {
    console.error('POST /robots error:', err.message);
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
    const existing = await pool.query(
      'SELECT id, owner_user_id FROM robots WHERE id = $1',
      [req.params.id]
    );
    if (existing.rows.length === 0) {
      return res.status(404).json({ error: 'Not found', message: 'Robot not found' });
    }
    const ownerUserId = existing.rows[0].owner_user_id;
    if (ownerUserId && ownerUserId !== userId) {
      return res.status(403).json({ error: 'Forbidden', message: 'Robot belongs to another user' });
    }
    await pool.query('DELETE FROM robots WHERE id = $1', [req.params.id]);
    res.json({ success: true, message: 'Robot deleted' });
  } catch (err) {
    console.error('DELETE /robots/:id error:', err.message);
    res.status(500).json({ error: 'Database error', message: err.message });
  }
});

module.exports = router;
