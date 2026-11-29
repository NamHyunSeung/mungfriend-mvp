import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, svc, APP_TTL_MS } from './core.js';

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
// 첫 만남 완주 → active_accompanied
const activate = ({ s, o, w, rel }) => {
  const before = t, b = s.proposeBooking(o, rel, 'first', t + H, t + 2 * H, '구청 앞 광장'); s.acceptBooking(w, b);
  try {
    t += H; s.startBooking(o, b); s.endBooking(o, b); s.confirmEnd(o, b, true); s.confirmEnd(w, b, true);
    s.firstMeetConsent(o, rel, true); assert.equal(s.firstMeetConsent(w, rel, true), 'active_accompanied');
  } finally { t = before; }
};

test('신청 72h 무응답 → expired', () => {
  const x = mk(); const l = x.s.createListing ? x.s.apply(x.w2, x.lst) : 0;
  t += APP_TTL_MS + 1;
  assert.equal(x.s.decide(x.o, l, true), 'EXPIRED');
  assert.equal(x.s.one('SELECT status FROM applications WHERE id=?', l).status, 'expired');
});

test('설정 미완료 → 신청 차단', () => {
  const x = mk(); const w3 = x.s.signup('walker');
  assert.equal(code(() => x.s.apply(w3, x.lst)), 'SETUP_INCOMPLETE');
});

test('전환 동의 전 단독 차단 / 첫만남 전 추가 동행 차단', () => {
  const x = mk();
  assert.equal(code(() => x.s.proposeBooking(x.o, x.rel, 'solo', t + H, t + 2 * H)), 'SOLO_LOCKED');
  assert.equal(code(() => x.s.soloBook()), 'SOLO_LOCKED');
  assert.equal(code(() => x.s.proposeBooking(x.o, x.rel, 'regular', t + H, t + 2 * H)), 'REL_STATE');
});

test('단독 전환: 동행 완료·양측 동의, 인계·리포트·귀가 확인까지', () => {
  const x = mk(), {s,o,w,w2,rel} = x;
  assert.equal(code(()=>s.soloConsent(o,rel,true)), 'REL_STATE');
  activate(x);
  assert.equal(s.soloConsent(o,rel,true), 'active_accompanied');
  assert.equal(code(()=>s.proposeBooking(o,rel,'solo',t+H,t+2*H,'공원 입구')), 'SOLO_LOCKED');
  assert.equal(code(()=>s.soloConsent(w2,rel,true)), 'NOT_PARTY');
  assert.equal(s.soloConsent(w,rel,true), 'active_solo');
  assert.equal(code(()=>s.proposeBooking(o,rel,'solo',t+H,t+2*H)), 'BAD_PLACE');
  const b=s.proposeBooking(o,rel,'solo',t+H,t+2*H,'공원 입구'); s.acceptBooking(w,b);
  assert.equal(code(()=>s.confirmHandoff(o,b)), 'BAD_TIME');
  t+=H;
  assert.equal(code(()=>s.startBooking(w,b)), 'HANDOFF_REQUIRED');
  s.confirmHandoff(o,b);
  assert.equal(code(()=>s.startBooking(w,b)), 'HANDOFF_REQUIRED');
  s.confirmHandoff(w,b);
  assert.equal(code(()=>s.startBooking(o,b)), 'HANDOFF_REQUIRED');
  s.startBooking(w,b);
  assert.equal(code(()=>s.soloConsent(o,rel,false)), 'ACTIVE_BOOKING');
  assert.equal(code(()=>s.endBooking(o,b,'정상')), 'NOT_WALKER');
  assert.equal(code(()=>s.endBooking(w,b)), 'REPORT_REQUIRED');
  s.endBooking(w,b,'공원 한 바퀴, 배변 1회, 컨디션 양호');
  assert.equal(s.confirmEnd(w,b,true), 'pending');
  assert.equal(s.confirmEnd(o,b,true), 'completed');
  assert.match(s.home(o).bookings.find(v=>v.id===b).walk_report,/컨디션 양호/);
  assert.equal(s.stats().soloCompleted,1);
});

test('단독 동의 철회는 예정 예약과 변경 요청 취소, 재동의 필요', () => {
  const x=mk(),{s,o,w,rel}=x; activate(x); s.soloConsent(o,rel,true); s.soloConsent(w,rel,true);
  const b=s.proposeBooking(o,rel,'solo',t+H,t+2*H,'공원 입구'); s.acceptBooking(w,b);
  const q=s.requestReschedule(o,b,t+3*H,t+4*H);
  s.soloConsent(o,rel,false);
  assert.equal(s.one('SELECT status FROM bookings WHERE id=?',b).status,'cancelled');
  assert.equal(s.one('SELECT status FROM resched WHERE id=?',q).status,'cancelled');
  assert.equal(code(()=>s.startBooking(w,b)),'SOLO_LOCKED');
  assert.equal(s.soloConsent(o,rel,true),'active_solo');
});

test('단독 산책은 다른 반려견의 동의 재사용 불가, 반려견 재심사·긴급 신고 시 차단', () => {
  const x=mk(),{s,o,w,rel,dog}=x; activate(x); s.soloConsent(o,rel,true); s.soloConsent(w,rel,true);
  const d=addDog(s,o,'두부'); s.reviewDog(0,d,'listed');
  const l=s.createListing(o,d,'주말','천천히',1), a=s.apply(w,l), r=s.decide(o,a,true);
  assert.notEqual(r,rel); assert.equal(code(()=>s.soloConsent(o,r,true)),'REL_STATE');
  s.editDog(o,dog,'콩이','새 행동','건강','목줄');
  assert.equal(code(()=>s.proposeBooking(o,rel,'solo',t+H,t+2*H,'공원')),'DOG_NOT_LISTED');
  s.reviewDog(0,dog,'listed');
  const b=s.proposeBooking(o,rel,'solo',t+H,t+2*H,'공원'); s.acceptBooking(w,b);
  s.report(o,rel,'urgent','위험 상황');
  assert.equal(code(()=>s.confirmHandoff(w,b)),'SOLO_LOCKED');
});

test('첫 만남: 한쪽 동의만으론 active 아님, 거절 → ended', () => {
  const x = mk();
  const b = x.s.proposeBooking(x.o, x.rel, 'first', t + H, t + 2 * H, '구청 앞 광장'); x.s.acceptBooking(x.w, b);
  t += H; x.s.startBooking(x.o, b); x.s.endBooking(x.o, b); x.s.confirmEnd(x.o, b, true); x.s.confirmEnd(x.w, b, true); t -= H;
  assert.equal(x.s.firstMeetConsent(x.o, x.rel, true), 'confirmation_pending');
  assert.equal(x.s.firstMeetConsent(x.w, x.rel, false), 'ended');
});

test('첫 만남 취소 → 활성화 불가', () => {
  const x = mk();
  const b = x.s.proposeBooking(x.o, x.rel, 'first', t + H, t + 2 * H, '구청 앞 광장'); x.s.cancelBooking(x.w, b);
  assert.equal(code(() => x.s.firstMeetConsent(x.o, x.rel, true)), 'REL_STATE');
});

test('중복 예약(충돌) 차단', () => {
  const x = mk(); activate(x);
  x.s.proposeBooking(x.o, x.rel, 'regular', t + 5 * H, t + 6 * H);
  assert.equal(code(() => x.s.proposeBooking(x.w, x.rel, 'regular', t + 5.5 * H, t + 7 * H)), 'CONFLICT');
});

test('변경 제안: 대기 중 원본 유지, 수락 시 교체, 거절 시 원본 유지, 취소 시 종료', () => {
  const x = mk(); activate(x);
  const b = x.s.proposeBooking(x.o, x.rel, 'regular', t + 5 * H, t + 6 * H); x.s.acceptBooking(x.w, b);
  const q = x.s.requestReschedule(x.o, b, t + 8 * H, t + 9 * H);
  assert.equal(x.s.one('SELECT status,start_at FROM bookings WHERE id=?', b).status, 'accepted');
  assert.equal(code(() => x.s.respondReschedule(x.o, q, true)), 'SELF_ACCEPT');
  assert.equal(x.s.respondReschedule(x.w, q, true), 'accepted');
  assert.equal(x.s.one('SELECT start_at s FROM bookings WHERE id=?', b).s, t + 8 * H);
  const q2 = x.s.requestReschedule(x.w, b, t + 10 * H, t + 11 * H);
  assert.equal(x.s.respondReschedule(x.o, q2, false), 'rejected');
  assert.equal(x.s.one('SELECT start_at s FROM bookings WHERE id=?', b).s, t + 8 * H);
  const q3 = x.s.requestReschedule(x.w, b, t + 10 * H, t + 11 * H); x.s.cancelBooking(x.o, b);
  assert.equal(x.s.one('SELECT status FROM resched WHERE id=?', q3).status, 'cancelled');
});

test('변경 수락 시 재검증 실패 → 원본 유지', () => {
  const x = mk(); activate(x);
  const b = x.s.proposeBooking(x.o, x.rel, 'regular', t + 5 * H, t + 6 * H); x.s.acceptBooking(x.w, b);
  const q = x.s.requestReschedule(x.o, b, t + 8 * H, t + 9 * H);
  const b2 = x.s.proposeBooking(x.o, x.rel, 'regular', t + 8 * H, t + 9 * H); // 그 사이 같은 시간 점유
  assert.equal(x.s.respondReschedule(x.w, q, true), 'failed');
  assert.equal(x.s.one('SELECT start_at s FROM bookings WHERE id=?', b).s, t + 5 * H);
  assert.ok(b2);
  for (const u of [x.o, x.w]) assert.ok(x.s.notifs(u).some(n => n.msg.includes('원래 일정 유지')));
});

test('관리자 결정 사유 필수, 사유는 감사 로그에 남음: 계정 상태·분쟁·강아지 반려', () => {
  const x = mk();
  assert.equal(code(() => x.s.setUserStatus(0, x.w, 'suspended')), 'REASON_REQUIRED');
  assert.equal(code(() => x.s.setUserStatus(0, x.w, 'suspended', '  ')), 'REASON_REQUIRED');
  x.s.setUserStatus(0, x.w, 'suspended', '신고 확인');
  assert.equal(x.s.one('SELECT status_reason r FROM users WHERE id=?', x.w).r, '신고 확인');
  const d = addDog(x.s, x.o, '보리');
  assert.equal(code(() => x.s.reviewDog(0, d, 'rejected')), 'REASON_REQUIRED');
  x.s.reviewDog(0, d, 'rejected', '안전정보 보완 필요');
  const au = x.s.all('SELECT detail FROM audit').map(r => r.detail).join();
  assert.ok(au.includes('신고 확인') && au.includes('보완 필요'));
});

test('긴급 신고 → 임시조치, 일반 신고 → 자동중단 없음', () => {
  const x = mk(); activate(x);
  const b = x.s.proposeBooking(x.o, x.rel, 'regular', t + 5 * H, t + 6 * H); x.s.acceptBooking(x.w, b);
  x.s.report(x.w, x.rel, 'standard', '일반 불만 내용');
  assert.equal(x.s.one('SELECT status FROM rels WHERE id=?', x.rel).status, 'active_accompanied');
  assert.equal(x.s.one('SELECT status FROM bookings WHERE id=?', b).status, 'accepted');
  x.s.report(x.w, x.rel, 'urgent', '신체 위협이 발생했어요');
  assert.equal(x.s.one('SELECT status FROM rels WHERE id=?', x.rel).status, 'paused_incident');
  assert.equal(x.s.one('SELECT status FROM bookings WHERE id=?', b).status, 'incident');
  assert.equal(code(() => x.s.proposeBooking(x.o, x.rel, 'regular', t + 20 * H, t + 21 * H)), 'REL_STATE');
});

test('목록: 공고 둘러보기·신청·변경제안·관리자', () => {
  const x = mk(); activate(x);
  assert.equal(x.s.listings(x.w).length, 1);
  const dog2 = addDog(x.s, x.o, '뭉이'); // 심사 전 → 비노출
  assert.equal(x.s.listings(x.w).length, 1);
  x.s.reviewDog(0, dog2, 'rejected', 'test'); assert.equal(x.s.listings(x.w).length, 1);
  x.s.setUserStatus(0, x.o, 'suspended', 'test'); assert.equal(x.s.listings(x.w).length, 0);
  assert.equal(x.s.apps(x.o).length, 1); assert.equal(x.s.apps(x.w)[0].name, '콩이'); assert.equal(x.s.apps(x.w2).length, 0);
  x.s.setUserStatus(0, x.o, 'active', 'test');
  const b = x.s.proposeBooking(x.o, x.rel, 'regular', t + 5 * H, t + 6 * H); x.s.acceptBooking(x.w, b);
  x.s.requestReschedule(x.o, b, t + 8 * H, t + 9 * H);
  assert.equal(x.s.resched(x.w).length, 1); assert.equal(x.s.resched(x.w2).length, 0);
  const a = x.s.adminList(); assert.ok(a.users.length >= 3 && a.dogs.length >= 2);
});

test('이름: 가입·프로필·목록에 상대 이름 노출, 잘못된 이름 차단', () => {
  const s = svc(openDb(), () => t);
  const o = s.signup('owner', ' 민지 '), w = s.signup('walker', '준호');
  assert.equal(code(() => s.signup('walker', '  ')), 'BAD_NAME');
  assert.equal(code(() => s.signup('walker', 'x'.repeat(21))), 'BAD_NAME');
  qualify(s, o, 'owner'); qualify(s, w, 'walker');
  s.setProfile(o, '강남', '저녁'); assert.equal(s.home(o).user.name, '민지'); // name 생략 → 유지
  assert.equal(code(() => s.registerDog(o, '', '행동', '건강', '안전')), 'BAD_NAME');
  const dog = addDog(s, o); s.reviewDog(0, dog, 'listed');
  const lid = s.createListing(o, dog, '평일 저녁', '성인·60분 동행'); const l = s.listings(w)[0]; assert.equal(l.owner_name, '민지'); assert.equal(l.time, '저녁');
  const app = s.apply(w, lid);
  assert.equal(s.apps(o)[0].walker_name, '준호');
  s.decide(o, app, true);
  const r = s.home(w).rels[0]; assert.equal(r.owner_name, '민지'); assert.equal(r.walker_name, '준호'); assert.equal(r.dogs, '콩이');
  s.setProfile(w, null, null, '준호2'); assert.equal(s.home(o).rels[0].walker_name, '준호2');
});

test('제3자·차단·정지 계정 차단', () => {
  const x = mk(); activate(x);
  assert.equal(code(() => x.s.proposeBooking(x.w2, x.rel, 'regular', t + 5 * H, t + 6 * H)), 'NOT_PARTY');
  x.s.setUserStatus(0, x.w, 'suspended', 'test');
  assert.equal(code(() => x.s.proposeBooking(x.o, x.rel, 'regular', t + 5 * H, t + 6 * H)), 'COUNTERPART_INACTIVE');
});

test('알림·프로필·지역필터·공고관리·분쟁·통계·활동내역', () => {
  const x = mk(); const { s, o, w, w2 } = x;
  assert.ok(s.notifs(o).some(n => n.msg.includes('새 신청')));          // apply → 보호자 알림
  assert.ok(s.notifs(w).some(n => n.msg.includes('승인')));              // decide → 산책친구 알림
  s.setProfile(o, '강남', '저녁'); s.setProfile(w, '강남', '평일 저녁', null, '반려견 산책 경험 있음'); s.setProfile(w2, '서초', '평일 저녁', null, '반려견 산책 경험 있음');
  assert.equal(s.listings(w, '강남').length, 1); assert.equal(s.listings(w2, '강남').length, 1);
  assert.equal(s.listings(w2, '마포').length, 0);
  s.setProfile(w2, '마포', '평일 저녁', null, '반려견 산책 경험 있음'); assert.equal(s.checkNearby(w2), 0);
  assert.ok(s.notifs(w2).some(n => n.msg.includes('주변에 열린 공고가 없어요')));
  s.readNotifs(o); assert.ok(s.notifs(o).every(n => n.read));
  // 공고 일시중지/재개/종료(최종)
  const lid = s.myListings(o)[0].id;
  s.setListingStatus(o, lid, 'paused'); assert.equal(s.listings(w).length, 0);
  s.setListingStatus(o, lid, 'open'); assert.equal(s.listings(w).length, 1);
  assert.equal(code(() => s.setListingStatus(w, lid, 'closed')), 'NOT_PARTY');
  s.setListingStatus(o, lid, 'closed'); assert.equal(code(() => s.setListingStatus(o, lid, 'open')), 'BAD_STATE');
  // 강아지 수정 → 재심사
  const dogId = s.home(o).dogs[0].id; s.editDog(o, dogId, '콩콩', '사람을 좋아함', '알레르기 없음', '하네스 필수'); assert.equal(s.home(o).dogs[0].status, 'review_pending');
  // 차단: 자기차단·중복
  assert.equal(code(() => s.block(o, o)), 'BAD_TARGET'); s.block(o, w2); s.block(o, w2);
  // 노쇼 → 분쟁 해결
  activate(x); const rel = x.rel;
  const b = s.proposeBooking(o, rel, 'regular', t + 24 * H, t + 25 * H); s.acceptBooking(w, b);
  t += 24 * H; s.reportNoShow(o, b); t -= 24 * H; assert.equal(s.stats().disputes, 1);
  assert.equal(code(() => s.resolveDispute(0, b, 'cancelled')), 'REASON_REQUIRED');
  s.resolveDispute(0, b, 'cancelled', '양측 진술 확인'); assert.equal(s.stats().disputes, 0);
  assert.equal(code(() => s.resolveDispute(0, b, 'completed', 'test')), 'BAD_STATE');
  assert.equal(s.activity(o).bookings.length >= 2, true);
  assert.equal(s.adminList().stats.users, 3);
});

test('긴급 신고 해제는 사고 전 관계 상태를 정확히 복원', () => {
  const x = mk();
  const rep = x.s.report(x.o, x.rel, 'urgent', '긴급 상황 설명');
  assert.equal(x.s.one('SELECT status FROM rels WHERE id=?', x.rel).status, 'paused_incident');
  x.s.resolveReport(0, rep, 'clear', '위험 없음 확인');
  assert.equal(x.s.one('SELECT status FROM rels WHERE id=?', x.rel).status, 'meet_pending');
});

test('정지 계정은 기존 예약을 시작할 수 없음', () => {
  const x = mk();
  const b = x.s.proposeBooking(x.o, x.rel, 'first', t + H, t + 2 * H, '구청 앞 광장'); x.s.acceptBooking(x.w, b);
  x.s.setUserStatus(0, x.o, 'suspended', 'test');
  assert.equal(code(() => x.s.startBooking(x.o, b)), 'ACCOUNT_SUSPENDED');
  assert.equal(x.s.one('SELECT status FROM bookings WHERE id=?', b).status, 'accepted');
});

test('승인 시 모집·반려견·신청자·차단 상태를 다시 검사', () => {
  const pending = () => {
    const s = svc(openDb(), () => t), o = s.signup('owner'), w = s.signup('walker');
    qualify(s, o, 'owner'); qualify(s, w, 'walker');
    const dog = addDog(s, o); s.reviewDog(0, dog, 'listed');
    const listing = s.createListing(o, dog, '평일 저녁', '성인·60분 동행'), app = s.apply(w, listing);
    return { s, o, w, dog, listing, app };
  };
  for (const [mutate, expected] of [
    [x => x.s.setListingStatus(x.o, x.listing, 'paused'), 'LISTING_CLOSED'],
    [x => x.s.editDog(x.o, x.dog, '콩콩', '사람을 좋아함', '건강함', '목줄 필수'), 'LISTING_CLOSED'],
    [x => x.s.setUserStatus(0, x.w, 'suspended', 'test'), 'ACCOUNT_SUSPENDED'],
    [x => x.s.run('UPDATE users SET setup_done=0 WHERE id=?', x.w), 'SETUP_INCOMPLETE'],
    [x => x.s.block(x.o, x.w), 'BLOCKED'],
  ]) {
    const x = pending(); mutate(x);
    assert.equal(code(() => x.s.decide(x.o, x.app, true)), expected);
    assert.equal(x.s.all('SELECT * FROM rels').length, 0);
  }
});

test('지난 일정 수락과 시작 전 노쇼 신고를 차단', () => {
  const old = t;
  try {
    const x = mk();
    const past = x.s.proposeBooking(x.o, x.rel, 'first', t + H, t + 2 * H, '구청 앞 광장');
    t += 3 * H;
    assert.equal(code(() => x.s.acceptBooking(x.w, past)), 'BAD_TIME');
    assert.equal(x.s.one('SELECT status FROM bookings WHERE id=?', past).status, 'proposed');

    const future = x.s.proposeBooking(x.o, x.rel, 'first', t + H, t + 2 * H, '구청 앞 광장'); x.s.acceptBooking(x.w, future);
    assert.equal(code(() => x.s.reportNoShow(x.o, future)), 'BAD_TIME');
    assert.equal(x.s.one('SELECT status FROM bookings WHERE id=?', future).status, 'accepted');
  } finally { t = old; }
});

test('도메인 상태와 관리자 신고 결과는 허용값만 저장', () => {
  const x = mk();
  assert.equal(code(() => x.s.setUserStatus(0, x.o, 'root')), 'BAD_STATE');
  assert.equal(code(() => x.s.reviewDog(0, x.dog, 'magic')), 'BAD_STATE');
  const rep = x.s.report(x.o, x.rel, 'standard', '일반 신고 설명');
  assert.equal(code(() => x.s.resolveReport(0, rep, 'other', '결정 사유')), 'BAD_STATE');
  assert.equal(x.s.one('SELECT status FROM reports WHERE id=?', rep).status, 'received');
});

test('직접 차단도 관계·미래 일정·변경 제안을 함께 종료', () => {
  const x = mk();
  const b = x.s.proposeBooking(x.o, x.rel, 'first', t + H, t + 2 * H, '구청 앞 광장'); x.s.acceptBooking(x.w, b);
  const q = x.s.requestReschedule(x.o, b, t + 3 * H, t + 4 * H);
  x.s.block(x.o, x.w);
  assert.equal(x.s.one('SELECT status FROM rels WHERE id=?', x.rel).status, 'blocked');
  assert.equal(x.s.one('SELECT status FROM bookings WHERE id=?', b).status, 'cancelled');
  assert.equal(x.s.one('SELECT status FROM resched WHERE id=?', q).status, 'cancelled');
  assert.equal(code(() => x.s.apply(x.w, x.lst)), 'BLOCKED');
});

test('직접 삽입된 단독·잘못된 종류 예약도 수락과 시작에서 차단', () => {
  const x = mk();
  for (const [kind, expected] of [['solo', 'SOLO_LOCKED'], ['unknown', 'BAD_KIND']]) {
    const proposed = Number(x.s.run('INSERT INTO bookings(rel_id,kind,start_at,end_at,status,proposer) VALUES(?,?,?,?,?,?)', x.rel, kind, t + H, t + 2 * H, 'proposed', x.o).lastInsertRowid);
    assert.equal(code(() => x.s.acceptBooking(x.w, proposed)), expected);
    assert.equal(x.s.one('SELECT status FROM bookings WHERE id=?', proposed).status, 'proposed');
    const accepted = Number(x.s.run('INSERT INTO bookings(rel_id,kind,start_at,end_at,status,proposer) VALUES(?,?,?,?,?,?)', x.rel, kind, t, t + H, 'accepted', x.o).lastInsertRowid);
    assert.equal(code(() => x.s.startBooking(x.w, accepted)), expected);
    assert.equal(x.s.one('SELECT status FROM bookings WHERE id=?', accepted).status, 'accepted');
  }
});

test('중첩 긴급 신고는 마지막 해제까지 중지하고 원래 상태로 복원', () => {
  const x = mk(), a = x.s.report(x.o, x.rel, 'urgent', '첫 신고'), b = x.s.report(x.w, x.rel, 'urgent', '둘째 신고');
  x.s.resolveReport(0, a, 'clear', '첫 신고 해제 사유');
  assert.equal(x.s.one('SELECT status FROM rels WHERE id=?', x.rel).status, 'paused_incident');
  x.s.resolveReport(0, b, 'clear', '둘째 신고 해제 사유');
  assert.equal(x.s.one('SELECT status FROM rels WHERE id=?', x.rel).status, 'meet_pending');
});

test('신고 제한 결정은 관계와 미래 일정·변경 제안을 함께 종료', () => {
  const x = mk();
  const b = x.s.proposeBooking(x.o, x.rel, 'first', t + H, t + 2 * H, '구청 앞 광장'); x.s.acceptBooking(x.w, b);
  const q = x.s.requestReschedule(x.o, b, t + 3 * H, t + 4 * H);
  const rep = x.s.report(x.o, x.rel, 'standard', '제한이 필요한 신고'); x.s.resolveReport(0, rep, 'restrict', '위반 근거 확인');
  assert.equal(x.s.one('SELECT status FROM rels WHERE id=?', x.rel).status, 'ended');
  assert.equal(x.s.one('SELECT status FROM bookings WHERE id=?', b).status, 'cancelled');
  assert.equal(x.s.one('SELECT status FROM resched WHERE id=?', q).status, 'cancelled');
});

test('필수 동의·안전교육·역할별 프로필이 없으면 설정 완료 불가', () => {
  const s = svc(openDb(), () => t), o = s.signup('owner'), w = s.signup('walker');
  assert.equal(code(() => s.completeSetup(o, '강남구', '평일 저녁', null, false, true)), 'SETUP_INCOMPLETE');
  assert.equal(code(() => s.completeSetup(o, '', '평일 저녁', null, true, true)), 'BAD_INFO');
  assert.equal(code(() => s.completeSetup(w, '강남구', '평일 저녁', '', true, true)), 'BAD_INFO');
  assert.equal(code(() => s.completeSetup(w, '강남구', '평일 저녁', '경험 있음', true, false)), 'SETUP_INCOMPLETE');
  assert.equal(s.home(o).user.setup_done, 0); assert.equal(s.home(w).user.setup_done, 0);
  assert.equal(code(() => s.registerDog(o, '콩이', '온순함', '건강함', '목줄 필수')), 'SETUP_INCOMPLETE');
});

test('자격 정보는 재방문에 재사용되고 실제 신원확인으로 표시하지 않음', () => {
  const s = svc(openDb(), () => t), w = s.signup('walker', '준호');
  s.completeSetup(w, '강남구', '주말 오전', '보호소 산책 봉사 1년', true, true);
  const first = s.home(w).user, again = s.home(w).user;
  assert.equal(first.setup_done, 1); assert.equal(first.region, '강남구'); assert.equal(first.time, '주말 오전');
  assert.equal(first.experience, '보호소 산책 봉사 1년'); assert.equal(first.safety_done, 1); assert.equal(first.consent_at, t);
  assert.equal(first.verification_status, 'demo_unverified'); assert.equal('identity_verified' in first, false);
  assert.deepEqual(again, first); assert.equal(s.one('SELECT COUNT(*) n FROM users').n, 1);
});

test('반려견 행동·건강·안전 정보와 관리자 심사 메모를 보존', () => {
  const s = svc(openDb(), () => t), o = s.signup('owner', '민지'); qualify(s, o, 'owner');
  const dog = s.registerDog(o, '콩이', '낯선 사람에게 천천히 접근', '슬개골 주의', '하네스와 이중 리드줄');
  s.reviewDog(0, dog, 'listed', '안전정보 확인 완료');
  const saved = s.home(o).dogs[0], admin = s.adminList().dogs[0];
  assert.deepEqual([saved.behavior, saved.health, saved.safety, saved.review_note], ['낯선 사람에게 천천히 접근', '슬개골 주의', '하네스와 이중 리드줄', '안전정보 확인 완료']);
  assert.equal(admin.review_note, '안전정보 확인 완료');
  s.editDog(o, dog, '콩콩', '사람을 좋아함', '약 복용 없음', '목줄 필수');
  const edited = s.home(o).dogs[0];
  assert.deepEqual([edited.status, edited.behavior, edited.health, edited.safety, edited.review_note], ['review_pending', '사람을 좋아함', '약 복용 없음', '목줄 필수', null]);
});

test('완료 프로필의 필수값을 지우면 설정 미완료로 돌아가 모든 신규 활동 차단', () => {
  const x = mk();
  x.s.setProfile(x.o, null, '평일 저녁', null);
  assert.equal(x.s.home(x.o).user.setup_done, 0);
  assert.equal(code(() => addDog(x.s, x.o, '새강아지')), 'SETUP_INCOMPLETE');
  assert.equal(code(() => x.s.proposeBooking(x.o, x.rel, 'first', t + H, t + 2 * H)), 'SETUP_INCOMPLETE');
  x.s.setProfile(x.w2, '강남구', '평일 저녁', null, null);
  assert.equal(x.s.home(x.w2).user.setup_done, 0);
  assert.equal(code(() => x.s.apply(x.w2, x.lst)), 'SETUP_INCOMPLETE');
});

test('안전자격 취소는 DB 재개방 때 복구되지 않음', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mung-qualification-')), file = join(dir, 'test.db');
  try {
    let db = openDb(file), s = svc(db, () => t), o = s.signup('owner'); qualify(s, o, 'owner');
    s.run('UPDATE users SET safety_done=0 WHERE id=?', o); db.close();
    db = openDb(file); s = svc(db, () => t);
    assert.equal(s.home(o).user.safety_done, 0);
    assert.equal(code(() => addDog(s, o)), 'SETUP_INCOMPLETE');
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('기존 승인 강아지의 안전정보가 비어 있으면 재심사·공고중지로 마이그레이션', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mung-dog-migration-')), file = join(dir, 'test.db');
  try {
    const legacy = new DatabaseSync(file);
    legacy.exec("CREATE TABLE dogs(id INTEGER PRIMARY KEY,owner_id INT,name TEXT,status TEXT); CREATE TABLE listings(id INTEGER PRIMARY KEY,dog_id INT,status TEXT); INSERT INTO dogs VALUES(1,1,'레거시','listed'); INSERT INTO listings VALUES(1,1,'open')");
    legacy.close();
    const db = openDb(file);
    assert.equal(db.prepare('SELECT status FROM dogs WHERE id=1').get().status, 'review_pending');
    assert.equal(db.prepare('SELECT status FROM listings WHERE id=1').get().status, 'paused');
    const tr = db.prepare("SELECT actor,detail FROM audit WHERE action='transition' ORDER BY id").all().map(r => ({ actor: r.actor, ...JSON.parse(r.detail) }));
    assert.deepEqual(tr, [
      { actor: 0, entity: 'listings', id: 1, from: 'open', to: 'paused', reason: 'migration_dog_info' },
      { actor: 0, entity: 'dogs', id: 1, from: 'listed', to: 'review_pending', reason: 'migration_dog_info' }]);
    db.close();
    const again = openDb(file); // 재개방 시 중복 기록 없음
    assert.equal(again.prepare("SELECT COUNT(*) n FROM audit WHERE action='transition'").get().n, 2);
    again.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('안전정보 컬럼이 이미 있어도 빈 값이면 재심사·공고중지', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mung-dog-migration2-')), file = join(dir, 'test.db');
  try {
    let db = openDb(file);
    db.exec("INSERT INTO dogs(id,owner_id,name,status,behavior,health,safety) VALUES(1,1,'빈칸','listed','',NULL,'  '),(2,1,'정상','listed','온순','건강','목줄')");
    db.exec("INSERT INTO listings(id,dog_id,status,available_time,conditions) VALUES(1,1,'open','평일','성인'),(2,2,'open','평일','성인')");
    db.close();
    db = openDb(file);
    assert.deepEqual(db.prepare('SELECT status FROM dogs ORDER BY id').all().map(r => r.status), ['review_pending', 'listed']);
    assert.deepEqual(db.prepare('SELECT status FROM listings ORDER BY id').all().map(r => r.status), ['paused', 'open']);
    const tr = db.prepare("SELECT actor,detail FROM audit WHERE action='transition' ORDER BY id").all().map(r => ({ actor: r.actor, ...JSON.parse(r.detail) }));
    assert.deepEqual(tr, [
      { actor: 0, entity: 'listings', id: 1, from: 'open', to: 'paused', reason: 'migration_dog_info' },
      { actor: 0, entity: 'dogs', id: 1, from: 'listed', to: 'review_pending', reason: 'migration_dog_info' }]);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('변경 제안 자동 만료는 원래 예약을 유지하고 양측에 알림', () => {
  const old = t, x = mk(); activate(x);
  const b = x.s.proposeBooking(x.o, x.rel, 'regular', t + 50 * H, t + 51 * H); x.s.acceptBooking(x.w, b);
  const q = x.s.requestReschedule(x.o, b, t + 60 * H, t + 61 * H), original = x.s.one('SELECT start_at FROM bookings WHERE id=?', b).start_at;
  try { t += 24 * H + 1; assert.equal(x.s.expireReschedules(), 1); } finally { t = old; }
  assert.equal(x.s.one('SELECT status FROM resched WHERE id=?', q).status, 'expired');
  const booking = x.s.one('SELECT status,start_at FROM bookings WHERE id=?', b); assert.equal(booking.status, 'accepted'); assert.equal(booking.start_at, original);
  assert.ok(x.s.notifs(x.o).some(n => n.msg.includes(`일정 #${b} 변경 제안 만료`)));
  assert.ok(x.s.notifs(x.w).some(n => n.msg.includes(`일정 #${b} 변경 제안 만료`)));
});

test('신청 자동 만료는 보호자와 산책 친구 모두에게 알림', () => {
  const old = t, x = mk(), app = x.s.apply(x.w2, x.lst);
  try { t += APP_TTL_MS + 1; assert.equal(x.s.expireApps(), 1); } finally { t = old; }
  assert.equal(x.s.one('SELECT status FROM applications WHERE id=?', app).status, 'expired');
  assert.ok(x.s.notifs(x.o).some(n => n.msg.includes(`신청 #${app} 응답 기한 만료`)));
  assert.ok(x.s.notifs(x.w2).some(n => n.msg.includes(`신청 #${app} 만료`)));
});

test('핵심 상태 전이는 감사 로그와 상대 알림을 남기고 민감정보는 감사에 넣지 않음', () => {
  const x = mk(), b = x.s.proposeBooking(x.o, x.rel, 'first', t + H, t + 2 * H, '공개 광장'); x.s.acceptBooking(x.w, b); x.s.cancelBooking(x.o, b);
  x.s.setListingStatus(x.o, x.lst, 'paused');
  x.s.reviewDog(0, x.dog, 'listed', '비공개 건강 메모 9382');
  const credentials = x.s.createCredentials(x.o);
  const actions = new Set(x.s.all('SELECT action FROM audit').map(a => a.action));
  for (const action of ['application_submit', 'application_approve', 'booking_propose', 'booking_accept', 'booking_cancel', 'listing_status', 'dog_review']) assert.ok(actions.has(action), action);
  const audit = JSON.stringify(x.s.all('SELECT * FROM audit'));
  assert.ok(audit.includes('비공개 건강 메모 9382')); // 관리자 검토 메모는 결정 사유로 감사에 남김
  assert.equal(audit.includes(credentials.accessCode), false); assert.equal(audit.includes(credentials.token), false);
  assert.ok(x.s.notifs(x.w).some(n => n.msg.includes(`일정 #${b} 취소됨`)));
});

test('신고 설명·조사·결정 사유와 긴급 임시조치 메타데이터를 보존', () => {
  const x = mk();
  assert.equal(code(() => x.s.report(x.o, x.rel, 'standard', '')), 'BAD_INFO');
  const rep = x.s.report(x.o, x.rel, 'urgent', '위협 상황 상세', '해당 관계만', '양측 확인 완료');
  let saved = x.s.one('SELECT * FROM reports WHERE id=?', rep);
  assert.deepEqual([saved.description, saved.temp_at, saved.temp_scope, saved.release_criteria], ['위협 상황 상세', t, '해당 관계만', '양측 확인 완료']);
  x.s.investigateReport(0, rep, '양측 진술 확인 중');
  saved = x.s.one('SELECT * FROM reports WHERE id=?', rep);
  assert.deepEqual([saved.status, saved.investigating_note], ['investigating', '양측 진술 확인 중']);
  assert.equal(code(() => x.s.resolveReport(0, rep, 'clear', '')), 'BAD_INFO');
  x.s.resolveReport(0, rep, 'clear', '위반 근거 없음');
  saved = x.s.one('SELECT * FROM reports WHERE id=?', rep);
  assert.deepEqual([saved.status, saved.decision_reason], ['resolved', '위반 근거 없음']);
  assert.equal(code(() => x.s.investigateReport(0, rep, '재조사')), 'BAD_STATE');
  assert.equal(code(() => x.s.resolveReport(0, rep, 'restrict', '재처리')), 'BAD_STATE');
});

test('공고는 시간·조건·정원이 필수이고 인증 목록과 공개 목록은 안전 정보만 노출', () => {
  const s = svc(openDb(), () => t), o = s.signup('owner', '민지'), w = s.signup('walker', '준호');
  qualify(s, o, 'owner'); qualify(s, w, 'walker');
  const dog = addDog(s, o); s.reviewDog(0, dog, 'listed', '내부 심사 메모');
  assert.equal(code(() => s.createListing(o, dog)), 'BAD_LISTING');
  assert.equal(code(() => s.createListing(o, dog, '평일 저녁', '성인', 0)), 'BAD_CAPACITY');
  assert.equal(code(() => s.createListing(o, dog, '평일 저녁', '성인', 11)), 'BAD_CAPACITY');
  const lid = s.createListing(o, dog, '평일 저녁', '성인·60분 동행', 2);
  assert.equal(s.listings(w, '강남구', '저녁', '60분')[0].id, lid);
  assert.equal(s.listings(w, '강남구', '주말', null).length, 0);
  const safe = s.listings(w)[0];
  assert.equal(safe.behavior.includes('천천히'), true); assert.equal(safe.safety, '목줄 필수');
  for (const privateKey of ['health', 'review_note', 'public_place']) assert.equal(privateKey in safe, false);
  const pub = s.publicListings('강남구', '평일', '성인')[0];
  assert.equal(pub.id, lid); assert.equal(pub.remaining, 2);
  for (const privateKey of ['dog_id', 'owner_id', 'owner_name', 'health', 'review_note', 'public_place']) assert.equal(privateKey in pub, false);
});

test('공고 정원 도달 시 원자적으로 마감하고 남은 신청을 거절해 초과 승인을 막음', () => {
  const s = svc(openDb(), () => t), o = s.signup('owner'), walkers = [s.signup('walker'), s.signup('walker'), s.signup('walker')];
  qualify(s, o, 'owner'); walkers.forEach(w => qualify(s, w, 'walker'));
  const dog = addDog(s, o); s.reviewDog(0, dog, 'listed');
  const lid = s.createListing(o, dog, '평일 저녁', '성인·60분 동행', 2);
  const apps = walkers.map(w => s.apply(w, lid));
  assert.ok(s.decide(o, apps[0], true));
  let listing = s.one('SELECT status,filled,capacity FROM listings WHERE id=?', lid);
  assert.deepEqual([listing.status, listing.filled, listing.capacity], ['open', 1, 2]);
  assert.ok(s.decide(o, apps[1], true));
  listing = s.one('SELECT status,filled,capacity FROM listings WHERE id=?', lid);
  assert.deepEqual([listing.status, listing.filled, listing.capacity], ['closed', 2, 2]);
  assert.equal(s.one('SELECT status FROM applications WHERE id=?', apps[2]).status, 'rejected');
  assert.ok(s.notifs(walkers[2]).some(n => n.msg.includes('모집 마감')));
  assert.equal(code(() => s.decide(o, apps[2], true)), 'BAD_STATE');
  assert.equal(s.one(`SELECT COUNT(*) n FROM applications WHERE listing_id=? AND status='approved'`, lid).n, 2);
});

test('첫 만남은 공개 장소가 필수이고 당사자 일정에만 저장됨', () => {
  const x = mk();
  assert.equal(code(() => x.s.proposeBooking(x.o, x.rel, 'first', t + H, t + 2 * H)), 'BAD_PLACE');
  const bid = x.s.proposeBooking(x.o, x.rel, 'first', t + H, t + 2 * H, '구청 앞 광장');
  assert.equal(x.s.one('SELECT public_place FROM bookings WHERE id=?', bid).public_place, '구청 앞 광장');
  assert.equal(x.s.home(x.o).bookings.find(b => b.id === bid).public_place, null);
  assert.equal(x.s.home(x.w).bookings.find(b => b.id === bid).public_place, null);
  x.s.acceptBooking(x.w, bid);
  assert.equal(x.s.home(x.o).bookings.find(b => b.id === bid).public_place, '구청 앞 광장');
  assert.equal(x.s.home(x.w).bookings.find(b => b.id === bid).public_place, '구청 앞 광장');
  assert.equal('public_place' in x.s.publicListings()[0], false);
});

test('진행 중 또는 완료 확인 중 산책이 있으면 회원 탈퇴를 원자적으로 거부', () => {
  for (const wanted of ['ongoing', 'completion_pending']) {
    const x = mk(), before = t;
    try {
      const bid = x.s.proposeBooking(x.o, x.rel, 'first', t + H, t + 2 * H, '구청 앞 광장'); x.s.acceptBooking(x.w, bid);
      t += H; x.s.startBooking(x.o, bid); if (wanted === 'completion_pending') x.s.endBooking(x.o, bid);
      x.s.createCredentials(x.o);
      assert.equal(code(() => x.s.withdrawAccount(x.o)), 'ACTIVE_BOOKING');
      assert.equal(x.s.user(x.o).status, 'active');
      assert.equal(x.s.one('SELECT status FROM bookings WHERE id=?', bid).status, wanted);
      assert.equal(x.s.one('SELECT status FROM rels WHERE id=?', x.rel).status, 'meet_pending');
      assert.equal(x.s.one('SELECT status FROM listings WHERE id=?', x.lst).status, 'open');
      assert.equal(x.s.one('SELECT COUNT(*) n FROM sessions WHERE uid=?', x.o).n, 1);
      assert.equal(x.s.one(`SELECT COUNT(*) n FROM audit WHERE actor=? AND action='account_withdraw'`, x.o).n, 0);
    } finally { t = before; }
  }
});

test('레거시 paused 공고는 필수 정보를 보완해야 다시 열 수 있음', () => {
  const s = svc(openDb(), () => t), o = s.signup('owner'); qualify(s, o, 'owner');
  const dog = addDog(s, o); s.reviewDog(0, dog, 'listed');
  const lid = Number(s.run(`INSERT INTO listings(dog_id,status,available_time,conditions,capacity,filled) VALUES(?,'paused',NULL,NULL,1,0)`, dog).lastInsertRowid);
  assert.equal(code(() => s.setListingStatus(o, lid, 'open')), 'BAD_LISTING');
  assert.equal(code(() => s.setListingStatus(o, lid, 'open', '평일 저녁', '성인', 11)), 'BAD_CAPACITY');
  s.setListingStatus(o, lid, 'open', '평일 저녁', '성인·60분 동행', 2);
  const listing = s.one('SELECT status,available_time,conditions,capacity FROM listings WHERE id=?', lid);
  assert.deepEqual([listing.status, listing.available_time, listing.conditions, listing.capacity], ['open', '평일 저녁', '성인·60분 동행', 2]);
});

test('회원 탈퇴는 세션을 폐기하고 공고·관계·예정 일정·신청을 종료하되 기록을 보존', () => {
  const x = mk(), creds = x.s.createCredentials(x.o);
  const pending = x.s.apply(x.w2, x.lst);
  const bid = x.s.proposeBooking(x.o, x.rel, 'first', t + H, t + 2 * H, '구청 앞 광장'); x.s.acceptBooking(x.w, bid);
  const q = x.s.requestReschedule(x.o, bid, t + 3 * H, t + 4 * H);
  x.s.withdrawAccount(x.o);
  assert.equal(x.s.user(x.o).status, 'withdrawn');
  assert.equal(x.s.one('SELECT status FROM listings WHERE id=?', x.lst).status, 'closed');
  assert.equal(x.s.one('SELECT status FROM rels WHERE id=?', x.rel).status, 'ended');
  assert.equal(x.s.one('SELECT status FROM bookings WHERE id=?', bid).status, 'cancelled');
  assert.equal(x.s.one('SELECT status FROM resched WHERE id=?', q).status, 'cancelled');
  assert.equal(x.s.one('SELECT status FROM applications WHERE id=?', pending).status, 'rejected');
  assert.equal(x.s.one('SELECT COUNT(*) n FROM sessions WHERE uid=?', x.o).n, 0);
  assert.equal(code(() => x.s.login(x.o, creds.accessCode)), 'AUTH_INVALID');
  assert.equal(x.s.one(`SELECT COUNT(*) n FROM audit WHERE actor=? AND action='account_withdraw'`, x.o).n, 1);
  assert.ok(x.s.one('SELECT * FROM applications WHERE id=?', x.app));
});

test('산책 친구 탈퇴는 대기 신청을 철회하고 보호자에게 알림', () => {
  const s = svc(openDb(), () => t), o = s.signup('owner'), w = s.signup('walker'); qualify(s, o, 'owner'); qualify(s, w, 'walker');
  const dog = addDog(s, o); s.reviewDog(0, dog, 'listed'); const lid = s.createListing(o, dog, '평일 저녁', '성인', 2), app = s.apply(w, lid);
  s.withdrawAccount(w);
  assert.equal(s.one('SELECT status FROM applications WHERE id=?', app).status, 'withdrawn');
  assert.ok(s.notifs(o).some(n => n.msg.includes('신청자 탈퇴')));
});

test('관리자 경로로는 탈퇴 상태를 만들 수 없고 탈퇴 사용자 상태도 바꿀 수 없음', () => {
  const x = mk();
  assert.equal(code(() => x.s.setUserStatus(0, x.w, 'withdrawn', '관리자 탈퇴')), 'BAD_STATE');
  x.s.withdrawAccount(x.w2);
  assert.equal(code(() => x.s.setUserStatus(0, x.w2, 'active', '복구')), 'BAD_STATE');
});

test('안전 정보가 빈 강아지는 승인 불가', () => {
  const x = mk(), d = addDog(x.s, x.o, '보리');
  x.s.run("UPDATE dogs SET behavior='' WHERE id=?", d);
  assert.equal(code(() => x.s.reviewDog(0, d, 'listed')), 'DOG_INFO_REQUIRED');
});

test('다른 반려견은 별도 관계, 같은 반려견 공고는 기존 관계 재사용', () => {
  const x = mk(), d2 = addDog(x.s, x.o, '보리'); x.s.reviewDog(0, d2, 'listed');
  const l2 = x.s.createListing(x.o, d2, '주말 오전', '성인', 10);
  assert.notEqual(x.s.decide(x.o, x.s.apply(x.w, l2), true), x.rel);
  assert.equal(x.s.all('SELECT id FROM rels WHERE owner_id=? AND walker_id=?', x.o, x.w).length, 2);
  x.s.setListingStatus(x.o,x.lst,'closed');
  const l3=x.s.createListing(x.o,x.dog,'평일','성인',1);
  assert.equal(x.s.decide(x.o,x.s.apply(x.w,l3),true),x.rel);
});

test('상태 전이 감사는 대상·이전·이후·사유를 기록', () => {
  const x = mk(), b = x.s.proposeBooking(x.o, x.rel, 'first', t + H, t + 2 * H, '공개 광장');
  x.s.cancelBooking(x.o, b);
  const rows = x.s.all("SELECT detail FROM audit WHERE action='transition'").map(r => JSON.parse(r.detail));
  const row = rows.find(r => r.entity === 'bookings' && r.id === b && r.to === 'cancelled');
  assert.ok(row && row.from === 'proposed' && row.reason, JSON.stringify(rows));
});

test('사용자·강아지·공고·신고 전이도 공통 감사 형식', () => {
  const x = mk();
  x.s.setUserStatus(0, x.w2, 'suspended', '운영 정책 위반');
  x.s.reviewDog(0, x.dog, 'paused', '재확인 필요'); // 공고는 reviewDog 연쇄로 paused
  assert.equal(x.s.one('SELECT status FROM listings WHERE id=?', x.lst).status, 'paused');
  x.s.reviewDog(0, x.dog, 'listed');
  assert.equal(x.s.one('SELECT status FROM listings WHERE id=?', x.lst).status, 'paused'); // 자동 재노출 없음
  const rep = x.s.report(x.w, x.rel, 'standard', '일반 신고 설명');
  x.s.investigateReport(0, rep, '조사 시작');
  x.s.resolveReport(0, rep, 'clear', '문제 없음');
  const rows = x.s.all("SELECT detail FROM audit WHERE action='transition'").map(r => JSON.parse(r.detail));
  const has = (entity, id, from, to) => assert.ok(rows.some(r => r.entity === entity && r.id === id && r.from === from && r.to === to && r.reason), entity + ' ' + JSON.stringify(rows));
  has('users', x.w2, 'active', 'suspended');
  has('dogs', x.dog, 'listed', 'paused');
  has('listings', x.lst, 'open', 'paused');
  has('reports', rep, 'investigating', 'resolved');
  assert.ok(rows.some(r => r.entity === 'reports' && r.id === rep && r.to === 'investigating'));
});

test('관리자 목록에 공고·일정 포함', () => {
  const x = mk(), b = x.s.proposeBooking(x.o, x.rel, 'first', t + H, t + 2 * H, '공개 광장');
  const a = x.s.adminList();
  assert.ok(a.listings.some(l => l.id === x.lst && l.dog_name === '콩이'));
  assert.ok(a.bookings.some(k => k.id === b && k.status === 'proposed'));
});
