// 멍친구: 적응 동행 → 양측 동의 → 단독 산책. 권한·전환 조건은 서버에서 강제.
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { marketSchema, extendMarket } from './market.js';
import { prepareWalkReport } from './walk-report.js';
import { passwordAuth } from './password-auth.js';

export const APP_TTL_MS = 72 * 3600e3;     // 신청 무응답 만료
export const RESCHED_TTL_MS = 24 * 3600e3; // 변경 제안 만료 (ponytail: 임의 시안값)
const USER_STATES = new Set(['pending', 'active', 'restricted', 'suspended', 'withdrawn']);
const DOG_STATES = new Set(['draft', 'review_pending', 'listed', 'paused', 'rejected']);

export function openDb(path = ':memory:') {
  const db = new DatabaseSync(path);
  db.exec(`
  CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, role TEXT, status TEXT DEFAULT 'active', setup_done INTEGER DEFAULT 0);
  CREATE TABLE IF NOT EXISTS dogs(id INTEGER PRIMARY KEY, owner_id INT, name TEXT, status TEXT DEFAULT 'review_pending', behavior TEXT, health TEXT, safety TEXT, review_note TEXT);
  CREATE TABLE IF NOT EXISTS listings(id INTEGER PRIMARY KEY, dog_id INT, status TEXT DEFAULT 'open', available_time TEXT, conditions TEXT, capacity INT DEFAULT 1, filled INT DEFAULT 0);
  CREATE TABLE IF NOT EXISTS applications(id INTEGER PRIMARY KEY, listing_id INT, walker_id INT, status TEXT DEFAULT 'submitted', expires_at INT);
  CREATE TABLE IF NOT EXISTS rels(id INTEGER PRIMARY KEY, owner_id INT, walker_id INT, status TEXT DEFAULT 'meet_pending', first_ok_owner INT, first_ok_walker INT);
  CREATE TABLE IF NOT EXISTS blocks(a INT, b INT);
  CREATE TABLE IF NOT EXISTS bookings(id INTEGER PRIMARY KEY, rel_id INT, kind TEXT, start_at INT, end_at INT, status TEXT DEFAULT 'proposed', proposer INT, ok_owner INT, ok_walker INT, public_place TEXT);
  CREATE TABLE IF NOT EXISTS resched(id INTEGER PRIMARY KEY, booking_id INT, proposer INT, start_at INT, end_at INT, status TEXT DEFAULT 'pending', expires_at INT);
  CREATE TABLE IF NOT EXISTS reports(id INTEGER PRIMARY KEY, reporter INT, rel_id INT, urgency TEXT, status TEXT DEFAULT 'received', temp_measure TEXT, prior_rel_status TEXT, description TEXT, investigating_note TEXT, decision_reason TEXT, temp_at INT, temp_scope TEXT, release_criteria TEXT);
  CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY, at INT, actor INT, action TEXT, detail TEXT);
  CREATE TABLE IF NOT EXISTS notifs(id INTEGER PRIMARY KEY, uid INT, at INT, msg TEXT, read INT DEFAULT 0);
  CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY, uid INT, expires_at INT);
  CREATE TABLE IF NOT EXISTS password_accounts(uid INTEGER PRIMARY KEY,email TEXT UNIQUE NOT NULL,password_hash TEXT NOT NULL);
  `);
  marketSchema(db);
  const cols = table => new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(x => x.name));
  const add = (table, known, name, type) => { if (known.has(name)) return false; db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`); known.add(name); return true; };
  const uc = cols('users'), dc = cols('dogs'), lc = cols('listings'), bc = cols('bookings'), rc = cols('reports');
  const relCols = cols('rels');
  add('rels', relCols, 'dog_id', 'INT');
  // 기존 관계는 승인된 반려견이 한 마리로 특정될 때만 연결한다.
  db.exec(`UPDATE rels SET dog_id=(SELECT MIN(l.dog_id) FROM applications a JOIN listings l ON l.id=a.listing_id JOIN dogs d ON d.id=l.dog_id WHERE a.walker_id=rels.walker_id AND d.owner_id=rels.owner_id AND a.status='approved') WHERE dog_id IS NULL AND (SELECT COUNT(DISTINCT l.dog_id) FROM applications a JOIN listings l ON l.id=a.listing_id JOIN dogs d ON d.id=l.dog_id WHERE a.walker_id=rels.walker_id AND d.owner_id=rels.owner_id AND a.status='approved')=1`);
  for (const c of ['solo_ok_owner', 'solo_ok_walker']) add('rels', relCols, c, 'INT DEFAULT 0');
  for (const c of ['handoff_owner', 'handoff_walker']) add('bookings', bc, c, 'INT DEFAULT 0');
  add('bookings', bc, 'walk_report', 'TEXT');
  for (const c of ['region', 'time', 'name']) add('users', uc, c, 'TEXT');
  add('users', uc, 'access_hash', 'TEXT'); add('users', uc, 'status_reason', 'TEXT'); add('bookings', bc, 'decision_reason', 'TEXT');
  let qualificationAdded = false;
  for (const [c, type] of [['consent_at', 'INT'], ['safety_done', 'INT DEFAULT 0'], ['experience', 'TEXT'], ['verification_status', "TEXT DEFAULT 'demo_unverified'"]]) qualificationAdded = add('users', uc, c, type) || qualificationAdded;
  for (const c of ['behavior', 'health', 'safety']) add('dogs', dc, c, 'TEXT');
  add('dogs', dc, 'review_note', 'TEXT');
  for (const [c, type] of [['available_time', 'TEXT'], ['conditions', 'TEXT'], ['capacity', 'INT DEFAULT 1'], ['filled', 'INT DEFAULT 0']]) add('listings', lc, c, type);
  add('bookings', bc, 'public_place', 'TEXT'); add('reports', rc, 'prior_rel_status', 'TEXT');
  for (const [c, type] of [['description', 'TEXT'], ['investigating_note', 'TEXT'], ['decision_reason', 'TEXT'], ['temp_at', 'INT'], ['temp_scope', 'TEXT'], ['release_criteria', 'TEXT']]) add('reports', rc, c, type);
  // 기존 완료 회원은 최초 컬럼 추가 때만 이전 설정을 인정한다. 이후의 안전 자격 취소를 되돌리지 않는다.
  if (qualificationAdded) db.exec("UPDATE users SET consent_at=COALESCE(consent_at,1), safety_done=1, verification_status=COALESCE(verification_status,'demo_unverified') WHERE setup_done=1");
  // 데이터 정정 전이도 actor 0(system) 감사 기록. 대상이 없으면 아무것도 쓰지 않음.
  const fix = (table, where, to, reason) => {
    for (const r of db.prepare(`SELECT id,status FROM ${table} WHERE ${where}`).all()) {
      db.prepare(`UPDATE ${table} SET status=? WHERE id=?`).run(to, r.id);
      db.prepare('INSERT INTO audit(at,actor,action,detail) VALUES(?,?,?,?)').run(Date.now(), 0, 'transition', JSON.stringify({ entity: table, id: r.id, from: r.status, to, reason }));
    }
  };
  const noInfo = "(behavior IS NULL OR trim(behavior)='' OR health IS NULL OR trim(health)='' OR safety IS NULL OR trim(safety)='')";
  db.exec('BEGIN');
  try {
    // 컬럼 추가 여부와 무관하게 매번 정정(멱등: 정정 후엔 조건에 안 걸림).
    fix('listings', `status='open' AND dog_id IN (SELECT id FROM dogs WHERE status='listed' AND ${noInfo})`, 'paused', 'migration_dog_info');
    fix('dogs', `status='listed' AND ${noInfo}`, 'review_pending', 'migration_dog_info');
    db.exec(`UPDATE listings SET capacity=CASE WHEN capacity BETWEEN 1 AND 10 THEN capacity ELSE 1 END,
      filled=(SELECT COUNT(*) FROM applications WHERE listing_id=listings.id AND status='approved')`);
    fix('listings', "filled>=capacity AND status='open'", 'closed', 'migration_full');
    fix('listings', "status='open' AND (available_time IS NULL OR trim(available_time)='' OR conditions IS NULL OR trim(conditions)='')", 'paused', 'migration_listing_info');
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return db;
}

export class Err extends Error { constructor(code) { super(code); this.code = code; } }
const deny = c => { throw new Err(c); };
const nm = v => { const s = String(v ?? '').trim(); if (!s || s.length > 20) deny('BAD_NAME'); return s; };
const text = (v, code = 'BAD_INFO', max = 500) => { const s = String(v ?? '').trim(); if (!s || s.length > max) deny(code); return s; };
const listingCapacity = v => { const n = Number(v); if (!Number.isInteger(n) || n < 1 || n > 10) deny('BAD_CAPACITY'); return n; };

export function svc(db, now = () => Date.now()) {
  const one = (sql, ...a) => db.prepare(sql).get(...a);
  const all = (sql, ...a) => db.prepare(sql).all(...a);
  const run = (sql, ...a) => db.prepare(sql).run(...a);
  const log = (actor, action, detail) => run('INSERT INTO audit(at,actor,action,detail) VALUES(?,?,?,?)', now(), actor, action, JSON.stringify(detail ?? {}));
  const tx = fn => { if (db.isTransaction) return fn(); db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };

  const notify = (uid, msg) => { if (uid) run('INSERT INTO notifs(uid,at,msg) VALUES(?,?,?)', uid, now(), msg); };
  const user = id => one('SELECT * FROM users WHERE id=?', id) ?? deny('NO_USER');
  // 미완성 설정: 조회 가능, 신청/예약 차단
  const qualified = u => !!(u.setup_done && u.consent_at && u.safety_done && String(u.region || '').trim() && String(u.time || '').trim() && (u.role !== 'walker' || String(u.experience || '').trim()));
  const gate = id => { const u = user(id); if (u.status !== 'active') deny('ACCOUNT_' + u.status.toUpperCase()); if (!qualified(u)) deny('SETUP_INCOMPLETE'); return u; };
  const blocked = (a, b) => !!one('SELECT 1 x FROM blocks WHERE (a=? AND b=?) OR (a=? AND b=?)', a, b, b, a);
  const rel = id => one('SELECT * FROM rels WHERE id=?', id) ?? deny('NO_REL');
  const soloReady = r => {
    if (r.status !== 'active_solo' || !r.solo_ok_owner || !r.solo_ok_walker) deny('SOLO_LOCKED');
    const d = one('SELECT * FROM dogs WHERE id=? AND owner_id=?', r.dog_id, r.owner_id);
    if (!d || d.status !== 'listed') deny('DOG_NOT_LISTED');
  };
  const party = (r, uid) => (r.owner_id === uid ? 'owner' : r.walker_id === uid ? 'walker' : deny('NOT_PARTY'));
  const other = (r, uid) => (r.owner_id === uid ? r.walker_id : r.owner_id);
  // 두 당사자 중 누구든 겹치는 활성 예약이 있으면 충돌
  const conflict = (r, s, e, exceptId = 0) => !!one(
    `SELECT 1 x FROM bookings b JOIN rels r ON r.id=b.rel_id
     WHERE b.id!=? AND b.status IN ('proposed','accepted','ongoing') AND b.start_at<? AND b.end_at>?
     AND (r.owner_id IN (?,?) OR r.walker_id IN (?,?))`, exceptId, e, s, r.owner_id, r.walker_id, r.owner_id, r.walker_id);
  const timeOk = (s, e) => (Number.isFinite(s) && Number.isFinite(e) && s < e && s > now()) || deny('BAD_TIME');
  const hash = value => createHash('sha256').update(String(value)).digest('hex');
  const sameHash = (a, b) => !!a && a.length === b.length && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  const expireSessions = () => run('DELETE FROM sessions WHERE expires_at<=?', now()).changes;
  const session = uid => {
    expireSessions();
    const token = randomBytes(32).toString('base64url');
    run('INSERT INTO sessions(token_hash,uid,expires_at) VALUES(?,?,?)', hash(token), uid, now() + 30 * 86400e3);
    return token;
  };
  const rotateAccess = uid => {
    user(uid);
    const accessCode = randomBytes(12).toString('base64url');
    run('UPDATE users SET access_hash=? WHERE id=?', hash(accessCode), uid);
    run('DELETE FROM sessions WHERE uid=?', uid);
    return accessCode;
  };
  const safeUser = u => { const { access_hash, ...safe } = u,account=one('SELECT email FROM password_accounts WHERE uid=?',u.id);return {...safe,login_method:account?'password':u.demo_space?'guest':'legacy',...(account?{email:account.email}:{})}; };
  // 모든 상태 전이는 개별 감사 로그를 남김 (연쇄 전이 포함)
  const tr = (actor, table, id, from, to, reason) => { run(`UPDATE ${table} SET status=? WHERE id=?`, to, id); log(actor, 'transition', { entity: table, id, from, to, reason }); };
  const cancelBk = (actor, b, reason, to = 'cancelled') => {
    tr(actor, 'bookings', b.id, b.status, to, reason);
    for (const q of all(`SELECT id FROM resched WHERE booking_id=? AND status='pending'`, b.id)) tr(actor, 'resched', q.id, 'pending', 'cancelled', reason);
  };
  const cancelOpen = (actor, relId, reason) => { for (const b of all(`SELECT id,status FROM bookings WHERE rel_id=? AND status IN ('proposed','accepted')`, relId)) cancelBk(actor, b, reason); };
  const blockPair = (a, b) => {
    user(a); user(b); if (a === b) deny('BAD_TARGET');
    if (!blocked(a, b)) run('INSERT INTO blocks VALUES(?,?)', a, b);
    for (const r of all(`SELECT * FROM rels WHERE ((owner_id=? AND walker_id=?) OR (owner_id=? AND walker_id=?)) AND status NOT IN ('ended','blocked')`, a, b, b, a)) {
      tr(a, 'rels', r.id, r.status, 'blocked', 'block');
      cancelOpen(a, r.id, 'block');
    }
    log(a, 'block', { target: b }); notify(b, '상대방이 관계를 종료하고 차단했어요');
  };

  const service = {
    db, tx, user, run, one, all,
    signup: (role, name) => { if (!['owner', 'walker'].includes(role)) deny('BAD_ROLE'); return Number(run('INSERT INTO users(role,name) VALUES(?,?)', role, name == null ? null : nm(name)).lastInsertRowid); },
    createCredentials(uid) {
      const accessCode = rotateAccess(uid);
      return { accessCode, token: session(uid) };
    },
    login(uid, accessCode) {
      expireSessions();
      if(one('SELECT uid FROM password_accounts WHERE uid=?',uid))deny('AUTH_INVALID');
      const u = one('SELECT * FROM users WHERE id=?', uid), expected = hash(accessCode ?? '');
      if (!u || u.status === 'withdrawn' || !sameHash(u.access_hash, expected)) deny('AUTH_INVALID');
      return session(uid);
    },
    authenticate(token) {
      if (!token) deny('AUTH_REQUIRED');
      expireSessions();
      const h = hash(token), s = one('SELECT * FROM sessions WHERE token_hash=?', h);
      if (!s) deny('AUTH_INVALID');
      user(s.uid);
      return s.uid;
    },
    logout(token) { if (token) run('DELETE FROM sessions WHERE token_hash=?', hash(token)); },
    expireSessions,
    resetAccess(admin, uid) {
      return tx(() => { if(one('SELECT uid FROM password_accounts WHERE uid=?',uid))deny('PASSWORD_ACCOUNT');const accessCode = rotateAccess(uid); log(admin, 'access_reset', { uid }); return accessCode; });
    },
    completeSetup(uid, region, time, experience, consent, safetyDone) {
      const u = user(uid), rg = text(region), tm = text(time);
      if (consent !== true || safetyDone !== true) deny('SETUP_INCOMPLETE');
      const exp = u.role === 'walker' ? text(experience) : (experience == null ? null : text(experience));
      run(`UPDATE users SET region=?,time=?,experience=?,consent_at=?,safety_done=1,verification_status='demo_unverified',setup_done=1 WHERE id=?`, rg, tm, exp, now(), uid); log(uid, 'setup_complete', {});
    }, // 시연용 자격이며 실제 본인확인이 아님
    setUserStatus(admin, uid, status, reason) {
      return tx(() => {
        if (!USER_STATES.has(status) || status === 'withdrawn') deny('BAD_STATE'); // 탈퇴는 본인 withdrawAccount 경로만
        const why = text(reason, 'REASON_REQUIRED'), u = user(uid); if (u.status === 'withdrawn') deny('BAD_STATE');
        run('UPDATE users SET status_reason=? WHERE id=?', why, uid); tr(admin, 'users', uid, u.status, status, why);
        log(admin, 'user_status', { uid, from: u.status, status, reason: why }); notify(uid, `계정 상태: ${status}`);
      });
    },
    block(a, b) { return tx(() => blockPair(a, b)); },
    setProfile(uid, region, time, name, experience) {
      return tx(() => {
        const u = user(uid), rg = region == null ? null : String(region).trim() || null, tm = time == null ? null : String(time).trim() || null;
        const exp = experience === undefined ? u.experience : (experience == null ? null : String(experience).trim() || null);
        const valid = rg && tm && (u.role !== 'walker' || exp) && u.consent_at && u.safety_done;
        run('UPDATE users SET region=?,time=?,experience=?,name=COALESCE(?,name),setup_done=CASE WHEN setup_done=1 AND ? THEN 1 ELSE 0 END WHERE id=?', rg, tm, exp, name == null ? null : nm(name), valid ? 1 : 0, uid);
      });
    },
    notifs(uid) { user(uid); return all('SELECT * FROM notifs WHERE uid=? ORDER BY id DESC LIMIT 50', uid); },
    readNotifs(uid) { run('UPDATE notifs SET read=1 WHERE uid=?', uid); },

    registerDog(uid, name, behavior, health, safety) {
      const u = gate(uid); if (u.role !== 'owner') deny('NOT_OWNER');
      return Number(run('INSERT INTO dogs(owner_id,name,behavior,health,safety) VALUES(?,?,?,?,?)', uid, nm(name), text(behavior), text(health), text(safety)).lastInsertRowid);
    },
    reviewDog(admin, dogId, status, reviewNote = null) {
      return tx(() => {
        if (!DOG_STATES.has(status)) deny('BAD_STATE');
        const d = one('SELECT * FROM dogs WHERE id=?', dogId) ?? deny('NO_DOG');
        const note = status === 'rejected' || reviewNote != null ? text(reviewNote, 'REASON_REQUIRED') : null;
        if (status === 'listed' && ![d.behavior, d.health, d.safety].every(v => String(v ?? '').trim())) deny('DOG_INFO_REQUIRED');
        run('UPDATE dogs SET review_note=? WHERE id=?', note, dogId); tr(admin, 'dogs', dogId, d.status, status, note ?? 'review');
        log(admin, 'dog_review', { dogId, from: d.status, status, note }); notify(d.owner_id, `강아지 ${d.name} 심사: ${status}`);
        // 게시 중단 시 열린 공고도 멈춤. 다시 listed 돼도 보호자가 직접 재개해야 노출.
        if (status !== 'listed') for (const l of all(`SELECT id FROM listings WHERE dog_id=? AND status='open'`, dogId)) tr(admin, 'listings', l.id, 'open', 'paused', 'dog_review');
      });
    },
    editDog(uid, dogId, name, behavior, health, safety) { // 수정 시 재심사
      return tx(() => {
        const d = one('SELECT * FROM dogs WHERE id=?', dogId) ?? deny('NO_DOG'); if (d.owner_id !== uid) deny('NOT_PARTY');
        run(`UPDATE dogs SET name=?,behavior=?,health=?,safety=?,review_note=NULL WHERE id=?`, nm(name), text(behavior), text(health), text(safety), dogId);
        tr(uid, 'dogs', dogId, d.status, 'review_pending', 'dog_edit'); log(uid, 'dog_edit', { dogId, from: d.status, status: 'review_pending' });
        for (const l of all(`SELECT id FROM listings WHERE dog_id=? AND status='open'`, dogId)) tr(uid, 'listings', l.id, 'open', 'paused', 'dog_edit');
      });
    },
    setListingStatus(uid, lid, status, availableTime = null, conditions = null, capacity = null) { // closed 최종
      return tx(() => {
        if (!['open', 'paused', 'closed'].includes(status)) deny('BAD_STATE');
        const l = one('SELECT l.*,d.owner_id o,d.status ds FROM listings l JOIN dogs d ON d.id=l.dog_id WHERE l.id=?', lid) ?? deny('NO_LISTING');
        if (l.o !== uid) deny('NOT_PARTY'); if (l.status === 'closed') deny('BAD_STATE');
        if (status === 'open') {
          gate(uid); if (l.ds !== 'listed') deny('DOG_NOT_LISTED');
          const at = availableTime == null ? text(l.available_time, 'BAD_LISTING', 200) : text(availableTime, 'BAD_LISTING', 200);
          const cond = conditions == null ? text(l.conditions, 'BAD_LISTING', 300) : text(conditions, 'BAD_LISTING', 300);
          const cap = capacity == null ? listingCapacity(l.capacity) : listingCapacity(capacity);
          if (l.filled >= cap) deny('LISTING_CLOSED');
          run('UPDATE listings SET available_time=?,conditions=?,capacity=? WHERE id=?', at, cond, cap, lid);
        }
        tr(uid, 'listings', lid, l.status, status, 'owner_set'); log(uid, 'listing_status', { lid, status });
      });
    },
    myListings(uid) { return all('SELECT l.id,l.status,l.dog_id,l.available_time,l.conditions,l.capacity,l.filled,d.name FROM listings l JOIN dogs d ON d.id=l.dog_id WHERE d.owner_id=? ORDER BY l.id DESC', uid); },
    createListing(uid, dogId, availableTime, conditions, capacity = 1) {
      gate(uid);
      const d = one('SELECT * FROM dogs WHERE id=?', dogId) ?? deny('NO_DOG');
      if (d.owner_id !== uid) deny('NOT_PARTY');
      if (d.status !== 'listed') deny('DOG_NOT_LISTED');
      if (one(`SELECT 1 x FROM listings WHERE dog_id=? AND status!='closed'`, dogId)) deny('DUPLICATE'); // 1견 1진행 공고
      const at = text(availableTime, 'BAD_LISTING', 200), cond = text(conditions, 'BAD_LISTING', 300), cap = listingCapacity(capacity);
      const lid = Number(run('INSERT INTO listings(dog_id,available_time,conditions,capacity) VALUES(?,?,?,?)', dogId, at, cond, cap).lastInsertRowid);
      const near = all(`SELECT id FROM users WHERE role='walker' AND status='active' AND region IS NOT NULL AND region=(SELECT region FROM users WHERE id=?) AND demo_space IS (SELECT demo_space FROM users WHERE id=?)`, uid,uid);
      for (const w of near) notify(w.id, `내 지역에 새 공고 #${lid}`);
      log(uid, 'listing_create', { lid, dogId, capacity: cap }); return lid;
    },
    checkNearby(uid) { // 내 지역 공고가 없으면 알림
      const u = user(uid); if (!u.region) deny('NO_REGION');
      const n = this.listings(uid, u.region).length;
      if (!n) notify(uid, `${u.region} 주변에 열린 공고가 없어요`);
      return n;
    },

    apply(walkerId, listingId) {
      return tx(() => {
        const u = gate(walkerId); if (u.role !== 'walker') deny('NOT_WALKER');
        const l = one('SELECT l.*,d.owner_id o,d.status ds FROM listings l JOIN dogs d ON d.id=l.dog_id WHERE l.id=?', listingId) ?? deny('NO_LISTING');
        if ((u.demo_space||null)!==(user(l.o).demo_space||null)) deny('NOT_PARTY');
        if (l.status !== 'open' || l.ds !== 'listed' || l.filled >= l.capacity || user(l.o).status !== 'active') deny('LISTING_CLOSED');
        if (blocked(walkerId, l.o)) deny('BLOCKED');
        if (one(`SELECT 1 x FROM applications WHERE listing_id=? AND walker_id=? AND status IN ('submitted','approved')`, listingId, walkerId)) deny('DUPLICATE');
        const aid = Number(run('INSERT INTO applications(listing_id,walker_id,expires_at) VALUES(?,?,?)', listingId, walkerId, now() + APP_TTL_MS).lastInsertRowid);
        notify(l.o, `새 신청 #${aid}`); log(walkerId, 'application_submit', { aid, listingId });
        return aid;
      });
    },
    withdrawApp(walkerId, appId) {
      return tx(() => {
        const a = one(`SELECT a.*,d.owner_id FROM applications a JOIN listings l ON l.id=a.listing_id JOIN dogs d ON d.id=l.dog_id WHERE a.id=?`, appId) ?? deny('NO_APP');
        if (a.walker_id !== walkerId) deny('NOT_PARTY'); if (a.status !== 'submitted') deny('BAD_STATE');
        tr(walkerId, 'applications', appId, 'submitted', 'withdrawn', 'user_withdraw'); notify(a.owner_id, `신청 #${appId} 철회됨`); log(walkerId, 'application_withdraw', { appId });
      });
    },
    decide(ownerId, appId, approve) {
      return tx(() => {
        gate(ownerId);
        const a = one('SELECT a.*,l.dog_id,l.status ls,l.capacity,l.filled,d.status ds,d.owner_id o FROM applications a JOIN listings l ON l.id=a.listing_id JOIN dogs d ON d.id=l.dog_id WHERE a.id=?', appId) ?? deny('NO_APP');
        if (a.o !== ownerId) deny('NOT_PARTY');
        if (a.status !== 'submitted') deny('BAD_STATE');
        if (a.expires_at <= now()) { tr(ownerId, 'applications', appId, 'submitted', 'expired', 'deadline'); notify(a.walker_id, `신청 #${appId} 만료됨`); notify(ownerId, `신청 #${appId} 응답 기한 만료`); log(ownerId, 'application_expire', { appId }); return 'EXPIRED'; }
        if (!approve) { tr(ownerId, 'applications', appId, 'submitted', 'rejected', 'owner_reject'); notify(a.walker_id, `신청 #${appId} 거절됨`); log(ownerId, 'application_reject', { appId }); return null; }
        if (a.ls !== 'open' || a.ds !== 'listed' || a.filled >= a.capacity) deny('LISTING_CLOSED');
        gate(a.walker_id); if (blocked(ownerId, a.walker_id)) deny('BLOCKED');
        tr(ownerId, 'applications', appId, 'submitted', 'approved', 'owner_approve');
        run('UPDATE listings SET filled=filled+1 WHERE id=?', a.listing_id);
        notify(a.walker_id, `신청 #${appId} 승인됨`);
        // 신뢰와 단독 동의는 반려견별로 유지한다.
        const old = one(`SELECT id FROM rels WHERE owner_id=? AND walker_id=? AND dog_id=? AND status NOT IN ('ended','blocked') ORDER BY id DESC LIMIT 1`, ownerId, a.walker_id, a.dog_id);
        const relId = old ? old.id : Number(run('INSERT INTO rels(owner_id,walker_id,dog_id) VALUES(?,?,?)', ownerId, a.walker_id, a.dog_id).lastInsertRowid);
        if (!old) log(ownerId, 'rel_create', { relId, appId });
        const filled = one('SELECT filled,capacity FROM listings WHERE id=?', a.listing_id);
        if (filled.filled >= filled.capacity) {
          tr(ownerId, 'listings', a.listing_id, a.ls, 'closed', 'capacity_full');
          const remaining = all(`SELECT id,walker_id FROM applications WHERE listing_id=? AND status='submitted'`, a.listing_id);
          for (const pending of remaining) { tr(ownerId, 'applications', pending.id, 'submitted', 'rejected', 'capacity_full'); notify(pending.walker_id, `신청 #${pending.id} 모집 마감`); }
        }
        log(ownerId, 'application_approve', { appId, relId }); return relId;
      });
    },
    expireApps() {
      return tx(() => {
        const rows = all(`SELECT a.id,a.walker_id,d.owner_id FROM applications a JOIN listings l ON l.id=a.listing_id JOIN dogs d ON d.id=l.dog_id WHERE a.status='submitted' AND a.expires_at<=?`, now());
        for (const a of rows) { tr(0, 'applications', a.id, 'submitted', 'expired', 'deadline'); notify(a.walker_id, `신청 #${a.id} 만료됨`); notify(a.owner_id, `신청 #${a.id} 응답 기한 만료`); log(0, 'application_expire', { appId: a.id }); }
        return rows.length;
      });
    },

    // 첫 동행·추가 동행·양측 동의 후 단독 예약.
    proposeBooking(uid, relId, kind, s, e, publicPlace = null) {
      return tx(() => {
        if (kind === 'solo' && rel(relId).status !== 'active_solo') deny('SOLO_LOCKED');
        if (!['first', 'regular', 'solo'].includes(kind)) deny('BAD_KIND');
        gate(uid); const r = rel(relId); const side = party(r, uid);
        if (kind === 'solo') soloReady(r);
        if (blocked(r.owner_id, r.walker_id)) deny('BLOCKED');
        if (user(other(r, uid)).status !== 'active') deny('COUNTERPART_INACTIVE');
        if (kind === 'first' && r.status !== 'meet_pending') deny('REL_STATE');
        if (kind === 'regular' && !['active_accompanied', 'active_solo'].includes(r.status)) deny('REL_STATE');
        timeOk(s, e);
        if (conflict(r, s, e)) deny('CONFLICT');
        const place = ['first', 'solo'].includes(kind) ? text(publicPlace, 'BAD_PLACE', 200) : null;
        const bid = Number(run(`INSERT INTO bookings(rel_id,kind,start_at,end_at,proposer,ok_${side},public_place) VALUES(?,?,?,?,?,1,?)`, relId, kind, s, e, uid, place).lastInsertRowid);
        notify(other(r, uid), `일정 제안 #${bid}`); log(uid, 'booking_propose', { bid, relId, kind });
        return bid;
      });
    },
    acceptBooking(uid, bid) {
      return tx(() => {
        gate(uid);
        const b = one('SELECT * FROM bookings WHERE id=?', bid) ?? deny('NO_BOOKING'); const r = rel(b.rel_id); party(r, uid);
        if (b.kind === 'solo' && r.status !== 'active_solo') deny('SOLO_LOCKED'); if (!['first', 'regular', 'solo'].includes(b.kind)) deny('BAD_KIND');
        if (b.kind === 'solo') soloReady(r);
        if (b.proposer === uid) deny('SELF_ACCEPT');
        if (b.status !== 'proposed') deny('BAD_STATE');
        gate(other(r, uid)); if (blocked(r.owner_id, r.walker_id)) deny('BLOCKED');
        if ((b.kind === 'first' && r.status !== 'meet_pending') || (b.kind === 'regular' && !['active_accompanied', 'active_solo'].includes(r.status))) deny('REL_STATE');
        timeOk(b.start_at, b.end_at);
        if (conflict(r, b.start_at, b.end_at, bid)) deny('CONFLICT');
        run('UPDATE bookings SET ok_owner=0, ok_walker=0 WHERE id=?', bid); tr(uid, 'bookings', bid, 'proposed', 'accepted', 'accept');
        notify(b.proposer, `일정 #${bid} 수락됨`); log(uid, 'booking_accept', { bid });
      });
    },
    // 변경 제안: 기존 예약은 accepted 유지
    requestReschedule(uid, bid, s, e) {
      return tx(() => {
        gate(uid);
        const b = one('SELECT * FROM bookings WHERE id=?', bid) ?? deny('NO_BOOKING'); const r = rel(b.rel_id); party(r, uid);
        if (b.status !== 'accepted') deny('BAD_STATE');
        timeOk(s, e);
        if (one(`SELECT 1 x FROM resched WHERE booking_id=? AND status='pending'`, bid)) deny('RESCHED_PENDING');
        const rid = Number(run('INSERT INTO resched(booking_id,proposer,start_at,end_at,expires_at) VALUES(?,?,?,?,?)', bid, uid, s, e, Math.min(now() + RESCHED_TTL_MS, b.start_at)).lastInsertRowid);
        notify(other(r, uid), `일정 #${bid} 시간 변경 제안`); log(uid, 'reschedule_request', { rid, bid }); return rid;
      });
    },
    // 수락 시 재검증 후 원자적 교체. 실패/거절/만료 → 원래 예약 유지
    respondReschedule(uid, rid, accept) {
      return tx(() => {
        gate(uid);
        const q = one('SELECT * FROM resched WHERE id=?', rid) ?? deny('NO_RESCHED');
        const b = one('SELECT * FROM bookings WHERE id=?', q.booking_id); const r = rel(b.rel_id); party(r, uid);
        if (q.proposer === uid) deny('SELF_ACCEPT');
        if (q.status !== 'pending') deny('BAD_STATE');
        const end = (status, result = status) => { tr(uid, 'resched', rid, 'pending', status, 'respond'); if (status === 'expired') for (const u of [r.owner_id, r.walker_id]) notify(u, `일정 #${b.id} 변경 제안 만료 · 원래 일정 유지`); else notify(q.proposer, `일정 #${b.id} 변경 제안: ${status}`); log(uid, 'reschedule_respond', { rid, status }); return result; };
        if (q.expires_at <= now()) return end('expired');
        if (!accept) return end('rejected');
        gate(other(r, uid)); if (blocked(r.owner_id, r.walker_id)) deny('BLOCKED');
        if (b.kind === 'solo') soloReady(r);
        if (b.status !== 'accepted' || ['paused_incident', 'blocked', 'ended'].includes(r.status) || q.start_at <= now() || conflict(r, q.start_at, q.end_at, b.id)) return end('expired', 'failed');
        run('UPDATE bookings SET start_at=?, end_at=?,handoff_owner=0,handoff_walker=0 WHERE id=?', q.start_at, q.end_at, b.id); return end('accepted');
      });
    },
    expireReschedules() {
      return tx(() => {
        const rows = all(`SELECT q.id,q.booking_id,r.owner_id,r.walker_id FROM resched q JOIN bookings b ON b.id=q.booking_id JOIN rels r ON r.id=b.rel_id WHERE q.status='pending' AND q.expires_at<=?`, now());
        for (const q of rows) { tr(0, 'resched', q.id, 'pending', 'expired', 'deadline'); notify(q.owner_id, `일정 #${q.booking_id} 변경 제안 만료 · 원래 일정 유지`); notify(q.walker_id, `일정 #${q.booking_id} 변경 제안 만료 · 원래 일정 유지`); log(0, 'reschedule_expire', { rid: q.id, bid: q.booking_id }); }
        return rows.length;
      });
    },
    cancelBooking(uid, bid) {
      return tx(() => {
        gate(uid);
        const b = one('SELECT * FROM bookings WHERE id=?', bid) ?? deny('NO_BOOKING'); const r = rel(b.rel_id); party(r, uid);
        if (!['proposed', 'accepted'].includes(b.status)) deny('BAD_STATE');
        cancelBk(uid, b, 'user_cancel');
        log(uid, 'booking_cancel', { bid }); notify(other(r, uid), `일정 #${bid} 취소됨`); // 벌점 없음
      });
    },
    reportNoShow(uid, bid) {
      return tx(() => {
        gate(uid); const b = one('SELECT * FROM bookings WHERE id=?', bid) ?? deny('NO_BOOKING'); const r = rel(b.rel_id); party(r, uid);
        if (b.status !== 'accepted') deny('BAD_STATE');
        if (now() < b.start_at) deny('BAD_TIME');
        tr(uid, 'bookings', bid, b.status, 'no_show_reported', 'no_show');
        log(uid, 'booking_no_show', { bid }); notify(other(r, uid), `일정 #${bid} 노쇼 신고됨`);
      });
    },
    startBooking(uid, bid) {
      return tx(() => {
        gate(uid); const b = one('SELECT * FROM bookings WHERE id=?', bid) ?? deny('NO_BOOKING'); const r = rel(b.rel_id); party(r, uid);
        if (b.kind === 'solo' && r.status !== 'active_solo') deny('SOLO_LOCKED'); if (!['first', 'regular', 'solo'].includes(b.kind)) deny('BAD_KIND');
        if (b.kind === 'solo') soloReady(r);
        gate(other(r, uid)); if (blocked(r.owner_id, r.walker_id)) deny('BLOCKED');
        if ((b.kind === 'first' && r.status !== 'meet_pending') || (b.kind === 'regular' && !['active_accompanied', 'active_solo'].includes(r.status))) deny('REL_STATE');
        if (b.kind === 'solo' && (uid !== r.walker_id || !b.handoff_owner || !b.handoff_walker)) deny('HANDOFF_REQUIRED');
        if (b.status !== 'accepted') deny('BAD_STATE'); if (now() < b.start_at || now() >= b.end_at) deny('BAD_TIME');
        run('UPDATE bookings SET started_at=? WHERE id=?',now(),bid);
        tr(uid, 'bookings', bid, b.status, 'ongoing', 'start'); log(uid, 'booking_start', { bid }); notify(other(r, uid), `일정 #${bid} 산책 시작`);
      });
    },
    endBooking(uid, bid, report = null) {
      return tx(() => {
        const b = one('SELECT * FROM bookings WHERE id=?', bid) ?? deny('NO_BOOKING'); const r = rel(b.rel_id); party(r, uid);
        if (b.status !== 'ongoing') deny('BAD_STATE');
        if (b.kind === 'solo') {
          if (uid !== r.walker_id) deny('NOT_WALKER');
          const prepared=prepareWalkReport(report);
          run('UPDATE bookings SET walk_report=?,walk_report_json=? WHERE id=?', prepared.text,prepared.json,bid);
        }
        run('UPDATE bookings SET ok_owner=0, ok_walker=0,returned_at=? WHERE id=?',now(),bid); tr(uid, 'bookings', bid, b.status, 'completion_pending', 'end'); log(uid, 'booking_end', { bid }); notify(other(r, uid), `일정 #${bid} 종료 확인 필요`);
      });
    },
    // 양측 확인 일치 → completed. 불일치(부인) → disputed. first 완료 시 관계 confirmation_pending.
    confirmEnd(uid, bid, ok) {
      return tx(() => {
        const b = one('SELECT * FROM bookings WHERE id=?', bid) ?? deny('NO_BOOKING'); const r = rel(b.rel_id); const side = party(r, uid);
        if (b.status !== 'completion_pending') deny('BAD_STATE');
        if (!ok) { tr(uid, 'bookings', bid, b.status, 'disputed', 'confirm_denied'); log(uid, 'booking_confirm', { bid, ok: false }); notify(other(r, uid), `일정 #${bid} 완료 기록 불일치`); return 'disputed'; }
        run(`UPDATE bookings SET ok_${side}=1 WHERE id=?`, bid);
        log(uid, 'booking_confirm', { bid, ok: true }); notify(other(r, uid), `일정 #${bid} 완료 확인됨`);
        const x = one('SELECT * FROM bookings WHERE id=?', bid);
        if (x.ok_owner && x.ok_walker) { tr(uid, 'bookings', bid, b.status, 'completed', 'both_confirmed'); if (b.kind === 'first' && r.status === 'meet_pending') tr(uid, 'rels', r.id, r.status, 'confirmation_pending', 'first_completed'); return 'completed'; }
        return 'pending';
      });
    },
    // 첫 만남 동의: 양측 동의해야 active. 거절→ended. 무응답≠동의.
    firstMeetConsent(uid, relId, ok) {
      return tx(() => {
        const r = rel(relId); const side = party(r, uid);
        if (r.status !== 'confirmation_pending') deny('REL_STATE');
        if (!ok) { tr(uid, 'rels', relId, r.status, 'ended', 'first_declined'); log(uid, 'first_consent', { relId, ok: false }); notify(other(r, uid), '첫 만남 후 관계가 종료되었어요'); return 'ended'; }
        run(`UPDATE rels SET first_ok_${side}=1 WHERE id=?`, relId);
        log(uid, 'first_consent', { relId, ok: true }); notify(other(r, uid), '첫 만남 결과 확인이 등록되었어요');
        const x = rel(relId);
        if (x.first_ok_owner && x.first_ok_walker) { tr(uid, 'rels', relId, x.status, 'active_accompanied', 'both_consented'); return 'active_accompanied'; }
        return 'confirmation_pending';
      });
    },
    soloConsent(uid, relId, accept) {
      return tx(() => {
        gate(uid); const r = rel(relId), side = party(r, uid); gate(other(r, uid));
        if (!['active_accompanied', 'active_solo'].includes(r.status)) deny('REL_STATE');
        if (!one("SELECT id FROM dogs WHERE id=? AND owner_id=? AND status='listed'", r.dog_id, r.owner_id)) deny('DOG_NOT_LISTED');
        if (blocked(r.owner_id, r.walker_id)) deny('BLOCKED');
        if (!all(`SELECT id FROM bookings WHERE rel_id=? AND kind IN ('first','regular') AND status='completed'`, relId).length) deny('REL_STATE');
        if (accept !== true && accept !== false) deny('BAD_INFO');
        if (one(`SELECT id FROM bookings WHERE rel_id=? AND kind='solo' AND status IN ('ongoing','completion_pending')`, relId)) deny('ACTIVE_BOOKING');
        run(`UPDATE rels SET solo_ok_${side}=? WHERE id=?`, accept ? 1 : 0, relId);
        const x = rel(relId), next = x.solo_ok_owner && x.solo_ok_walker ? 'active_solo' : 'active_accompanied';
        if (next !== r.status) tr(uid, 'rels', relId, r.status, next, 'solo_consent');
        if (!accept) for (const b of all(`SELECT id,status FROM bookings WHERE rel_id=? AND kind='solo' AND status IN ('proposed','accepted')`, relId)) cancelBk(uid, b, 'solo_consent_withdrawn');
        log(uid, 'solo_consent', { relId, accept }); notify(other(r, uid), accept ? '단독 산책 전환 동의가 등록되었어요' : '단독 산책 동의가 철회되어 동행 단계로 돌아갔어요');
        return next;
      });
    },
    confirmHandoff(uid, bid) {
      return tx(() => {
        gate(uid); const b = one('SELECT * FROM bookings WHERE id=?', bid) ?? deny('NO_BOOKING'), r = rel(b.rel_id), side = party(r, uid);
        gate(other(r, uid)); if (blocked(r.owner_id, r.walker_id)) deny('BLOCKED');
        if (b.kind !== 'solo' || r.status !== 'active_solo') deny('SOLO_LOCKED');
        soloReady(r);
        if (b.status !== 'accepted') deny('BAD_STATE');
        if (now() < b.start_at || now() >= b.end_at) deny('BAD_TIME');
        run(`UPDATE bookings SET handoff_${side}=1 WHERE id=?`, bid); log(uid, 'handoff_confirm', { bid }); notify(other(r, uid), '반려견 인계 확인이 등록되었어요');
      });
    },
    endRelation(uid, relId, blockToo) {
      return tx(() => {
        const r = rel(relId); party(r, uid);
        if (blockToo) { blockPair(uid, other(r, uid)); return; }
        tr(uid, 'rels', relId, r.status, 'ended', 'relation_end');
        cancelOpen(uid, relId, 'relation_end');
        log(uid, 'relation_end', { relId }); notify(other(r, uid), '상대방이 관계를 종료했어요');
      });
    },

    // urgent만 임시 보호조치(관계 paused_incident + 예약 incident). standard는 접수만, 자동 정지/제재 없음.
    report(uid, relId, urgency, description, tempScope = null, releaseCriteria = null) {
      return tx(() => {
        const r = rel(relId); party(r, uid);
        if (!['urgent', 'standard'].includes(urgency)) deny('BAD_URGENCY');
        const desc = text(description, 'BAD_INFO', 1000);
        const urgent = urgency === 'urgent', pause = urgent && !['ended', 'blocked'].includes(r.status);
        const held = pause && one(`SELECT prior_rel_status FROM reports WHERE rel_id=? AND urgency='urgent' AND temp_measure IS NOT NULL AND status IN ('received','triage','investigating') ORDER BY id LIMIT 1`, relId);
        const prior = held?.prior_rel_status || (r.status === 'paused_incident' ? null : r.status);
        const scope = pause ? (tempScope == null ? '해당 관계와 진행·예정 일정' : text(tempScope, 'BAD_INFO', 300)) : null;
        const release = pause ? (releaseCriteria == null ? '관리자 사실 확인 후 해제 또는 제한 결정' : text(releaseCriteria, 'BAD_INFO', 300)) : null;
        const id = Number(run('INSERT INTO reports(reporter,rel_id,urgency,status,temp_measure,prior_rel_status,description,temp_at,temp_scope,release_criteria) VALUES(?,?,?,?,?,?,?,?,?,?)', uid, relId, urgency, urgent ? 'triage' : 'received', pause ? 'paused_incident' : null, pause ? prior : null, desc, pause ? now() : null, scope, release).lastInsertRowid);
        if (pause && r.status !== 'paused_incident') {
          tr(uid, 'rels', relId, r.status, 'paused_incident', 'urgent_report'); // pause면 ended/blocked 아님
          for (const b of all(`SELECT id,status FROM bookings WHERE rel_id=? AND status IN ('proposed','accepted','ongoing')`, relId)) cancelBk(uid, b, 'urgent_report', 'incident');
        }
        log(uid, 'report', { id, urgency });
        notify(other(r, uid), urgent ? '긴급 신고로 관계가 일시 중지되었어요' : '신고가 접수되었어요');
        return id;
      });
    },
    investigateReport(admin, repId, note) {
      return tx(() => {
        const p = one('SELECT * FROM reports WHERE id=?', repId) ?? deny('NO_REPORT');
        if (!['received', 'triage', 'investigating'].includes(p.status)) deny('BAD_STATE');
        const n = text(note, 'BAD_INFO', 1000);
        run('UPDATE reports SET investigating_note=? WHERE id=?', n, repId); tr(admin, 'reports', repId, p.status, 'investigating', n); log(admin, 'report_investigate', { repId, from: p.status, status: 'investigating', note: n }); notify(p.reporter, `신고 #${repId} 조사 중`);
      });
    },
    resolveReport(admin, repId, outcome, reason /* clear|restrict */) {
      return tx(() => {
        if (!['clear', 'restrict'].includes(outcome)) deny('BAD_STATE');
        const p = one('SELECT * FROM reports WHERE id=?', repId) ?? deny('NO_REPORT');
        if (!['received', 'triage', 'investigating'].includes(p.status)) deny('BAD_STATE');
        const why = text(reason, 'BAD_INFO', 1000);
        const to = outcome === 'clear' ? 'resolved' : 'restricted_action';
        run('UPDATE reports SET decision_reason=? WHERE id=?', why, repId); tr(admin, 'reports', repId, p.status, to, why);
        if (outcome === 'clear' && p.temp_measure && p.prior_rel_status) {
          const held = one(`SELECT 1 x FROM reports WHERE rel_id=? AND id!=? AND urgency='urgent' AND temp_measure IS NOT NULL AND status IN ('received','triage','investigating')`, p.rel_id, repId);
          if (!held && rel(p.rel_id).status === 'paused_incident') tr(admin, 'rels', p.rel_id, 'paused_incident', p.prior_rel_status, 'report_clear');
        }
        if (outcome === 'restrict') {
          const rs = rel(p.rel_id).status; if (!['ended', 'blocked'].includes(rs)) tr(admin, 'rels', p.rel_id, rs, 'ended', 'report_restrict');
          for (const b of all(`SELECT id,status FROM bookings WHERE rel_id=? AND (status IN ('proposed','accepted') OR (status='incident' AND start_at>?))`, p.rel_id, now())) cancelBk(admin, b, 'report_restrict');
        }
        log(admin, 'report_resolve', { repId, from: p.status, status: to, outcome, reason: why });
        notify(p.reporter, `신고 #${repId} 처리: ${outcome}`);
      });
    },
    resolveDispute(admin, bid, outcome /* completed|cancelled */, reason) {
      return tx(() => {
        if (!['completed', 'cancelled'].includes(outcome)) deny('BAD_STATE');
        const why = text(reason, 'REASON_REQUIRED');
        const b = one('SELECT * FROM bookings WHERE id=?', bid) ?? deny('NO_BOOKING');
        if (!['disputed', 'no_show_reported'].includes(b.status)) deny('BAD_STATE');
        run('UPDATE bookings SET decision_reason=? WHERE id=?', why, bid); tr(admin, 'bookings', bid, b.status, outcome, 'dispute');
        const r = rel(b.rel_id);
        if (outcome === 'completed' && b.kind === 'first' && r.status === 'meet_pending') tr(admin, 'rels', r.id, r.status, 'confirmation_pending', 'dispute_completed');
        log(admin, 'dispute_resolve', { bid, from: b.status, outcome, reason: why });
        notify(r.owner_id, `일정 #${bid} 분쟁 처리: ${outcome}`); notify(r.walker_id, `일정 #${bid} 분쟁 처리: ${outcome}`);
      });
    },
    stats() {
      const c = (sql) => one(sql).n;
      return { users: c('SELECT COUNT(*) n FROM users'), dogsPending: c(`SELECT COUNT(*) n FROM dogs WHERE status='review_pending'`), openListings: c(`SELECT COUNT(*) n FROM listings WHERE status='open'`),
        activeRels: c(`SELECT COUNT(*) n FROM rels WHERE status IN ('active_accompanied','active_solo')`), completed: c(`SELECT COUNT(*) n FROM bookings WHERE status='completed'`),
        soloRels: c(`SELECT COUNT(*) n FROM rels WHERE status='active_solo'`), soloCompleted: c(`SELECT COUNT(*) n FROM bookings WHERE kind='solo' AND status='completed'`),
        disputes: c(`SELECT COUNT(*) n FROM bookings WHERE status IN ('disputed','no_show_reported')`), openReports: c(`SELECT COUNT(*) n FROM reports WHERE status IN ('received','triage','investigating')`) };
    },
    activity(uid) { // 내 활동내역: 완료·취소 등 종료된 예약 + 내 신고
      user(uid);
      return { bookings: all(`SELECT b.* FROM bookings b JOIN rels r ON r.id=b.rel_id WHERE (r.owner_id=? OR r.walker_id=?) AND b.status IN ('completed','cancelled','disputed','no_show_reported','incident') ORDER BY b.id DESC`, uid, uid),
        reports: all('SELECT * FROM reports WHERE reporter=? ORDER BY id DESC', uid) };
    },
    withdrawAccount(uid) {
      return tx(() => {
        const u = user(uid); if (u.status === 'withdrawn') deny('BAD_STATE');
        if (one(`SELECT 1 x FROM bookings b JOIN rels r ON r.id=b.rel_id WHERE (r.owner_id=? OR r.walker_id=?) AND b.status IN ('ongoing','completion_pending')`, uid, uid)) deny('ACTIVE_BOOKING');
        const rels = all(`SELECT * FROM rels WHERE (owner_id=? OR walker_id=?) AND status NOT IN ('ended','blocked')`, uid, uid);
        for (const r of rels) {
          tr(uid, 'rels', r.id, r.status, 'ended', 'withdraw');
          cancelOpen(uid, r.id, 'withdraw');
          notify(other(r, uid), '상대방의 탈퇴로 관계와 예정 일정이 종료되었어요');
        }
        if (u.role === 'owner') {
          const pending = all(`SELECT a.id,a.walker_id FROM applications a JOIN listings l ON l.id=a.listing_id JOIN dogs d ON d.id=l.dog_id WHERE d.owner_id=? AND a.status='submitted'`, uid);
          for (const a of pending) { tr(uid, 'applications', a.id, 'submitted', 'rejected', 'withdraw'); notify(a.walker_id, `신청 #${a.id} 보호자 탈퇴로 종료`); }
          for (const l of all(`SELECT l.id,l.status FROM listings l JOIN dogs d ON d.id=l.dog_id WHERE d.owner_id=? AND l.status!='closed'`, uid)) tr(uid, 'listings', l.id, l.status, 'closed', 'withdraw');
        } else {
          const pending = all(`SELECT a.id,d.owner_id FROM applications a JOIN listings l ON l.id=a.listing_id JOIN dogs d ON d.id=l.dog_id WHERE a.walker_id=? AND a.status='submitted'`, uid);
          for (const a of pending) { tr(uid, 'applications', a.id, 'submitted', 'withdrawn', 'withdraw'); notify(a.owner_id, `신청 #${a.id} 신청자 탈퇴로 철회`); }
        }
        run('UPDATE users SET setup_done=0 WHERE id=?', uid); tr(uid, 'users', uid, u.status, 'withdrawn', 'withdraw');
        run('DELETE FROM sessions WHERE uid=?', uid);
        log(uid, 'account_withdraw', { role: u.role });
      });
    },
    soloBook() { deny('SOLO_LOCKED'); }, // 구형 API 우회 차단. 예약은 proposeBooking 경유.
    // 읽기 전용 목록
    listings(uid, region, availableTime = null, conditions = null) { // 인증 이용자용 안전 요약
      user(uid);
      const rg = region || null, at = availableTime || null, cond = conditions || null;
      return all(`SELECT l.id,d.id dog_id,d.name,d.owner_id,u.region,u.name owner_name,u.time,l.available_time,l.conditions,l.capacity,l.filled,d.behavior,d.safety
        FROM listings l JOIN dogs d ON d.id=l.dog_id JOIN users u ON u.id=d.owner_id
        WHERE l.status='open' AND l.filled<l.capacity AND d.status='listed' AND u.status='active' AND u.demo_space IS (SELECT demo_space FROM users WHERE id=?) AND (? IS NULL OR u.region=?)
        AND (? IS NULL OR instr(lower(l.available_time),lower(?))>0) AND (? IS NULL OR instr(lower(l.conditions),lower(?))>0)
        AND NOT EXISTS(SELECT 1 FROM blocks k WHERE (k.a=? AND k.b=d.owner_id) OR (k.b=? AND k.a=d.owner_id)) ORDER BY l.id DESC`, uid,rg, rg, at, at, cond, cond, uid, uid);
    },
    publicListings(region = null, availableTime = null, conditions = null) {
      const rg = region || null, at = availableTime || null, cond = conditions || null;
      return all(`SELECT l.id,d.name,u.region,l.available_time,l.conditions,(l.capacity-l.filled) remaining,d.behavior,d.safety
        FROM listings l JOIN dogs d ON d.id=l.dog_id JOIN users u ON u.id=d.owner_id
        WHERE l.status='open' AND l.filled<l.capacity AND d.status='listed' AND u.status='active' AND u.demo_space IS NULL AND (? IS NULL OR u.region=?)
        AND (? IS NULL OR instr(lower(l.available_time),lower(?))>0) AND (? IS NULL OR instr(lower(l.conditions),lower(?))>0)
        ORDER BY l.id DESC`, rg, rg, at, at, cond, cond);
    },
    apps(uid) { // 내가 낸 신청(walker) + 내 공고로 온 신청(owner)
      user(uid);
      return all(`SELECT a.*,d.name,d.owner_id,w.name walker_name,w.region walker_region,w.time walker_time FROM applications a JOIN listings l ON l.id=a.listing_id JOIN dogs d ON d.id=l.dog_id
        JOIN users w ON w.id=a.walker_id WHERE a.walker_id=? OR d.owner_id=? ORDER BY a.id DESC`, uid, uid);
    },
    resched(uid) {
      user(uid);
      return all(`SELECT q.* FROM resched q JOIN bookings b ON b.id=q.booking_id JOIN rels r ON r.id=b.rel_id
        WHERE (r.owner_id=? OR r.walker_id=?) ORDER BY q.id DESC`, uid, uid);
    },
    adminList() { return { users: all('SELECT * FROM users ORDER BY id').map(safeUser), dogs: all('SELECT * FROM dogs ORDER BY id'), reports: all('SELECT * FROM reports ORDER BY id DESC'),
      disputes: all(`SELECT * FROM bookings WHERE status IN ('disputed','no_show_reported') ORDER BY id DESC`),
      listings: all('SELECT l.*,d.name dog_name,u.name owner_name FROM listings l JOIN dogs d ON d.id=l.dog_id JOIN users u ON u.id=d.owner_id ORDER BY l.id DESC'),
      bookings: all('SELECT * FROM bookings ORDER BY id DESC'), stats: this.stats() }; },
    home(uid) { // 재방문 시 기존 정보 조회 (새 레코드 생성 없음)
      return { user: safeUser(user(uid)), dogs: all('SELECT * FROM dogs WHERE owner_id=?', uid), rels: all(`SELECT r.*, o.name owner_name, w.name walker_name, (SELECT COUNT(*) FROM bookings WHERE rel_id=r.id AND kind IN ('first','regular') AND status='completed') accompanied_count, (SELECT name FROM dogs WHERE id=r.dog_id) dogs
        FROM rels r JOIN users o ON o.id=r.owner_id JOIN users w ON w.id=r.walker_id WHERE r.owner_id=? OR r.walker_id=?`, uid, uid), bookings: all(`SELECT b.id,b.rel_id,b.kind,b.start_at,b.end_at,b.status,b.proposer,b.ok_owner,b.ok_walker,
        b.handoff_owner,b.handoff_walker,b.walk_report,b.walk_report_json,b.started_at,b.returned_at, CASE WHEN b.status IN ('accepted','ongoing','completion_pending','completed','no_show_reported','incident','disputed') THEN b.public_place ELSE NULL END public_place
        FROM bookings b JOIN rels r ON r.id=b.rel_id WHERE r.owner_id=? OR r.walker_id=?`, uid, uid) };
    },
  };
  return Object.assign(service, extendMarket(service, now, clock => svc(db, clock)),passwordAuth(service,session,now));
}
