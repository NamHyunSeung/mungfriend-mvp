import {readFileSync} from 'node:fs';
let harness=readFileSync(new URL('./browser-check.mjs',import.meta.url),'utf8');
const begin=harness.indexOf('async function main() {'),end=harness.indexOf('const finish = code =>');
const setup=harness.slice(begin,harness.indexOf("  log('1. 가입 + 기본 설정');",begin));
const scenario=String.raw`
 async function tap(text){await click(text,false);await sleep(250);}
 async function set(selector,value){await until('!!document.querySelector('+J(selector)+')','입력 '+selector);await ev('document.querySelector('+J(selector)+').value='+J(value)+';document.querySelector('+J(selector)+').dispatchEvent(new Event("input",{bubbles:true}));document.querySelector('+J(selector)+').dispatchEvent(new Event("change",{bubbles:true}))');}
 const email='member@auth-browser.example',password='Browser-auth-password-2026';
 log('1. 회원가입·비밀번호 확인');await go('/');await see('이메일로 로그인');await see('게스트로 체험하기');await tap('회원가입');await set('dialog input[name="name"]','산책회원');await set('dialog input[name="email"]',email);await set('dialog input[name="password"]',password);await set('dialog input[name="password-confirm"]','different-password');await tap('계정 만들기');await until('document.querySelector("dialog").innerText.includes("비밀번호 확인이 일치하지 않아요.")','확인 불일치');await set('dialog input[name="password-confirm"]',password);await shot('회원가입');await click('계정 만들기');await see('기본 프로필을 완성해주세요');const uid=await ev('session.id');
 log('2. 필수 설정과 자기 프로필');await click('프로필 완성하고 시작',false);await until('$("toast").textContent.includes("기본 프로필과 안전 안내")','안전 확인 필수');await ev('document.querySelectorAll("#v input[type=checkbox]").forEach(c=>c.click())');await click('프로필 완성하고 시작');await tap('MY');await see(email);await see('이메일 회원');await shot('회원_프로필');if(await ev('Object.values(localStorage).some(v=>v.includes('+J(password)+'))'))throw new Error('비밀번호가 브라우저 저장소에 남음');
 log('3. 로그아웃·오입력·이메일 재로그인');await click('로그아웃',false);await see('이메일로 로그인');await tap('이메일로 로그인');await set('dialog input[name="email"]',email);await set('dialog input[name="password"]','incorrect-password');await tap('로그인');await until('document.querySelector("dialog").innerText.includes("이메일 또는 비밀번호가 올바르지 않아요.")','로그인 오류');await set('dialog input[name="password"]',password);await click('로그인');await until('session.id==='+uid,'같은 계정 복원');await tap('MY');await see(email);
 log('4. 기존 관리 화면과 세션 연결');await go('/classic');await tap('MY');await see('산책회원');await go('/');await tap('MY');await see(email);await click('로그아웃',false);await tap('이메일로 로그인');await shot('이메일_로그인');
 log('5. 로그인 화면에서 게스트 대안');await click('게스트로 둘러보기');await see('1 / 3회 확정');await tap('MY');await see('게스트 체험');await shot('게스트_프로필');if(await ev('session.id==='+uid))throw new Error('게스트가 회원 계정을 재사용함');
 if(pageErrors.length)throw new Error(pageErrors.join(' | '));log('AUTH ALL PASS (이메일 가입·로그인·설정·회원/게스트 분리·반응형)');
}
`;
harness=(harness.slice(0,begin)+setup+scenario+harness.slice(end)).replace("BASE + (path==='/'?'/classic':path)","BASE + path");
await import('data:text/javascript;base64,'+Buffer.from(harness).toString('base64'));
