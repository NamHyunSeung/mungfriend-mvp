// 독립 DB·Edge로 새 시연 화면을 실제 입력 이벤트와 버튼 클릭으로 검증한다.
// 기존 브라우저 검사에서 CDP·스크린샷·반응형 검사만 재사용한다.
import {readFileSync} from 'node:fs';
let harness=readFileSync(new URL('./browser-check.mjs',import.meta.url),'utf8');
const begin=harness.indexOf('async function main() {'),end=harness.indexOf('const finish = code =>');
if(begin<0||end<begin)throw new Error('브라우저 검사 공통 코드 경계를 확인해주세요');
const setup=harness.slice(begin,harness.indexOf("  log('1. 가입 + 기본 설정');",begin));
const scenario=String.raw`
  async function tap(label){await click(label,false);await sleep(250);}
  async function role(value){await ev('document.querySelector(\'select[aria-label="시연 역할"]\').value='+J(value)+';document.querySelector(\'select[aria-label="시연 역할"]\').dispatchEvent(new Event("change",{bubbles:true}))');await until('document.querySelector(\'select[aria-label="시연 역할"]\')?.value==='+J(value),'역할 '+value);await sleep(300);}
  async function nav(label){await tap(label);await sleep(200);}
  async function set(selector,value){await until('!!document.querySelector('+J(selector)+')','입력칸 '+selector);await ev('document.querySelector('+J(selector)+').value='+J(value)+';document.querySelector('+J(selector)+').dispatchEvent(new Event("input",{bubbles:true}));document.querySelector('+J(selector)+').dispatchEvent(new Event("change",{bubbles:true}))');}
  log('1. 역할별 빠른 시연 시작');await go('/');await see('보호자로 시연 시작');await shot('새_서비스소개');await click('보호자로 시연 시작');await see('1 / 3회 확정');await shot('주3회_보호자홈');
  log('2. 신청자 2명 비교·선택');await nav('내 일정');await tap('신청한 친구 보기');await see('이수연님 선택');await see('박정호님 선택');await shot('신청자_비교');await click('이수연님 선택');await see('반려견 인계 확인');
  log('2-1. 시간 변경 제안과 상대 수락');await ev('[...document.querySelectorAll("details summary")].find(e=>e.textContent==="시간 변경 제안").parentElement.open=true');await set('details input[type="time"]','19:00');await click('시간 변경 요청');await see('상대 수락 대기');await role('walker');await nav('내 일정');await click('변경 수락');await role('owner');await nav('홈');await tap('상세 보기');await see('19:00');await shot('양측수락_일정변경');
  log('3. 취소 후 재모집');await click('일정 취소 · 다시 모집');await see('신청한 친구 선택');await shot('취소후_재모집');
  log('4. 다른 친구가 신청하고 보호자가 재선택');await role('walker2');await nav('산책 찾기');await tap('상세 보기');await click('이 산책 신청하기');await role('owner');await nav('내 일정');await tap('신청한 친구 보기');await click('박정호님 선택');await shot('다른친구_재확정');
  log('5. 양측 인계·산책 리포트·귀가');await click('반려견 인계 확인');await role('walker2');await nav('내 일정');await click('반려견 인수 확인');await click('산책 시연 시작');await set('textarea[placeholder="경로, 배변 여부, 반려견 컨디션과 특이사항"]','공원 한 바퀴, 배변 1회, 컨디션 양호');await shot('새_산책리포트');await click('귀가 및 리포트 제출');await click('보호자에게 인계 완료');await role('owner');await nav('내 일정');await click('반려견 인수 완료');await see('양측 확인 완료');await shot('새_귀가완료');
  log('6. 다음 주 월·수·금 요청 일괄 생성');await nav('홈');await tap('주 3회 산책 요청');await until('document.querySelector("dialog").open','요청 작성');const next=await ev('dateKey(session.week_start+7*DAY)');await set('dialog input[type="date"]',next);await shot('주3회_작성');await click('산책 모집 올리기');await nav('MY');await see('6회');await shot('시연구독_신청권');await click('기간 말 해지 시연');await see('기간 말 해지 예정');
  log('7. 첫 동행 모집과 양측 관계·단독 동의');await nav('홈');await tap('주 3회 산책 요청');await ev('document.querySelectorAll("dialog select")[0].value=[...document.querySelectorAll("dialog select")[0].options].find(o=>o.textContent==="보리").value;document.querySelectorAll("dialog select")[0].dispatchEvent(new Event("change",{bubbles:true}));document.querySelectorAll("dialog select")[1].value="first";document.querySelectorAll("dialog select")[1].dispatchEvent(new Event("change",{bubbles:true}))');await tap('하루 요청');await set('dialog input[type="date"]',next);await set('dialog input[type="time"]','10:00');await click('산책 모집 올리기');await role('walker');await nav('산책 찾기');await tap('첫 동행');await tap('상세 보기');await click('이 산책 신청하기');await role('owner');await nav('내 일정');await tap('신청한 친구 보기');await click('이수연님 선택');await click('동행 시연 시작');await click('동행 시연 종료');await click('동행 완료 확인');await role('walker');await nav('내 일정');await click('동행 완료 확인');await nav('친구');await click('계속 만날래요');await role('owner');await nav('친구');await click('계속 만날래요');await click('단독 시연 전환 동의');await role('walker');await nav('친구');await click('단독 시연 전환 동의');await shot('첫동행후_단독전환');
  log('8. 운영 지표·백업·큰 글씨');await role('operator');await see('파일럿 운영 시연');await see('미수집 · 결제 미연동');await shot('파일럿_운영지표');await nav('MY');await tap('큰 글씨');await shot('큰글씨_프로필');
  if(pageErrors.length)throw new Error('페이지 오류: '+pageErrors.join(' | '));
  log('SHOWCASE ALL PASS (격리된 시연·주3회·재매칭·첫동행·단독·신청권·반응형)');
}
`;
harness=(harness.slice(0,begin)+setup+scenario+harness.slice(end)).replace("BASE + (path==='/'?'/classic':path)","BASE + path");
await import('data:text/javascript;base64,'+Buffer.from(harness).toString('base64'));
