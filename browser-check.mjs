// 실제 화면 클릭으로 전체 흐름 점검: node browser-check.mjs
// 헤드리스 Edge(빈 포트, 임시 프로필) + 임시 DB 서버(빈 포트). 사용자 Edge·3000~3002는 건드리지 않음.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createNetServer } from 'node:net';

const EDGE = process.env.EDGE || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
// 빈 포트 받아오기(고정 포트 충돌 방지). 반환~사용 사이 경쟁은 로컬 점검용이라 감수.
const freePort = () => new Promise((res, rej) => { const s = createNetServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }).on('error', rej); });
const [CDP_PORT, PORT] = [await freePort(), await freePort()], KEY = 'bc-admin-key', BASE = `http://127.0.0.1:${PORT}`;
const dir = mkdtempSync(join(tmpdir(), 'mung-bc-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
let server, edge, ws, msgId = 0;
const pending = new Map(), pageErrors = [];

function cleanup() {
  try { ws?.close(); } catch {}
  try { edge?.kill(); } catch {}
  try { server?.kill(); } catch {}
}

async function cdp(method, params = {}) {
  const id = ++msgId;
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise((res, rej) => {
    const t = setTimeout(() => { pending.delete(id); rej(new Error('CDP 응답 시간 초과: ' + method)); }, 15000);
    pending.set(id, { res: v => { clearTimeout(t); res(v); }, rej: e => { clearTimeout(t); rej(e); } });
  });
}
async function ev(expr) {
  const r = await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error('eval: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  return r.result.value;
}
async function until(expr, what, ms = 10000) {
  for (const t = Date.now(); Date.now() - t < ms; await sleep(150)) if (await ev(expr)) return;
  throw new Error('시간 초과: ' + what + ' | 화면: ' + (await ev(`$('v').innerText.slice(0,300)`)));
}
const J = JSON.stringify;
const btn = t => `[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===${J(t)}&&!b.disabled)`;
async function click(text, okToast = true) {
  await until(`!!${btn(text)}`, `버튼 "${text}"`);
  await ev(`$('toast').className='';$('toast').textContent='';${btn(text)}.click()`);
  if (!okToast) return;
  await until(`$('toast').classList.contains('show')`, `"${text}" 결과 토스트`);
  const [bad, msg] = await ev(`[$('toast').classList.contains('bad'),$('toast').textContent]`);
  if (bad) throw new Error(`"${text}" 실패: ${msg}`);
  log(`  클릭 "${text}" → ${msg}`);
}
async function fill(ph, val) {
  const q = `document.querySelector('input[placeholder=${J(ph)}]')`;
  await until(`!!${q}`, `입력칸 "${ph}"`);
  await ev(`${q}.value=${J(String(val))}`);
}
async function tabTo(t) { await click(t, false); await until(`[...$('nav').children].some(b=>b.classList.contains('on')&&b.textContent==${J(t)})`, `탭 ${t}`); await sleep(300); }
async function go(path) {
  await cdp('Page.navigate', { url: BASE + (path==='/'?'/classic':path) });
  await until(`document.readyState=='complete'&&typeof $=='function'&&$('v').children.length>0`, '페이지 로드');
}
async function as(u) { // 사용자 전환: 토큰 심고 새로고침
  await go('/');
  await ev(u ? `localStorage.uid=${u.id};localStorage.token=${J(u.token)}` : `localStorage.clear()`);
  await go('/');
}
const log = (...a) => console.log(...a);
const SHOTS = process.env.SHOTS; // 설정 시 주요 화면 PNG 저장
let shotN = 0;
async function checkLayout(name) {
  for (const width of [320,390,768,1280]) {
    await cdp('Emulation.setDeviceMetricsOverride',{width,height:844,deviceScaleFactor:1,mobile:width<768});
    const problems=await ev(`(() => {
      const root=$('v'), main=document.querySelector('main'), nav=$('nav'), errors=[];
      const controls=[...root.querySelectorAll('input,select,textarea,button')].filter(e=>e.checkVisibility()).map(e=>({e,r:e.getBoundingClientRect()})).filter(x=>x.r.width&&x.r.height);
      const overlap=(a,b)=>Math.min(a.right,b.right)-Math.max(a.left,b.left)>2&&Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top)>2;
      const label=e=>e.getAttribute('aria-label')||e.placeholder||e.textContent.trim().slice(0,25)||e.tagName;
      if(main.scrollWidth>main.clientWidth+1)errors.push('가로 넘침');
      if(nav.children.length&&main.getBoundingClientRect().bottom>nav.getBoundingClientRect().top+1)errors.push('메뉴가 콘텐츠를 덮음');
      for(let i=0;i<controls.length;i++){
        const a=controls[i];
        if(a.r.left<-1||a.r.right>innerWidth+1)errors.push('화면 밖 입력/버튼: '+label(a.e));
        for(const b of controls.slice(i+1))if(!a.e.contains(b.e)&&!b.e.contains(a.e)&&overlap(a.r,b.r))errors.push('컨트롤 겹침: '+label(a.e)+' / '+label(b.e));
      }
      const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);let node;
      while(node=walker.nextNode()){
        if(!node.textContent.trim()||!node.parentElement.checkVisibility()||node.parentElement.closest('button,input,select,textarea,option'))continue;
        const range=document.createRange();range.selectNodeContents(node);
        for(const rect of range.getClientRects())if(rect.width&&rect.height)for(const c of controls)if(overlap(rect,c.r))errors.push('글자/컨트롤 겹침: '+node.textContent.trim().slice(0,25)+' / '+label(c.e));
      }
      return [...new Set(errors)].slice(0,8);
    })()`);
    if(problems.length)throw new Error('레이아웃 '+name+' '+width+'px: '+problems.join(' | '));
  }
  await cdp('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
}
async function shot(name) {
  await ev('document.fonts.ready.then(()=>true)');
  await checkLayout(name);
  if (!SHOTS) return;
  await sleep(400);
  const { data } = await cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
  mkdirSync(SHOTS, { recursive: true });
  writeFileSync(join(SHOTS, `${String(++shotN).padStart(2, '0')}-${name}.png`), Buffer.from(data, 'base64'));
}
const see = async (txt, what) => until(`$('v').innerText.includes(${J(txt)})`, what || `화면에 "${txt}"`);

async function signup(role, name) {
  await as(null);
  if (role === '보호자') await shot('가입');
  await fill('이름 또는 별명 (20자 이내)', name);
  const email=(role==='보호자'?'owner':'walker')+'@browser-test.example',password='Browser-test-password-2026';await fill('가입 이메일',email);await fill('비밀번호 · 12~128자',password);
  await click(role + '로 시작');
  const u = await ev(`({id:uid,token:tok})`);
  await fill('활동 지역 (예: 강남구)', '강남구');
  await fill('선호 시간 (예: 평일 저녁)', '평일 저녁');
  if (role === '산책 친구') await fill('반려견 산책 경험', '3년');
  await ev(`document.querySelectorAll('#v input[type=checkbox]').forEach(c=>c.checked=true)`);
  if (role === '보호자') await shot('기본설정');
  await click('설정 완료');
  if (role === '보호자') await shot('이메일가입_완료');
  log(`  ${role} #${u.id} 이메일 가입`);
  return {...u,email,password};
}

async function main() {
  server = spawn(process.execPath, ['server.js'], { env: { ...process.env, DB: join(dir, 'bc.db'), ADMIN_KEY: KEY, PORT }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((res, rej) => { server.stdout.on('data', d => String(d).includes('http') && res()); server.on('exit', c => rej(new Error('서버 종료 ' + c))); });
  edge = spawn(EDGE, ['--headless=new', `--remote-debugging-port=${CDP_PORT}`, '--remote-allow-origins=*', `--user-data-dir=${join(dir, 'edge')}`, '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: 'ignore' });
  let target;
  for (let i = 0; i < 50 && !target; i++, await sleep(200)) {
    try { target = (await (await fetch(`http://127.0.0.1:${CDP_PORT}/json`)).json()).find(t => t.type === 'page'); } catch {}
  }
  if (!target) throw new Error('Edge CDP 연결 실패');
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); }
    if (m.method === 'Runtime.exceptionThrown') pageErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
  };
  await cdp('Page.enable'); await cdp('Runtime.enable');
  await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: 'window.confirm=()=>true' });

  log('1. 가입 + 기본 설정');
  const owner = await signup('보호자', '보호자A');
  const walker = await signup('산책 친구', '산책B');

  log('2. 보호자: 강아지 등록');
  await as(owner); await tabTo('매칭');
  await fill('강아지 이름', '콩이');
  await fill('행동 특성 (예: 낯선 사람에게 천천히 적응)', '낯가림 있음');
  await fill('건강 정보 (예: 슬개골 주의)', '슬개골 주의');
  await fill('안전 주의사항 (예: 하네스·이중 리드줄)', '하네스 필수');
  await shot('강아지등록');
  await click('등록');

  log('3. 운영자: 강아지 심사 승인');
  await go('/admin');
  await fill('환경변수 ADMIN_KEY', KEY);
  await click('저장', false);
  await see('콩이', '심사 대기 강아지');
  await shot('운영자심사');
  await click('승인');

  log('4. 보호자: 공고 올리기');
  await as(owner); await tabTo('매칭');
  await fill('가능 시간 (예: 평일 저녁)', '평일 저녁');
  await fill('참여 조건 (예: 성인·60분 동행)', '성인·30분 동행');
  await click('공고 올리기');
  await shot('공고올림');

  log('5. 산책 친구: 신청');
  await as(walker); await tabTo('매칭');
  await shot('산책친구_공고목록');
  await click('신청하기');

  log('6. 보호자: 신청 승인 → 첫 만남 제안 (곧 시작)');
  await as(owner); await tabTo('매칭');
  await click('승인');
  await tabTo('관계');
  const start = Math.ceil((Date.now() + 10e3) / 60e3) * 60e3;
  await until(`!!document.querySelector('input[type=datetime-local]')`, '시간 입력');
  await ev(`document.querySelector('input[type=datetime-local]').value=loc(${start});document.querySelector('select[aria-label="산책 길이"]').value='30'`);
  await fill('공개된 첫 만남 장소 (예: 구청 앞 광장)', '구청 앞 광장');
  await shot('첫만남제안');
  await click('제안 보내기');

  log('7. 산책 친구: 수락');
  await as(walker); await tabTo('일정');
  await shot('일정_수락전');
  await click('수락');
  const wait = start - Date.now() + 1500;
  log(`  시작 시각까지 ${Math.round(wait / 1000)}초 대기`);
  await sleep(Math.max(0, wait));

  log('8. 산책 시작 → 종료 → 양쪽 완료 확인');
  await as(walker); await tabTo('일정');
  await click('산책 시작');
  await shot('산책중');
  await click('산책 종료');
  await shot('산책종료');
  await click('잘 끝났어요');
  await as(owner); await tabTo('일정');
  await click('잘 끝났어요');

  log('9. 양쪽 "계속 만날래요" → 정기 동행 시작');
  await tabTo('관계');
  await click('계속 만날래요');
  await as(walker); await tabTo('관계');
  await click('계속 만날래요');
  await see('적응 동행 중', '관계 상태 적응 동행 중');
  await shot('관계_동행중');

  log('10. 정기 산책 제안 → 수락 → 예외: 일정 취소');
  await click('제안 보내기');
  await as(owner); await tabTo('일정');
  await click('수락');
  await click('일정 취소');
  await until(`$('v').textContent.includes('취소됨')`, '취소 상태 표시 (지난 일정)');
  await shot('일정_취소후');

  log('11. 양측 단독 동의 → 단독 예약');
  await tabTo('관계'); await click('단독 산책에 동의');
  await as(walker); await tabTo('관계'); await click('단독 산책에 동의');
  await see('단독 산책 가능');
  await fill('공개된 첫 만남 장소 (예: 구청 앞 광장)', '공원 입구');
  const soloStart = Math.ceil((Date.now() + 10e3) / 60e3) * 60e3;
  await ev(`document.querySelector('input[type=datetime-local]').value=loc(${soloStart})`);
  await shot('단독산책_전환');
  await click('제안 보내기');
  await as(owner); await tabTo('일정'); await click('수락');
  await see('인계 확인:'); await shot('단독산책_인계대기');
  log('  단독 산책 시작 시각까지 대기');
  await sleep(Math.max(0,soloStart-Date.now()+1000));
  await click('반려견 인계 확인');
  await as(walker); await tabTo('일정'); await click('반려견 인수 확인'); await click('산책 시작');
  await until(`!!document.querySelector('textarea')`,'산책 리포트');
  await ev(`document.querySelector('textarea').value='공원 한 바퀴, 배변 1회, 컨디션 양호'`);
  await shot('단독산책_진행');
  await click('귀가 및 리포트 제출'); await click('보호자에게 인계 완료');
  await as(owner); await tabTo('일정'); await click('반려견 인수 완료');
  await tabTo('MY'); await see('단독 산책'); await shot('단독산책_완료');

  log('12. 로그아웃 → 이메일·비밀번호로 재로그인');
  await tabTo('MY');
  await shot('MY');
  await click('로그아웃', false);
  await fill('로그인 이메일',owner.email);
  await fill('로그인 비밀번호',owner.password);
  await click('다시 들어오기');
  await until(`[...$('nav').children].some(b=>b.textContent=='홈')`, '재로그인 후 홈');
  await shot('홈_재로그인');

  log('13. 계정 전환 → 최근 계정 버튼으로 산책 친구 전환 → 로그아웃 시 목록에서 빠짐');
  await tabTo('MY');
  await click('계정 전환');
  const wb = `산책B · 산책 친구 #${walker.id}`;
  await click(wb);
  await until(`$('me').textContent.includes('산책B')`, '전환 후 산책 친구 표시');
  await tabTo('MY');
  await click('로그아웃', false);
  await until(`!!${btn(`보호자A · 보호자 #${owner.id}`)}`, '최근 계정에 보호자 남음');
  if (await ev(`!!${btn(wb)}`)) throw new Error('로그아웃한 계정이 최근 계정에 남음');

  if (pageErrors.length) throw new Error('페이지 JS 에러: ' + pageErrors.join(' | '));
  log('ALL PASS (모든 단계 실제 버튼 클릭, api 직접 호출 없음)');
}

const finish = code => { cleanup(); setTimeout(() => { try { rmSync(dir, { recursive: true, force: true }); } catch {} process.exit(code); }, 800); };
setTimeout(() => { console.error('FAIL: 전체 5분 시간 초과'); finish(1); }, 5 * 60e3);
main().then(() => finish(0), e => { console.error('FAIL:', e.message); finish(1); });
