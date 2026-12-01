#!/usr/bin/env node
'use strict';

/**
 * WhatsApp engine (headless). The Python Telegram bot owns the Telegram side and
 * talks to this process over a local HTTP API; this process pushes events back
 * (QR code, pair code, linked, media ...) to the Python bot.
 *
 * Started automatically by wa_bridge.py. Env: WA_SECRET (required), WA_PORT,
 * WA_EVENT_URL, WA_AUTH_DIR, WA_DATA_FILE, WA_MEDIA_TMP.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const P = require('pino');
const QRCode = require('qrcode');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
  Browsers,
} = require('@whiskeysockets/baileys');

const MAX_RETRIES = Number(process.env.WA_MAX_RETRIES || 20);

/* ---------- config ---------- */
const PORT = Number(process.env.WA_PORT || 8766);
const EVENT_URL = process.env.WA_EVENT_URL || '';
const SECRET = process.env.WA_SECRET || '';
const AUTH_DIR = process.env.WA_AUTH_DIR || './wa_auth';
const DATA_FILE = process.env.WA_DATA_FILE || './wa_data.json';
const MEDIA_TMP = process.env.WA_MEDIA_TMP || path.join(os.tmpdir(), 'wa_engine_media');
const CACHE_TTL = Number(process.env.CACHE_TTL || 900) * 1000;
const CACHE_MAX = Number(process.env.CACHE_MAX || 150);
const DEFAULT_CMD = '.eww';
const MAX_CUSTOM = 2;
const MAX_SPAM = 25;
const KINDS = ['self', 'group', 'public'];

if (!SECRET) {
  console.error('WA_SECRET is required (wa_bridge.py sets it).');
  process.exit(1);
}
fs.mkdirSync(AUTH_DIR, { recursive: true });
fs.mkdirSync(MEDIA_TMP, { recursive: true });

const silent = P({ level: 'silent' });
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------- persisted data ---------- */
let db = { custom: {}, allow: {}, slots: {} };
try { db = { ...db, ...JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) }; } catch {}
if (Array.isArray(db.custom) || typeof db.custom !== 'object') db.custom = {};
if (!db.allow || typeof db.allow !== 'object') db.allow = {};
if (!db.slots || typeof db.slots !== 'object') db.slots = {};
const saveDb = () => fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2));
const customOf = (uid, kind) => db.custom[`${uid}:${kind}`] || [];
const allowOf = uid => db.allow[uid] || [];
const cmdsOf = (uid, kind) => [DEFAULT_CMD, ...customOf(uid, kind)];

/* ---------- events to the Python bot ---------- */
function emit(type, slot, extra = {}) {
  if (!EVENT_URL) return;
  const body = JSON.stringify({ type, uid: slot.uid, kind: slot.kind, ...extra });
  try {
    const u = new URL(EVENT_URL);
    const req = http.request({
      hostname: u.hostname, port: u.port, path: u.pathname, method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'x-wa-secret': SECRET },
    }, res => res.resume());
    req.on('error', e => console.error('emit', type, e.message));
    req.end(body);
  } catch (e) { console.error('emit', type, e.message); }
}

function emitMedia(slot, item) {
  const file = path.join(MEDIA_TMP, crypto.randomUUID());
  fs.writeFileSync(file, item.buf);
  setTimeout(() => fs.unlink(file, () => {}), 10 * 60 * 1000).unref(); // safety net
  emit('media', slot, {
    path: file, mediaKind: item.kind, mimetype: item.mimetype,
    caption: item.caption, fileName: item.fileName, ptt: item.ptt,
  });
}

/* ---------- slots ---------- */
class Slot {
  constructor(uid, kind) {
    this.uid = uid;
    this.kind = kind;
    this.key = `${uid}:${kind}`;
    this.authDir = path.join(AUTH_DIR, `${uid}-${kind}`);
    this.sock = null;
    this.connected = false;
    this.jid = null;
    this.lid = null;
    this.qrSig = null;
    this.cache = new Map();
    this.pending = new Map();
    this.inflight = new Map();
    this.booting = false;
    this.pairNumber = null;
    this.pairSent = false;
    this.shown = false;        // a QR or pair code was actually delivered for this attempt
    this.setupRetries = 0;     // quick retries when the first connection fails before anything was shown
    this.announce = false;     // tell the user "linked" on the next open (set by Connect)
    this.retries = 0;          // consecutive reconnect attempts of a linked slot
    this.dropNotified = false; // only one "dropped" notice per outage
    this.active = 0;
    this.waiters = [];
  }
  put(mid, item) {
    this.cache.delete(mid);
    this.cache.set(mid, { item, ts: Date.now() });
    while (this.cache.size > CACHE_MAX) this.cache.delete(this.cache.keys().next().value);
  }
  get(mid) {
    const e = this.cache.get(mid);
    if (!e) return null;
    if (Date.now() - e.ts > CACHE_TTL) { this.cache.delete(mid); return null; }
    return e.item;
  }
  async acquire() {
    if (this.active < 4) { this.active++; return; }
    await new Promise(r => this.waiters.push(r));
  }
  release() {
    const w = this.waiters.shift();
    if (w) w(); else this.active--;
  }
}
const SLOTS = new Map();
const slotOf = (uid, kind) => {
  const key = `${uid}:${kind}`;
  if (!SLOTS.has(key)) SLOTS.set(key, new Slot(uid, kind));
  return SLOTS.get(key);
};

/* ---------- whatsapp helpers ---------- */
function unwrapAll(m) {
  let cur = m, n = 0;
  while (cur && n++ < 6) {
    if (cur.ephemeralMessage) { cur = cur.ephemeralMessage.message; continue; }
    if (cur.documentWithCaptionMessage) { cur = cur.documentWithCaptionMessage.message; continue; }
    if (cur.viewOnceMessage) { cur = cur.viewOnceMessage.message; continue; }
    if (cur.viewOnceMessageV2) { cur = cur.viewOnceMessageV2.message; continue; }
    if (cur.viewOnceMessageV2Extension) { cur = cur.viewOnceMessageV2Extension.message; continue; }
    break;
  }
  return cur;
}
function isViewOnce(m) {
  if (!m) return false;
  if (m.viewOnceMessage || m.viewOnceMessageV2 || m.viewOnceMessageV2Extension) return true;
  const i = unwrapAll(m);
  return Boolean(i?.imageMessage?.viewOnce || i?.videoMessage?.viewOnce || i?.audioMessage?.viewOnce);
}
const MEDIA = [['imageMessage', 'image'], ['videoMessage', 'video'], ['audioMessage', 'audio'], ['documentMessage', 'document']];
function pickMedia(inner) {
  for (const [k, t] of MEDIA) if (inner?.[k]) return { type: t, node: inner[k] };
  return null;
}
const textOf = inner => (inner?.conversation || inner?.extendedTextMessage?.text ||
  inner?.imageMessage?.caption || inner?.videoMessage?.caption || '').trim();
const ctxOf = inner =>
  (inner?.extendedTextMessage || inner?.imageMessage || inner?.videoMessage ||
    inner?.documentMessage || inner?.audioMessage)?.contextInfo;
const numOf = jid => String(jid || '').split('@')[0].split(':')[0];

const contentOf = it => {
  switch (it.kind) {
    case 'image': return { image: it.buf, caption: it.caption || '', mimetype: it.mimetype };
    case 'video': return { video: it.buf, caption: it.caption || '', mimetype: it.mimetype };
    case 'audio': return { audio: it.buf, mimetype: it.mimetype || 'audio/ogg; codecs=opus', ptt: it.ptt };
    default: return { document: it.buf, mimetype: it.mimetype, fileName: it.fileName || 'file' };
  }
};

async function waText(slot, jid, text, opts = {}, extra = {}) {
  try { return await slot.sock.sendMessage(jid, { text, ...extra }, opts); }
  catch (e) { console.error('waText', e.message); return null; }
}
async function waMedia(slot, jid, item) {
  try { await slot.sock.sendMessage(jid, contentOf(item)); return true; }
  catch (e) { console.error('waMedia', e.message); return false; }
}

function fetchMedia(slot, inner, key, media) {
  const mid = key.id;
  const hit = slot.get(mid);
  if (hit) return Promise.resolve(hit);
  if (slot.inflight.has(mid)) return slot.inflight.get(mid);
  const p = (async () => {
    await slot.acquire();
    try {
      const buf = await downloadMediaMessage(
        { key, message: inner }, 'buffer', {},
        { logger: silent, reuploadRequest: slot.sock.updateMediaMessage }
      );
      if (!buf || !buf.length) return null;
      const n = media.node;
      const item = {
        kind: media.type, buf, mimetype: n.mimetype || '', caption: n.caption || '',
        fileName: n.fileName || '', ptt: Boolean(n.ptt),
      };
      slot.put(mid, item);
      return item;
    } catch (e) {
      console.error('download', e.message);
      return null;
    } finally {
      slot.release();
      slot.inflight.delete(mid);
    }
  })();
  slot.inflight.set(mid, p);
  return p;
}

const FW_SRC = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!?';
const fw = c => (FW_SRC.includes(c) ? String.fromCharCode(c.charCodeAt(0) + 0xFEE0) : c);
function bigText(t) {
  const core = [...t].map(fw).join(' ').toUpperCase();
  const bar = '═'.repeat(Math.min(40, Math.max(12, Math.floor(core.length / 2))));
  return Array(6).fill([bar, core, bar].join('\n')).join('\n').slice(0, 4000);
}

/* ---------- whatsapp lifecycle ---------- */
async function bootSlot(slot) {
  if (slot.booting) return;
  slot.booting = true;
  try {
    if (slot.sock) { const old = slot.sock; slot.sock = null; try { old.end(undefined); } catch {} }
    slot.connected = false;
    slot.pairSent = false;
    const { state, saveCreds } = await useMultiFileAuthState(slot.authDir);
    const { version } = await fetchLatestBaileysVersion();
    const sock = makeWASocket({
      version, logger: silent, auth: state,
      markOnlineOnConnect: false, syncFullHistory: false,
      ...(Browsers ? { browser: Browsers.ubuntu('Chrome') } : {}),
    });
    slot.sock = sock;
    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('connection.update', u => onConn(slot, sock, u).catch(e => console.error(e)));
    sock.ev.on('messages.upsert', a => onUpsert(slot, sock, a).catch(e => console.error(e)));
  } catch (e) {
    console.error('boot', slot.key, e);
    slot.retries++;
    if (slot.retries > MAX_RETRIES) { slot.sock = null; emit('gaveup', slot, { code: null }); }
    else setTimeout(() => bootSlot(slot), Math.min(60000, 2000 * 2 ** Math.min(slot.retries, 6)));
  } finally {
    slot.booting = false;
  }
}

async function sendPairCode(slot, sock) {
  if (slot.pairSent) return;
  slot.pairSent = true;
  try {
    if (sock.authState?.creds?.me) return; // already linked
    const raw = await sock.requestPairingCode(slot.pairNumber);
    // the code belongs to THIS socket: it is only valid while this socket stays alive
    emit('paircode', slot, { code: String(raw).match(/.{1,4}/g).join('-'), number: slot.pairNumber });
    slot.shown = true;
  } catch (e) {
    slot.pairNumber = null;
    slot.pairSent = false;
    emit('pairfail', slot, { error: e.message });
  }
}

async function pushQr(slot, qr) {
  if (slot.qrSig === qr) return;
  slot.qrSig = qr;
  const png = await QRCode.toBuffer(qr, { width: 512, margin: 2 });
  emit('qr', slot, { png: png.toString('base64') });
  slot.shown = true;
}

async function onConn(slot, sock, { connection, lastDisconnect, qr }) {
  if (slot.sock !== sock) return;
  if (qr) {
    if (slot.pairNumber) await sendPairCode(slot, sock);
    else await pushQr(slot, qr);
  }
  if (connection === 'open') {
    slot.connected = true;
    slot.pairNumber = null;
    slot.jid = jidNormalizedUser(sock.user?.id || '');
    slot.lid = sock.user?.lid ? jidNormalizedUser(sock.user.lid) : null;
    db.slots[slot.key] = slot.jid;
    saveDb();
    slot.qrSig = null;
    slot.retries = 0;
    if (slot.announce) { slot.announce = false; slot.dropNotified = false; emit('linked', slot, { jid: slot.jid }); }
    else if (slot.dropNotified) { slot.dropNotified = false; emit('restored', slot); }
  }
  if (connection === 'close') {
    slot.connected = false;
    const code = lastDisconnect?.error?.output?.statusCode;
    const linked = Boolean(sock.authState?.creds?.me);
    console.error(`[${slot.key}] connection closed, code=${code}, linked=${linked}`);

    // WhatsApp ended the session on purpose
    if (code === DisconnectReason.loggedOut) {
      slot.sock = null;
      try { fs.rmSync(slot.authDir, { recursive: true, force: true }); } catch {}
      delete db.slots[slot.key];
      saveDb();
      emit('loggedout', slot);
      return;
    }
    // the same link is open somewhere else (e.g. the bot running twice): do not fight over it
    if (code === DisconnectReason.connectionReplaced) {
      slot.sock = null;
      slot.pairNumber = null;
      emit('replaced', slot);
      return;
    }
    // never finished linking
    if (!linked && code !== DisconnectReason.restartRequired) {
      // the connection failed before the user was shown anything: just try again a few times
      if (!slot.shown && slot.setupRetries < 5) {
        slot.setupRetries++;
        setTimeout(() => { if (slot.sock === sock) bootSlot(slot); }, 2000 * slot.setupRetries);
        return;
      }
      // QR/code expired or WhatsApp keeps refusing: stop, do not loop
      const shown = slot.shown;
      slot.sock = null;
      slot.pairNumber = null;
      slot.qrSig = null;
      slot.shown = false;
      try { fs.rmSync(slot.authDir, { recursive: true, force: true }); } catch {}
      emit('expired', slot, { code: code ?? null, shown });
      return;
    }
    // a linked slot lost its connection: retry with a growing delay, tell the user once
    if (code === DisconnectReason.restartRequired) {
      setTimeout(() => { if (slot.sock === sock) bootSlot(slot); }, 1000);
      return;
    }
    slot.retries++;
    if (slot.retries > MAX_RETRIES) {
      slot.sock = null;
      emit('gaveup', slot, { code: code ?? null });
      return;
    }
    if (!slot.dropNotified) { slot.dropNotified = true; emit('dropped', slot, { code: code ?? null }); }
    const delay = Math.min(60000, 2000 * 2 ** Math.min(slot.retries, 6));
    setTimeout(() => { if (slot.sock === sock) bootSlot(slot); }, delay);
  }
}

async function logoutSlot(slot) {
  slot.connected = false;
  const sk = slot.sock;
  slot.sock = null;
  try { await sk?.logout(); } catch {}
  try { sk?.end(undefined); } catch {}
  try { fs.rmSync(slot.authDir, { recursive: true, force: true }); } catch {}
  slot.cache.clear();
  slot.pending.clear();
  slot.pairNumber = null;
  slot.qrSig = null;
  delete db.slots[slot.key];
  saveDb();
}

/* ---------- message router ---------- */
async function onUpsert(slot, sock, { messages, type }) {
  if (slot.sock !== sock) return;
  for (const msg of messages) {
    if (!msg.message || !msg.key?.remoteJid) continue;
    if (type !== 'notify') {
      // your own phone's messages can arrive as 'append'; accept only fresh ones
      const age = Date.now() / 1000 - Number(msg.messageTimestamp || 0);
      if (type !== 'append' || !msg.key.fromMe || age > 60) continue;
    }
    try { await handle(slot, msg); } catch (e) { console.error('handle', slot.key, e); }
  }
}

function senderOf(slot, msg) {
  const k = msg.key;
  if (k.fromMe) return slot.jid;
  const isGroup = k.remoteJid.endsWith('@g.us');
  const cands = (isGroup
    ? [k.participantPn, k.participantAlt, k.participant]
    : [k.senderPn, k.remoteJidAlt, k.remoteJid]
  ).filter(Boolean).map(j => jidNormalizedUser(j));
  return cands.find(j => j.endsWith('@s.whatsapp.net')) || cands[0] || null;
}

const matchCmd = (list, low) => list.find(c => low === c || low.startsWith(c + ' '));

async function flush(slot, jid) {
  const items = slot.pending.get(jid) || [];
  slot.pending.delete(jid);
  let sent = 0;
  for (const it of items) {
    if (await waMedia(slot, jid, it)) sent++;
    await sleep(350);
  }
  await waText(slot, jid, `✅ delivered ${sent} saved item(s).`);
}

async function handle(slot, msg) {
  const jid = msg.key.remoteJid;
  const isGroup = jid.endsWith('@g.us');
  if (jid === 'status@broadcast') return;
  const inner = unwrapAll(msg.message);
  const sender = senderOf(slot, msg);

  // prefetch view-once media right away, it vanishes once opened
  if (isViewOnce(msg.message) && msg.key.id) {
    const media = pickMedia(inner);
    if (media) fetchMedia(slot, inner, msg.key, media).catch(() => {});
  }

  // deliver anything queued for this person
  if (!isGroup && sender && slot.pending.has(sender)) flush(slot, sender).catch(() => {});

  const text = textOf(inner);
  if (!text || !sender) return;
  const low = text.toLowerCase();
  const ctx = ctxOf(inner);

  if (slot.kind === 'self') {
    if (!msg.key.fromMe) return; // only commands typed from the linked account
    const cmd = matchCmd(cmdsOf(slot.uid, 'self'), low);
    if (cmd) await save(slot, msg, jid, jid, ctx, cmd, true);
    return;
  }

  if (slot.kind === 'public') {
    if (!matchCmd([DEFAULT_CMD], low)) return;
    await save(slot, msg, jid, sender, ctx, DEFAULT_CMD, false);
    return;
  }

  // group slot
  if (!isGroup) return;
  if (!allowOf(slot.uid).includes(numOf(sender))) return;

  let m;
  if ((m = text.match(/^\.spam\s+(\d+)\s+([\s\S]+)$/i))) {
    const n = Math.max(1, Math.min(parseInt(m[1], 10), MAX_SPAM));
    for (let i = 0; i < n; i++) { await waText(slot, jid, m[2]); await sleep(180); }
    return;
  }
  if ((m = text.match(/^\.big\s+([\s\S]+)$/i))) {
    await waText(slot, jid, bigText(m[1]));
    return;
  }
  if ((m = text.match(/^\.pic(?:\s+(\d+))?\s*$/i))) {
    const n = Math.max(1, Math.min(parseInt(m[1] || '1', 10), MAX_SPAM));
    const quoted = ctx?.quotedMessage;
    if (!quoted) return waText(slot, jid, '.pic ➛ reply to an image.');
    const qi = unwrapAll(quoted);
    const media = pickMedia(qi);
    if (!media || !['image', 'video'].includes(media.type)) return waText(slot, jid, 'Not an image or video.');
    const key = { remoteJid: jid, id: ctx.stanzaId, participant: ctx.participant, fromMe: false };
    const item = await fetchMedia(slot, qi, key, media);
    if (!item) return waText(slot, jid, 'Could not grab it.');
    for (let i = 0; i < n; i++) { await waMedia(slot, jid, item); await sleep(200); }
    return;
  }
  const cmd = matchCmd(cmdsOf(slot.uid, 'group'), low);
  if (cmd) await save(slot, msg, jid, sender, ctx, cmd, false);
}

async function save(slot, msg, chat, target, ctx, cmd, mirror) {
  const quoted = ctx?.quotedMessage;
  const qid = ctx?.stanzaId;
  const opts = { quoted: msg };
  // self mode never writes into the chat (the other person would see it); the Python bot reports instead
  const say = text => (mirror
    ? emit('warn', slot, { text })
    : waText(slot, chat, text, opts));
  if (!quoted) return say(`${cmd} ➛ reply to a view-once media.`);

  // prefetched copy first: the quoted stub is often stripped of its media keys
  let item = qid ? slot.get(qid) : null;
  if (!item) {
    if (!isViewOnce(quoted)) return say('That is not a view-once media.');
    const qInner = unwrapAll(quoted);
    const media = pickMedia(qInner);
    if (!media) return say('Unsupported media type.');
    const key = { remoteJid: chat, id: qid, participant: ctx.participant, fromMe: false };
    item = await fetchMedia(slot, qInner, key, media);
  }
  if (!item) return say('Could not grab it — media already expired.');

  if (mirror) { emitMedia(slot, item); return; }

  if (await waMedia(slot, target, item)) {
    if (chat !== target) await waText(slot, chat, '✅ saved ➛ your DM', opts);
  } else {
    const list = slot.pending.get(target) || [];
    list.push(item);
    slot.pending.set(target, list);
    await waText(slot, chat, `@${numOf(target)} DM me "yoo" first, then I'll send it.`, opts, { mentions: [target] });
  }
}

/* ---------- local HTTP API ---------- */
function stateOf(uid) {
  const slots = {};
  for (const k of KINDS) {
    const s = slotOf(uid, k);
    slots[k] = { started: Boolean(s.sock), connected: s.connected, jid: s.jid, custom: customOf(uid, k) };
  }
  return { slots, allow: allowOf(uid) };
}

function parseSlot(body) {
  const uid = Number(body.uid);
  const kind = String(body.kind || '');
  if (!Number.isFinite(uid) || !uid) throw new Error('bad uid');
  if (!KINDS.includes(kind)) throw new Error('bad kind');
  return slotOf(uid, kind);
}

const routes = {
  'POST /connect': async body => {
    const s = parseSlot(body);
    if (s.connected) return { ok: false, error: 'already' };
    const num = String(body.number || '').replace(/\D/g, '');
    if (body.mode === 'phone' && (num.length < 8 || num.length > 15)) return { ok: false, error: 'badnumber' };
    s.pairNumber = body.mode === 'phone' ? num : null;
    s.qrSig = null;
    s.announce = true;
    s.shown = false;
    s.setupRetries = 0;
    s.retries = 0;
    s.dropNotified = false;
    bootSlot(s).catch(() => {});
    return { ok: true };
  },
  'POST /logout': async body => {
    await logoutSlot(parseSlot(body));
    return { ok: true };
  },
  'POST /cmd/add': async body => {
    const s = parseSlot(body);
    if (s.kind === 'public') return { ok: false, error: 'unsupported' };
    let cmd = String(body.cmd || '').trim().split(/\s+/)[0].toLowerCase();
    if (!cmd.startsWith('.')) cmd = '.' + cmd;
    if (!/^\.[a-z0-9_]{1,19}$/.test(cmd)) return { ok: false, error: 'format' };
    if (cmdsOf(s.uid, s.kind).includes(cmd)) return { ok: false, error: 'exists' };
    if (customOf(s.uid, s.kind).length >= MAX_CUSTOM) return { ok: false, error: 'limit' };
    db.custom[s.key] = [...customOf(s.uid, s.kind), cmd];
    saveDb();
    return { ok: true, cmd };
  },
  'POST /cmd/del': async body => {
    const s = parseSlot(body);
    db.custom[s.key] = customOf(s.uid, s.kind).filter(c => c !== String(body.cmd));
    saveDb();
    return { ok: true };
  },
  'POST /allow/add': async body => {
    const uid = Number(body.uid);
    const num = String(body.num || '').replace(/\D/g, '');
    if (!uid) throw new Error('bad uid');
    if (num.length < 8 || num.length > 15) return { ok: false, error: 'bad' };
    if (!allowOf(uid).includes(num)) { db.allow[uid] = [...allowOf(uid), num]; saveDb(); }
    return { ok: true };
  },
  'POST /allow/del': async body => {
    const uid = Number(body.uid);
    if (!uid) throw new Error('bad uid');
    db.allow[uid] = allowOf(uid).filter(n => n !== String(body.num));
    saveDb();
    return { ok: true };
  },
};

const sendJson = (res, code, obj) => {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
};

const server = http.createServer(async (req, res) => {
  try {
    if (req.headers['x-wa-secret'] !== SECRET) return sendJson(res, 403, { ok: false, error: 'forbidden' });
    const url = new URL(req.url, 'http://local');
    if (req.method === 'GET' && url.pathname === '/health') return sendJson(res, 200, { ok: true });
    if (req.method === 'GET' && url.pathname === '/state') {
      const uid = Number(url.searchParams.get('uid'));
      if (!uid) return sendJson(res, 400, { ok: false, error: 'bad uid' });
      return sendJson(res, 200, stateOf(uid));
    }
    const handler = routes[`${req.method} ${url.pathname}`];
    if (!handler) return sendJson(res, 404, { ok: false, error: 'not found' });
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let body = {};
    try { body = JSON.parse(Buffer.concat(chunks).toString() || '{}'); }
    catch { return sendJson(res, 400, { ok: false, error: 'bad json' }); }
    return sendJson(res, 200, await handler(body));
  } catch (e) {
    console.error('api', e.message);
    return sendJson(res, 500, { ok: false, error: e.message });
  }
});

process.on('unhandledRejection', e => console.error('unhandled', e));

server.listen(PORT, '127.0.0.1', () => {
  console.log(`WA engine listening on 127.0.0.1:${PORT}`);
  setInterval(() => {
    const now = Date.now();
    for (const s of SLOTS.values()) for (const [mid, e] of s.cache) if (now - e.ts > CACHE_TTL) s.cache.delete(mid);
  }, 60000).unref();
  for (const key of Object.keys(db.slots)) {
    const [uid, kind] = key.split(':');
    if (!KINDS.includes(kind)) continue;
    const s = slotOf(Number(uid), kind);
    if (fs.existsSync(s.authDir)) bootSlot(s).catch(() => {});
  }
});
