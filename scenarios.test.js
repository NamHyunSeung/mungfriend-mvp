// 설계 §10 수용 시나리오 1:1 매핑
import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { readFileSync } from 'node:fs';
import { openDb, svc, APP_TTL_MS, RESCHED_TTL_MS } from './core.js';
import { createServer } from './server.js';

let t = 1e12;
const H = 3600e3;
const qualify = (s, id, role) => s.completeSetup(id, '강남구', '평일 저녁', role === 'walker' ? '반려견 산책 경험 있음' : null, true, true);
const addDog = (s, owner, name = '콩이') => s.registerDog(owner, name, '낯선 사람에게 천천히 적응', '특이사항 없음', '목줄 필수');
const mk = () => {
  const s = svc(openDb(), () => t);
  const o = s.signup('owner'), w = s.signup('walker'), w2 = s.signup('walker');
  qualify(s, o, 'owner'); qualify(s, w, 'walker'); qualify(s, w2, 'walker');
  const dog = addDog(s, o); s.reviewDog(0, dog, 'listed');
  const lst = s.createListing(o, dog, '평일 저녁', '성인·60분 동행', 10);
  const app = s.apply(w, lst);
  const rel = s.decide(o, app, true);
  return { s, o, w, w2, dog, lst, app, rel };
};
const code = fn => { try { fn(); } catch (e) { return e.code; } return 'NO_ERROR'; };
const st = (s, table, id) => s.one(`SELECT status FROM ${table} WHERE id=?`, id).status;
const first = x => { const b = x.s.proposeBooking(x.o, x.rel, 'first', t + H, t + 2 * H, '구청 앞 광장'); x.s.acceptBooking(x.w, b); return b; };
const activate = x => {
  const before = t, b = first(x);
  try {
    t += H; x.s.startBooking(x.o, b); x.s.endBooking(x.o, b); x.s.confirmEnd(x.o, b, true); x.s.confirmEnd(x.w, b, true);
    x.s.firstMeetConsent(x.o, x.rel, true); assert.equal(x.s.firstMeetConsent(x.w, x.rel, true), 'active_accompanied');
  } finally { t = before; }
};
const regular = (x, s = t + H, e = t + 2 * H) => { const b = x.s.proposeBooking(x.o, x.rel, 'regular', s, e, '구청 앞 광장'); x.s.acceptBooking(x.w, b); return b; };
const notifCount = (x, u) => x.s.notifs(u).length;
const HTML = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
const httpSrv = () => { const server = createServer({ db: openDb(), adminKey: 'k', now: () => t }); return { server, s: server.service }; };

const request = (server, path, body, headers = {}) => new Promise(resolve => {
  const req = Readable.from([JSON.stringify(body)]);
  req.method = 'POST'; req.url = path; req.headers = { 'content-type': 'application/json', ...headers };
  const res = { status: 0, writeHead(status) { this.status = status; }, end(raw) { resolve({ status: this.status, body: JSON.parse(String(raw || '{}')) }); } };
  server.emit('request', req, res);
});

test('§10-1 비회원: 공개 공고에 연락처·보호자 없음, 신청은 401', async () => {
  const x = mk(), server = createServer({ db: openDb(), adminKey: 'k' });
  for (const row of x.s.publicListings('강남구')) {
    assert.deepEqual(Object.keys(row).filter(k => /owner|contact|phone|email/.test(k)), []);
  }
  assert.equal((await request(server, '/api/apply', { args: [1] })).status, 401);
  server.emit('close');
});

test('§10-2 재로그인 후 기존 강아지·모집·관계·일정 유지', () => {
  const x = mk(), b = first(x);
  const { accessCode } = x.s.createCredentials(x.o);
  const before = x.s.all('SELECT id FROM dogs WHERE owner_id=?', x.o).length;
  const token = x.s.login(x.o, accessCode);
  assert.equal(x.s.authenticate(token), x.o);
  assert.equal(x.s.all('SELECT id FROM dogs WHERE owner_id=?', x.o).length, before);
  const h = x.s.home(x.o);
  assert.ok(h.dogs.some(d => d.id === x.dog));
  assert.ok(h.rels.some(r => r.id === x.rel));
  assert.ok(h.bookings.some(k => k.id === b && k.status === 'accepted'));
  assert.ok(x.s.myListings(x.o).some(l => l.id === x.lst));
});

test('§10-3 자격 갖춘 동행자는 안전교육 재수행 없이 다시 신청', () => {
  const x = mk();
  const d2 = addDog(x.s, x.o, '두부'); x.s.reviewDog(0, d2, 'listed');
  const lst2 = x.s.createListing(x.o, d2, '주말 오전', '성인·30분 동행', 1);
  assert.equal(x.s.one('SELECT setup_done FROM users WHERE id=?', x.w).setup_done, 1);
  const b = first(x), a2 = x.s.apply(x.w, lst2);
  assert.notEqual(x.s.decide(x.o, a2, true), x.rel); // 다른 반려견의 적응·전환 동의는 별도
  const h = x.s.home(x.w);
  assert.equal(h.rels.filter(r => r.id === x.rel).length, 1);
  assert.ok(h.bookings.some(k => k.id === b && k.status === 'accepted'));
});

test('§10-4 미설정 사용자: 홈은 열리고 신청·일정은 SETUP_INCOMPLETE (UI 사유·HTTP 포함)', async () => {
  const x = mk(), n = x.s.signup('walker');
  assert.equal(code(() => x.s.home(n)), 'NO_ERROR');
  assert.equal(code(() => x.s.apply(n, x.lst)), 'SETUP_INCOMPLETE');
  assert.equal(code(() => x.s.proposeBooking(n, x.rel, 'first', t + H, t + 2 * H, '광장')), 'SETUP_INCOMPLETE');
  assert.match(HTML, /SETUP_INCOMPLETE:'[^']*기본 (설정|프로필)[^']*'/);
  const { server, s } = httpSrv();
  try {
    const o = s.signup('owner'); qualify(s, o, 'owner');
    const d = addDog(s, o); s.reviewDog(0, d, 'listed');
    const l = s.createListing(o, d, '평일 저녁', '성인', 10);
    const up = await request(server, '/api/signup', { args: ['walker'] });
    assert.equal(up.status, 200);
    assert.equal((await request(server, '/api/home', { args: [] }, { authorization: 'Bearer ' + up.body.ok.token })).status, 200);
    const r = await request(server, '/api/apply', { args: [l] }, { authorization: 'Bearer ' + up.body.ok.token });
    assert.deepEqual([r.status, r.body.code], [400, 'SETUP_INCOMPLETE']);
  } finally { server.emit('close'); }
});

test('§10-5 첫 만남 완주 → 동행 관계 활성', () => {
  const x = mk(); activate(x);
  assert.equal(st(x.s, 'rels', x.rel), 'active_accompanied');
});

test('§10-6 중복 신청 DUPLICATE, 같은 시간 일정 CONFLICT', () => {
  const x = mk(); activate(x);
  assert.equal(code(() => x.s.apply(x.w, x.lst)), 'DUPLICATE');
  regular(x);
  assert.equal(code(() => x.s.proposeBooking(x.o, x.rel, 'regular', t + H, t + 2 * H, '광장')), 'CONFLICT');
});

test('§10-7 거절·철회·무응답 만료', () => {
  const x = mk();
  const dog2 = addDog(x.s, x.o, '보리'); x.s.reviewDog(0, dog2, 'listed');
  const l2 = x.s.createListing(x.o, dog2, '주말', '성인', 10);
  const a1 = x.s.apply(x.w, l2); x.s.decide(x.o, a1, false); assert.equal(st(x.s, 'applications', a1), 'rejected');
  const a2 = x.s.apply(x.w2, l2);
  x.s.withdrawApp(x.w2, a2); assert.equal(st(x.s, 'applications', a2), 'withdrawn');
  const w3 = x.s.signup('walker'); qualify(x.s, w3, 'walker');
  const a3 = x.s.apply(w3, l2);
  const before = t; t += APP_TTL_MS + 1;
  try { x.s.expireApps(); assert.equal(st(x.s, 'applications', a3), 'expired'); } finally { t = before; }
});

test('§10-8 첫 만남 취소: 상대 알림, 관계는 활성 안 됨', () => {
  const x = mk(), b = first(x), n = notifCount(x, x.w);
  x.s.cancelBooking(x.o, b);
  assert.equal(st(x.s, 'bookings', b), 'cancelled');
  assert.equal(notifCount(x, x.w), n + 1);
  assert.equal(st(x.s, 'rels', x.rel), 'meet_pending');
});

test('§10-9 노쇼 신고 → 완료 아님, 관리자 처리', () => {
  const x = mk(), b = first(x);
  assert.equal(code(() => x.s.reportNoShow(x.o, b)), 'BAD_TIME');
  const before = t; t += H;
  try {
    x.s.reportNoShow(x.o, b);
    assert.equal(st(x.s, 'bookings', b), 'no_show_reported');
    assert.equal(code(() => x.s.resolveDispute(0, b, 'cancelled', '')), 'REASON_REQUIRED');
    x.s.resolveDispute(0, b, 'cancelled', '노쇼 확인');
    assert.equal(st(x.s, 'bookings', b), 'cancelled');
    assert.notEqual(st(x.s, 'rels', x.rel), 'active_accompanied');
  } finally { t = before; }
});

test('§10-10 첫 만남 중 긴급 신고 → 일시정지, 활성화 불가', () => {
  const x = mk(), b = first(x);
  x.s.report(x.w, x.rel, 'urgent', '강아지가 공격적');
  assert.equal(st(x.s, 'rels', x.rel), 'paused_incident');
  assert.equal(st(x.s, 'bookings', b), 'incident');
  assert.equal(code(() => x.s.firstMeetConsent(x.o, x.rel, true)), 'REL_STATE');
  const safe = HTML.match(/const SAFE\s*=[^\n]*/)?.[0] || '';
  assert.ok(safe.includes('112') && safe.includes('119'), 'SAFE 안내에 112·119');
  assert.match(HTML, /위급하면 112·119에 먼저 연락하세요/);
});

test('§10-11 첫 만남 후 한쪽 거부 → 종료, 무응답 → 확인 대기', () => {
  const done = x => { const before = t, b = first(x); t += H; try { x.s.startBooking(x.o, b); x.s.endBooking(x.o, b); x.s.confirmEnd(x.o, b, true); x.s.confirmEnd(x.w, b, true); } finally { t = before; } };
  const a = mk(); done(a);
  assert.equal(a.s.firstMeetConsent(a.w, a.rel, false), 'ended');
  const b = mk(); done(b);
  assert.equal(b.s.firstMeetConsent(b.o, b.rel, true), 'confirmation_pending');
  assert.equal(st(b.s, 'rels', b.rel), 'confirmation_pending');
});

test('§10-12 변경 제안은 수락 전까지 원래 시간 유지', () => {
  const x = mk(); activate(x); const b = regular(x);
  x.s.requestReschedule(x.o, b, t + 3 * H, t + 4 * H);
  const row = x.s.one('SELECT start_at,end_at FROM bookings WHERE id=?', b);
  assert.deepEqual([row.start_at, row.end_at], [t + H, t + 2 * H]);
});

test('§10-13 변경 거절·만료 → 기존 일정 유지, 양쪽 알림', () => {
  const x = mk(); activate(x); const b = regular(x, t + 48 * H, t + 49 * H);
  const q1 = x.s.requestReschedule(x.o, b, t + 50 * H, t + 51 * H);
  const no = notifCount(x, x.o);
  assert.equal(x.s.respondReschedule(x.w, q1, false), 'rejected');
  assert.ok(notifCount(x, x.o) > no);
  x.s.requestReschedule(x.o, b, t + 50 * H, t + 51 * H);
  const [o0, w0] = [notifCount(x, x.o), notifCount(x, x.w)];
  const before = t; t += RESCHED_TTL_MS + 1;
  try {
    assert.equal(x.s.expireReschedules(), 1);
    assert.equal(st(x.s, 'bookings', b), 'accepted');
    assert.equal(x.s.one('SELECT start_at FROM bookings WHERE id=?', b).start_at, before + 48 * H);
    assert.ok(notifCount(x, x.o) > o0 && notifCount(x, x.w) > w0);
  } finally { t = before; }
});

test('§10-14 변경 대기 중 취소 → 일정 취소, 제안도 취소', () => {
  const x = mk(); activate(x); const b = regular(x);
  const q = x.s.requestReschedule(x.o, b, t + 3 * H, t + 4 * H);
  x.s.cancelBooking(x.w, b);
  assert.equal(st(x.s, 'bookings', b), 'cancelled');
  assert.equal(st(x.s, 'resched', q), 'cancelled');
});

test('§10-15 충돌 시간으로 변경 수락 → failed, 원래 일정 유지', () => {
  const x = mk(); activate(x);
  regular(x, t + H, t + 2 * H); const b2 = regular(x, t + 3 * H, t + 4 * H);
  const q = x.s.requestReschedule(x.o, b2, t + H, t + 2 * H);
  assert.equal(x.s.respondReschedule(x.w, q, true), 'failed');
  assert.equal(x.s.one('SELECT start_at FROM bookings WHERE id=?', b2).start_at, t + 3 * H);
});

test('§10-16 일반 취소 → 상대 알림, 벌점 없음', () => {
  const x = mk(); activate(x); const b = regular(x), n = notifCount(x, x.o);
  x.s.cancelBooking(x.w, b);
  assert.equal(notifCount(x, x.o), n + 1);
  assert.equal(Object.keys(x.s.one('SELECT * FROM users WHERE id=?', x.w)).some(k => /penalt|strike/.test(k)), false);
});

test('§10-17 진행 중 긴급 신고 → 관계 정지, 일정 incident', () => {
  const x = mk(); activate(x); const b = regular(x);
  const before = t; t += H;
  try {
    const future = regular(x, t + 24 * H, t + 25 * H);
    x.s.startBooking(x.o, b);
    const rep = x.s.report(x.o, x.rel, 'urgent', '산책 중 사고');
    assert.equal(st(x.s, 'rels', x.rel), 'paused_incident');
    assert.equal(st(x.s, 'bookings', b), 'incident');
    assert.equal(st(x.s, 'bookings', future), 'incident'); // 향후 예약도 중단
    assert.equal(x.s.adminList().reports.find(r => r.id === rep)?.status, 'triage'); // 관리자 사건 접수
  } finally { t = before; }
});

test('§10-18 종료 확인 불일치 → disputed, 해결엔 사유 필수', () => {
  const x = mk(); activate(x); const b = regular(x);
  const before = t; t += H;
  try {
    x.s.startBooking(x.o, b); x.s.endBooking(x.o, b);
    x.s.confirmEnd(x.o, b, true);
    assert.equal(x.s.confirmEnd(x.w, b, false), 'disputed');
    assert.equal(code(() => x.s.resolveDispute(0, b, 'completed', '')), 'REASON_REQUIRED');
    x.s.resolveDispute(0, b, 'completed', '양측 확인');
    assert.equal(st(x.s, 'bookings', b), 'completed');
  } finally { t = before; }
});

test('§10-19 일반 신고 → 접수·조사, 관계·일정 상태 변화 없음', () => {
  const x = mk(); activate(x); const b = regular(x);
  const rep = x.s.report(x.w, x.rel, 'standard', '응답이 느려요');
  assert.equal(st(x.s, 'reports', rep), 'received');
  assert.equal(x.s.one('SELECT temp_measure FROM reports WHERE id=?', rep).temp_measure, null);
  x.s.investigateReport(0, rep, '확인');
  assert.equal(st(x.s, 'reports', rep), 'investigating');
  assert.equal(st(x.s, 'rels', x.rel), 'active_accompanied');
  assert.equal(st(x.s, 'bookings', b), 'accepted');
});

test('§10-20 긴급 신고 해제엔 사유 필수, 관리자 사유는 감사에 남고 신고 본문은 안 남음', () => {
  const x = mk(); activate(x);
  const rep = x.s.report(x.w, x.rel, 'urgent', '목줄 풀림');
  assert.equal(st(x.s, 'rels', x.rel), 'paused_incident');
  assert.notEqual(code(() => x.s.resolveReport(0, rep, 'clear', '')), 'NO_ERROR');
  x.s.resolveReport(0, rep, 'clear', '비밀사유123');
  assert.equal(st(x.s, 'rels', x.rel), 'active_accompanied');
  const au = x.s.all('SELECT detail FROM audit').map(r => r.detail).join();
  assert.ok(au.includes('비밀사유123')); assert.equal(au.includes('목줄 풀림'), false);
});

test('§10-21 정지된 보호자·일시중지 공고엔 신청 불가', () => {
  const x = mk();
  x.s.setListingStatus(x.o, x.lst, 'paused');
  assert.equal(code(() => x.s.apply(x.w2, x.lst)), 'LISTING_CLOSED');
  x.s.setListingStatus(x.o, x.lst, 'open');
  x.s.setUserStatus(0, x.o, 'suspended', '조사 중');
  assert.equal(code(() => x.s.apply(x.w2, x.lst)), 'LISTING_CLOSED');
});

test('§10-22 단독 산책 잠금 (HTTP 직접 호출 포함)', async () => {
  const x = mk();
  assert.equal(code(() => x.s.soloBook(x.w)), 'SOLO_LOCKED');
  const { server } = httpSrv();
  try {
    const r = await request(server, '/api/soloBook', { args: [1, '구청 앞'] });
    assert.deepEqual([r.status, r.body.code], [400, 'SOLO_LOCKED']);
  } finally { server.emit('close'); }
});

test('§10-23 관계 종료+차단 → 재신청 BLOCKED, 목록에서 제외', () => {
  const x = mk();
  x.s.endRelation(x.w, x.rel, true);
  assert.equal(code(() => x.s.apply(x.w, x.lst)), 'BLOCKED');
  assert.equal(x.s.listings(x.w, '강남구').some(l => l.id === x.lst), false);
});
