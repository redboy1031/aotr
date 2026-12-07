import { Events, PermissionFlagsBits } from 'discord.js';
import { pgDb } from '../utils/postgresDatabase.js';

const BASE = 'https://www.eldorado.gg';
let cachedToken, expiresAt = 0, pending;
async function token() {
  if (cachedToken && Date.now() < expiresAt) return cachedToken;
  if (pending) return pending;
  pending = (async () => {
    const { ELDORADO_CLIENT_ID: clientId, ELDORADO_CLIENT_SECRET: clientSecret } = process.env;
    if (!clientId || !clientSecret) throw new Error('Missing Eldorado credentials in Railway.');
    const response = await fetch(`${BASE}/api/authentication/seller/token`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ clientId, clientSecret })
    });
    if (!response.ok) throw new Error(`Authentication returned HTTP ${response.status}.`);
    const data = await response.json();
    if (typeof data.accessToken !== 'string' || !data.accessToken) throw new Error('Unexpected token response.');
    cachedToken = data.accessToken;
    expiresAt = Date.now() + Math.max(0, Math.min(Number(data.expiresIn) || 900, 900) - 60) * 1000;
    return cachedToken;
  })();
  try { return await pending; } finally { pending = undefined; }
}
async function getRecords(variable) {
  const path = process.env[variable];
  if (!path) throw new Error(`Set ${variable} to the official seller-only GET endpoint first.`);
  const url = new URL(path, BASE);
  if (url.origin !== BASE || !url.pathname.startsWith('/api/') || url.username || url.password) throw new Error('Invalid API endpoint configuration.');
  let response;
  for (let attempt = 0; attempt < 2; attempt++) {
    response = await fetch(url, { headers: { Authorization: `Bearer ${await token()}`, Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(10000) });
    if (response.status !== 401) break;
    cachedToken = undefined; expiresAt = 0;
  }
  if (!response.ok) throw new Error(`Seller API returned HTTP ${response.status}.`);
  const data = await response.json();
  const records = Array.isArray(data) ? data : data.items ?? data.results ?? data.data;
  if (!Array.isArray(records)) throw new Error('Unrecognized records format. Official response schema needed.');
  return records;
}

// Separate ready listener; does not replace the bot's existing ready event.
let started = false;
const interval = 60000;
export default {
  name: Events.ClientReady,
  once: true,
  async execute(client) {
    if (started) return;
    const channelId = process.env.ELDORADO_NOTIFICATION_CHANNEL_ID?.trim();
    const ownerId = process.env.ELDORADO_OWNER_ID?.trim();
    const guildId = process.env.GUILD_ID?.trim();
    if (![channelId, ownerId, guildId].every(id => /^\d{17,20}$/.test(id || '')) || !process.env.ELDORADO_ORDERS_PATH) {
      console.info('[Eldorado alerts] Disabled: missing channel, owner, guild or orders path.');
      return;
    }
    started = true;
    const key = `eldorado:order-alerts:${guildId}:${channelId}`;
    let failures = 0;
    let testSent = false;
    console.info('[Eldorado alerts] Starting order monitor.');
    async function poll() {
      let db, locked = false;
      try {
        if (!pgDb.isAvailable()) throw new Error('Database unavailable');
        const channel = await client.channels.fetch(channelId);
        if (!channel?.isTextBased() || typeof channel.send !== 'function' || channel.guildId !== guildId || !channel.guild) throw new Error('Invalid channel');
        if (channel.permissionsFor(channel.guild.roles.everyone)?.has(PermissionFlagsBits.ViewChannel) !== false) throw new Error('Channel must be private');
        db = await pgDb.pool.connect();
        const lock = await db.query('SELECT pg_try_advisory_lock(hashtext($1)::bigint) AS locked', [key]);
        locked = lock.rows[0].locked;
        if (!locked) { console.info('[Eldorado alerts] Another monitor holds the database lock; skipping this cycle.'); return; }
        const records = await getRecords('ELDORADO_ORDERS_PATH');
        const ids = [...new Set(records.map(r => String(r.id ?? r.orderId ?? '')))];
        if (ids.some(id => !/^[a-zA-Z0-9_-]{1,100}$/.test(id))) throw new Error('Unexpected order ID');
        const stored = await db.query('SELECT value FROM temp_data WHERE key = $1', [key]);
        let seen;
        async function save() {
          await db.query('INSERT INTO temp_data (key, value, expires_at) VALUES ($1, $2::jsonb, NULL) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, expires_at = NULL', [key, JSON.stringify([...seen])]);
        }
        if (!stored.rowCount) {
          seen = new Set(ids);
          await save();
          console.info(`[Eldorado alerts] Initialized with ${ids.length} existing orders; no old alerts sent.`);
        } else {
          if (!Array.isArray(stored.rows[0].value)) throw new Error('Invalid saved state');
          seen = new Set(stored.rows[0].value);
          for (const id of [...ids].reverse()) {
            if (seen.has(id)) continue;
            await channel.send({
              content: `<@${ownerId}>`,
              embeds: [{ title: 'New Eldorado order!', color: 0xfacc15, description: 'A previously unseen order appeared in your seller orders.', fields: [{name:'Order ID',value:id}], timestamp: new Date().toISOString() }],
              allowedMentions: { parse: [], users: [ownerId] }
            });
            seen.add(id);
            await save();
            console.info('[Eldorado alerts] New order notification sent.');
          }
        }
        console.info(`[Eldorado alerts] Poll successful: ${ids.length} orders checked.`);
        if (!testSent && process.env.ELDORADO_TEST_ALERT === 'true') {
          await channel.send({ content: `<@${ownerId}>`, embeds: [{ title: 'Eldorado alerts online', description: 'Test notification only. No new purchase has been detected.', color: 0x57f287 }], allowedMentions: { parse: [], users: [ownerId] } });
          testSent = true;
          console.info('[Eldorado alerts] Test notification sent.');
        }
        failures = 0;
      } catch (error) {
        failures++;
        // Never print raw response bodies, headers, or credentials.
        const msg = /^(Database unavailable|Invalid channel|Channel must be private|Unexpected order ID|Invalid saved state|Seller API returned HTTP \d+\.|Authentication returned HTTP \d+\.)$/.test(error.message) ? error.message : 'Polling failed (check API, database and channel permissions).';
        console.warn('[Eldorado alerts] ' + msg);
      } finally {
        if (db) {
          let destroy = false;
          if (locked) { try { await db.query('SELECT pg_advisory_unlock(hashtext($1)::bigint)', [key]); } catch { destroy = true; } }
          db.release(destroy);
        }
        setTimeout(poll, Math.min(900000, interval * 2 ** Math.min(failures, 4)));
      }
    }
    void poll();
  }
};
