'use strict';
/** آزمون خودکار سرور آنلاین: node test.js */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createServer } = require('./server.js');

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sarzamin-online-'));
  const dataFile = path.join(dir, 'data.json');
  const server = createServer({ dataFile });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  async function call(method, pathname, body, token) {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    const res = await fetch(base + pathname, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  }

  let checks = 0;
  function ok(cond, label, extra) {
    checks += 1;
    assert.ok(cond, label + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : ''));
  }

  // سلامت سرویس
  let r = await call('GET', '/api/health');
  ok(r.status === 200 && r.data.ok === true, 'health', r);

  // ثبت‌نام و اعتبارسنجی
  r = await call('POST', '/api/register', { name: 'ا', password: '1234' });
  ok(r.status === 400 && r.data.ok === false, 'short name rejected', r);
  r = await call('POST', '/api/register', { name: 'آرش', password: '12' });
  ok(r.status === 400, 'short password rejected', r);
  r = await call('POST', '/api/register', { name: 'آرش', password: 'pass1234', motto: 'آماده‌ام', emblem: 2, rank_title: 'اپراتور میدانی', cleared: 1, tech: 0 });
  ok(r.status === 200 && r.data.ok === true && r.data.token && r.data.player.name === 'آرش', 'register A', r);
  const tokenA = r.data.token;
  const idA = r.data.player.id;

  r = await call('POST', '/api/register', { name: 'آرش', password: 'otherpass' });
  ok(r.status === 409, 'duplicate name rejected', r);
  r = await call('POST', '/api/register', { name: 'آرش ', password: 'otherpass' });
  ok(r.status === 409, 'duplicate with space rejected', r);
  r = await call('POST', '/api/register', { name: 'بهرام', password: 'pass5678', motto: 'شکارچی شب', emblem: 5 });
  ok(r.status === 200 && r.data.ok === true, 'register B', r);
  const tokenB = r.data.token;
  const idB = r.data.player.id;

  // ورود
  r = await call('POST', '/api/login', { name: 'آرش', password: 'wrong' });
  ok(r.status === 401, 'wrong password rejected', r);
  r = await call('POST', '/api/login', { name: 'آرش', password: 'pass1234', cleared: 2, rank_title: 'سرگروه عملیات' });
  ok(r.status === 200 && r.data.player.cleared === 2 && r.data.player.rank_title === 'سرگروه عملیات', 'login A syncs fields', r);
  let tokenA2 = r.data.token;

  // نمایه و جدول
  r = await call('GET', '/api/me', undefined, tokenA2);
  ok(r.status === 200 && r.data.player.id === idA && !('pass_hash' in r.data.player), 'me without secrets', r);
  r = await call('POST', '/api/profile', { name: 'آرش', motto: 'هر سنگر یک خط مقدم', emblem: 7 }, tokenA2);
  ok(r.status === 200 && r.data.player.emblem === 7 && r.data.player.motto === 'هر سنگر یک خط مقدم', 'profile update', r);
  r = await call('POST', '/api/profile', { name: 'بهرام' }, tokenA2);
  ok(r.status === 409, 'profile cannot take other name', r);
  // تغییر نام: نام قدیمی آزاد میشود و نام تازه برای ورود کار میکند
  r = await call('POST', '/api/profile', { name: 'آرش2' }, tokenA2);
  ok(r.status === 200 && r.data.player.name === 'آرش2', 'profile rename', r);
  r = await call('POST', '/api/login', { name: 'آرش', password: 'pass1234' });
  ok(r.status === 401, 'old name cannot login after rename', r);
  r = await call('POST', '/api/login', { name: 'آرش2', password: 'pass1234' });
  ok(r.status === 200 && r.data.player.id === idA, 'new name logs in after rename', r);
  tokenA2 = r.data.token;
  r = await call('POST', '/api/register', { name: 'آرش', password: 'pass1111' });
  ok(r.status === 200 && r.data.player.id !== idA, 'old name is free after rename', r);
  r = await call('POST', '/api/profile', { name: 'آرش2' }, tokenA2);
  ok(r.status === 200 && r.data.player.name === 'آرش2', 'same name rename is harmless', r);
  r = await call('POST', '/api/profile', { name: 'آرش2', motto: 'هر سنگر یک خط مقدم', emblem: 7 }, tokenA2);
  ok(r.status === 200 && r.data.player.emblem === 7 && r.data.player.motto === 'هر سنگر یک خط مقدم', 'profile update after rename', r);
  r = await call('GET', '/api/leaderboard');
  ok(r.status === 200 && r.data.entries.length === 3 && r.data.entries[0].rank === 1, 'leaderboard', r);

  // دوئل: ساخت چالش توسط A
  const resA = { score: 78.4, grade: 'A', destroyed: 6, asset_total: 8, impact: 'direct', success: true };
  r = await call('POST', '/api/duels/create', { stage: 3, result: { ...resA, success: false } }, tokenA2);
  ok(r.status === 400, 'host must succeed', r);
  r = await call('POST', '/api/duels/create', { stage: 999, result: resA }, tokenA2);
  ok(r.status === 400, 'bad stage rejected', r);
  r = await call('POST', '/api/duels/create', { stage: 3, result: { ...resA, score: 900 } }, tokenA2);
  ok(r.status === 200 && r.data.duel.code && r.data.duel.status === 'open' && r.data.duel.my_result.score === 100, 'create clamps score', r);
  const duel1 = r.data.duel;
  const code1 = duel1.code;

  r = await call('POST', '/api/duels/create', { stage: 3, result: resA }, tokenB);
  ok(r.status === 409 || r.status === 200, 'create by B first open');
  // B یک چالش باز هم دارد؛ برای ادامه فقط چالش A مهم است
  const duelB = r.data.duel;

  r = await call('GET', '/api/duels/open', undefined, tokenB);
  ok(r.status === 200 && r.data.duels.some((d) => d.id === duel1.id) && !r.data.duels.some((d) => d.id === duelB.id), 'open list shows others only', r.data);
  r = await call('POST', '/api/duels/join', { code: code1 }, tokenA2);
  ok(r.status === 400, 'host cannot join own duel', r);
  r = await call('POST', '/api/duels/join', { code: code1.toLowerCase() }, tokenB);
  ok(r.status === 200 && r.data.duel.status === 'claimed' && r.data.duel.rival.id === idA, 'join by code', r);
  r = await call('POST', '/api/duels/join', { code: code1 }, tokenB);
  ok(r.status === 200 && r.data.duel.status === 'claimed', 'rejoin by same guest allowed', r);

  // C نمی‌تواند همان چالش را بگیرد
  r = await call('POST', '/api/register', { name: 'سهراب', password: 'pass9999' });
  ok(r.status === 200, 'register C', r);
  const tokenC = r.data.token;
  r = await call('POST', '/api/duels/join', { code: code1 }, tokenC);
  ok(r.status === 409, 'claimed duel cannot be joined by C', r);

  // انصراف حریف، سپس قبول دوباره
  r = await call('POST', '/api/duels/cancel', { duel_id: duel1.id }, tokenB);
  ok(r.status === 200 && r.data.released === true, 'guest cancels claim', r);
  r = await call('POST', '/api/duels/join', { code: code1 }, tokenC);
  ok(r.status === 200 && r.data.duel.status === 'claimed', 'C joins after release', r);
  r = await call('POST', '/api/duels/submit', { duel_id: duel1.id, result: { score: 50, grade: 'C', destroyed: 2, asset_total: 8, impact: 'near', success: true } }, tokenB);
  ok(r.status === 403, 'non-participant cannot submit', r);

  // C نتیجه ضعیف‌تر ثبت می‌کند → برد A
  r = await call('POST', '/api/duels/submit', { duel_id: duel1.id, result: { score: 60, grade: 'B', destroyed: 4, asset_total: 8, impact: 'near', success: true } }, tokenC);
  ok(r.status === 200 && r.data.outcome === 'loss' && r.data.rating_delta < 0 && r.data.duel.status === 'done', 'C loses, rating down', r);
  ok(r.data.player.rating === 1000 + r.data.rating_delta && r.data.player.losses === 1, 'loser profile updated', r.data.player);
  r = await call('POST', '/api/duels/submit', { duel_id: duel1.id, result: { score: 99, grade: 'S', destroyed: 8, asset_total: 8, impact: 'direct', success: true } }, tokenC);
  ok(r.status === 409, 'replay submit rejected', r);

  // A نتیجه را در «دوئل‌های من» می‌بیند
  r = await call('GET', '/api/duels/mine', undefined, tokenA2);
  const mine1 = r.data.duels.find((d) => d.id === duel1.id);
  ok(mine1 && mine1.status === 'done' && mine1.outcome === 'win' && mine1.rating_delta > 0, 'host sees win later', mine1);
  ok(r.data.player.wins === 1 && r.data.player.rating > 1000, 'winner profile updated', r.data.player);
  const ratingA = r.data.player.rating;

  // دوئل دوم: B میزبان، A حریف؛ مساوی
  const resB = { score: 82, grade: 'A', destroyed: 5, asset_total: 8, impact: 'direct', success: true };
  r = await call('POST', '/api/duels/create', { stage: 5, result: resB }, tokenB);
  ok(r.status === 200, 'B creates second duel', r);
  const duel2 = r.data.duel;
  r = await call('POST', '/api/duels/join', { duel_id: duel2.id }, tokenA2);
  ok(r.status === 200 && r.data.duel.is_host === false && r.data.duel.rival.id === idB, 'A joins B duel', r);
  r = await call('POST', '/api/duels/submit', { duel_id: duel2.id, result: resB }, tokenA2);
  ok(r.status === 200 && r.data.outcome === 'draw' && r.data.player.draws === 1, 'draw recorded', r.data);

  // شکست حریف با حمله ناموفق → برد میزبان
  r = await call('POST', '/api/duels/create', { stage: 7, result: resA }, tokenA2);
  const duel3 = r.data.duel;
  r = await call('POST', '/api/duels/join', { duel_id: duel3.id }, tokenB);
  ok(r.status === 200, 'B joins third duel', r);
  r = await call('POST', '/api/duels/submit', { duel_id: duel3.id, result: { score: 0, grade: 'C', destroyed: 0, asset_total: 0, impact: 'miss', success: false } }, tokenB);
  ok(r.status === 200 && r.data.outcome === 'loss' && r.data.duel.winner_id === idA, 'failed guest loses', r.data);

  // میزبان می‌تواند چالش باز خود را لغو کند
  r = await call('POST', '/api/duels/cancel', { duel_id: duelB.id }, tokenB);
  ok(r.status === 200 && r.data.removed === true, 'host cancels open duel', r);

  // جدول رتبه‌بندی پس از دوئل‌ها
  r = await call('GET', '/api/leaderboard');
  const lbA = r.data.entries.find((e) => e.id === idA);
  ok(lbA && lbA.rating > ratingA - 50 && r.data.entries.every((e, i, arr) => i === 0 || arr[i - 1].rating >= e.rating), 'leaderboard sorted', r.data.entries);

  // توکن نامعتبر
  r = await call('GET', '/api/me', undefined, '0'.repeat(48));
  ok(r.status === 401, 'bad token rejected', r);
  r = await call('GET', '/api/duels/open', undefined, tokenA2);
  ok(r.status === 200 && r.data.duels.every((d) => d.status === 'open' && !d.is_host), 'open list shape', r.data);

  // خروج و ذخیره‌سازی روی دیسک
  r = await call('POST', '/api/logout', {}, tokenB);
  ok(r.status === 200, 'logout', r);
  r = await call('GET', '/api/me', undefined, tokenB);
  ok(r.status === 401, 'logged out token rejected', r);
  ok(fs.existsSync(dataFile), 'data file exists');
  const saved = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  ok(Object.keys(saved.players).length === 4 && saved.duels[duel1.id].status === 'done', 'data persisted', null);
  ok(!JSON.stringify(saved).includes('pass1234'), 'plaintext password never stored');
  const rawTokenInFile = JSON.stringify(saved).includes(tokenA2);
  ok(!rawTokenInFile, 'raw token never stored');

  // راه‌اندازی دوباره از همان فایل: داده‌ها و نشست A باقی می‌مانند
  const server2 = createServer({ dataFile });
  await new Promise((resolve) => server2.listen(0, '127.0.0.1', resolve));
  const base2 = `http://127.0.0.1:${server2.address().port}`;
  let res2 = await fetch(base2 + '/api/me', { headers: { Authorization: 'Bearer ' + tokenA2 } });
  let data2 = await res2.json();
  ok(res2.status === 200 && data2.player.id === idA && data2.player.wins === 2, 'reload keeps players and sessions', data2);
  res2 = await fetch(base2 + '/api/leaderboard');
  data2 = await res2.json();
  ok(res2.status === 200 && data2.entries.length === 4, 'reload keeps leaderboard', data2);

  // مهلت ادعا: با TTL کوتاه، ادعا منقضی و چالش دوباره باز می‌شود
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'sarzamin-online-ttl-'));
  const server3 = createServer({ dataFile: path.join(dir2, 'data.json'), claimTtlMs: 30 });
  await new Promise((resolve) => server3.listen(0, '127.0.0.1', resolve));
  const base3 = `http://127.0.0.1:${server3.address().port}`;
  async function call3(method, p, body, token) {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    const rr = await fetch(base3 + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: rr.status, data: await rr.json() };
  }
  const a3 = (await call3('POST', '/api/register', { name: 'تست۱', password: 'pass1111' })).data;
  const b3 = (await call3('POST', '/api/register', { name: 'تست۲', password: 'pass2222' })).data;
  const c3 = (await call3('POST', '/api/register', { name: 'تست۳', password: 'pass3333' })).data;
  const du3 = (await call3('POST', '/api/duels/create', { stage: 1, result: resA }, a3.token)).data.duel;
  await call3('POST', '/api/duels/join', { code: du3.code }, b3.token);
  await new Promise((resolve) => setTimeout(resolve, 60));
  const late = await call3('POST', '/api/duels/submit', { duel_id: du3.id, result: resA }, b3.token);
  ok(late.status === 409, 'expired claim cannot submit', late);
  const reclaim = await call3('POST', '/api/duels/join', { code: du3.code }, c3.token);
  ok(reclaim.status === 200 && reclaim.data.duel.status === 'claimed', 'expired claim returns to open', reclaim);

  // بررسی خرید مایکت روی سرور با یک سروری تقلبی مایکت
  r = await call('POST', '/api/myket/verify', { sku: 'credits_starter', token: 'tok-ok-123456', order_id: 'ORD-M1' });
  ok(r.status === 503, 'myket verify disabled without access token', r);
  let myketCalls = 0;
  const fakeMyket = http.createServer((req, res) => {
    myketCalls += 1;
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (_) {}
      const reply = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (req.headers['x-access-token'] !== 'test-access-token') return reply(401, { error: 'bad access token' });
      if (!/^\/api\/partners\/applications\/ir\.sarzamin\.eftekhar\/purchases\/products\/[a-z_]+\/verify$/.test(req.url)) return reply(404, { error: 'not found' });
      if (body.tokenId === 'tok-ok-123456') return reply(200, { kind: 'androidpublisher#productPurchase', purchaseTime: 1700000000000, developerPayload: 'sz2|x', purchaseState: 0, consumptionState: 1 });
      if (body.tokenId === 'tok-bad-123456') return reply(200, { purchaseState: 1 });
      return reply(404, { error: 'no purchase' });
    });
  });
  await new Promise((resolve) => fakeMyket.listen(0, '127.0.0.1', resolve));
  const fakeBase = `http://127.0.0.1:${fakeMyket.address().port}`;
  const dir4 = fs.mkdtempSync(path.join(os.tmpdir(), 'sarzamin-online-myket-'));
  const server4 = createServer({ dataFile: path.join(dir4, 'data.json'), myketAccessToken: 'test-access-token', myketApiBase: fakeBase });
  await new Promise((resolve) => server4.listen(0, '127.0.0.1', resolve));
  const base4 = `http://127.0.0.1:${server4.address().port}`;
  async function call4(method, p, body) {
    const rr = await fetch(base4 + p, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: rr.status, data: await rr.json() };
  }
  r = await call4('POST', '/api/myket/verify', { sku: 'credits_starter', token: 'short' });
  ok(r.status === 400, 'myket verify bad token rejected', r);
  r = await call4('POST', '/api/myket/verify', { sku: 'unknown_sku', token: 'tok-ok-123456' });
  ok(r.status === 400, 'myket verify unknown sku rejected', r);
  r = await call4('POST', '/api/myket/verify', { sku: 'credits_starter', token: 'tok-bad-123456', order_id: 'ORD-BAD' });
  ok(r.status === 200 && r.data.ok === true && r.data.valid === false, 'myket verify failed purchase rejected', r);
  r = await call4('POST', '/api/myket/verify', { sku: 'credits_starter', token: 'tok-missing-123456', order_id: 'ORD-NONE' });
  ok(r.status === 200 && r.data.valid === false, 'myket verify missing purchase rejected', r);
  const callsBefore = myketCalls;
  r = await call4('POST', '/api/myket/verify', { sku: 'credits_starter', token: 'tok-ok-123456', order_id: 'ORD-M1' });
  ok(r.status === 200 && r.data.ok === true && r.data.valid === true && r.data.sku === 'credits_starter' && r.data.purchase_time === 1700000000000, 'myket verify success', r);
  r = await call4('POST', '/api/myket/verify', { sku: 'credits_starter', token: 'tok-ok-123456', order_id: 'ORD-M1' });
  ok(r.status === 200 && r.data.valid === true && myketCalls === callsBefore + 1, 'myket verify is idempotent and cached', r);
  r = await call4('POST', '/api/myket/verify', { sku: 'credits_starter', token: 'tok-ok-123456', order_id: 'ORD-OTHER' });
  ok(r.status === 409, 'myket verify token reused for other order rejected', r);
  const saved4 = JSON.parse(fs.readFileSync(path.join(dir4, 'data.json'), 'utf8'));
  ok(!JSON.stringify(saved4).includes('tok-ok-123456'), 'myket token never stored in plaintext');

  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => server2.close(resolve));
  await new Promise((resolve) => server3.close(resolve));
  await new Promise((resolve) => server4.close(resolve));
  await new Promise((resolve) => fakeMyket.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(dir2, { recursive: true, force: true });
  fs.rmSync(dir4, { recursive: true, force: true });
  console.log(`ONLINE_SERVER_TESTS_PASSED checks=${checks}`);
}

main().catch((err) => {
  console.error('ONLINE_SERVER_TESTS_FAILED', err);
  process.exit(1);
});
