import test from 'node:test';
import assert from 'node:assert/strict';
import {openDb,svc} from './core.js';
const password='산책 친구와 함께 걷는 비밀번호';
const rejects=(fn,code)=>assert.rejects(fn,e=>e.code===code);
test('이메일 가입·재로그인·로그아웃과 프로필 보존, 비밀번호 및 접근 코드 비노출',async()=>{
 const db=openDb(),s=svc(db),a=await s.signupPassword(' Person@Example.com ',password,'owner','보호자');
 assert.equal(s.authenticate(a.token),a.id);assert.equal(a.accessCode,undefined);
 s.completeSetup(a.id,'노원구','평일 저녁',null,true,true);s.registerDog(a.id,'새강아지','차분함','양호','이중 줄');
 const stored=s.one('SELECT * FROM password_accounts WHERE uid=?',a.id);assert.equal(stored.email,'person@example.com');assert.ok(!stored.password_hash.includes(password));
 assert.equal(s.user(a.id).access_hash,null);assert.equal(s.home(a.id).user.login_method,'password');assert.ok(!JSON.stringify(s.home(a.id)).includes(stored.password_hash));
 s.logout(a.token);assert.throws(()=>s.authenticate(a.token),e=>e.code==='AUTH_INVALID');
 const logged=await s.loginPassword('PERSON@example.com',password);assert.equal(logged.id,a.id);assert.equal(s.home(a.id).dogs[0].name,'새강아지');
 await rejects(()=>s.signupPassword('person@example.com',password,'walker','중복'),'EMAIL_IN_USE');
 assert.equal(s.one('SELECT COUNT(*) n FROM users').n,1);
 assert.throws(()=>s.resetAccess(0,a.id),e=>e.code==='PASSWORD_ACCOUNT');
 assert.throws(()=>s.login(a.id,password),e=>e.code==='AUTH_INVALID');
 s.withdrawAccount(a.id);await rejects(()=>s.loginPassword('person@example.com',password),'AUTH_INVALID');
});
test('없는 이메일·틀린 비밀번호는 같은 오류이며 실패 제한과 대기시간 적용',async()=>{
 let clock=1e12;const s=svc(openDb(),()=>clock);await s.signupPassword('valid@example.com',password,'walker','친구');
 await rejects(()=>s.loginPassword('valid@example.com','incorrect-password'),'AUTH_INVALID');await rejects(()=>s.loginPassword('missing@example.com','incorrect-password'),'AUTH_INVALID');
 for(let i=0;i<4;i++)await rejects(()=>s.loginPassword('valid@example.com','incorrect-password'),'AUTH_INVALID');
 await rejects(()=>s.loginPassword('valid@example.com',password),'AUTH_THROTTLED');clock+=15*60000+1;
 assert.ok((await s.loginPassword('valid@example.com',password)).token);
});
test('잘못된 가입 입력은 계정을 만들지 않고 동일 비밀번호도 다른 소금값으로 저장',async()=>{
 const s=svc(openDb());for(const [email,pw,role,name,code]of [['invalid',password,'owner','이름','BAD_EMAIL'],['a@example.com','short','owner','이름','BAD_PASSWORD'],['a@example.com',password,'admin','이름','BAD_ROLE'],['a@example.com',password,'owner','','BAD_NAME']])await rejects(()=>s.signupPassword(email,pw,role,name),code);
 assert.equal(s.one('SELECT COUNT(*) n FROM users').n,0);
 await s.signupPassword('a@example.com',password,'owner','가');await s.signupPassword('b@example.com',password,'walker','나');
 const rows=s.all('SELECT password_hash FROM password_accounts');assert.notEqual(rows[0].password_hash,rows[1].password_hash);
 const guest=s.startDemo('owner');assert.equal(s.home(guest.id).user.login_method,'guest');assert.equal(s.one('SELECT COUNT(*) n FROM password_accounts').n,2);
});
