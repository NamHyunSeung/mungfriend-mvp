import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { openDb } from './core.js';
import { createServer } from './server.js';

const start = (adminKey, now) => {
  const db = openDb(), server = createServer({ db, adminKey, now });
  return { db, server, stop: () => server.emit('close') };
};
const request = (server, method, path, body, headers = {}) => new Promise(resolve => {
  const req = Readable.from(body == null ? [] : [JSON.stringify(body)]);
  req.method = method; req.url = path; req.headers = headers;
  const res = { status: 0, writeHead(status) { this.status = status; }, end(raw) { resolve({ status: this.status, body: String(raw || '') }); } };
  server.emit('request', req, res);
});
const post = async (server, method, args = [], token = '', extra = {}, bodyExtra = {}) => {
  const headers = { 'content-type': 'application/json', ...extra };
  if (token) headers.authorization = 'Bearer ' + token;
  const response = await request(server, 'POST', '/api/' + method, { args, ...bodyExtra }, headers);
  return { status: response.status, body: JSON.parse(response.body) };
};

test('HTTP 이메일 가입과 로그인은 비밀번호를 노출하지 않고 자기 세션만 발급',async t=>{
 const x=start('secret');t.after(x.stop);const password='HTTP-password-test-2026';
 const signed=await post(x.server,'signupPassword',['test@example.com',password,'owner','회원']);
 assert.equal(signed.status,200);assert.ok(signed.body.ok.token);assert.equal(signed.body.ok.accessCode,undefined);
 const home=await post(x.server,'home',[],signed.body.ok.token);assert.equal(home.body.ok.user.email,'test@example.com');assert.equal(home.body.ok.user.setup_done,0);assert.ok(!JSON.stringify(home.body).includes(password));
 assert.equal((await post(x.server,'loginPassword',['test@example.com','incorrect-password'])).status,401);
 const logged=await post(x.server,'loginPassword',['TEST@example.com',password]);assert.equal(logged.body.ok.id,signed.body.ok.id);
 assert.equal((await post(x.server,'adminList',[],logged.body.ok.token)).status,403);
 assert.equal((await post(x.server,'signupPassword',['new@example.com',password,'admin','운영자'])).body.code,'BAD_ROLE');
});

test('HTTP 빠른 시연은 독립 공간을 만들고 실제 관리자 권한과 다른 공간 선택을 차단',async t=>{
 const x=start('secret',()=>Date.parse('2026-12-03T10:00:00+09:00'));t.after(x.stop);
 const a=(await post(x.server,'startDemo',['owner'])).body.ok;
 const b=(await post(x.server,'startDemo',['owner'])).body.ok;
 const mine=(await post(x.server,'myRequests',[],a.token)).body.ok;
 const theirs=(await post(x.server,'myRequests',[],b.token)).body.ok;
 assert.equal(mine.length,3);assert.ok(mine.every(r=>!theirs.some(q=>q.id===r.id)));
 const app=theirs.find(r=>r.candidates.length===2).candidates[0];
 assert.equal((await post(x.server,'selectRequest',[app.id],a.token)).body.code,'NOT_PARTY');
 assert.equal((await post(x.server,'myRequests')).status,401);
 assert.equal((await post(x.server,'adminList',[],a.token)).status,403);
 assert.equal((await post(x.server,'appPolicy')).body.ok.real_payments,false);
 const home=await request(x.server,'GET','/');assert.match(home.body,/게스트로 체험/);assert.match(home.body,/이메일로 로그인/);
 const classic=await request(x.server,'GET','/classic');assert.match(classic.body,/기존 계정 관리/);
});

test('HTTP 사용자 세션은 body uid를 무시하고 bearer 사용자로 실행', async t => {
  const x = start('secret'); t.after(x.stop);
  const a = (await post(x.server, 'signup', ['owner', '민지'])).body.ok;
  const b = (await post(x.server, 'signup', ['walker', '준호'])).body.ok;

  assert.equal((await post(x.server, 'home')).status, 401);
  assert.equal((await post(x.server, 'home', [], 'wrong')).status, 401);
  const home = await post(x.server, 'home', [], a.token, {}, { uid: b.id });
  assert.equal(home.status, 200);
  assert.equal(home.body.ok.user.id, a.id);
  assert.equal('access_hash' in home.body.ok.user, false);

  const session = x.db.prepare('SELECT token_hash FROM sessions WHERE uid=?').get(a.id);
  const user = x.db.prepare('SELECT access_hash FROM users WHERE id=?').get(a.id);
  assert.notEqual(session.token_hash, a.token);
  assert.notEqual(user.access_hash, a.accessCode);
});

test('접근 코드 재로그인은 기존 레코드를 재사용하고 로그아웃은 세션을 폐기', async t => {
  const x = start('secret'); t.after(x.stop);
  const a = (await post(x.server, 'signup', ['owner', '민지'])).body.ok;
  await post(x.server, 'completeSetup', ['강남구', '평일 저녁', null, true, true], a.token);
  await post(x.server, 'registerDog', ['콩이', '낯선 사람에게 천천히 적응', '특이사항 없음', '목줄 필수'], a.token);
  const wrong = await post(x.server, 'login', [a.id, 'wrong']);
  const unknown = await post(x.server, 'login', [999999, 'wrong']);
  assert.deepEqual([wrong.status, wrong.body.code], [401, 'AUTH_INVALID']);
  assert.deepEqual([unknown.status, unknown.body.code], [401, 'AUTH_INVALID']);

  const login = await post(x.server, 'login', [a.id, a.accessCode]);
  assert.equal(login.status, 200);
  const home = await post(x.server, 'home', [], login.body.ok.token);
  assert.equal(home.body.ok.dogs.length, 1);
  assert.equal(home.body.ok.dogs[0].name, '콩이');

  assert.equal((await post(x.server, 'logout', [], login.body.ok.token)).status, 200);
  assert.equal((await post(x.server, 'home', [], login.body.ok.token)).status, 401);
});

test('관리자 키는 기본값이 없고 설정된 키만 /api 관리자 기능 허용', async t => {
  const none = start(undefined); t.after(none.stop);
  assert.equal((await post(none.server, 'adminList', [], '', { 'x-admin': 'admin' })).status, 403);

  const configured = start('configured-secret'); t.after(configured.stop);
  assert.equal((await post(configured.server, 'adminList', [], '', { 'x-admin': 'admin' })).status, 403);
  const ok = await post(configured.server, 'adminList', [], '', { 'x-admin': 'configured-secret' });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body.ok.users, []);
  assert.equal((await request(configured.server, 'GET', '/admin')).status, 200);
});

test('관리자 접근 코드 재발급은 레거시 기록을 보존하고 기존 세션을 폐기', async t => {
  const x = start('configured-secret'); t.after(x.stop);
  const id = x.server.service.signup('owner', '레거시');
  x.server.service.completeSetup(id, '강남구', '평일 저녁', null, true, true);
  const dog = x.server.service.registerDog(id, '기존강아지', '온순함', '특이사항 없음', '목줄 필수');
  assert.ok(dog);
  assert.deepEqual([(await post(x.server, 'login', [id, 'anything'])).status, (await post(x.server, 'resetAccess', [id])).status], [401, 403]);
  assert.equal((await post(x.server, 'resetAccess', [id], '', { 'x-admin': 'wrong' })).status, 403);
  assert.equal(x.db.prepare('SELECT access_hash FROM users WHERE id=?').get(id).access_hash, null);

  const reset = await post(x.server, 'resetAccess', [id], '', { 'x-admin': 'configured-secret' });
  assert.equal(reset.status, 200);
  assert.equal(typeof reset.body.ok, 'string');
  assert.equal(x.db.prepare('SELECT access_hash FROM users WHERE id=?').get(id).access_hash.includes(reset.body.ok), false);
  const login = await post(x.server, 'login', [id, reset.body.ok]);
  assert.equal((await post(x.server, 'home', [], login.body.ok.token)).body.ok.dogs[0].name, '기존강아지');

  const resetAgain = await post(x.server, 'resetAccess', [id], '', { 'x-admin': 'configured-secret' });
  assert.equal(resetAgain.status, 200);
  assert.equal((await post(x.server, 'home', [], login.body.ok.token)).status, 401);
  assert.equal(x.db.prepare("SELECT COUNT(*) n FROM audit WHERE action='access_reset' AND json_extract(detail,'$.uid')=?").get(id).n, 2);
});

test('만료 세션은 인증을 우회하지 못하고 로그인·인증 시 정리', async t => {
  let clock = 1e12;
  const x = start('secret', () => clock); t.after(x.stop);
  const a = (await post(x.server, 'signup', ['owner', '민지'])).body.ok;
  clock += 31 * 86400e3;
  const expired = await post(x.server, 'home', [], a.token);
  assert.deepEqual([expired.status, expired.body.code], [401, 'AUTH_INVALID']);
  assert.equal(x.db.prepare('SELECT COUNT(*) n FROM sessions').get().n, 0);

  x.db.prepare('INSERT INTO sessions(token_hash,uid,expires_at) VALUES(?,?,?)').run('stale', a.id, clock - 1);
  const login = await post(x.server, 'login', [a.id, a.accessCode]);
  assert.equal(login.status, 200);
  assert.equal(x.db.prepare("SELECT COUNT(*) n FROM sessions WHERE token_hash='stale'").get().n, 0);
});

test('비회원 공개 모집 API는 신청에 필요한 비식별 안전 요약만 반환', async t => {
  const x = start('secret'); t.after(x.stop); const s = x.server.service;
  const o = s.signup('owner', '민지'), w = s.signup('walker', '준호');
  s.completeSetup(o, '강남구', '평일 저녁', null, true, true); s.completeSetup(w, '강남구', '평일 저녁', '산책 경험', true, true);
  const dog = s.registerDog(o, '콩이', '온순함', '슬개골 주의', '목줄 필수'); s.reviewDog(0, dog, 'listed', '내부 메모');
  s.createListing(o, dog, '평일 저녁', '성인·60분 동행', 1);
  const response = await post(x.server, 'publicListings', ['강남구', '저녁', '60분']);
  assert.equal(response.status, 200); assert.equal(response.body.ok.length, 1);
  for (const key of ['dog_id', 'owner_id', 'owner_name', 'health', 'review_note', 'public_place']) assert.equal(key in response.body.ok[0], false);
});

test('HTTP 회원 탈퇴는 현재 세션을 폐기하고 접근 코드 재로그인을 막음', async t => {
  const x = start('secret'); t.after(x.stop);
  const a = (await post(x.server, 'signup', ['owner', '민지'])).body.ok;
  assert.equal((await post(x.server, 'withdrawAccount', [], a.token)).status, 200);
  assert.equal((await post(x.server, 'home', [], a.token)).status, 401);
  assert.equal((await post(x.server, 'login', [a.id, a.accessCode])).status, 401);
  assert.equal(x.db.prepare('SELECT status FROM users WHERE id=?').get(a.id).status, 'withdrawn');
});

test('64KB 넘는 요청 본문은 413 TOO_LARGE', async t => {
  const x = start('secret'); t.after(x.stop);
  const r = await request(x.server, 'POST', '/api/signup', { args: ['owner', 'x'.repeat(70000)] }, { 'content-type': 'application/json' });
  assert.deepEqual([r.status, JSON.parse(r.body).code], [413, 'TOO_LARGE']);
  assert.equal(x.db.prepare('SELECT COUNT(*) n FROM users').get().n, 0);
  // 글자 수는 상한 아래지만 UTF-8 바이트(한글 3바이트)로는 넘는 본문
  const body = { args: ['owner', '가'.repeat(30000)] };
  assert.ok(JSON.stringify(body).length < 65536 && Buffer.byteLength(JSON.stringify(body)) > 65536);
  const k = await request(x.server, 'POST', '/api/signup', body, { 'content-type': 'application/json' });
  assert.deepEqual([k.status, JSON.parse(k.body).code], [413, 'TOO_LARGE']);
  assert.equal(x.db.prepare('SELECT COUNT(*) n FROM users').get().n, 0);
});
