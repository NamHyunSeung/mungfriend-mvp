// 시연용: node demo.mjs → demo.db 새로 만들고(6명·4장면) 서버 http://localhost:3002 실행. Ctrl+C로 종료.
// mvp.db(실데이터)는 건드리지 않음. 접근 코드는 실행마다 새로 생성 → demo-accounts.txt 참고.
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { openDb, svc } from './core.js';

const DIR = import.meta.dirname, DBP = join(DIR, 'demo.db'), PORT = '3002', KEY = 'demo-admin';
for (const x of ['', '-wal', '-shm']) rmSync(DBP + x, { force: true });
const db = openDb(DBP);
const H = 3600e3, D = 24 * H, NOW = Date.now();
let T = NOW - 10 * D;
const s = svc(db, () => T);
const out = [];
function user(role, name, note) {
  const id = s.signup(role, name);
  const { accessCode } = s.createCredentials(id);
  s.completeSetup(id, '강남구', role === 'owner' ? '평일 저녁' : '주말 오전', role === 'walker' ? '반려견 산책 3년' : null, true, true);
  out.push({ 역할: role === 'owner' ? '보호자' : '산책 친구', 이름: name, 번호: id, 접근코드: accessCode, 장면: note });
  return id;
}
const dog = (o, n, b, h, sf, ok = true) => { const d = s.registerDog(o, n, b, h, sf); if (ok) s.reviewDog(0, d, 'listed'); return d; };
const at = (dayOff, hour) => { const d = new Date(NOW + dayOff * D); d.setHours(hour, 0, 0, 0); return d.getTime(); };
function walk(o, w, bid, st, wOk = true) { T = st + 60e3; s.startBooking(w, bid); T += 25 * 60e3; s.endBooking(w, bid); s.confirmEnd(o, bid, true); s.confirmEnd(w, bid, wOk); T += H; }
function firstMeet(o, w, rel) {
  const st = T + H, bid = s.proposeBooking(o, rel, 'first', st, st + 30 * 60e3, '구청 앞 광장');
  s.acceptBooking(w, bid); walk(o, w, bid, st);
  s.firstMeetConsent(o, rel, true); s.firstMeetConsent(w, rel, true);
}

const o2 = user('owner', '이보호', '단독 산책 전환 완료 · 맡긴 산책');
const w2 = user('walker', '정산책', '이보호의 단독 산책 친구');
const o1 = user('owner', '김보호', '콩이 공고 신청 받음 · 두부 노쇼/분쟁');
const w3 = user('walker', '한산책', '김보호와 노쇼·분쟁 건');

// 이보호 + 정산책: 동행 산책 중
const bori = dog(o2, '보리', '사람 좋아함, 산책 때 흥분', '특이사항 없음', '하네스 필수');
const relB = s.decide(o2, s.apply(w2, s.createListing(o2, bori, '평일 저녁', '성인·30분 동행')), true);
firstMeet(o2, w2, relB);
T = NOW - 7 * D; const r1 = T + H; const bR1 = s.proposeBooking(w2, relB, 'regular', r1, r1 + 40 * 60e3); s.acceptBooking(o2, bR1); walk(o2, w2, bR1, r1);

// 김보호(두부) + 한산책: 노쇼 → 분쟁
T = NOW - 6 * D;
const dubu = dog(o1, '두부', '낯가림 있음, 천천히 적응', '슬개골 주의', '이중 리드줄');
const relD = s.decide(o1, s.apply(w3, s.createListing(o1, dubu, '주말 오전', '성인·30분 동행')), true);
firstMeet(o1, w3, relD);
T = NOW - 4 * D; const n1 = T + H; const bN = s.proposeBooking(o1, relD, 'regular', n1, n1 + 30 * 60e3); s.acceptBooking(w3, bN);
T = n1 + 20 * 60e3; s.reportNoShow(o1, bN);
T = NOW - 3 * D; const d1 = T + H; const bD = s.proposeBooking(o1, relD, 'regular', d1, d1 + 30 * 60e3); s.acceptBooking(w3, bD); walk(o1, w3, bD, d1, false);
s.report(o1, relD, 'standard', '산책 경로가 약속과 달랐어요');

// 현재: 내일 10시 확정, 모레 19시 수락 대기
T = NOW;
s.soloConsent(o2,relB,true); s.soloConsent(w2,relB,true);
const f1 = at(1, 10), bF1 = s.proposeBooking(o2, relB, 'solo', f1, f1 + 40 * 60e3,'구청 앞 광장'); s.acceptBooking(w2, bF1);
const f2 = at(2, 19); s.proposeBooking(w2, relB, 'solo', f2, f2 + 30 * 60e3,'구청 앞 광장');
// 김보호 콩이 공고 + 최산책 신청
const w1 = user('walker', '최산책', '김보호 콩이 공고에 신청함');
const kong = dog(o1, '콩이', '활발함, 다른 개 좋아함', '알레르기: 닭고기', '하네스·이중 리드줄');
s.apply(w1, s.createListing(o1, kong, '평일 저녁', '성인·30분 동행'));
// 박보호 몽이 심사 대기
const o3 = user('owner', '박보호', '강아지 몽이 심사 대기(운영자 승인용)');
dog(o3,'몽이', '겁 많음, 큰 소리에 놀람', '노령견, 천천히', '목줄 대신 하네스', false);
db.close?.();

const txt = [`시연 계정 (${new Date(NOW).toLocaleString('ko-KR')} 생성, 재실행하면 코드 바뀜)`, `주소 http://localhost:${PORT}  운영자 http://localhost:${PORT}/admin  운영자 키 ${KEY}`, '',
  ...out.map(r => `${r.번호}  ${r.이름}(${r.역할})  ${r.접근코드}  - ${r.장면}`)].join('\n');
writeFileSync(join(DIR, 'demo-accounts.txt'), txt + '\n');
console.log(txt + '\n\n종료: Ctrl+C\n');
spawn(process.execPath, ['server.js'], { cwd: DIR, stdio: 'inherit', env: { ...process.env, DB: DBP, ADMIN_KEY: KEY, PORT } })
  .on('exit', c => process.exit(c ?? 0));
