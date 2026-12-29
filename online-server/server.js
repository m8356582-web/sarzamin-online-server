'use strict';
/**
 * سرزمین اقتدار — سرور آنلاین باشگاه فرماندهان
 * نمایه بازیکن، جدول رتبه‌بندی و دوئل نوبتی (غیرهم‌زمان) فرماندهان.
 *
 * اجرا:  node server.js
 * متغیرها: PORT (پیش‌فرض 8787) — HOST (پیش‌فرض 0.0.0.0) — DATA_FILE
 * بدون هیچ وابستگی خارجی؛ فقط Node.js 20 یا جدیدتر لازم است.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const VERSION = 1;
const MAX_STAGE = 250;
const EMBLEM_COUNT = 8;
const NAME_RE = /^[\p{L}\p{N}_\-\u200c ]{3,20}$/u;
const LETTER_RE = /\p{L}/u;
const CLAIM_TTL_MS = 30 * 60 * 1000;
const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const K_FACTOR = 24;
const MAX_BODY = 32 * 1024;
const MAX_OPEN_PER_HOST = 5;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MYKET_SKUS = new Set([
  'credits_starter', 'credits_small', 'credits_medium', 'credits_large', 'credits_mega', 'credits_premium', 'vip_edition',
]);
const MYKET_DEFAULT_PACKAGE = 'ir.sarzamin.eftekhar';
const MYKET_DEFAULT_API = 'https://developer.myket.ir';

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function normalizeNameKey(name) {
  return String(name)
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[يى]/g, 'ی')
    .replace(/ك/g, 'ک')
    .toLowerCase();
}

function cleanName(raw) {
  if (typeof raw !== 'string') throw new ApiError(400, 'نام فرمانده را وارد کن.');
  const name = raw.normalize('NFKC').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!NAME_RE.test(name)) {
    throw new ApiError(400, 'نام فرمانده باید ۳ تا ۲۰ نویسه باشد: حروف فارسی یا انگلیسی، عدد، خط تیره یا زیرخط.');
  }
  if (!LETTER_RE.test(name)) throw new ApiError(400, 'نام فرمانده باید حداقل یک حرف داشته باشد.');
  return name;
}

function cleanPassword(raw) {
  if (typeof raw !== 'string' || raw.length < 4 || raw.length > 64) {
    throw new ApiError(400, 'رمز عبور باید بین ۴ تا ۶۴ نویسه باشد.');
  }
  return raw;
}

function cleanMotto(raw) {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') throw new ApiError(400, 'شعار نامعتبر است.');
  return raw.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
}

function cleanEmblem(raw) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n >= EMBLEM_COUNT) throw new ApiError(400, 'نشان انتخاب‌شده نامعتبر است.');
  return n;
}

function cleanDisplay(raw, maxLen) {
  if (raw === undefined || raw === null) return '';
  return String(raw).replace(/[\r\n\t]+/g, ' ').trim().slice(0, maxLen);
}

function cleanInt(raw, min, max, fallback) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

function verifyPassword(password, salt, expectedHex) {
  const got = Buffer.from(hashPassword(password, salt), 'hex');
  const want = Buffer.from(expectedHex, 'hex');
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

function sanitizeResult(r, mustSucceed) {
  if (!r || typeof r !== 'object') throw new ApiError(400, 'نتیجه مأموریت نامعتبر است.');
  const success = r.success === true;
  if (mustSucceed && !success) throw new ApiError(400, 'فقط حمله موفق می‌تواند چالش دوئل بسازد.');
  const score = Number(r.score);
  if (!Number.isFinite(score)) throw new ApiError(400, 'امتیاز نتیجه نامعتبر است.');
  const grade = ['S', 'A', 'B', 'C'].includes(r.grade) ? r.grade : 'C';
  const impact = ['direct', 'near', 'miss'].includes(r.impact) ? r.impact : 'miss';
  let assetTotal = cleanInt(r.asset_total, 0, 100, 0);
  let destroyed = cleanInt(r.destroyed, 0, 100, 0);
  if (destroyed > assetTotal) assetTotal = destroyed;
  return {
    success,
    score: Math.round(Math.min(100, Math.max(0, score)) * 10) / 10,
    grade,
    impact,
    destroyed,
    asset_total: assetTotal,
    at: Date.now(),
  };
}

function createStore(dataFile) {
  const empty = () => ({ version: VERSION, players: {}, by_name: {}, sessions: {}, duels: {}, myket_tokens: {} });
  let db = empty();
  let saveTimer = null;

  function load() {
    try {
      fs.mkdirSync(path.dirname(dataFile), { recursive: true });
      if (!fs.existsSync(dataFile)) return;
      const parsed = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
      const base = empty();
      for (const key of Object.keys(base)) if (parsed[key] !== undefined) base[key] = parsed[key];
      db = base;
    } catch (err) {
      try {
        const bad = dataFile + '.corrupt-' + Date.now();
        fs.copyFileSync(dataFile, bad);
        console.error('[online] data file was corrupt; copied to', bad);
      } catch (_) { /* ignore */ }
      db = empty();
    }
  }

  function saveNow() {
    const tmp = dataFile + '.tmp';
    fs.mkdirSync(path.dirname(dataFile), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(db), 'utf8');
    fs.renameSync(tmp, dataFile);
  }

  function save() {
    saveNow();
  }

  load();
  return { db, save, saveNow };
}

function createServer(options = {}) {
  const dataFile = options.dataFile || process.env.DATA_FILE || path.join(__dirname, 'data.json');
  const claimTtlMs = options.claimTtlMs ?? CLAIM_TTL_MS;
  const tokenTtlMs = options.tokenTtlMs ?? TOKEN_TTL_MS;
  const myketAccessToken = options.myketAccessToken ?? process.env.MYKET_ACCESS_TOKEN ?? '';
  const myketPackage = options.myketPackage ?? process.env.MYKET_PACKAGE ?? MYKET_DEFAULT_PACKAGE;
  const myketApiBase = String(options.myketApiBase ?? process.env.MYKET_API_BASE ?? MYKET_DEFAULT_API).replace(/\/+$/, '');
  const store = createStore(dataFile);
  const db = store.db;
  const rateBuckets = new Map();

  const now = () => Date.now();
  const pub = (p) => ({
    id: p.id, name: p.name, motto: p.motto, emblem: p.emblem,
    rating: p.rating, wins: p.wins, losses: p.losses, draws: p.draws, duels: p.duels,
    best_streak: p.best_streak, rank_title: p.rank_title, cleared: p.cleared, tech: p.tech,
    created_at: p.created_at,
  });

  function brief(p) {
    if (!p) return null;
    return {
      id: p.id, name: p.name, emblem: p.emblem, rating: p.rating,
      wins: p.wins, losses: p.losses, draws: p.draws, rank_title: p.rank_title,
    };
  }

  function cleanupSessions() {
    const t = now();
    for (const [hash, s] of Object.entries(db.sessions)) {
      if (!s || s.expires_at <= t || !db.players[s.player_id]) delete db.sessions[hash];
    }
  }

  function cleanupClaims() {
    const t = now();
    for (const d of Object.values(db.duels)) {
      if (d.status === 'claimed' && d.claim_expires <= t) {
        d.status = 'open';
        d.opponent_id = null;
        d.claim_expires = 0;
      }
    }
  }

  function newId(bytes = 8) { return crypto.randomBytes(bytes).toString('hex'); }

  function newCode() {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      let code = '';
      for (let i = 0; i < 6; i += 1) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
      if (!Object.values(db.duels).some((d) => d.code === code && d.status !== 'done')) return code;
    }
    return newId(4).toUpperCase();
  }

  function issueToken(player) {
    cleanupSessions();
    const token = crypto.randomBytes(24).toString('hex');
    db.sessions[sha256(token)] = { player_id: player.id, expires_at: now() + tokenTtlMs };
    return token;
  }

  function addPlayer(name, password, body) {
    const key = normalizeNameKey(name);
    if (db.by_name[key]) throw new ApiError(409, 'این نام فرمانده قبلا انتخاب شده است. نام دیگری انتخاب کن یا وارد شو.');
    const salt = crypto.randomBytes(16).toString('hex');
    const p = {
      id: newId(),
      name,
      name_key: key,
      pass_salt: salt,
      pass_hash: hashPassword(password, salt),
      motto: cleanMotto(body.motto),
      emblem: body.emblem === undefined ? 0 : cleanEmblem(body.emblem),
      rating: 1000, wins: 0, losses: 0, draws: 0, duels: 0, streak: 0, best_streak: 0,
      rank_title: cleanDisplay(body.rank_title, 30),
      cleared: cleanInt(body.cleared, 0, MAX_STAGE, 0),
      tech: cleanInt(body.tech, 0, 200, 0),
      created_at: now(),
      last_seen: now(),
    };
    db.players[p.id] = p;
    db.by_name[key] = p.id;
    return p;
  }

  function publicDuel(d, meId) {
    const host = db.players[d.host_id] || null;
    const guest = d.opponent_id ? db.players[d.opponent_id] || null : null;
    const isHost = d.host_id === meId;
    const isGuest = d.opponent_id === meId;
    let rival = null;
    if (isHost) rival = brief(guest);
    else if (isGuest) rival = brief(host);
    else rival = brief(host);
    let outcome = null;
    if (d.status === 'done') {
      outcome = d.winner_id === 'draw' ? 'draw' : d.winner_id === meId ? 'win' : 'loss';
    }
    const mine = isHost ? d.host_result : isGuest ? d.guest_result : null;
    const theirs = isHost ? d.guest_result : d.host_result;
    return {
      id: d.id, code: d.code, stage: d.stage, status: d.status, is_host: isHost,
      created_at: d.created_at, finished_at: d.finished_at || 0,
      rival, rival_result: theirs || null, my_result: mine || null,
      host_result: d.host_result, guest_result: d.guest_result || null,
      winner_id: d.winner_id || null, outcome,
      rating_delta: d.status === 'done' ? Number((d.rating_deltas && d.rating_deltas[meId]) || 0) : 0,
      claim_expires: d.status === 'claimed' ? d.claim_expires : 0,
    };
  }

  function requireAuth(req) {
    const h = String(req.headers.authorization || '');
    const m = /^Bearer\s+([a-f0-9]{32,128})$/i.exec(h.trim());
    if (!m) throw new ApiError(401, 'برای این کار باید وارد حساب شوی.');
    const session = db.sessions[sha256(m[1])];
    if (!session || session.expires_at <= now() || !db.players[session.player_id]) {
      throw new ApiError(401, 'نشست منقضی شده است؛ دوباره وارد شو.');
    }
    const p = db.players[session.player_id];
    p.last_seen = now();
    return p;
  }

  function readJson(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY) {
          reject(new ApiError(413, 'حجم درخواست بیش از حد مجاز است.'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (!chunks.length) return resolve({});
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            reject(new ApiError(400, 'داده درخواست نامعتبر است.'));
          } else resolve(parsed);
        } catch (_) {
          reject(new ApiError(400, 'داده درخواست نامعتبر است.'));
        }
      });
      req.on('error', () => reject(new ApiError(400, 'درخواست ناقص بود.')));
    });
  }

  function send(res, status, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    });
    res.end(body);
  }

  function clientIp(req) {
    return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
  }

  function rateLimit(req, bucket, limit, windowMs) {
    const key = bucket + '|' + clientIp(req);
    const t = now();
    let b = rateBuckets.get(key);
    if (!b || b.reset <= t) { b = { count: 0, reset: t + windowMs }; rateBuckets.set(key, b); }
    b.count += 1;
    if (b.count > limit) throw new ApiError(429, 'درخواست‌های زیادی فرستاده شد؛ کمی بعد دوباره تلاش کن.');
  }

  function duelOutcome(hostResult, guestResult) {
    if (hostResult.success !== guestResult.success) return hostResult.success ? 'host' : 'guest';
    if (hostResult.score !== guestResult.score) return hostResult.score > guestResult.score ? 'host' : 'guest';
    if (hostResult.destroyed !== guestResult.destroyed) return hostResult.destroyed > guestResult.destroyed ? 'host' : 'guest';
    if (hostResult.asset_total !== guestResult.asset_total) return hostResult.asset_total > guestResult.asset_total ? 'host' : 'guest';
    return 'draw';
  }

  function applyDuelResult(d) {
    cleanupClaims();
    const host = db.players[d.host_id];
    const guest = db.players[d.opponent_id];
    if (!host || !guest) throw new ApiError(409, 'یکی از فرمانده‌های این دوئل دیگر در دسترس نیست.');
    const who = duelOutcome(d.host_result, d.guest_result);
    const sHost = who === 'host' ? 1 : who === 'draw' ? 0.5 : 0;
    const sGuest = 1 - sHost;
    const eHost = 1 / (1 + 10 ** ((guest.rating - host.rating) / 400));
    const eGuest = 1 / (1 + 10 ** ((host.rating - guest.rating) / 400));
    const dHost = Math.round(K_FACTOR * (sHost - eHost));
    const dGuest = Math.round(K_FACTOR * (sGuest - eGuest));
    const oldHost = host.rating;
    const oldGuest = guest.rating;
    host.rating = Math.max(100, oldHost + dHost);
    guest.rating = Math.max(100, oldGuest + dGuest);
    d.rating_deltas = { [host.id]: host.rating - oldHost, [guest.id]: guest.rating - oldGuest };
    host.duels += 1;
    guest.duels += 1;
    if (who === 'host') {
      host.wins += 1; guest.losses += 1;
      host.streak += 1; guest.streak = 0;
    } else if (who === 'guest') {
      guest.wins += 1; host.losses += 1;
      guest.streak += 1; host.streak = 0;
    } else {
      host.draws += 1; guest.draws += 1;
      host.streak = 0; guest.streak = 0;
    }
    host.best_streak = Math.max(host.best_streak, host.streak);
    guest.best_streak = Math.max(guest.best_streak, guest.streak);
    d.winner_id = who === 'draw' ? 'draw' : who === 'host' ? host.id : guest.id;
    d.status = 'done';
    d.finished_at = now();
  }

  function syncDisplayFields(p, body) {
    if (body.rank_title !== undefined) p.rank_title = cleanDisplay(body.rank_title, 30);
    if (body.cleared !== undefined) p.cleared = cleanInt(body.cleared, 0, MAX_STAGE, p.cleared);
    if (body.tech !== undefined) p.tech = cleanInt(body.tech, 0, 200, p.tech);
  }

  const routes = {
    'GET /api/health': async () => ({ ok: true, name: 'sarzamin-online', version: VERSION }),

    'POST /api/register': async (req) => {
      rateLimit(req, 'auth', 60, 10 * 60 * 1000);
      const body = await readJson(req);
      const name = cleanName(body.name);
      const password = cleanPassword(body.password);
      cleanupSessions();
      const p = addPlayer(name, password, body);
      const token = issueToken(p);
      store.save();
      return { ok: true, token, player: pub(p) };
    },

    'POST /api/login': async (req) => {
      rateLimit(req, 'auth', 60, 10 * 60 * 1000);
      const body = await readJson(req);
      if (typeof body.name !== 'string' || typeof body.password !== 'string') {
        throw new ApiError(400, 'نام فرمانده و رمز عبور را وارد کن.');
      }
      const key = normalizeNameKey(body.name);
      const pid = db.by_name[key];
      const p = pid ? db.players[pid] : null;
      if (!p || !verifyPassword(body.password, p.pass_salt, p.pass_hash)) {
        throw new ApiError(401, 'نام فرمانده یا رمز عبور درست نیست.');
      }
      syncDisplayFields(p, body);
      p.last_seen = now();
      const token = issueToken(p);
      store.save();
      return { ok: true, token, player: pub(p) };
    },

    'POST /api/logout': async (req) => {
      const h = String(req.headers.authorization || '');
      const m = /^Bearer\s+([a-f0-9]{32,128})$/i.exec(h.trim());
      if (m) delete db.sessions[sha256(m[1])];
      store.save();
      return { ok: true };
    },

    'GET /api/me': async (req) => {
      const me = requireAuth(req);
      return { ok: true, player: pub(me) };
    },

    'POST /api/profile': async (req) => {
      const me = requireAuth(req);
      const body = await readJson(req);
      if (body.name !== undefined) {
        const name = cleanName(body.name);
        const key = normalizeNameKey(name);
        const taken = db.by_name[key];
        if (taken && taken !== me.id) throw new ApiError(409, 'این نام فرمانده قبلا انتخاب شده است.');
        delete db.by_name[me.name_key];
        me.name = name;
        me.name_key = key;
        db.by_name[key] = me.id;
      }
      if (body.motto !== undefined) me.motto = cleanMotto(body.motto);
      if (body.emblem !== undefined) me.emblem = cleanEmblem(body.emblem);
      syncDisplayFields(me, body);
      store.save();
      return { ok: true, player: pub(me) };
    },

    'GET /api/leaderboard': async () => {
      const list = Object.values(db.players)
        .sort((a, b) => b.rating - a.rating || b.wins - a.wins || a.losses - b.losses || a.created_at - b.created_at)
        .slice(0, 50)
        .map((p, i) => ({ rank: i + 1, ...pub(p) }));
      return { ok: true, entries: list };
    },

    'GET /api/duels/open': async (req, url) => {
      const me = requireAuth(req);
      cleanupClaims();
      const stageFilter = Number(url.searchParams.get('stage') || 0);
      const list = Object.values(db.duels)
        .filter((d) => d.status === 'open' && d.host_id !== me.id && (!stageFilter || d.stage === stageFilter))
        .sort((a, b) => b.created_at - a.created_at)
        .slice(0, 30)
        .map((d) => publicDuel(d, me.id));
      if (list.some(() => false)) store.save();
      return { ok: true, duels: list };
    },

    'POST /api/duels/create': async (req) => {
      const me = requireAuth(req);
      const body = await readJson(req);
      cleanupClaims();
      const stage = Number(body.stage);
      if (!Number.isInteger(stage) || stage < 1 || stage > MAX_STAGE) throw new ApiError(400, 'مرحله هدف نامعتبر است.');
      const result = sanitizeResult(body.result, true);
      const activeCount = Object.values(db.duels).filter((d) => d.host_id === me.id && (d.status === 'open' || d.status === 'claimed')).length;
      if (activeCount >= MAX_OPEN_PER_HOST) {
        throw new ApiError(409, 'چالش باز زیادی داری؛ اول نتیجه چالش‌های قبلی را ببین.');
      }
      const d = {
        id: newId(), code: newCode(), stage, status: 'open',
        host_id: me.id, host_result: result,
        opponent_id: null, guest_result: null, claim_expires: 0,
        winner_id: null, rating_deltas: null, created_at: now(), finished_at: 0,
      };
      db.duels[d.id] = d;
      syncDisplayFields(me, body);
      store.save();
      return { ok: true, duel: publicDuel(d, me.id), player: pub(me) };
    },

    'POST /api/duels/join': async (req) => {
      const me = requireAuth(req);
      const body = await readJson(req);
      cleanupClaims();
      let d = null;
      if (typeof body.duel_id === 'string' && body.duel_id) {
        d = db.duels[body.duel_id] || null;
      } else if (typeof body.code === 'string' && body.code.trim()) {
        const code = body.code.trim().toUpperCase();
        d = Object.values(db.duels).find((x) => x.code === code && (x.status === 'open' || x.status === 'claimed')) || null;
      } else {
        throw new ApiError(400, 'شناسه یا کد چالش را وارد کن.');
      }
      if (!d) throw new ApiError(404, 'چالش پیدا نشد یا دیگر باز نیست.');
      if (d.host_id === me.id) throw new ApiError(400, 'نمی‌توانی چالش خودت را قبول کنی؛ کد را برای یک فرمانده دیگر بفرست.');
      if (d.status === 'claimed' && d.opponent_id === me.id) {
        return { ok: true, duel: publicDuel(d, me.id) };
      }
      if (d.status !== 'open') throw new ApiError(409, 'این چالش همین حالا توسط فرمانده دیگری انتخاب شده است. یکی دیگر را امتحان کن.');
      d.opponent_id = me.id;
      d.status = 'claimed';
      d.claim_expires = now() + claimTtlMs;
      syncDisplayFields(me, body);
      store.save();
      return { ok: true, duel: publicDuel(d, me.id) };
    },

    'POST /api/duels/submit': async (req) => {
      const me = requireAuth(req);
      const body = await readJson(req);
      const d = db.duels[String(body.duel_id || '')] || null;
      if (!d) throw new ApiError(404, 'چالش پیدا نشد.');
      if (d.status === 'done') throw new ApiError(409, 'نتیجه این دوئل قبلا ثبت شده است.');
      if (d.status === 'claimed' && d.opponent_id === me.id && d.claim_expires <= now()) {
        d.opponent_id = null;
        d.status = 'open';
        d.claim_expires = 0;
        store.save();
        throw new ApiError(409, 'مهلت این دوئل تمام شد؛ دوباره آن را قبول کن.');
      }
      if (d.status !== 'claimed' || d.opponent_id !== me.id) {
        if (d.host_id === me.id) throw new ApiError(400, 'سازنده چالش نمی‌تواند نتیجه حریف را ثبت کند.');
        throw new ApiError(403, 'تو حریف این چالش نیستی.');
      }
      d.guest_result = sanitizeResult(body.result, false);
      applyDuelResult(d);
      syncDisplayFields(me, body);
      store.save();
      const delta = d.rating_deltas && d.rating_deltas[me.id] !== undefined ? d.rating_deltas[me.id] : 0;
      return { ok: true, duel: publicDuel(d, me.id), outcome: publicDuel(d, me.id).outcome, rating_delta: delta, player: pub(me) };
    },

    'POST /api/duels/cancel': async (req) => {
      const me = requireAuth(req);
      const body = await readJson(req);
      cleanupClaims();
      const d = db.duels[String(body.duel_id || '')] || null;
      if (!d) throw new ApiError(404, 'چالش پیدا نشد.');
      if (d.status === 'done') throw new ApiError(409, 'این دوئل تمام شده است.');
      if (d.host_id === me.id && d.status === 'open') {
        delete db.duels[d.id];
        store.save();
        return { ok: true, removed: true };
      }
      if (d.opponent_id === me.id && d.status === 'claimed') {
        d.opponent_id = null;
        d.status = 'open';
        d.claim_expires = 0;
        store.save();
        return { ok: true, released: true };
      }
      throw new ApiError(409, 'الان نمی‌توانی این چالش را لغو کنی.');
    },

    // بررسی خرید مایکت روی سرور (توکن خرید از برنامه فرستاده می‌شود و سرور با سرویس مایکت بررسی می‌کند)
    'POST /api/myket/verify': async (req) => {
      rateLimit(req, 'myket', 120, 10 * 60 * 1000);
      const body = await readJson(req);
      const sku = typeof body.sku === 'string' ? body.sku.trim() : '';
      if (!MYKET_SKUS.has(sku)) throw new ApiError(400, 'بسته خرید نامعتبر است.');
      const tokenId = typeof body.token === 'string' ? body.token.trim() : '';
      if (tokenId.length < 8 || tokenId.length > 4096) throw new ApiError(400, 'توکن خرید نامعتبر است.');
      const orderId = typeof body.order_id === 'string' ? body.order_id.trim().slice(0, 128) : '';
      if (!myketAccessToken) throw new ApiError(503, 'سرور برای بررسی خرید مایکت تنظیم نشده است.');
      const key = sha256(tokenId);
      if (!db.myket_tokens) db.myket_tokens = {};
      const seen = db.myket_tokens[key];
      if (seen) {
        if (orderId && seen.order_id && seen.order_id !== orderId) {
          throw new ApiError(409, 'این خرید قبلا برای سفارش دیگری ثبت شده است.');
        }
        return { ok: true, valid: true, sku, purchase_time: seen.purchase_time || 0, payload: seen.payload || '', consumed: seen.consumed === true };
      }
      const url = `${myketApiBase}/api/partners/applications/${encodeURIComponent(myketPackage)}/purchases/products/${encodeURIComponent(sku)}/verify`;
      let data = null;
      try {
        const resp = await fetch(url, {
          method: 'POST',
          headers: { 'X-Access-Token': myketAccessToken, 'Content-Type': 'application/json', 'Accept': 'application/json' },
          body: JSON.stringify({ tokenId }),
          signal: AbortSignal.timeout(8000),
        });
        if (!resp.ok) {
          if (resp.status === 404 || resp.status === 400) return { ok: true, valid: false, error: 'خرید در مایکت پیدا نشد.' };
          throw new ApiError(502, 'سرویس تأیید مایکت پاسخ درست نداد. کمی بعد دوباره تلاش کن.');
        }
        data = await resp.json();
      } catch (err) {
        if (err instanceof ApiError) throw err;
        throw new ApiError(502, 'ارتباط با سرویس تأیید مایکت برقرار نشد. اینترنت سرور را بررسی کن.');
      }
      if (!data || typeof data !== 'object') throw new ApiError(502, 'پاسخ سرویس تأیید مایکت نامعتبر بود.');
      if (Number(data.purchaseState) !== 0) {
        return { ok: true, valid: false, error: 'خرید ناموفق یا بازپرداخت شده است.' };
      }
      db.myket_tokens[key] = {
        sku,
        order_id: orderId,
        purchase_time: Number(data.purchaseTime) || 0,
        payload: String(data.developerPayload || ''),
        consumed: Number(data.consumptionState) === 0,
        at: now(),
      };
      store.save();
      return { ok: true, valid: true, sku, purchase_time: db.myket_tokens[key].purchase_time, payload: db.myket_tokens[key].payload };
    },

    'GET /api/duels/mine': async (req) => {
      const me = requireAuth(req);
      cleanupClaims();
      const list = Object.values(db.duels)
        .filter((d) => d.host_id === me.id || d.opponent_id === me.id)
        .sort((a, b) => b.created_at - a.created_at)
        .slice(0, 30)
        .map((d) => publicDuel(d, me.id));
      return { ok: true, duels: list, player: pub(me) };
    },
  };

  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Max-Age': '600',
        });
        res.end();
        return;
      }
      const url = new URL(req.url, 'http://localhost');
      const key = req.method + ' ' + url.pathname;
      const handler = routes[key];
      if (!handler) {
        send(res, 404, { ok: false, error: 'نشانی درخواست پیدا نشد.' });
        return;
      }
      const out = await handler(req, url);
      send(res, 200, out);
    } catch (err) {
      if (err instanceof ApiError) {
        send(res, err.status, { ok: false, error: err.message });
      } else {
        console.error('[online] server error:', err);
        send(res, 500, { ok: false, error: 'خطای داخلی سرور.' });
      }
    }
  });

  server.store = store;
  server.cleanup = () => { cleanupSessions(); cleanupClaims(); };
  return server;
}

if (require.main === module) {
  const port = Number(process.env.PORT || 8787);
  const host = process.env.HOST || '0.0.0.0';
  const dataFile = process.env.DATA_FILE || path.join(__dirname, 'data.json');
  const server = createServer({ dataFile });
  server.listen(port, host, () => {
    console.log(`[online] Sarzamin Eghtedar online server v${VERSION}`);
    console.log(`[online] listening on http://${host}:${port}`);
    console.log(`[online] data file: ${dataFile}`);
  });
  const stop = () => { try { server.store.saveNow(); } catch (_) {} server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 1500).unref(); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

module.exports = { createServer };
