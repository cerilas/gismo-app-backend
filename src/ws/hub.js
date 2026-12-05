const { WebSocket, WebSocketServer } = require('ws');
const pool = require('../db/pool');
const {
  extractClientIp,
  normalizeIp,
  verifyJwtUserId,
  registerUserActivityListener,
  resolveUserIdByIp,
  recordPassiveAppActivity,
  recordPassiveAppCloseByIp,
  recordPassiveAppCloseForUser,
  ensureDefaultRobotForUser,
  associateRobotWithClientIp,
} = require('../services/telemetry');

const VALID_COMMANDS = new Set(['F', 'B', 'L', 'R', 'S', 'A']);
const appClients = new Set();
const robotClients = new Map();
const robotOwners = new Map();
const robotLastSeenAt = new Map();
const robotBattery = new Map();
const robotStopTimers = new Map();
const ROBOT_STALE_AFTER_MS = 5000;

function clearRobotStopTimer(robotId) {
  const existing = robotStopTimers.get(robotId);
  if (existing) {
    clearTimeout(existing);
    robotStopTimers.delete(robotId);
  }
}

function normalizeRobotId(robotId) {
  return robotId ? String(robotId).toLowerCase() : robotId;
}

function safeSend(ws, message) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify(message));
  return true;
}

function broadcastToRobotOwner(ownerUserId, message) {
  if (!ownerUserId) return;
  for (const client of appClients) {
    if (client.userId === ownerUserId) {
      safeSend(client, message);
    }
  }
}

function setCachedRobotOwner(robotId, ownerUserId) {
  const normalizedRobotId = normalizeRobotId(robotId);
  if (!normalizedRobotId) return;
  if (ownerUserId) {
    robotOwners.set(normalizedRobotId, ownerUserId);
  } else {
    robotOwners.delete(normalizedRobotId);
  }
}

function evictCachedRobotOwnersForUser(userId) {
  if (!userId) return;
  for (const [rid, owner] of robotOwners.entries()) {
    if (owner === userId) {
      robotOwners.delete(rid);
    }
  }
}

async function resolveClientUserId(ws, message = null) {
  if (message && typeof message.token === 'string' && message.token.length > 0) {
    ws.authExplicit = true;
    const verified = verifyJwtUserId(message.token);
    ws.userId = verified || null;
    ws.authVerified = Boolean(verified);
    return ws.userId;
  }
  if (ws.authVerified) return ws.userId;
  if (ws.authExplicit) return null;
  if (ws.userId) return ws.userId;
  if (ws.userIdPromise) {
    const resolved = await ws.userIdPromise;
    if (resolved) {
      ws.userId = resolved;
      return resolved;
    }
  }
  const fresh = await resolveUserIdByIp(ws.clientIp);
  if (fresh) {
    ws.userId = fresh;
  }
  return ws.userId || null;
}

function normalizeRobot(row) {
  const robotId = normalizeRobotId(row.id);
  const liveBattery = robotBattery.get(robotId);
  const rawPercent = liveBattery ? liveBattery.battery_percent : row.battery_percent;
  const rawVoltage = liveBattery ? liveBattery.battery_voltage : row.battery_voltage;
  const validVoltage = rawVoltage !== null && rawVoltage !== undefined && Number(rawVoltage) >= 4.5 && Number(rawVoltage) <= 9.5
    ? Number(rawVoltage)
    : null;
  const validPercent = rawPercent !== null && rawPercent !== undefined
    && Number(rawPercent) >= 0 && Number(rawPercent) <= 100
    && (Number(rawPercent) > 0 || validVoltage !== null)
    ? Number(rawPercent)
    : null;
  return {
    id: robotId,
    name: row.name,
    last_ip: row.last_ip,
    is_online: isRobotOnline(robotId),
    battery_percent: validPercent,
    battery_voltage: validVoltage,
    raw_battery_voltage: liveBattery?.raw_battery_voltage ?? null,
    raw_battery_percent: liveBattery?.raw_battery_percent ?? null,
    last_seen: row.last_seen,
    created_at: row.created_at,
  };
}

function isRobotOnline(robotId) {
  const normalizedRobotId = normalizeRobotId(robotId);
  const socket = robotClients.get(normalizedRobotId);
  const lastSeenAt = robotLastSeenAt.get(normalizedRobotId);
  return Boolean(
    socket
    && socket.readyState === WebSocket.OPEN
    && lastSeenAt
    && Date.now() - lastSeenAt <= ROBOT_STALE_AFTER_MS
  );
}

function touchRobot(robotId) {
  const normalizedRobotId = normalizeRobotId(robotId);
  robotLastSeenAt.set(normalizedRobotId, Date.now());
}

async function fetchRobotsForUser(userId, legacySessionRobotIds = []) {
  const validSessionIds = Array.isArray(legacySessionRobotIds)
    ? legacySessionRobotIds.map(normalizeRobotId).filter(Boolean)
    : [];

  if (userId && validSessionIds.length > 0) {
    await pool.query(
      `UPDATE robots
       SET owner_user_id = $1::uuid, paired_at = COALESCE(paired_at, NOW())
       WHERE id = ANY($2::uuid[]) AND owner_user_id IS NULL`,
      [userId, validSessionIds]
    ).catch(() => {});
  }

  if (!userId && validSessionIds.length === 0) {
    return [];
  }

  const { rows } = userId
    ? await pool.query(
        `SELECT id, name, last_ip, is_online, battery_percent, battery_voltage, last_seen, created_at, owner_user_id
         FROM robots
         WHERE owner_user_id = $1::uuid
         ORDER BY created_at DESC`,
        [userId]
      )
    : await pool.query(
        `SELECT id, name, last_ip, is_online, battery_percent, battery_voltage, last_seen, created_at, owner_user_id
         FROM robots
         WHERE id = ANY($1::uuid[])
         ORDER BY created_at DESC`,
        [validSessionIds]
      );

  rows.forEach((r) => setCachedRobotOwner(r.id, r.owner_user_id));
  return rows.map(normalizeRobot);
}

async function fetchRobotWithOwner(robotId) {
  const normalizedRobotId = normalizeRobotId(robotId);
  const { rows } = await pool.query(
    `SELECT id, name, last_ip, is_online, battery_percent, battery_voltage, last_seen, created_at, owner_user_id
     FROM robots
     WHERE id = $1`,
    [normalizedRobotId]
  );
  if (!rows[0]) return null;
  setCachedRobotOwner(rows[0].id, rows[0].owner_user_id);
  return { robot: normalizeRobot(rows[0]), ownerUserId: rows[0].owner_user_id || null };
}

async function broadcastRobot(robotId) {
  const normalizedRobotId = normalizeRobotId(robotId);
  const result = await fetchRobotWithOwner(normalizedRobotId);
  if (!result) return;
  const payload = { type: 'robot_update', robot: result.robot };
  if (result.ownerUserId) {
    broadcastToRobotOwner(result.ownerUserId, payload);
  }
  for (const client of appClients) {
    if (!client.authExplicit && client.sessionRegisteredRobotIds?.has(normalizedRobotId)) {
      if (result.ownerUserId && !client.userId) {
        client.userId = result.ownerUserId;
      } else if (!result.ownerUserId) {
        safeSend(client, payload);
      }
    }
  }
}

async function markRobotOnline(robotId, isOnline, lastIp = null, batteryPercent = null, batteryVoltage = null) {
  const normalizedRobotId = normalizeRobotId(robotId);
  const cleanIp = normalizeIp(lastIp);
  const { rows } = await pool.query(
    `UPDATE robots
     SET
       is_online = $2::boolean,
       last_ip = COALESCE($3::text, last_ip),
       battery_percent = COALESCE($4::integer, battery_percent),
       battery_voltage = COALESCE($5::real, battery_voltage),
       last_seen = NOW(),
       first_online_at = CASE WHEN $2::boolean = TRUE THEN COALESCE(first_online_at, NOW()) ELSE first_online_at END,
       owner_user_id = COALESCE(
         owner_user_id,
         CASE
           WHEN $3::text IS NOT NULL AND $3::text <> '127.0.0.1'
           THEN (
             SELECT u.id
             FROM users u
             WHERE u.last_app_ip = $3::text
               AND u.created_at <= robots.created_at + INTERVAL '2 minutes'
             ORDER BY u.last_app_open_at DESC NULLS LAST, u.last_login_at DESC NULLS LAST
             LIMIT 1
           )
           ELSE NULL
         END
       ),
       paired_at = COALESCE(
         paired_at,
         CASE
           WHEN owner_user_id IS NOT NULL
             OR (
               $3::text IS NOT NULL AND $3::text <> '127.0.0.1'
               AND EXISTS (
                 SELECT 1 FROM users u
                 WHERE u.last_app_ip = $3::text
                   AND u.created_at <= robots.created_at + INTERVAL '2 minutes'
               )
             )
           THEN NOW()
           ELSE NULL
         END
       )
     WHERE id = $1::uuid
     RETURNING id, name, last_ip, is_online, battery_percent, battery_voltage, last_seen, created_at, owner_user_id`,
    [normalizedRobotId, Boolean(isOnline), cleanIp, batteryPercent, batteryVoltage]
  );

  if (rows[0]) {
    const normalizedRow = normalizeRobot(rows[0]);
    setCachedRobotOwner(rows[0].id, rows[0].owner_user_id);
    if (rows[0].owner_user_id) {
      ensureDefaultRobotForUser(rows[0].owner_user_id, rows[0].id);
      for (const client of appClients) {
        if (!client.authExplicit && client.sessionRegisteredRobotIds?.has(normalizedRobotId) && !client.userId) {
          client.userId = rows[0].owner_user_id;
        }
      }
      broadcastToRobotOwner(rows[0].owner_user_id, { type: 'robot_update', robot: normalizedRow });
    } else {
      for (const client of appClients) {
        if (!client.authExplicit && client.sessionRegisteredRobotIds?.has(normalizedRobotId)) {
          safeSend(client, { type: 'robot_update', robot: normalizedRow });
        }
      }
    }
  }
}

async function sendCommand(robotId, command, durationMs = null, clientUserId = null, legacySessionRobotIds = null) {
  const normalizedRobotId = normalizeRobotId(robotId);
  const knownOwnerId = robotOwners.get(normalizedRobotId);
  const isSessionCreator = legacySessionRobotIds && typeof legacySessionRobotIds.has === 'function'
    && legacySessionRobotIds.has(normalizedRobotId);
  if (knownOwnerId && knownOwnerId !== clientUserId && !isSessionCreator) {
    throw new Error('Unauthorized robot access');
  }
  const rawStr = String(command || '').trim().toUpperCase();
  const parts = rawStr.split(/[,:]/);
  const normalizedCommand = parts[0] ? parts[0].trim() : '';
  const inlineDuration = parts.length > 1 ? Number(parts[1]) : NaN;
  const parsedDuration = durationMs !== null && durationMs !== undefined ? Number(durationMs) : inlineDuration;
  const validDurationMs = Number.isFinite(parsedDuration) && parsedDuration > 0
    ? Math.max(15, Math.min(15000, Math.round(parsedDuration)))
    : null;

  if (!VALID_COMMANDS.has(normalizedCommand)) {
    throw new Error(`command must be one of: ${[...VALID_COMMANDS].join(', ')}`);
  }

  const robotSocket = robotClients.get(normalizedRobotId);
  if (!isRobotOnline(normalizedRobotId) || !robotSocket || robotSocket.readyState !== WebSocket.OPEN) {
    throw new Error('Robot is not connected');
  }

  // Yeni bir komut geldiğinde önceki otomatik durdurma zamanlayıcısını iptal et
  clearRobotStopTimer(normalizedRobotId);

  if (normalizedCommand === 'A') {
    const commandPayload = {
      id: null,
      robot_id: normalizedRobotId,
      command: 'RESET_WIFI',
      created_at: new Date().toISOString(),
    };

    const didSendAPCommand = safeSend(robotSocket, {
      type: 'command',
      ...commandPayload,
    });

    if (!didSendAPCommand) {
      throw new Error('Robot is not connected');
    }

    console.log(`AP mode command sent to robot ${normalizedRobotId}`);
    return commandPayload;
  }

  // ── Gerçek zamanlı motor komutu ──
  // Komut, HİÇBİR await'ten önce robota senkron olarak iletilir. Böylece:
  //  • Uygulamadan gelen komutlar robota tam olarak geldiği sırada ulaşır
  //    (önceden her komut DB sorgularını beklediği için kısa "L" → "S" darbelerinde
  //     "S", "L"den önce varabiliyor ve robot dönmeye devam edebiliyordu).
  //  • DB gecikmesi motor gecikmesine eklenmez (yüz takibi ve kinematik adımlar için kritik).
  //  • duration_ms gönderildiyse hem ESP32 donanım zamanlayıcısına iletilir hem de
  //    sunucu tarafında tam sürede otomatik 'S' (Dur) garantisi sağlanır.
  const createdAt = new Date().toISOString();
  const wsPayload = {
    type: 'command',
    id: null,
    command: normalizedCommand,
    created_at: createdAt,
  };
  if (validDurationMs !== null && normalizedCommand !== 'S') {
    wsPayload.duration_ms = validDurationMs;
  }

  const didSend = safeSend(robotSocket, wsPayload);

  if (!didSend) {
    throw new Error('Robot is not connected');
  }

  if (validDurationMs !== null && normalizedCommand !== 'S') {
    const timer = setTimeout(() => {
      robotStopTimers.delete(normalizedRobotId);
      const currentSocket = robotClients.get(normalizedRobotId);
      if (currentSocket && currentSocket.readyState === WebSocket.OPEN) {
        safeSend(currentSocket, {
          type: 'command',
          id: null,
          command: 'S',
          created_at: new Date().toISOString(),
        });
      }
    }, validDurationMs);
    robotStopTimers.set(normalizedRobotId, timer);
  }

  // Geçmiş kaydı arka planda, robot başına sıralı olarak yazılır (pool taşmasını önler).
  // WebSocket ile teslim edildiği için executed = TRUE; eski REST polling yolu tekrar çalıştırmaz.
  logCommandAsync(normalizedRobotId, normalizedCommand);

  return {
    id: null,
    robot_id: normalizedRobotId,
    command: normalizedCommand,
    duration_ms: validDurationMs,
    created_at: createdAt,
  };
}

const commandLogChains = new Map();

function logCommandAsync(robotId, command) {
  const previous = commandLogChains.get(robotId) || Promise.resolve();
  const next = previous
    .then(() => pool.query(
      `INSERT INTO commands (robot_id, command, executed, executed_at)
       VALUES ($1, $2, TRUE, NOW())`,
      [robotId, command]
    ))
    .catch((err) => {
      console.error(`Command log failed (robot=${robotId} command=${command}):`, err.message);
    });
  commandLogChains.set(robotId, next);
  next.finally(() => {
    if (commandLogChains.get(robotId) === next) {
      commandLogChains.delete(robotId);
    }
  });
}

async function registerRobot(name, id = null, clientIp = null, clientUserId = null, options = {}) {
  if (!name || typeof name !== 'string' || name.trim().length === 0) {
    throw new Error('name is required');
  }

  const { allowPhysicalReclaim = false, explicitAuth = false } = options;
  const normalizedRobotId = normalizeRobotId(id);
  const effectiveUserId = explicitAuth
    ? clientUserId || null
    : clientUserId || (clientIp ? await resolveUserIdByIp(clientIp) : null);

  let previousOwnerToNotify = null;
  let forceReassignOwner = false;

  if (normalizedRobotId) {
    const existing = await pool.query(
      'SELECT owner_user_id FROM robots WHERE id = $1 LIMIT 1',
      [normalizedRobotId]
    );
    const existingOwner = existing.rows[0]?.owner_user_id || null;
    if (existingOwner && existingOwner !== effectiveUserId) {
      if (allowPhysicalReclaim && effectiveUserId) {
        previousOwnerToNotify = existingOwner;
        forceReassignOwner = true;
      } else {
        throw new Error('Unauthorized robot access');
      }
    }
  }

  const pairedAt = effectiveUserId ? new Date() : null;
  const onlineNow = normalizedRobotId ? isRobotOnline(normalizedRobotId) : false;
  const onlineTimestamp = onlineNow ? new Date() : null;
  const robotSocket = normalizedRobotId ? robotClients.get(normalizedRobotId) : null;
  const robotIp = normalizeIp(robotSocket?.clientIp || null);

  const { rows } = normalizedRobotId
    ? await pool.query(
        `INSERT INTO robots (id, name, owner_user_id, paired_at, is_online, first_online_at, last_seen, last_ip)
         VALUES ($1::uuid, $2::text, $3::uuid, $4::timestamptz, $5::boolean, $6::timestamptz, $6::timestamptz, $7::text)
         ON CONFLICT (id) DO UPDATE SET
           name = EXCLUDED.name,
           owner_user_id = CASE
             WHEN $8::boolean = TRUE AND EXCLUDED.owner_user_id IS NOT NULL THEN EXCLUDED.owner_user_id
             ELSE COALESCE(robots.owner_user_id, EXCLUDED.owner_user_id)
           END,
           paired_at = CASE
             WHEN $8::boolean = TRUE AND EXCLUDED.paired_at IS NOT NULL THEN EXCLUDED.paired_at
             ELSE COALESCE(robots.paired_at, EXCLUDED.paired_at)
           END,
           is_online = COALESCE(robots.is_online, FALSE) OR EXCLUDED.is_online,
           first_online_at = COALESCE(robots.first_online_at, EXCLUDED.first_online_at),
           last_seen = COALESCE(EXCLUDED.last_seen, robots.last_seen),
           last_ip = COALESCE(EXCLUDED.last_ip, robots.last_ip)
         RETURNING id, name, last_ip, is_online, battery_percent, battery_voltage, last_seen, created_at, owner_user_id`,
        [normalizedRobotId, name.trim(), effectiveUserId, pairedAt, onlineNow, onlineTimestamp, robotIp, forceReassignOwner]
      )
    : await pool.query(
        `INSERT INTO robots (name, owner_user_id, paired_at)
         VALUES ($1::text, $2::uuid, $3::timestamptz)
         RETURNING id, name, last_ip, is_online, battery_percent, battery_voltage, last_seen, created_at, owner_user_id`,
        [name.trim(), effectiveUserId, pairedAt]
      );

  const row = rows[0];
  setCachedRobotOwner(row.id, row.owner_user_id);
  if (previousOwnerToNotify) {
    broadcastToRobotOwner(previousOwnerToNotify, { type: 'robot_deleted', robot_id: normalizeRobotId(row.id) });
  }
  if (row.owner_user_id) {
    await ensureDefaultRobotForUser(row.owner_user_id, row.id);
  } else if (!explicitAuth && clientIp) {
    await associateRobotWithClientIp(row.id, clientIp);
  }

  const robot = normalizeRobot(row);
  if (row.owner_user_id) {
    broadcastToRobotOwner(row.owner_user_id, { type: 'robot_upserted', robot });
  }
  return robot;
}

async function deleteRobot(robotId, clientUserId = null) {
  const normalizedRobotId = normalizeRobotId(robotId);
  const existing = await pool.query(
    'SELECT id, owner_user_id FROM robots WHERE id = $1 LIMIT 1',
    [normalizedRobotId]
  );
  if (!existing.rows.length) {
    throw new Error('Robot not found');
  }
  const ownerUserId = existing.rows[0].owner_user_id || null;
  if (ownerUserId && ownerUserId !== clientUserId) {
    throw new Error('Unauthorized robot access');
  }

  await pool.query('DELETE FROM robots WHERE id = $1', [normalizedRobotId]);
  if (ownerUserId) {
    await pool.query(
      `UPDATE users
       SET default_robot_id = (
         SELECT id FROM robots WHERE owner_user_id = $1 ORDER BY COALESCE(paired_at, first_online_at, created_at) ASC LIMIT 1
       )
       WHERE id = $1 AND default_robot_id = $2`,
      [ownerUserId, normalizedRobotId]
    );
  }

  robotBattery.delete(normalizedRobotId);
  robotOwners.delete(normalizedRobotId);
  const robotSocket = robotClients.get(normalizedRobotId);
  if (robotSocket) {
    robotSocket.close(1000, 'robot deleted');
  }

  if (ownerUserId) {
    broadcastToRobotOwner(ownerUserId, { type: 'robot_deleted', robot_id: normalizedRobotId });
  }
}

function parseMessage(raw) {
  if (Buffer.isBuffer(raw)) {
    return JSON.parse(raw.toString('utf8'));
  }
  return JSON.parse(raw);
}

function authenticate(req, url) {
  const expected = process.env.API_KEY;
  if (!expected) return true;
  return req.headers['x-api-key'] === expected || url.searchParams.get('api_key') === expected;
}

function attachWebSocketServer(server) {
  const wss = new WebSocketServer({ server, path: '/ws' });
  registerUserActivityListener(async ({ userId, cleanIp }) => {
    if (!userId || !cleanIp) return;
    const now = Date.now();
    const targets = [];
    for (const client of appClients) {
      if (client.clientIp !== cleanIp || client.authExplicit || client.authVerified) {
        continue;
      }
      const isFreshLegacyConnect = now - (client.connectedAt || 0) < 15000;
      if (!client.userId || (client.userId !== userId && isFreshLegacyConnect)) {
        client.userId = userId;
        targets.push(client);
      }
    }
    if (!targets.length) return;
    const allSessionRobotIds = [];
    for (const client of targets) {
      if (client.sessionRegisteredRobotIds?.size) {
        allSessionRobotIds.push(...client.sessionRegisteredRobotIds);
      }
    }
    const owned = await fetchRobotsForUser(userId, allSessionRobotIds).catch(() => []);
    for (const client of targets) {
      for (const robot of owned) {
        safeSend(client, { type: 'robot_upserted', robot });
      }
    }
  });
  const heartbeatInterval = setInterval(() => {
    for (const client of wss.clients) {
      if (client.isAlive === false) {
        client.terminate();
        continue;
      }

      client.isAlive = false;
      client.ping();
    }
  }, 30000);

  const staleRobotInterval = setInterval(async () => {
    for (const [robotId, ws] of robotClients.entries()) {
      if (!isRobotOnline(robotId)) {
        robotClients.delete(robotId);
        robotLastSeenAt.delete(robotId);
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.terminate();
        }
        await markRobotOnline(robotId, false).catch((err) => {
          console.error('Robot stale offline update failed:', err.message);
        });
      }
    }
  }, 2000);

  wss.on('close', () => {
    clearInterval(heartbeatInterval);
    clearInterval(staleRobotInterval);
  });

  wss.on('connection', async (ws, req) => {
    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });

    const url = new URL(req.url, `http://${req.headers.host}`);

    if (!authenticate(req, url)) {
      safeSend(ws, { type: 'error', message: 'Invalid or missing API key' });
      ws.close(1008, 'unauthorized');
      return;
    }

    const role = url.searchParams.get('role') || 'app';
    const robotId = normalizeRobotId(url.searchParams.get('robot_id'));
    const wsClientIp = extractClientIp(req);

    if (role === 'robot') {
      if (!robotId) {
        ws.close(1008, 'robot_id is required');
        return;
      }

      ws.clientIp = wsClientIp;
      robotClients.set(robotId, ws);
      touchRobot(robotId);
      await markRobotOnline(robotId, true, wsClientIp);
      console.log(`Robot connected: ${robotId}`);
      safeSend(ws, { type: 'connected', role: 'robot', robot_id: robotId });

      ws.on('close', async () => {
        if (robotClients.get(robotId) === ws) {
          robotClients.delete(robotId);
          robotLastSeenAt.delete(robotId);
          console.log(`Robot disconnected: ${robotId}`);
          await markRobotOnline(robotId, false).catch((err) => {
            console.error('Robot offline update failed:', err.message);
          });
        }
      });
    } else {
      const connectedAt = Date.now();
      ws.connectedAt = connectedAt;
      ws.clientIp = wsClientIp;
      ws.sessionRegisteredRobotIds = new Set();
      const rawAuthHeader = req.headers.authorization || '';
      const rawQueryToken = url.searchParams.get('token') || '';
      const hasExplicitAuth = rawAuthHeader.startsWith('Bearer ') || rawQueryToken.length > 0;
      const handshakeUserId = hasExplicitAuth
        ? verifyJwtUserId(rawAuthHeader || rawQueryToken)
        : null;

      ws.authExplicit = hasExplicitAuth;
      ws.authVerified = Boolean(handshakeUserId);
      ws.userId = handshakeUserId || null;

      if (handshakeUserId) {
        recordPassiveAppActivity(handshakeUserId, wsClientIp);
        ws.userIdPromise = Promise.resolve(handshakeUserId);
      } else if (!hasExplicitAuth) {
        ws.userIdPromise = resolveUserIdByIp(wsClientIp)
          .then((uid) => {
            if (uid && !ws.userId && !ws.authExplicit) ws.userId = uid;
            return ws.userId;
          })
          .catch(() => null);
      } else {
        ws.userIdPromise = Promise.resolve(null);
      }

      appClients.add(ws);
      safeSend(ws, { type: 'connected', role: 'app', authenticated: ws.authVerified });

      ws.on('close', () => {
        appClients.delete(ws);
        const durationSec = Math.max(1, Math.round((Date.now() - connectedAt) / 1000));
        if (ws.authVerified && ws.userId) {
          recordPassiveAppCloseForUser(ws.userId, durationSec);
        } else if (!ws.authExplicit) {
          recordPassiveAppCloseByIp(wsClientIp, durationSec);
        }
      });
    }

    ws.on('message', async (raw) => {
      let message;

      try {
        message = parseMessage(raw);

        switch (message.type) {
        case 'auth': {
          const verified = verifyJwtUserId(message.token || '');
          ws.authExplicit = true;
          ws.authVerified = Boolean(verified);
          ws.userId = verified || null;
          if (verified) {
            recordPassiveAppActivity(verified, wsClientIp);
          }
          safeSend(ws, {
            type: 'auth_ack',
            request_id: message.request_id,
            authenticated: ws.authVerified,
            user_id: ws.userId,
          });
          break;
        }
        case 'list_robots': {
          const clientUserId = await resolveClientUserId(ws, message);
          const sessionIds = !ws.authExplicit && ws.sessionRegisteredRobotIds?.size
            ? [...ws.sessionRegisteredRobotIds]
            : [];
          const robots = await fetchRobotsForUser(clientUserId, sessionIds);
          if (!clientUserId && !ws.authExplicit && sessionIds.length > 0) {
            for (const rid of sessionIds) {
              const owner = robotOwners.get(rid);
              if (owner) {
                ws.userId = owner;
                break;
              }
            }
          }
          safeSend(ws, { type: 'robots', request_id: message.request_id, robots });
          break;
        }
        case 'register_robot': {
          const clientUserId = await resolveClientUserId(ws, message);
          const robot = await registerRobot(message.name, message.id, wsClientIp, clientUserId, {
            allowPhysicalReclaim: Boolean(message.reclaim_physical && ws.authVerified && clientUserId),
            explicitAuth: Boolean(ws.authExplicit),
          });
          if (!ws.authExplicit && robot?.id) {
            ws.sessionRegisteredRobotIds.add(normalizeRobotId(robot.id));
          }
          safeSend(ws, { type: 'robot_registered', request_id: message.request_id, robot });
          break;
        }
        case 'delete_robot': {
          const clientUserId = await resolveClientUserId(ws, message);
          const deletedRobotId = normalizeRobotId(message.robot_id);
          await deleteRobot(deletedRobotId, clientUserId);
          ws.sessionRegisteredRobotIds?.delete(deletedRobotId);
          safeSend(ws, { type: 'robot_deleted_ack', request_id: message.request_id, robot_id: deletedRobotId });
          break;
        }
        case 'command': {
          const clientUserId = ws.userId || (await resolveClientUserId(ws, message));
          console.log(`Command request from app: robot=${message.robot_id} command=${message.command} duration_ms=${message.duration_ms ?? 'none'}`);
          const command = await sendCommand(
            message.robot_id,
            message.command,
            message.duration_ms,
            clientUserId,
            !ws.authExplicit ? ws.sessionRegisteredRobotIds : null
          );
          if (!ws.authExplicit && wsClientIp) {
            associateRobotWithClientIp(message.robot_id, wsClientIp);
          }
          safeSend(ws, { type: 'command_ack', request_id: message.request_id, command });
          break;
        }
        case 'status': {
          if (role !== 'robot') throw new Error('Only robot clients can send status');
          touchRobot(robotId);
          const hasPercentField = message.battery_percent !== undefined && message.battery_percent !== null;
          const hasVoltageField = message.battery_voltage !== undefined && message.battery_voltage !== null;
          const rawPercent = hasPercentField ? Number(message.battery_percent) : NaN;
          const rawVoltage = hasVoltageField ? Number(message.battery_voltage) : NaN;

          const prev = robotBattery.get(robotId) || {
            samples: [],
            ema_percent: null,
            battery_percent: null,
            battery_voltage: null,
            raw_battery_percent: null,
            raw_battery_voltage: null,
          };

          if (Number.isFinite(rawPercent)) {
            prev.raw_battery_percent = Math.round(rawPercent);
          }
          if (Number.isFinite(rawVoltage)) {
            prev.raw_battery_voltage = Number(rawVoltage.toFixed(3));
          }

          let stablePercent = null;
          let stableVoltage = null;

          const hasValidVoltage = Number.isFinite(rawVoltage) && rawVoltage >= 4.5 && rawVoltage <= 9.5;
          const isPlausibleReading = Number.isFinite(rawPercent)
            && rawPercent >= 0
            && rawPercent <= 100
            && (hasValidVoltage || (! hasVoltageField && rawPercent > 0));

          if (isPlausibleReading) {
            const clampedPct = Math.max(0, Math.min(100, Math.round(rawPercent)));
            prev.samples.push({
              pct: clampedPct,
              v: hasValidVoltage ? rawVoltage : null,
            });
            if (prev.samples.length > 5) {
              prev.samples.shift();
            }

            const sortedPct = prev.samples.map((s) => s.pct).sort((a, b) => a - b);
            const medianPct = sortedPct[Math.floor(sortedPct.length / 2)];
            const spread = sortedPct[sortedPct.length - 1] - sortedPct[0];

            // Eğer son örnekler aşırı dalgalanıyorsa (>35% sıçrama) henüz stabil kabul etme
            if (spread <= 35) {
              prev.ema_percent = prev.ema_percent !== null
                ? prev.ema_percent * 0.65 + medianPct * 0.35
                : medianPct;
              const roundedEma = Math.round(prev.ema_percent);
              // Küçük dalgalanmaları bastır (histerezis)
              if (prev.battery_percent !== null && Math.abs(prev.ema_percent - prev.battery_percent) < 1.4) {
                stablePercent = prev.battery_percent;
              } else {
                stablePercent = roundedEma;
              }

              const validVoltages = prev.samples.map((s) => s.v).filter((v) => v !== null).sort((a, b) => a - b);
              if (validVoltages.length > 0) {
                const medianV = validVoltages[Math.floor(validVoltages.length / 2)];
                stableVoltage = prev.battery_voltage !== null
                  ? Number((prev.battery_voltage * 0.65 + medianV * 0.35).toFixed(2))
                  : Number(medianV.toFixed(2));
              }
            }
          } else if (hasVoltageField && rawVoltage < 4.5) {
            // Sensör bağlı değilse veya 0V geliyorsa geçmiş örnekleri sıfırla ve pil gösterme
            prev.samples = [];
            prev.ema_percent = null;
            prev.battery_percent = null;
            prev.battery_voltage = null;
          }

          if (stablePercent !== null) {
            prev.battery_percent = stablePercent;
          }
          if (stableVoltage !== null) {
            prev.battery_voltage = stableVoltage;
          }
          robotBattery.set(robotId, prev);

          await markRobotOnline(
            robotId,
            message.is_online !== false,
            message.last_ip || null,
            prev.battery_percent,
            prev.battery_voltage
          );
          break;
        }
        case 'command_done': {
          if (role !== 'robot') throw new Error('Only robot clients can mark commands done');
          await pool.query(
            `UPDATE commands
             SET executed = TRUE, executed_at = NOW()
             WHERE id = $1`,
            [message.command_id]
          );
          break;
        }
        case 'ping':
          safeSend(ws, { type: 'pong', request_id: message.request_id });
          break;
        default:
          throw new Error(`Unsupported message type: ${message.type}`);
        }
      } catch (err) {
        safeSend(ws, {
          type: 'error',
          request_id: message && message.request_id,
          message: err.message,
        });
      }
    });
  });

  return wss;
}

module.exports = {
  attachWebSocketServer,
  broadcastRobot,
  sendCommand,
  fetchRobotsForUser,
  registerRobot,
  deleteRobot,
  markRobotOnline,
  isRobotOnline,
  evictCachedRobotOwnersForUser,
};
