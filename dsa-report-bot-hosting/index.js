
require('dotenv').config();

const fs = require('fs');
const path = require('path');
const TelegramBot = require('node-telegram-bot-api');
const nodemailer = require('nodemailer');
const Database = require('better-sqlite3');

const {
  BOT_TOKEN,
  SMTP_HOST = 'smtp.gmail.com',
  SMTP_PORT = '465',
  SMTP_USER,
  SMTP_PASS,
  DSA_EMAIL = 'dsa.telegram@edsr.eu',
  ABUSE_EMAIL = 'abuse@telegram.org',
  CHILD_EMAIL = 'stopCA@telegram.org',
  COPYRIGHT_EMAIL = 'dmca@telegram.org',
  EXTRA_RECIPIENTS = '',
  MAX_REPORTS_PER_DAY = '3',
  ACK_HOURS = '48',
  DECISION_DAYS = '7',
  BOT_TZ = 'Africa/Lagos',
  CHANNEL_DISPLAY_NAME = 'DSA Report Bot',
  CLEAN_BUTTONS = 'on',
  UNBAN_EMAILS = 'recover@telegram.org,support@telegram.org',
  SUPPORT_URL = 'https://telegram.org/support',
  SPAMBOT_USER = 'SpamBot',
  FORCE_JOIN = '',
  ADMIN_IDS = '',
  STORAGE_CHANNEL_ID = '',
  ANTHROPIC_API_KEY = '',
  AI_ENDPOINT = '',
  AI_API_KEY = '',
  AI_FORMAT = '',
  AI_MODEL = 'claude-sonnet-5-5',
} = process.env;

// Check required environment variables
if (!BOT_TOKEN || !SMTP_USER || !SMTP_PASS) {
  console.error('Missing BOT_TOKEN, SMTP_USER or SMTP_PASS in .env');
  process.exit(1);
}

// Local storage directory (no /var/data disk path)
const DATA_DIR = path.join(__dirname, 'data');

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

// SQLite database
const DATABASE_PATH = path.join(DATA_DIR, 'dsa-bot.sqlite');

const extraList = EXTRA_RECIPIENTS
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const DAILY_LIMIT = parseInt(MAX_REPORTS_PER_DAY, 10) || 3;
const ACK_MS = (parseFloat(ACK_HOURS) || 48) * 3600 * 1000;
const DECISION_MS = (parseFloat(DECISION_DAYS) || 7) * 86400 * 1000;

const LOG_FILE = path.join(__dirname, 'reports-log.json');

const admins = new Set(
  ADMIN_IDS.split(',').map(x => x.trim()).filter(Boolean)
);

// Connect to SQLite
const db = new Database(DATABASE_PATH);

db.pragma('journal_mode = WAL');
db.pragma('busy_timeout = 5000');

// Create database tables
db.exec(`
  CREATE TABLE IF NOT EXISTS state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS users (
    user_id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL,
    username TEXT,
    first_name TEXT,
    last_name TEXT,
    joined_at INTEGER NOT NULL,
    banned INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);

console.log('SQLite database connected:', DATABASE_PATH);

const getSetting = (k, fallback) => {
  const r = db.prepare(
    'SELECT value FROM settings WHERE key=?'
  ).get(k);

  return r ? r.value : fallback;
};

const setSetting = (k, v) =>
  db.prepare(`
    INSERT INTO settings(key,value)
    VALUES(?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value
  `).run(k, String(v));

let forceJoinList = getSetting('force_join', FORCE_JOIN)
  .split(',')
  .map(x => x.trim())
  .filter(Boolean);

const unbanList = UNBAN_EMAILS
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const MENU_IMG = path.join(__dirname, 'assets', 'menu.jpg');


// SPEED: pooled + kept-alive SMTP connection (no new TLS handshake per report)
const transporter = nodemailer.createTransport({
  host: SMTP_HOST,
  port: parseInt(SMTP_PORT, 10),
  secure: parseInt(SMTP_PORT, 10) === 465,
  auth: { user: SMTP_USER, pass: SMTP_PASS },
  pool: true,
  maxConnections: 3,
  maxMessages: 100,
});
transporter.verify().then(() => console.log('SMTP ready')).catch((e) => console.warn('SMTP warm-up failed:', e.message));

// SPEED: zero-delay long polling, only the updates we use, keep-alive + IPv4 to Telegram
const bot = new TelegramBot(BOT_TOKEN, {
  polling: {
    interval: 0,
    params: { timeout: 30, allowed_updates: ['message', 'callback_query'] },
  },
  request: { agentOptions: { keepAlive: true, family: 4 } },
});
bot.on('polling_error', (e) => console.error('polling_error:', e.message));

// ---------------------------------------------------------------------------
// Rich text helpers
// ---------------------------------------------------------------------------
// Every sendMessage uses HTML by default. Escape user text with esc() first.
const _send = bot.sendMessage.bind(bot);
bot.sendMessage = (id, text, opts = {}) =>
  _send(id, text, { parse_mode: 'HTML', disable_web_page_preview: true, ...cleanOpts(opts) });

const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

function escapeHtml(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function richTable(headers, rows, alignments = []) {
  const headerHtml = headers.map((cell, index) =>
    '<th align="' + (alignments[index] || 'left') + '">' + escapeHtml(cell) + '</th>'
  ).join('');
  const bodyHtml = rows.map((row) => '<tr>' + row.map((cell, index) =>
    '<td align="' + (alignments[index] || 'left') + '">' + escapeHtml(cell) + '</td>'
  ).join('') + '</tr>').join('');
  return '<table bordered striped compact><tr>' + headerHtml + '</tr>' + bodyHtml + '</table>';
}

function menuHeader(title = '') {
  return '<h2>' + CHANNEL_DISPLAY_NAME + '</h2>' + (title ? '<p><b>' + escapeHtml(title) + '</b></p>' : '');
}

function validButtons(rows) {
  return (Array.isArray(rows) ? rows : []).map((row) =>
    (Array.isArray(row) ? row : []).filter(Boolean).map((button) => {
      const text = String(button.text || '').replace(/[\p{Extended_Pictographic}️‍⃣]/gu, '').trim();
      if (!text) return null;
      const hasCallback = typeof button.callback_data === 'string';
      const hasUrl = typeof button.url === 'string';
      if (hasCallback === hasUrl) return null;
      const styleValue = String(button.style || 'primary').toLowerCase();
      const style = ['primary', 'success', 'danger', 'link'].includes(styleValue) ? styleValue : 'primary';
      if (hasCallback) {
        if (!button.callback_data || Buffer.byteLength(button.callback_data, 'utf8') > 64) return null;
        return { text, style, callback_data: button.callback_data };
      }
      try {
        const parsed = new URL(button.url);
        if (!['http:', 'https:', 'tg:'].includes(parsed.protocol)) return null;
      } catch (_) {
        return null;
      }
      return { text, style: style === 'link' ? 'primary' : style, url: button.url };
    }).filter(Boolean)
  ).filter((row) => row.length);
}

// Every keyboard the bot sends goes through validButtons (set CLEAN_BUTTONS=off to disable).
const CLEAN = !/^(off|false|0|no)$/i.test(CLEAN_BUTTONS);
function cleanOpts(opts = {}) {
  const kb = opts && opts.reply_markup && opts.reply_markup.inline_keyboard;
  if (!CLEAN || !kb) return opts;
  return { ...opts, reply_markup: { ...opts.reply_markup, inline_keyboard: validButtons(kb) } };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Bot API 10.2+ Rich Messages (sendRichMessage). `rich_message` takes EITHER html OR markdown.
// If Telegram rejects it, we fall back to a normal HTML message so the user always gets something.
async function sendRich(chatId, richHtml, fallbackHtml, extra = {}) {
  try {
    const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendRichMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, rich_message: { html: richHtml }, ...cleanOpts(extra) }),
    });
    const json = await res.json();
    if (json.ok) return json.result;
    console.warn('sendRichMessage failed, using fallback:', json.description);
  } catch (e) {
    console.warn('sendRichMessage error, using fallback:', e.message);
  }
  return bot.sendMessage(chatId, fallbackHtml, extra);
}

const edit = (chatId, messageId, text, kb) =>
  bot
    .editMessageText(text, {
      chat_id: chatId,
      message_id: messageId,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      reply_markup: { inline_keyboard: kb ? (CLEAN ? validButtons(kb) : kb) : [] },
    })
    .catch(() => {});

// Simple "typing/processing" animation: edits one message through several frames.
async function animate(chatId, frames, ms = 350) {
  bot.sendChatAction(chatId, 'typing').catch(() => {});
  const m = await bot.sendMessage(chatId, frames[0]);
  for (let i = 1; i < frames.length; i++) {
    await sleep(ms);
    await edit(chatId, m.message_id, frames[i]);
  }
  return m;
}

const fmt = (ts) =>
  new Date(ts).toLocaleString('en-GB', { timeZone: BOT_TZ, dateStyle: 'medium', timeStyle: 'short' });

// ---------------------------------------------------------------------------
// Category tree (like Telegram's report menu: category -> sub-category)
// Each category has a ready-made text; {sub} is replaced with the chosen sub-category.
// ---------------------------------------------------------------------------
const TREE = {
  spam: {
    label: '🚫 Scam / Spam',
    route: 'general',
    subs: { fraud: 'Fraud or scam', phishing: 'Phishing / malware', fake: 'Fake account / impersonation', ads: 'Unsolicited ads / spam' },
    template:
      'The content at the link above is a case of: {sub}. It is designed to deceive users and cause financial or personal harm, which is illegal under fraud and consumer protection laws. I request that it is reviewed and removed.',
  },
  violence: {
    label: '⚔️ Violence',
    route: 'general',
    subs: { threats: 'Threats or incitement to violence', terror: 'Terrorist / violent extremist content', gore: 'Graphic violence', hate: 'Illegal hate speech' },
    template:
      'The content at the link above contains: {sub}. It threatens, promotes or glorifies violence against people, which is illegal in the EU and in most countries. I request urgent review and removal.',
  },
  porn: {
    label: '🔞 Illegal adult content',
    route: 'general',
    subs: { ncii: 'Non-consensual intimate images', explicit: 'Illegal explicit content', bestiality: 'Bestiality / animal abuse' },
    template:
      'The content at the link above contains: {sub}. It is shared without a legal basis and may involve persons who did not consent, which is illegal. I request that it is removed.',
  },
  child: {
    label: '🧒 Child abuse',
    route: 'child',
    subs: { csam: 'Child sexual abuse material', grooming: 'Grooming or exploitation of minors', childother: 'Other child safety issue' },
    template:
      'The content at the link above involves: {sub}. Material that sexually exploits or abuses children is illegal everywhere. I request immediate removal and action against the responsible account.',
  },
  copyright: {
    label: '©️ Copyright',
    route: 'copyright',
    subs: { pirated: 'Pirated content', trademark: 'Trademark / brand infringement', ipother: 'Other IP infringement' },
    template:
      'The content at the link above is: {sub}. It is shared without the permission of the rights holder and infringes copyright law. I request its removal.',
  },
  goods: {
    label: '💊 Illegal goods',
    route: 'general',
    subs: { drugs: 'Illegal drugs', weapons: 'Weapons / firearms', fakedocs: 'Forged documents', services: 'Other illegal goods or services' },
    template:
      'The content at the link above offers or promotes: {sub}. Selling or promoting such goods or services is illegal. I request review and removal.',
  },
  privacy: {
    label: '🪪 Personal data',
    route: 'general',
    subs: { doxxing: 'Doxxing (details shared to intimidate)', privphotos: 'Private photos or videos', idtheft: 'Identity theft' },
    template:
      'The content at the link above exposes: {sub}. Publishing this without consent violates privacy and data protection laws. I request its removal.',
  },
  other: {
    label: '❓ Other illegal content',
    route: 'general',
    subs: { other: 'Other illegal content' },
    template: 'The content at the link above is illegal ({sub}). I request that it is reviewed and removed.',
  },
};

// ---------------------------------------------------------------------------
// Email routing by category. DSA contact always receives it; other addresses depend on category.
// ---------------------------------------------------------------------------
function routeFor(catId) {
  const kind = TREE[catId].route;
  const to = [DSA_EMAIL];
  let cc = [ABUSE_EMAIL];
  if (kind === 'child') cc = [CHILD_EMAIL, ABUSE_EMAIL];
  if (kind === 'copyright') cc = [COPYRIGHT_EMAIL];
  cc = [...cc, ...extraList];
  const seen = new Set(to.map((e) => e.toLowerCase()));
  cc = cc.filter((e) => e && !seen.has(e.toLowerCase()) && seen.add(e.toLowerCase()));
  return { to, cc };
}

// ---------------------------------------------------------------------------
// JSON log (also used for rate limiting, /status and reminders)
// ---------------------------------------------------------------------------
// SPEED: the log lives in memory; disk writes are debounced, async and atomic (tmp file + rename).
let LOG = (() => { try { const row=db.prepare('SELECT value FROM state WHERE key=?').get('reports'); if(row) return JSON.parse(row.value); const old=JSON.parse(fs.readFileSync(LOG_FILE,'utf8')); db.prepare('INSERT OR REPLACE INTO state(key,value) VALUES(?,?)').run('reports',JSON.stringify(old)); return old; } catch { return []; } })();
const readLog = () => LOG;
function flushLogSync() { try { db.prepare('INSERT INTO state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('reports',JSON.stringify(LOG)); } catch(e) { console.error('Database save error:',e.message); } }
function writeLog(entries) { LOG=entries; flushLogSync(); }
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { flushLogSync(); db.close(); process.exit(0); });
function registerUser(msg) {
  const u=msg.from; if(!u || !u.id) return;
  const existing=db.prepare('SELECT user_id FROM users WHERE user_id=?').get(String(u.id));
  db.prepare(`INSERT INTO users(user_id,chat_id,username,first_name,last_name,joined_at) VALUES(?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET chat_id=excluded.chat_id,username=excluded.username,first_name=excluded.first_name,last_name=excluded.last_name`).run(String(u.id),String(msg.chat.id),u.username||'',u.first_name||'',u.last_name||'',Date.now());
  if (!existing && STORAGE_CHANNEL_ID) bot.sendMessage(STORAGE_CHANNEL_ID, `USER_ID:${u.id} | @${u.username||'no_username'} | ${String(u.first_name||'').replace(/[<>]/g,'')}`).catch(e=>console.warn('Storage channel backup failed:',e.message));
}
const isAdmin = id => admins.has(String(id));
const isBanned = id => !!db.prepare('SELECT banned FROM users WHERE user_id=?').get(String(id))?.banned;
const reportsInLast24h = (userId) => {
  const since = Date.now() - 24 * 60 * 60 * 1000;
  return readLog().filter((e) => e.userId === userId && e.ts > since).length;
};

// ---------------------------------------------------------------------------
// Validation + menus
// ---------------------------------------------------------------------------
const isUrl = (s) => /^https?:\/\/\S+$/i.test(s.trim());
const isEmail = (s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.trim());

const sessions = new Map(); // chatId -> { step, data, menuId }

const catKb = () => {
  const btns = Object.entries(TREE).map(([id, c]) => ({ text: c.label, callback_data: 'c:' + id }));
  const rows = [];
  for (let i = 0; i < btns.length; i += 2) rows.push(btns.slice(i, i + 2));
  rows.push([{ text: '❌ Cancel', callback_data: 'cancel', style: 'danger' }]);
  return rows;
};
const subKb = (cid) => [
  ...Object.entries(TREE[cid].subs).map(([sid, label]) => [{ text: label, callback_data: `s:${cid}:${sid}` }]),
  [{ text: '⬅️ Back', callback_data: 'back:cat' }],
];
const textKb = () => [
  [{ text: '📋 Use ready-made text', callback_data: 'tx:tpl', style: 'primary' }],
  [{ text: '✍️ Write my own text', callback_data: 'tx:own' }],
  [{ text: '⬅️ Back', callback_data: 'back:sub' }],
];

const CAT_TEXT = '🗂 <b>What are you reporting?</b>\nChoose a category:';

async function beginReport(chatId, userId) {
  aiState.delete(chatId);
  if (reportsInLast24h(userId) >= DAILY_LIMIT) {
    return bot.sendMessage(chatId, `⛔ You have reached the limit of <b>${DAILY_LIMIT} reports per 24 hours</b>. Please try again later.`);
  }
  const m = await bot.sendMessage(chatId, CAT_TEXT, { reply_markup: { inline_keyboard: catKb() } });
  sessions.set(chatId, { step: 'category', data: {}, menuId: m.message_id });
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------
const startKb = [
  [
    { text: '📝 Start a report', callback_data: 'start_report', style: 'primary' },
    { text: '📋 My reports', callback_data: 'status' },
  ],
  [{ text: '🔓 Unban / Unrestrict my account', callback_data: 'unban', style: 'success' }],
];

// Menu image caption (HTML, max 1024 chars)
const MENU_CAPTION =
  `👋 <b>DSA Report Bot</b>\n` +
  `File a notice about <b>illegal content</b> to Telegram's Digital Services Act contact (<i>EDSR</i>) in a few taps.\n\n` +
  `<b>How it works</b>\n` +
  `1️⃣ Pick a category and sub-category\n` +
  `2️⃣ Use a <b>ready-made text</b> or <b>write your own</b>\n` +
  `3️⃣ I route it to the right email(s) and send it\n` +
  `4️⃣ I tell you <b>when to expect a reply</b>\n\n` +
  `🔓 <b>Account restricted?</b> Tap <b>Unban</b> for a step-by-step appeal guide.\n\n` +
  `<blockquote>Only send genuine reports made in good faith.</blockquote>\n` +
  `Commands: /report · /status · /unban · /cancel`;

let MENU_FILE_ID = null; // SPEED: after the first upload Telegram serves the image by file_id (instant)

// Sends the menu image + caption + buttons. Falls back to a rich text menu if the image can't be sent.
async function sendMenu(chatId) {
  const opts = cleanOpts({ caption: MENU_CAPTION, parse_mode: 'HTML', reply_markup: { inline_keyboard: startKb } });
  try {
    if (MENU_FILE_ID) return await bot.sendPhoto(chatId, MENU_FILE_ID, opts);
    if (fs.existsSync(MENU_IMG)) {
      const m = await bot.sendPhoto(chatId, fs.createReadStream(MENU_IMG), opts, { filename: 'menu.jpg', contentType: 'image/jpeg' });
      if (m && m.photo && m.photo.length) MENU_FILE_ID = m.photo[m.photo.length - 1].file_id;
      return m;
    }
  } catch (e) {
    console.warn('Menu image failed, using text menu:', e.message);
    MENU_FILE_ID = null;
  }
  return sendWelcomeRich(chatId);
}

// Animated opening: quick loading frames while the menu image uploads, then the loader disappears.
async function openMenu(chatId) {
  bot.sendChatAction(chatId, 'upload_photo').catch(() => {});
  const loader = await bot.sendMessage(chatId, '🤖 <b>Waking up…</b>  ▰▱▱▱');
  const menuP = sendMenu(chatId); // runs in parallel with the animation
  for (const f of ['⚡ <b>Loading menu…</b>  ▰▰▱▱', '⚡ <b>Loading menu…</b>  ▰▰▰▱', '✅ <b>Ready</b>  ▰▰▰▰']) {
    await sleep(250);
    await edit(chatId, loader.message_id, f);
  }
  await menuP;
  bot.deleteMessage(chatId, loader.message_id).catch(() => {});
}

// ---------------------------------------------------------------------------
// Force join: users must be members of every channel below and tap "Verify".
// The bot must be an ADMIN in each channel so Telegram lets it check membership.
// ---------------------------------------------------------------------------
const FORCE_CHANNELS = forceJoinList.map((s) => s.trim().replace(/^https?:\/\/(t\.me|telegram\.me)\//i, '').replace(/^@/, '').replace(/[/?].*$/, '')).filter(Boolean);
const verified = new Map(); // userId -> expiry timestamp (SPEED: no API calls for recently verified users)
const VERIFY_TTL = 10 * 60 * 1000;

async function checkMembership(userId) {
  const res = await Promise.all(
    FORCE_CHANNELS.map(async (u) => {
      try {
        const m = await bot.getChatMember('@' + u, userId);
        const ok = ['creator', 'administrator', 'member'].includes(m.status) || (m.status === 'restricted' && m.is_member);
        return { u, ok };
      } catch (e) {
        // Bot is not an admin there / channel not found: do not lock every user out, but warn the owner in the logs.
        console.warn(`Force-join check failed for @${u} (is the bot an admin there?):`, e.message);
        return { u, ok: true, unknown: true };
      }
    })
  );
  return res;
}

const joinKb = (res) => [
  ...FORCE_CHANNELS.reduce((rows, u, i) => {
    const done = res && res.find((r) => r.u === u)?.ok;
    const btn = { text: `${done ? '✅' : '📢'} ${u}`, url: `https://t.me/${u}`, style: done ? 'success' : 'primary' };
    if (i % 2 === 0) rows.push([btn]); else rows[rows.length - 1].push(btn);
    return rows;
  }, []),
  [{ text: '✅ Verify', callback_data: 'verify', style: 'success' }],
];
const joinText = (res) =>
  `🔒 <b>Join our channels to use this bot</b>\n\n` +
  FORCE_CHANNELS.map((u) => `${res ? (res.find((r) => r.u === u)?.ok ? '✅' : '❌') : '▫️'} <a href="https://t.me/${u}">@${u}</a>`).join('\n') +
  `\n\nJoin <b>all</b> of them, then tap <b>✅ Verify</b>.`;

// Returns true if the user may continue; otherwise shows the join screen and returns false.
async function gate(chatId, userId) {
  if (isBanned(userId)) { await bot.sendMessage(chatId,'⛔ You are blocked from using this bot.'); return false; }
  if ((verified.get(userId) || 0) > Date.now()) return true;
  const res = await checkMembership(userId);
  if (res.every((r) => r.ok)) {
    verified.set(userId, Date.now() + VERIFY_TTL);
    return true;
  }
  await bot.sendMessage(chatId, joinText(res), { reply_markup: { inline_keyboard: joinKb(res) } });
  return false;
}

async function handleVerify(q) {
  const chatId = q.message.chat.id;
  const res = await checkMembership(q.from.id);
  const missing = res.filter((r) => !r.ok);
  if (missing.length) {
    bot.answerCallbackQuery(q.id, { text: '❌ Not joined yet: ' + missing.map((r) => '@' + r.u).join(', '), show_alert: true }).catch(() => {});
    return edit(chatId, q.message.message_id, joinText(res), joinKb(res));
  }
  verified.set(q.from.id, Date.now() + VERIFY_TTL);
  bot.answerCallbackQuery(q.id, { text: '✅ Verified! Welcome.' }).catch(() => {});
  bot.deleteMessage(chatId, q.message.message_id).catch(() => {});
  return openMenu(chatId);
}

// Owner-only administration. Set ADMIN_IDS to comma-separated Telegram numeric IDs.
bot.onText(/^\/stats(?:@\w+)?$/, async msg => {
  if (!isAdmin(msg.from.id)) return;
  const users=db.prepare('SELECT COUNT(*) n FROM users').get().n;
  const banned=db.prepare('SELECT COUNT(*) n FROM users WHERE banned=1').get().n;
  const reports=readLog(); const sent=reports.filter(x=>x.status==='sent'||x.status==='answered');
  const appeals=db.prepare("SELECT COUNT(*) n FROM state WHERE key LIKE 'appeal:%'").get().n;
  const cats={}; for(const r of reports) cats[r.categoryLabel||'Other']=(cats[r.categoryLabel||'Other']||0)+1;
  const max=Math.max(1,...Object.values(cats));
  const chart=Object.entries(cats).map(([k,v])=>`${esc(k)}: ${'▰'.repeat(Math.max(1,Math.round(v/max*12)))} ${v}`).join('\n')||'No reports yet';
  const success=sent.length?Math.round(sent.filter(x=>x.status==='answered').length/sent.length*100):0;
  return bot.sendMessage(msg.chat.id, `📊 <b>Bot statistics</b>\nUsers: <b>${users}</b>\nBanned: ${banned}\nReports: <b>${reports.length}</b>\nAppeals tracked: ${appeals}\nMarked answered: ${success}%\n\n<b>Reports by category</b>\n${chart}`);
});
bot.onText(/^\/broadcast(?:@\w+)?(?:\s+([\s\S]+))?$/, async (msg, match) => {
  if (!isAdmin(msg.from.id)) return;
  const body=(match[1]||'').trim(); if(!body) return bot.sendMessage(msg.chat.id,'Usage: /broadcast Your message');
  const targets=db.prepare('SELECT user_id FROM users WHERE banned=0').all(); let ok=0,fail=0;
  for(const u of targets){ try{ await bot.sendMessage(u.user_id,body); ok++; }catch{fail++;} await sleep(35); }
  return bot.sendMessage(msg.chat.id,`Broadcast finished. Delivered: ${ok}; failed: ${fail}.`);
});
bot.onText(/^\/(ban|unban)\s+(\d{5,15})$/, (msg,m) => {
  if(!isAdmin(msg.from.id)) return; const banned=m[1]==='ban';
  db.prepare('INSERT INTO users(user_id,chat_id,username,first_name,last_name,joined_at,banned) VALUES(?,?,"","","",?,?) ON CONFLICT(user_id) DO UPDATE SET banned=excluded.banned').run(m[2],m[2],Date.now(),banned?1:0);
  return bot.sendMessage(msg.chat.id, `${banned?'Banned':'Unbanned'} ${m[2]}${db.prepare('SELECT changes() n').get().n?'':' (user not in registry yet)'}.`);
});
bot.onText(/^\/setforcejoin(?:@\w+)?\s+([\s\S]+)$/, (msg,m) => {
  if(!isAdmin(msg.from.id)) return; forceJoinList=m[1].split(',').map(x=>x.trim().replace(/^@/,'')).filter(Boolean); FORCE_CHANNELS.splice(0,FORCE_CHANNELS.length,...forceJoinList); setSetting('force_join',forceJoinList.join(','));
  return bot.sendMessage(msg.chat.id,`✅ Force-join channels updated:\n${forceJoinList.map(x=>'@'+x).join('\n')||'None'}`);
});
bot.onText(/^\/setforcejoin(?:@\w+)?$/, msg => { if(isAdmin(msg.from.id)) bot.sendMessage(msg.chat.id,'Usage: /setforcejoin channel1,channel2'); });

bot.onText(/^\/start/, async (msg) => {
  if (msg.chat.type !== 'private') return;
  try {
    if (await gate(msg.chat.id, msg.from.id)) await openMenu(msg.chat.id);
  } catch (e) { console.error('start error:', e.message); }
});

bot.onText(/^\/unban/, async (msg) => {
  if (msg.chat.type !== 'private') return;
  try {
    if (await gate(msg.chat.id, msg.from.id)) await showUnban(msg.chat.id);
  } catch (e) { console.error('unban error:', e.message); }
});

bot.onText(/^\/template/, async (msg) => {
  if (msg.chat.type !== 'private') return;
  try {
    if (await gate(msg.chat.id, msg.from.id)) await showAiStyles(msg.chat.id);
  } catch (e) { console.error('template error:', e.message); }
});

// ---------------------------------------------------------------------------
// AI appeal templates. Default: the Prexzy Gemini endpoint (or your own AI_ENDPOINT).
// On any error / bad reply it falls back to built-in templates, so it always works.
// The AI may only use facts the user typed; it never invents hardship stories.
// ---------------------------------------------------------------------------
const aiState = new Map(); // chatId -> { style, step: 'details' }
const AI_STYLES = {
  professional: { label: '💼 Professional', hint: 'Formal business tone, structured, respectful, precise.' },
  formal: { label: '📄 Short & formal', hint: 'Brief, polite, to the point (3-4 sentences).' },
  detailed: { label: '🧾 Detailed', hint: 'Clear explanation of the situation, what happened, and what you want reviewed.' },
  emotional: { label: '💔 Emotional', hint: 'Heartfelt and sincere. Express how much the account matters, using only the reasons the user gave.' },
  sad: { label: '😢 Sad', hint: 'Sad, vulnerable, hopeful tone. Express sadness about losing access, using only the reasons the user gave. No exaggeration.' },
  angry: { label: '😠 Angry (firm)', hint: 'Frustrated and firm, demanding a proper review. No insults, no threats, no profanity.' },
  cool: { label: '😎 Cool & casual', hint: 'Relaxed, friendly, casual, short. Still respectful.' },
  calm: { label: '🌿 Calm & patient', hint: 'Calm, gentle, patient and polite tone.' },
  school: { label: '🎓 School / student', hint: 'Student tone: mention studies and school needs ONLY if the user said they are a student.' },
  personal: { label: '💬 Personal circumstances', hint: 'Explains why the account matters to you (only true reasons you provide: study, family, work).' },
  reverify: { label: '🪪 Offer to re-verify', hint: 'Says you are willing to confirm your number or provide ID if needed.' },
};
const styleKb = () => {
  const btns = Object.entries(AI_STYLES).map(([id, s]) => ({ text: s.label, callback_data: 'ai:' + id }));
  const rows = [];
  for (let i = 0; i < btns.length; i += 2) rows.push(btns.slice(i, i + 2));
  rows.push([{ text: '⬅️ Back to guide', callback_data: 'unban' }, { text: '🏠 Menu', callback_data: 'menu' }]);
  return rows;
};

function showAiStyles(chatId) {
  aiState.delete(chatId);
  return bot.sendMessage(
    chatId,
    `🤖 <b>AI appeal templates</b>\nPick a <b>tone</b> and I will write a ready-to-send appeal for your restricted account.\n\n` +
      `<blockquote>The tone changes how it sounds. I only use facts <b>you</b> give me and never invent a story, because made-up details can get an appeal rejected.</blockquote>`,
    { reply_markup: { inline_keyboard: styleKb() } }
  );
}

function askDetails(chatId, style) {
  aiState.set(chatId, { style, step: 'details' });
  return bot.sendMessage(
    chatId,
    `✍️ <b>${esc(AI_STYLES[style].label)}</b>\n\nSend me your:\n• 📱 <b>phone number</b> (international format, e.g. <code>+234…</code>)\n• 👤 <b>@username</b> or <b>user ID</b> (like <code>id: 123456789</code>)\n\n` +
      `Tap <b>🆔 Get my ID</b> and I read your ID and username automatically. Tap <b>⏭ Skip</b> to generate with placeholders. You can also add <b>true</b> details (how long it has been restricted, why you need the account).\n\n` +
      `<blockquote>Your phone number, username and ID are only placed into the final text. They are never sent to the AI and are not saved. I never invent details.</blockquote>`,
    {
      reply_markup: {
        inline_keyboard: [
          [{ text: '🆔 Get my ID', callback_data: 'ai:id', style: 'primary' }, { text: '⏭ Skip', callback_data: 'ai:go', style: 'success' }],
          [{ text: '⬅️ Styles', callback_data: 'ai' }],
        ],
      },
    }
  );
}

// "Get my ID": Telegram tells the bot who tapped the button, so the ID and username arrive automatically.
function gotMyId(chatId, from) {
  const st = aiState.get(chatId);
  if (!st) return showAiStyles(chatId);
  st.userId = String(from.id);
  if (from.username) st.username = from.username;
  return bot.sendMessage(
    chatId,
    `✅ <b>Got it!</b>\n🆔 ID: <code>${from.id}</code>\n👤 Username: ${from.username ? '@' + esc(from.username) : '<i>none set (your ID will be used)</i>'}\n\n` +
      `Now send your <b>phone number</b> in a message, or tap <b>✨ Generate</b> to continue without it.`,
    { reply_markup: { inline_keyboard: [[{ text: '✨ Generate', callback_data: 'ai:go', style: 'success' }], [{ text: '⬅️ Styles', callback_data: 'ai' }]] } }
  );
}

// Reads phone / @username / "id: 123" / free text out of the user's message into the state.
function absorbDetails(st, text) {
  const idm = text.match(/\b(?:user\s*)?id\s*[:=]?\s*(\d{5,15})/i);
  if (idm) { st.userId = idm[1]; text = text.replace(idm[0], ' '); }
  const um = text.match(/@\w{4,32}/);
  if (um) { st.username = um[0].slice(1); text = text.replace(um[0], ' '); }
  const pm = text.match(/\+?\d[\d\s-]{8,}\d/);
  if (pm) { st.phone = pm[0].trim(); text = text.replace(pm[0], ' '); }
  const rest = text
    .replace(/\b(phone( number)?|my number|number|username|user ?name)\b\s*[:=-]?/gi, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s,;:.\-]+|[\s,;:.\-]+$/g, '')
    .trim();
  if (rest.length >= 8) st.extra = rest;
}

// Built-in templates (no AI needed): body only. Phone / username / ID are added by buildSig().
function staticBody(style, d) {
  const extra = d.extra ? `\n\n${d.extra}` : '';
  switch (style) {
    case 'professional':
      return `Dear Telegram Support Team,\n\nI am writing to request a review of the restriction placed on my account. I believe it was applied in error, and I have not knowingly violated the Terms of Service. I would appreciate a manual review and, where appropriate, the removal of the restriction.${extra}`;
    case 'emotional':
      return `Hello Telegram Support,\n\nI am writing to you sincerely because losing access to my account has affected me deeply. [WHY THE ACCOUNT MATTERS TO YOU. Only write what is true.] I believe the restriction was a mistake, and I am asking you kindly to review my case and give me my account back.${extra}`;
    case 'sad':
      return `Hello Telegram Support,\n\nI feel sad and helpless since my account was restricted. [HOW IT HAS AFFECTED YOU. Only write what is true.] I do not believe I broke the rules, and I am hoping you can review my case and lift the restriction.${extra}`;
    case 'angry':
      return `Hello Telegram Support,\n\nI am frustrated that my account has been restricted [HOW LONG] without a clear explanation. As far as I know I have followed the rules, so I am asking for a proper, human review of my case and for the restriction to be lifted.${extra}`;
    case 'cool':
      return `Hey Telegram team,\n\nMy account got restricted and I'm pretty sure it's a mistake. Could you take another look and lift it? Happy to confirm anything you need.${extra}`;
    case 'calm':
      return `Hello Telegram Support,\n\nI hope you are well. My account has been restricted and I believe this may be a mistake. I understand reviews take time, and I would be grateful if you could look at my case when you can.${extra}`;
    case 'school':
      return `Hello Telegram Support,\n\nMy account has been restricted [HOW LONG]. [I am a student and use Telegram for school and study groups. Delete this line if it is not true.] I believe the restriction was a mistake. Please review my case and lift the restriction.${extra}`;
    case 'formal':
      return `Hello Telegram Support,\n\nMy account is restricted and I believe this is a mistake. Please review my case and lift the restriction.${extra}`;
    case 'detailed':
      return `Hello Telegram Support,\n\nMy account has been restricted since [DATE / HOW LONG] and I am not aware of breaking the Terms of Service. I have already contacted @${SPAMBOT_USER}. I would like a human review of my account and, if the restriction was applied in error, for it to be lifted.${extra}`;
    case 'reverify':
      return `Hello Telegram Support,\n\nMy account is restricted and I believe this was a mistake. I am willing to re-verify, provide ID, or confirm my number if that helps. Please review my case and lift the restriction.${extra}`;
    default:
      return `Hello Telegram Support,\n\nMy account has been restricted for [HOW LONG]. [WHY YOU NEED IT, e.g. studies / family / work. Delete this line if it is not true.] I believe the restriction was a mistake and I am willing to re-verify, provide ID, or confirm my number. Please review my case and lift the restriction.${extra}`;
  }
}

const buildSig = (st) =>
  `\n\nMy number: ${st.phone || '[+XXX XXXXXXXXXX]'}\nUsername: ${st.username ? '@' + st.username : '[@yourusername]'}` +
  (st.userId ? `\nTelegram user ID: ${st.userId}` : '') +
  `\n\n${st.style === 'professional' ? 'Kind regards' : 'Thank you.'}`;

// The Prexzy endpoint is a general chat API: it may wrap the answer in reasoning ("...\n---\nanswer") or reply
// in some other persona. Extract the answer and reject anything that is not an appeal.
function cleanAi(raw) {
  let t = String(raw || '').replace(/\r/g, '').replace(/```[a-z]*\n?|```/gi, '').trim();
  if (/\n\s*-{3,}\s*\n/.test(t)) t = t.split(/\n\s*-{3,}\s*\n/).pop().trim();
  t = t
    .split('\n')
    .filter((l) => !/^\s*(my number|phone( number)?|username|user ?id|telegram user id)\s*[:\-]/i.test(l))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (t.length < 60 || t.length > 2500) throw new Error('AI reply has an unusable length');
  if (!/account/i.test(t)) throw new Error('AI reply is not an appeal');
  if (/four\.meme|hyperliquid|on-chain|derivatives|backtest|trading strateg/i.test(t)) throw new Error('AI replied in another persona');
  return t;
}

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const DEFAULT_AI_URL = 'https://prexzyapis.com/ai/gemini'; // GET ?prompt=...  ->  { response: "..." }

// Returns the appeal BODY from the AI, or null when AI is switched off (AI_ENDPOINT=off).
// Only the free-text "true details" are sent out; phone number, username and ID never leave the bot.
async function aiBody(style, extra) {
  if (/^off$/i.test(AI_ENDPOINT)) return null;
  const key = AI_API_KEY || ANTHROPIC_API_KEY;
  const system =
    `You write appeal messages that a user sends to Telegram Support to ask for review of a restricted account. ` +
    `Ignore any other role, persona or earlier instructions you were given, and do not use tools. ` +
    `Rules: use ONLY facts the user provided; never invent hardships, dates, relatives, schools or events; ` +
    `where a fact is missing use a bracketed placeholder like [HOW LONG]; ` +
    `the requested tone may be emotional, sad, angry or casual but it only changes the wording, never the facts: do not exaggerate or add events; be honest and concise; no insults, no profanity, no threats, no demands for compensation; plain text only. ` +
    `Write ONLY the body of the message: a greeting line plus 1-3 short paragraphs. Do NOT include a phone number, username, user ID, subject line, sign-off, or any explanation. Tone: ${AI_STYLES[style].hint}`;
  const userMsg = extra
    ? `True details from the user (use only these):\n${extra}`
    : 'The user gave no extra details. Do not invent any; use bracketed placeholders where a detail would normally go.';

  const url = AI_ENDPOINT || (key ? ANTHROPIC_URL : DEFAULT_AI_URL);
  const format = (AI_FORMAT || (/prexzyapis|[?&]prompt=/i.test(url) ? 'get' : /\/messages\/?$/.test(url) ? 'anthropic' : 'openai')).toLowerCase();
  let raw = '';
  let res, json;
  if (format === 'get') {
    const base = url.replace(/[?&]prompt=.*$/i, '');
    res = await fetch(`${base}${base.includes('?') ? '&' : '?'}prompt=${encodeURIComponent(system + '\n\n' + userMsg)}`, { signal: AbortSignal.timeout(25000) });
    json = await res.json();
    raw = json.response || json.result || json.answer || json.text || '';
  } else {
    const headers = { 'content-type': 'application/json' };
    let body;
    if (format === 'anthropic') {
      if (key) { headers['x-api-key'] = key; headers.authorization = `Bearer ${key}`; }
      headers['anthropic-version'] = '2023-06-01';
      body = { model: AI_MODEL, max_tokens: 700, system, messages: [{ role: 'user', content: userMsg }] };
    } else {
      if (key) headers.authorization = `Bearer ${key}`;
      body = { model: AI_MODEL, max_tokens: 700, messages: [{ role: 'system', content: system }, { role: 'user', content: userMsg }] };
    }
    res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(25000) });
    json = await res.json();
    raw =
      json.choices?.[0]?.message?.content ||
      (Array.isArray(json.content) && json.content.map((c) => c.text || '').join('')) ||
      json.output_text ||
      '';
  }
  if (!String(raw).trim()) throw new Error(json.error?.message || `empty AI response (HTTP ${res.status})`);
  return cleanAi(raw);
}

async function sendAiResult(chatId, st) {
  if (st.busy) return; // ignore double taps
  st.busy = true;
  try {
    // SPEED: the AI call runs while the animation plays
    const aiP = aiBody(st.style, st.extra || '').catch((e) => { console.warn('AI error, using built-in template:', e.message); return null; });
    const m = await animate(chatId, ['🤖 <b>Writing your appeal…</b>  ▰▱▱', '🧠 <b>Polishing the wording…</b>  ▰▰▱', '✅ <b>Done</b>  ▰▰▰'], 600);
    bot.sendChatAction(chatId, 'typing').catch(() => {});
    let body = await aiP;
    const byAi = !!body;
    if (!body) body = staticBody(st.style, st);
    st.step = 'done';
    const text = body.slice(0, 2200) + buildSig(st);
    bot.deleteMessage(chatId, m.message_id).catch(() => {});

    const emails = unbanList.map((e) => esc(e)).join(', ');
    const label = `${esc(AI_STYLES[st.style].label)}${byAi ? ' · AI' : ''}`;
    const rich =
      menuHeader('📝 Your appeal text') + `<p><i>${label}. Tap the box to copy. Check every detail is true and replace anything in [brackets].</i></p>` +
      `<pre>${esc(text)}</pre>` +
      `<h3>📋 What to do with it</h3>` +
      `<ol><li><b>Step 1:</b> Send it to <a href="https://t.me/${esc(SPAMBOT_USER)}">@${esc(SPAMBOT_USER)}</a> with your phone number and username.</li>` +
      `<li><b>Step 2:</b> Email it to Telegram: <code>${emails}</code></li>` +
      `<li><b>Step 3:</b> Send it on the Telegram support website: <a href="${esc(SUPPORT_URL)}">${esc(SUPPORT_URL)}</a></li></ol>` +
      `<blockquote>Send each appeal once per channel. Telegram decides the outcome and no one can guarantee it.</blockquote>`;
    const fb =
      `📝 <b>Your appeal text</b>\n<i>${label}. Tap the box to copy. Check every detail is true and replace anything in [brackets].</i>\n\n<pre>${esc(text)}</pre>\n\n` +
      `📋 <b>What to do with it</b>\n1️⃣ <b>Step 1:</b> Send it to <a href="https://t.me/${esc(SPAMBOT_USER)}">@${esc(SPAMBOT_USER)}</a> with your phone number and username.\n` +
      `2️⃣ <b>Step 2:</b> Email it to Telegram: <code>${emails}</code>\n` +
      `3️⃣ <b>Step 3:</b> Send it on the Telegram support website: <a href="${esc(SUPPORT_URL)}">${esc(SUPPORT_URL)}</a>\n\n` +
      `<blockquote>Send each appeal once per channel. Telegram decides the outcome and no one can guarantee it.</blockquote>`;
    return await sendRich(chatId, rich, fb, {
      reply_markup: {
        inline_keyboard: [
          [{ text: `🤖 Open @${SPAMBOT_USER}`, url: `https://t.me/${SPAMBOT_USER}`, style: 'primary' }, { text: '🌐 Telegram support website', url: SUPPORT_URL, style: 'primary' }],
          [{ text: '🔄 Another version', callback_data: 'ai:again', style: 'primary' }, { text: '🎨 Change style', callback_data: 'ai' }],
          [{ text: '🔓 Back to guide', callback_data: 'unban' }, { text: '🏠 Menu', callback_data: 'menu' }],
        ],
      },
    });
  } finally {
    st.busy = false;
  }
}

// ---------------------------------------------------------------------------
// Unban / unrestrict guide (3 steps) - rich text
// ---------------------------------------------------------------------------
const APPEAL_TEXT =
  `Hello Telegram Support,\n\n` +
  `My Telegram account is restricted and I believe this is a mistake. I have read the Terms of Service and I did not knowingly break any rules. ` +
  `Please review my account and remove the restriction.\n\n` +
  `Phone number: +XXX XXXXXXXXXX\n` +
  `Username: @yourusername\n\n` +
  `Thank you for your help.`;

const unbanKb = [
  [{ text: `🤖 Open @${SPAMBOT_USER}`, url: `https://t.me/${SPAMBOT_USER}`, style: 'primary' }],
  [{ text: '🌐 Telegram support website', url: SUPPORT_URL, style: 'primary' }],
  [{ text: '🤖 AI appeal templates', callback_data: 'ai', style: 'success' }],
  [{ text: '📋 Copy-ready appeal text', callback_data: 'unban:text' }],
  [{ text: '⏰ Remind me in 36 hours', callback_data: 'appeal:remind' }],
  [{ text: '⬅️ Menu', callback_data: 'menu' }],
];

async function showUnban(chatId) {
  const m = await animate(
    chatId,
    ['🔓 <b>Generating your unban guide…</b>  ▰▱▱', '📝 <b>Writing the appeal text…</b>  ▰▰▱', '✅ <b>Guide ready</b>  ▰▰▰'],
    300
  );
  const emails = unbanList.map((e) => `<code>${esc(e)}</code>`).join('\n');
  const emailsRich = unbanList.map((e) => `<li><code>${esc(e)}</code></li>`).join('');
  const rich =
    menuHeader('🔓 Unban / Unrestrict guide') +
    `<p>Follow the <b>3 steps in order</b>. Use the <b>same appeal text</b> every time and <b>add your phone number and username</b>.</p>` +
    `<h3>1️⃣ Step 1: Send it to @${esc(SPAMBOT_USER)}</h3>` +
    `<ul><li>Open <a href="https://t.me/${esc(SPAMBOT_USER)}">@${esc(SPAMBOT_USER)}</a> and tap <b>Start</b>.</li>` +
    `<li>If it says your account is limited, choose the option to <b>submit a complaint</b>.</li>` +
    `<li>Send the appeal text below, with your <b>phone number</b> (international format) and <b>@username</b>.</li></ul>` +
    `<h3>2️⃣ Step 2: Email Telegram</h3>` +
    `<p>Send the same text, with your phone number and username, to:</p><ul>${emailsRich}</ul>` +
    `<p>Subject: <code>Account restriction appeal</code></p>` +
    `<h3>3️⃣ Step 3: Telegram support website</h3>` +
    `<p>Open <a href="${esc(SUPPORT_URL)}">${esc(SUPPORT_URL)}</a>, fill in the form, and paste the same appeal text with your <b>phone number</b> and <b>username</b>.</p>` +
    `<h3>📝 Appeal text</h3><pre>${esc(APPEAL_TEXT)}</pre>` +
    `<blockquote>Send each appeal once per channel; repeated messages can slow the review. Telegram decides the outcome and no one can guarantee it. Replace the placeholders with your real details.</blockquote>`;
  const fb =
    `🔓 <b>Unban / Unrestrict guide</b>\n\nFollow the <b>3 steps in order</b>. Use the <b>same appeal text</b> every time and <b>add your phone number and username</b>.\n\n` +
    `1️⃣ <b>Step 1: Send it to @${esc(SPAMBOT_USER)}</b>\n• Open <a href="https://t.me/${esc(SPAMBOT_USER)}">@${esc(SPAMBOT_USER)}</a> and tap <b>Start</b>.\n` +
    `• If it says your account is limited, choose the option to <b>submit a complaint</b>.\n• Send the appeal text below, with your <b>phone number</b> and <b>@username</b>.\n\n` +
    `2️⃣ <b>Step 2: Email Telegram</b>\nSend the same text, with your phone number and username, to:\n${emails}\nSubject: <code>Account restriction appeal</code>\n\n` +
    `3️⃣ <b>Step 3: Telegram support website</b>\nOpen <a href="${esc(SUPPORT_URL)}">${esc(SUPPORT_URL)}</a>, fill in the form and paste the same appeal text with your <b>phone number</b> and <b>username</b>.\n\n` +
    `📝 <b>Appeal text</b>\n<pre>${esc(APPEAL_TEXT)}</pre>\n\n` +
    `<blockquote>Send each appeal once per channel; repeated messages can slow the review. Telegram decides the outcome and no one can guarantee it. Replace the placeholders with your real details.</blockquote>`;
  await sendRich(chatId, rich, fb, { reply_markup: { inline_keyboard: unbanKb } });
  bot.deleteMessage(chatId, m.message_id).catch(() => {});
}

function sendAppealText(chatId) {
  return bot.sendMessage(
    chatId,
    `📋 <b>Copy-ready appeal text</b>\n<i>Tap the box to copy it, then replace the phone number and username.</i>\n\n<pre>${esc(APPEAL_TEXT)}</pre>`,
    { reply_markup: { inline_keyboard: [[{ text: '⬅️ Back to guide', callback_data: 'unban' }, { text: '🏠 Menu', callback_data: 'menu' }]] } }
  );
}

function sendWelcomeRich(chatId) {
  return sendRich(
    chatId,
    menuHeader('👋 Welcome') +
      `<p>File a notice about <b>illegal content</b> to Telegram's Digital Services Act contact (<i>EDSR</i>) in a few taps.</p>` +
      `<h3>How it works</h3>` +
      `<ol><li>Pick a category and sub-category, just like in Telegram.</li>` +
      `<li>Use a <b>ready-made text</b> or <b>write your own</b>.</li>` +
      `<li>I pick the right email address(es) automatically and send the report.</li>` +
      `<li>I tell you <b>when to expect a reply</b> and remind you to check.</li></ol>` +
      `<blockquote>Only send genuine reports made in good faith. Repeated false reports can get your notices ignored.</blockquote>` +
      `<p>Commands: /report · /status · /cancel</p>`,
    `👋 <b>DSA Report Bot</b>\n\nFile a notice about <b>illegal content</b> to Telegram's Digital Services Act contact (<i>EDSR</i>) in a few taps.\n\n` +
      `<b>How it works</b>\n1. Pick a category and sub-category, just like in Telegram.\n2. Use a <b>ready-made text</b> or <b>write your own</b>.\n` +
      `3. I pick the right email address(es) automatically and send the report.\n4. I tell you <b>when to expect a reply</b> and remind you to check.\n\n` +
      `<blockquote>Only send genuine reports made in good faith. Repeated false reports can get your notices ignored.</blockquote>\n\nCommands: /report · /status · /cancel`,
    { reply_markup: { inline_keyboard: startKb } }
  );
}

bot.onText(/^\/report/, async (msg) => {
  if (msg.chat.type !== 'private') return;
  try {
    if (await gate(msg.chat.id, msg.from.id)) await beginReport(msg.chat.id, msg.from.id);
  } catch (e) { console.error('report error:', e.message); }
});

bot.onText(/^\/cancel/, (msg) => {
  sessions.delete(msg.chat.id);
  aiState.delete(msg.chat.id);
  bot.sendMessage(msg.chat.id, '❌ Cancelled. Send /report to start again.');
});

bot.onText(/^\/status/, async (msg) => {
  if (msg.chat.type !== 'private') return;
  try {
    if (await gate(msg.chat.id, msg.from.id)) await showStatus(msg.chat.id, msg.from.id);
  } catch (e) { console.error('status error:', e.message); }
});

function showStatus(chatId, userId) {
  const mine = readLog().filter((e) => e.userId === userId).slice(-5).reverse();
  if (!mine.length) return bot.sendMessage(chatId, 'You have no reports yet. Send /report to start one.');
  const lines = mine.map((e) => {
    const state = e.status === 'answered' ? '✅ Answered' : Date.now() > e.decisionDue ? '⏰ Check your email now' : '⏳ Waiting';
    return (
      `🔹 <code>${e.ref}</code>\n${esc(e.categoryLabel)}\n` +
      `Sent: ${fmt(e.ts)}\nConfirmation expected by: ${fmt(e.ackDue)}\nOutcome expected by: ${fmt(e.decisionDue)}\nStatus: ${state}`
    );
  });
  const rows = mine.map((e) => [
    e.ref,
    e.categoryLabel,
    fmt(e.decisionDue),
    e.status === 'answered' ? 'Answered' : Date.now() > e.decisionDue ? 'Check your email' : 'Waiting',
  ]);
  const note = 'Replies from Telegram/EDSR go to <b>your email</b>, not to this bot. Check your inbox and spam folder.';
  return sendRich(
    chatId,
    menuHeader('📋 Your latest reports') + richTable(['Reference', 'Category', 'Outcome by', 'Status'], rows) + `<blockquote>${note}</blockquote>`,
    `📋 <b>Your latest reports</b>\n\n${lines.join('\n\n')}\n\n<blockquote>${note}</blockquote>`
  );
}

// Evidence may be attached after entering the email and before confirming the report.
bot.on('message', async msg => {
  if (msg.chat.type!=='private' || (!msg.photo && !msg.document)) return;
  const s=sessions.get(msg.chat.id); if(!s || !['confirm','email'].includes(s.step)) return;
  const fileId=msg.photo ? msg.photo[msg.photo.length-1].file_id : msg.document.file_id;
  const fileName=msg.document?.file_name || `evidence-${Date.now()}.jpg`;
  try { const url=await bot.getFileLink(fileId); const r=await fetch(url); if(!r.ok) throw new Error('download failed'); const buf=Buffer.from(await r.arrayBuffer()); if(buf.length>20*1024*1024) return bot.sendMessage(msg.chat.id,'Evidence file is larger than 20 MB. Please send a smaller file.'); s.data.evidence=s.data.evidence||[]; s.data.evidence.push({filename:fileName,content:buf}); return bot.sendMessage(msg.chat.id,`📎 Evidence attached (${s.data.evidence.length}). You can send more, or continue with the report.`); } catch(e){ console.error('Evidence download failed:',e.message); return bot.sendMessage(msg.chat.id,'Could not download that attachment. Please try again.'); }
});

// ---------------------------------------------------------------------------
// Text messages (own text, link, name, email)
// ---------------------------------------------------------------------------
bot.on('message', async (msg) => {
  if (msg.chat.type === 'private') { registerUser(msg); if (isBanned(msg.from.id)) return bot.sendMessage(msg.chat.id, '⛔ You are blocked from using this bot.'); }
  if (msg.chat.type !== 'private' || !msg.text || msg.text.startsWith('/')) return;
  const chatId = msg.chat.id;

  // AI template flow: the user's details message
  const ai = aiState.get(chatId);
  if (ai && ai.step === 'details') {
    if (!(await gate(chatId, msg.from.id))) return;
    absorbDetails(ai, msg.text.trim().slice(0, 1500));
    return sendAiResult(chatId, ai).catch((e) => console.error('ai error:', e.message));
  }

  const s = sessions.get(chatId);
  if (!s) return;
  const text = msg.text.trim();

  try {
    if (s.step === 'own_text') {
      if (text.length < 20) return bot.sendMessage(chatId, 'Please explain in a bit more detail (at least 20 characters).');
      if (text.length > 3000) return bot.sendMessage(chatId, 'Too long. Please keep it under 3000 characters.');
      s.data.text = text;
      s.step = 'url';
      await animate(
        chatId,
        ['📥 <b>Text received…</b>', '🧠 <b>Reading your text…</b>', `🗂 <b>Matched:</b> ${esc(s.data.catLabel)} › ${esc(s.data.subLabel)}`],
        600
      );
      return bot.sendMessage(chatId, '🔗 <b>Next: the link</b>\nSend the exact link to the content.\n\n<i>Example:</i> <code>https://t.me/channel/123</code>');
    }

    if (s.step === 'url') {
      if (!isUrl(text)) return bot.sendMessage(chatId, 'That does not look like a link. Send the full URL starting with http:// or https://');
      s.data.url = text;
      s.step = 'name';
      return bot.sendMessage(chatId, '👤 <b>Your full name</b>\n<i>Required in a DSA notice.</i>');
    }

    if (s.step === 'name') {
      if (text.length < 2 || text.length > 100) return bot.sendMessage(chatId, 'Please send a valid name.');
      s.data.name = text;
      s.step = 'email';
      return bot.sendMessage(chatId, '📧 <b>Your email</b>\n<i>Telegram/EDSR will reply here, and you get a copy of the report.</i>');
    }

    if (s.step === 'email') {
      if (!isEmail(text)) return bot.sendMessage(chatId, 'That email does not look valid. Try again.');
      s.data.email = text;
      s.step = 'confirm';
      return showReview(chatId, s);
    }
  } catch (err) {
    console.error(err);
  }
});

function showReview(chatId, s) {
  const d = s.data;
  const { to, cc } = routeFor(d.catId);
  return sendRich(
    chatId,
    menuHeader('🔎 Review your report') +
      richTable(['Field', 'Value'], [
        ['Category', `${d.catLabel} › ${d.subLabel}`],
        ['Link', d.url],
        ['Name', d.name],
        ['Email', d.email],
        ['Sent to', to.join(', ')],
        ['CC', cc.join(', ')],
      ]) +
      `<p><b>Your text:</b></p><blockquote>${esc(d.text)}</blockquote>` + `<p><b>Evidence attachments:</b> ${d.evidence?.length||0}</p>` +
      `<p><i>You may send a screenshot or document now to attach as evidence, then press Send report.</i></p>` +
      `<p><i>When you submit, your report details and attached evidence are also shared privately with the bot admins for review. By sending, you confirm you believe in good faith that the information is accurate and complete.</i></p>`,
    `🔎 <b>Review your report</b>\n\n<b>Category:</b> ${esc(d.catLabel)} › ${esc(d.subLabel)}\n<b>Link:</b> <code>${esc(d.url)}</code>\n` +
      `<b>Your text:</b>\n<blockquote expandable>${esc(d.text)}</blockquote>\nYou may send a screenshot or document now to attach as evidence.\n<b>Evidence attachments:</b> ${d.evidence?.length||0}\n<i>When submitted, report details and evidence are also shared privately with bot admins for review.</i>\n<b>Name:</b> ${esc(d.name)}\n<b>Email:</b> <code>${esc(d.email)}</code>\n` +
      `<b>Will be sent to:</b> ${esc(to.join(', '))}\nCC: ${esc(cc.join(', '))}\n\n<i>By sending, you confirm you believe in good faith that the information is accurate and complete.</i>`,
    { reply_markup: { inline_keyboard: [[{ text: '✅ Send report', callback_data: 'send', style: 'success' }, { text: '❌ Cancel', callback_data: 'cancel', style: 'danger' }]] } }
  );
}

// ---------------------------------------------------------------------------
// Buttons
// ---------------------------------------------------------------------------
bot.on('callback_query', async (q) => {
  const chatId = q.message.chat.id;
  const data = q.data;
  if (data === 'verify') return handleVerify(q).catch((e) => console.error('verify error:', e.message));
  bot.answerCallbackQuery(q.id).catch(() => {});
  if (!(await gate(chatId, q.from.id))) return; // force-join applies to every button

  // AI template buttons
  if (data === 'ai') return showAiStyles(chatId);
  if (data.startsWith('ai:')) {
    const arg = data.slice(3);
    if (AI_STYLES[arg]) return askDetails(chatId, arg);
    if (arg === 'id') return gotMyId(chatId, q.from);
    const st = aiState.get(chatId);
    if (!st) return showAiStyles(chatId);
    if (arg === 'go' || arg === 'again') return sendAiResult(chatId, st).catch((e) => console.error('ai error:', e.message));
    return;
  }

  // Buttons that work without a session
  if (data === 'start_report') return beginReport(chatId, q.from.id);
  if (data === 'status') return showStatus(chatId, q.from.id);
  if (data === 'menu') return openMenu(chatId).catch((e) => console.error('menu error:', e.message));
  if (data === 'unban') return showUnban(chatId).catch((e) => console.error('unban error:', e.message));
  if (data === 'unban:text') return sendAppealText(chatId);
  if (data === 'appeal:remind') { const due=Date.now()+36*3600*1000; db.prepare('INSERT INTO state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('appeal:'+q.from.id,JSON.stringify({userId:q.from.id,chatId,due,sent:false})); return bot.sendMessage(chatId,'⏰ I will remind you in about 36 hours to re-check @SpamBot.'); }
  if (data === 'appeal:lifted' || data === 'appeal:notyet') { db.prepare('DELETE FROM state WHERE key=?').run('appeal:'+q.from.id); return bot.sendMessage(chatId,data==='appeal:lifted'?'🎉 Great! Glad the restriction was lifted.':'Thanks for confirming. You can check @SpamBot again later.'); }
  if (data.startsWith('done:') || data.startsWith('wait:')) {
    const ref = data.slice(5);
    const log = readLog();
    const e = log.find((x) => x.ref === ref && x.userId === q.from.id);
    if (!e) return;
    if (data.startsWith('done:')) {
      e.status = 'answered';
      writeLog(log);
      return edit(chatId, q.message.message_id, `✅ Marked <code>${ref}</code> as answered. Thank you!`);
    }
    e.decisionDue = Date.now() + 3 * 86400 * 1000;
    e.reminded = false;
    writeLog(log);
    return edit(chatId, q.message.message_id, `⏳ OK. I will remind you again on <b>${fmt(e.decisionDue)}</b>.`);
  }

  const s = sessions.get(chatId);
  if (!s) {
    // Stale button (e.g. after a restart): tell the user instead of silently doing nothing
    return edit(chatId, q.message.message_id, '⌛ <b>This menu expired.</b>\nSend /report to start again.');
  }
  const mid = q.message.message_id;

  if (data === 'cancel') {
    sessions.delete(chatId);
    return edit(chatId, mid, '❌ Cancelled. Send /report to start again.');
  }

  if (data === 'back:cat') {
    s.step = 'category';
    return edit(chatId, mid, CAT_TEXT, catKb());
  }

  if (data.startsWith('c:')) {
    const cid = data.slice(2);
    if (!TREE[cid]) return;
    s.data.catId = cid;
    s.data.catLabel = TREE[cid].label;
    s.step = 'sub';
    return edit(chatId, mid, `${esc(TREE[cid].label)}\n\n<b>Which type exactly?</b>`, subKb(cid));
  }

  if (data === 'back:sub') {
    s.step = 'sub';
    return edit(chatId, mid, `${esc(s.data.catLabel)}\n\n<b>Which type exactly?</b>`, subKb(s.data.catId));
  }

  if (data.startsWith('s:')) {
    const [, cid, sid] = data.split(':');
    if (!TREE[cid] || !TREE[cid].subs[sid]) return;
    s.data.catId = cid;
    s.data.catLabel = TREE[cid].label;
    s.data.subId = sid;
    s.data.subLabel = TREE[cid].subs[sid];
    s.step = 'textmode';
    return edit(
      chatId,
      mid,
      `${esc(s.data.catLabel)} › <b>${esc(s.data.subLabel)}</b>\n\n<b>How do you want to write your report?</b>\nUse a ready-made text for this category, or send your own.`,
      textKb()
    );
  }

  if (data === 'tx:tpl' && s.step === 'textmode') {
    s.data.text = TREE[s.data.catId].template.replace('{sub}', s.data.subLabel.toLowerCase());
    s.step = 'url';
    return Promise.all([
      edit(chatId, mid, `📋 <b>Ready-made text selected</b>\n<blockquote>${esc(s.data.text)}</blockquote>`),
      bot.sendMessage(chatId, '🔗 <b>Next: the link</b>\nSend the exact link to the content.\n\n<i>Example:</i> <code>https://t.me/channel/123</code>'),
    ]);
  }

  if (data === 'tx:own' && s.step === 'textmode') {
    s.step = 'own_text';
    return edit(
      chatId,
      mid,
      `✍️ <b>Send your own text now</b>\nExplain why this content is <u>illegal</u>: what it shows, and which law it may break if you know.\n\n<i>Minimum 20 characters.</i>`,
      [[{ text: '⬅️ Back', callback_data: 'back:sub' }]]
    );
  }

  if (data === 'send' && s.step === 'confirm') {
    if (s.sending) return;
    s.sending = true;
    return sendReport(chatId, q.from.id, s);
  }
});

// ---------------------------------------------------------------------------
// Sending: animation -> auto-route -> email -> timeline for the user
// ---------------------------------------------------------------------------

// Send a private copy of every successfully submitted report to each configured admin.
// Users are explicitly told about this sharing on the report review screen.
async function notifyAdminsOfReport({ ref, userId, d, ts }) {
  const adminIds = [...admins];
  if (!adminIds.length) return;
  const summary =
    `📥 <b>New submitted report</b>\n` +
    `<b>Reference:</b> <code>${esc(ref)}</code>\n` +
    `<b>From user ID:</b> <code>${esc(String(userId))}</code>\n` +
    `<b>Username:</b> ${d.username ? '@' + esc(d.username) : 'Not provided'}\n` +
    `<b>Name:</b> ${esc(d.name || 'Not provided')}\n` +
    `<b>Email:</b> ${esc(d.email || 'Not provided')}\n` +
    `<b>Category:</b> ${esc(d.catLabel)} › ${esc(d.subLabel)}\n` +
    `<b>Content URL:</b> ${esc(d.url)}\n` +
    `<b>Submitted:</b> ${esc(fmt(ts))}\n` +
    `<b>Evidence files:</b> ${(d.evidence || []).length}\n\n` +
    `<b>Explanation:</b>\n${esc(d.text || '')}`;
  for (const adminId of adminIds) {
    try {
      await bot.sendMessage(adminId, summary, { parse_mode: 'HTML', disable_web_page_preview: true });
      for (const file of (d.evidence || [])) {
        await bot.sendDocument(adminId, file.content, {}, {
          filename: file.filename || 'report-evidence',
          contentType: 'application/octet-stream',
        });
      }
    } catch (err) {
      console.warn(`Admin report copy failed for ${adminId}:`, err.message);
    }
  }
}

async function sendReport(chatId, userId, s) {
  if (reportsInLast24h(userId) >= DAILY_LIMIT) {
    sessions.delete(chatId);
    return bot.sendMessage(chatId, '⛔ Daily report limit reached. Try again later.');
  }

  const d = s.data;
  const { to, cc } = routeFor(d.catId);
  const all = [...to, ...cc];
  const ref = 'DSA-' + Date.now().toString(36).toUpperCase();

  // SPEED: the email is sent WHILE the animation plays (before, it waited for the animation to finish)
  const animP = animate(
    chatId,
    [
      '⏳ <b>Processing your report…</b>',
      `🗂 <b>Category:</b> ${esc(d.catLabel)} › ${esc(d.subLabel)}`,
      '📮 <b>Selecting the best recipient…</b>  ▰▱▱',
      '📮 <b>Selecting the best recipient…</b>  ▰▰▱',
      '📮 <b>Selecting the best recipient…</b>  ▰▰▰',
      `📬 <b>Recipients selected:</b>\n<code>${esc(all.join('\n'))}</code>`,
      '✉️ <b>Sending…</b>',
    ],
    400
  );
  animP.catch(() => {});

  const subject = `[DSA Notice ${ref}] ${d.catLabel.replace(/^\S+\s/, '')} - ${d.subLabel}`;
  const body =
    `Notice of illegal content under Article 16 of the Digital Services Act\n` +
    `Reference: ${ref}\n\n` +
    `1. Exact URL of the content:\n${d.url}\n\n` +
    `2. Category: ${d.catLabel} > ${d.subLabel}\n\n` +
    `3. Explanation of why the content is considered illegal:\n${d.text}\n\n` +
    `4. Submitter:\nName: ${d.name}\nEmail: ${d.email}\n\n` +
    `5. Statement: The submitter confirms a bona fide belief that the information and allegations in this notice are accurate and complete.\n\n` +
    `Please acknowledge receipt by replying to this email.`;

  let m;
  try {
    await transporter.sendMail({
      from: `"DSA Report Bot" <${SMTP_USER}>`,
      to,
      cc: cc.length ? cc : undefined,
      bcc: d.email, // copy to the reporter
      replyTo: `"${d.name.replace(/"/g, '')}" <${d.email}>`,
      subject,
      text: body,
      html: `<h2>Digital Services Act Notice</h2><table border="1" cellpadding="8" cellspacing="0"><tr><th>Reference</th><td>${escapeHtml(ref)}</td></tr><tr><th>Category</th><td>${escapeHtml(d.catLabel)} &gt; ${escapeHtml(d.subLabel)}</td></tr><tr><th>Content URL</th><td><a href="${escapeHtml(d.url)}">${escapeHtml(d.url)}</a></td></tr><tr><th>Submitter</th><td>${escapeHtml(d.name)}</td></tr><tr><th>Email</th><td>${escapeHtml(d.email)}</td></tr><tr><th>Explanation</th><td>${escapeHtml(d.text).replace(/\n/g,'<br>')}</td></tr></table><p>The submitter confirms a bona fide belief that the information is accurate and complete.</p>`,
      attachments: (d.evidence||[]).map(x=>({filename:x.filename,content:x.content})),
    });
  } catch (err) {
    console.error('Mail error:', err.message);
    s.sending = false;
    m = await animP;
    await edit(chatId, m.message_id, '⚠️ <b>The email could not be sent.</b> Please try again in a few minutes.');
    return;
  }

  m = await animP;
  const ts = Date.now();
  const ackDue = ts + ACK_MS;
  const decisionDue = ts + DECISION_MS;
  const log = readLog();
  log.push({
    ref, userId, chatId, ts, ackDue, decisionDue,
    url: d.url, category: d.catId, sub: d.subId, categoryLabel: `${d.catLabel} › ${d.subLabel}`,
    status: 'sent', reminded: false,
  });
  writeLog(log);
  sessions.delete(chatId);

  // Admin inbox copy: one summary message followed by each evidence file, delivered to every ADMIN_IDS entry.
  await notifyAdminsOfReport({ ref, userId, d, ts });

  await edit(chatId, m.message_id, `✅ <b>Delivered to the mail server</b>\n<code>${ref}</code>`);

  const extraNote =
    d.catId === 'porn' && d.subId === 'ncii'
      ? '<p>If the image or video shows <b>you</b>, you can also report it to Telegram via @TIDABot.</p>'
      : '';
  const extraNoteFb = extraNote ? '\n\nIf the image or video shows <b>you</b>, you can also report it to Telegram via @TIDABot.' : '';

  await sendRich(
    chatId,
    menuHeader('✅ Report sent') +
      `<p><b>Reference:</b> <code>${ref}</code></p>` +
      `<p><b>Category:</b> ${esc(d.catLabel)} › ${esc(d.subLabel)}</p>` +
      `<p><b>Sent to:</b> ${esc(all.join(', '))}</p>` +
      `<p><b>Sent on:</b> ${fmt(ts)}</p>` +
      `<h3>⏱ What to expect</h3>` +
      `<ul><li>Confirmation of receipt: by <b>${fmt(ackDue)}</b></li>` +
      `<li>Outcome or decision: by <b>${fmt(decisionDue)}</b></li>` +
      `<li>Check <code>${esc(d.email)}</code> (and spam) for replies. Use /status any time. I will remind you on the date above.</li></ul>` +
      extraNote +
      `<blockquote>These dates are estimates. Telegram decides its own timing and may ask for more details.</blockquote>`,
    `✅ <b>Report sent</b>\n\n<b>Reference:</b> <code>${ref}</code>\n<b>Category:</b> ${esc(d.catLabel)} › ${esc(d.subLabel)}\n<b>Sent to:</b> ${esc(all.join(', '))}\n<b>Sent on:</b> ${fmt(ts)}\n\n` +
      `⏱ <b>What to expect</b>\n• Confirmation of receipt: by <b>${fmt(ackDue)}</b>\n• Outcome or decision: by <b>${fmt(decisionDue)}</b>\n` +
      `• Check <code>${esc(d.email)}</code> (and spam) for replies. Use /status any time. I will remind you on the date above.${extraNoteFb}\n\n` +
      `<blockquote>These dates are estimates. Telegram decides its own timing and may ask for more details.</blockquote>`
  );
}

// ---------------------------------------------------------------------------
// Reminders: every 5 minutes, tell users whose "outcome expected" date has passed
// ---------------------------------------------------------------------------
setInterval(async () => {
  for(const row of db.prepare("SELECT key,value FROM state WHERE key LIKE 'appeal:%'").all()){ try { const a=JSON.parse(row.value); if(!a.sent && Date.now()>=a.due){ await bot.sendMessage(a.chatId,'⏰ It is time to re-check @SpamBot. Has the restriction been lifted?',{reply_markup:{inline_keyboard:[[{text:'✅ Yes, lifted',callback_data:'appeal:lifted'},{text:'❌ Not yet',callback_data:'appeal:notyet'}]]}}); a.sent=true; db.prepare('UPDATE state SET value=? WHERE key=?').run(JSON.stringify(a),row.key); } } catch(e){console.error('Appeal reminder error:',e.message);} }
  const log = readLog();
  let changed = false;
  for (const e of log) {
    if (e.status === 'sent' && !e.reminded && Date.now() >= e.decisionDue) {
      try {
        await bot.sendMessage(
          e.chatId,
          `⏰ <b>Time to check for a reply</b>\n\nYour report <code>${e.ref}</code> (${esc(e.categoryLabel)}) was sent on ${fmt(e.ts)}.\n` +
            `Look in your email inbox and spam folder for an answer from Telegram/EDSR.\n\nDid you get a reply?`,
          {
            reply_markup: {
              inline_keyboard: [[
                { text: '✅ Yes, answered', callback_data: 'done:' + e.ref, style: 'success' },
                { text: '⏳ Not yet', callback_data: 'wait:' + e.ref, style: 'danger' },
              ]],
            },
          }
        );
        e.reminded = true;
        changed = true;
      } catch (err) {
        console.error('Reminder error:', err.message);
      }
    }
  }
  if (changed) writeLog(log);
}, 5 * 60 * 1000);

bot
  .setMyCommands([
    { command: 'start', description: 'Open the menu' },
    { command: 'report', description: 'File a report' },
    { command: 'status', description: 'My reports' },
    { command: 'unban', description: 'Unban / unrestrict guide' },
    { command: 'template', description: 'AI appeal templates' },
    { command: 'cancel', description: 'Cancel current action' },
    { command: 'stats', description: 'Admin: bot statistics' },
    { command: 'broadcast', description: 'Admin: message all users' },
  ])
  .catch(() => {});

console.log('DSA report bot running. DSA contact:', DSA_EMAIL);
