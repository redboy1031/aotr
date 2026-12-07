import { SlashCommandBuilder, MessageFlags, PermissionFlagsBits } from 'discord.js';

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
const safe = value => String(value ?? 'Unknown').replace(/[\r\n`@<>]/g, ' ').slice(0, 100);
const builder = new SlashCommandBuilder().setName('eldorado').setDescription('Private Eldorado seller tools').setDefaultMemberPermissions(PermissionFlagsBits.Administrator).setDMPermission(false);
for (const [name, description] of Object.entries({ status:'Test API authentication', orders:'Read configured seller orders', listings:'Read configured seller listings', sales:'Sales report availability', stock:'Stock management availability', price:'Price management availability' })) {
  builder.addSubcommand(s => s.setName(name).setDescription(description));
}
export default {
  data: builder,
  async execute(interaction) {
    if (!interaction.isChatInputCommand?.() || !interaction.isRepliable?.()) return;
    const allowed = (process.env.ELDORADO_OWNER_ID || '').trim();
    if (!allowed || interaction.user.id !== allowed || !interaction.guildId || interaction.guildId !== process.env.GUILD_ID) {
      return interaction.reply({ content: 'Seller access denied. Configure ELDORADO_OWNER_ID and GUILD_ID.', flags: MessageFlags.Ephemeral });
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      const sub = interaction.options.getSubcommand();
      let content;
      if (sub === 'status') { await token(); content = 'Eldorado authentication successful.'; }
      else if (sub === 'orders' || sub === 'listings') {
        const records = await getRecords(sub === 'orders' ? 'ELDORADO_ORDERS_PATH' : 'ELDORADO_LISTINGS_PATH');
        content = `${records.length} records on returned page (not necessarily the total).\n` + records.slice(0, 8).map(r => `ID: ${safe(r.id ?? r.orderId ?? r.offerId)} | Status: ${safe(r.status ?? r.orderStatus ?? r.offerState)}`).join('\n');
      } else content = 'Not enabled: official request/response schema is required before sales calculations or live offer changes.';
      await interaction.editReply({ content, allowedMentions: { parse: [] } });
    } catch (error) {
      // Never log or display raw API responses, headers or credentials.
      const message = /^(Missing Eldorado|Authentication returned HTTP \d+\.|Unexpected token response\.|Set ELDORADO_|Invalid API endpoint|Seller API returned HTTP \d+\.|Unrecognized records format)/.test(error.message) ? error.message : 'Connection failed. Check Railway configuration and API availability.';
      await interaction.editReply({ content: message, allowedMentions: { parse: [] } });
    }
  }
};
