import {readFileSync} from 'node:fs';
let harness=readFileSync(new URL('./browser-check.mjs',import.meta.url),'utf8');
const begin=harness.indexOf('async function main() {'),end=harness.indexOf('const finish = code =>');
const setup=harness.slice(begin,harness.indexOf("  log('1. 가입 + 기본 설정');",begin));
const scenario=String.raw`
  const frame=phone=>'document.querySelector('+J('#'+phone+' iframe')+').contentWindow';
  const section=phone=>frame(phone)+'.document.querySelector("#v")';
  async function visible(phone,phrase){await until(section(phone)+'?.innerText.includes('+J(phrase)+')',phone+'의 '+phrase);}
  async function press(phone,label){
   const button='[...'+section(phone)+'.querySelectorAll("button")].find(b=>b.textContent.trim()==='+J(label)+'&&!b.disabled)';
   await until('!!'+button,label);
   await ev(button+'.click()');
  }
  async function promptValue(phone,selector,value){
   const field=frame(phone)+'.document.querySelector('+J(selector)+')';
   await until('!!'+field,selector);
   await ev(field+'.value='+J(value)+';'+field+'.dispatchEvent(new Event("input",{bubbles:true}));'+field+'.dispatchEvent(new Event("change",{bubbles:true}))');
  }
  const launch=async(label)=>{
   await cdp('Page.navigate',{url:BASE+'/'});
   await until('[...document.querySelectorAll("button")].some(b=>b.textContent.trim()==='+J(label)+')',label);
   await ev('[...document.querySelectorAll("button")].find(b=>b.textContent.trim()==='+J(label)+').click()');
   await until('location.pathname==="/demo" && document.querySelectorAll("iframe").length===2','두 폰 열기');
  };
  await cdp('Emulation.setDeviceMetricsOverride',{width:1280,height:900,deviceScaleFactor:1,mobile:false});
  log('1. 친구로 시작하면 주폰에 친구, 상대폰에 보호자');await launch('산책 친구로 시연 시작');await visible('primary','내 동네 산책 찾기');await visible('partner','이 일정 이어서 보기');
  log('2. 보호자로 시작하고 역할·같은 일정 확인');await launch('보호자로 시연 시작');await visible('primary','이 일정 이어서 보기');await visible('partner','내 동네 산책 찾기');
  await until('document.querySelector("#primary select").value==="owner" && document.querySelector("#partner select").value==="walker"','독립 역할');
  const aligned=await ev('(()=>{const a=document.querySelector("#primary iframe").getBoundingClientRect(),b=document.querySelector("#partner iframe").getBoundingClientRect();return a.top===b.top&&a.right<b.left;})()');
  if(!aligned)throw new Error('데스크톱에서 두 폰이 나란히 보여야 합니다');
  await press('primary','이 일정 이어서 보기');await visible('partner','보호자 선택 대기');await press('primary','박정호님 선택');
  await until('document.querySelector("#partner select").value==="walker2"','선택한 친구가 상대폰에 열림');
  await visible('primary','반려견 인계 확인');await visible('partner','반려견 인수 확인');
  log('3. 양쪽 인계가 서로 반영되고 친구가 직접 리포트 작성');
  await press('primary','반려견 인계 확인');await visible('partner','보호자 완료');
  await press('partner','반려견 인수 확인');await visible('primary','친구 완료');
  await press('partner','산책 시연 시작');await visible('primary','산책 진행 중');
  await promptValue('partner','[data-report="minutes"]','35');
  for(const [label,value] of [['배변 *','1회'],['컨디션 *','좋음']]){
   const field='[...'+section('partner')+'.querySelectorAll("label")].find(l=>l.firstChild.textContent==='+J(label)+').querySelector("select")';
   await ev(field+'.value='+J(value)+';'+field+'.dispatchEvent(new Event("change",{bubbles:true}));');
  }
  await promptValue('partner','[data-report="note"]','두 폰에서 확인한 산책 기록');
  await press('partner','귀가 및 리포트 제출');await visible('primary','두 폰에서 확인한 산책 기록');
  await press('partner','보호자에게 인계 완료');await press('primary','반려견 인수 완료');
  await visible('primary','양측 확인 완료');await visible('partner','양측 확인 완료');
  await cdp('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
  await until('document.querySelector("#partner").getBoundingClientRect().top>document.querySelector("#primary").getBoundingClientRect().bottom && document.documentElement.scrollWidth===390','모바일 세로 배치');
  if(pageErrors.length)throw new Error(pageErrors.join(' | '));
  log('TWO PHONE DEMO PASS');
}
`;
harness=harness.slice(0,begin)+setup+scenario+harness.slice(end);
await import('data:text/javascript;base64,'+Buffer.from(harness).toString('base64'));
