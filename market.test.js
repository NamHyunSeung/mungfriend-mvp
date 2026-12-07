import test from 'node:test';
import assert from 'node:assert/strict';
import {openDb,svc} from './core.js';
import {dayKey,dayStart,weekStart} from './market.js';
const DAY=86400e3,H=3600e3;
const error=(fn,expected)=>assert.throws(fn,e=>e.code===expected);
function fixture(){let time=Date.parse('2026-12-03T10:00:00+09:00');const db=openDb(),s=svc(db,()=>time),owner=s.startDemo('owner'),walker=s.startDemo('walker',owner.ticket),walker2=s.startDemo('walker2',owner.ticket);return {s,db,owner,walker,walker2,get time(){return time},set time(t){time=t}};}
const opts={kind:'solo',neighborhood:'중계동',place:'공원 입구',note:'안전한 산책'};
test('구조화 리포트는 필수값을 검증하고 시작·귀가 기록과 함께 양측에 보존',()=>{
 const x=fixture(),{s,owner,walker}=x,{first}=candidate(x),bid=s.selectRequest(owner.id,first.id);
 s.demoAction(owner.id,bid,'handoff');s.demoAction(walker.id,bid,'handoff');s.demoAction(walker.id,bid,'start');
 const before=s.home(owner.id).bookings.find(b=>b.id===bid);assert.ok(before.started_at);assert.equal(before.returned_at,null);
 for(const report of [{minutes:0,bowel:'1회',condition:'좋음'},{minutes:30,bowel:'',condition:'좋음'},{minutes:30,bowel:'1회',condition:'좋음',note:'x'.repeat(601)}]){
  error(()=>s.demoAction(walker.id,bid,'return',report),'REPORT_REQUIRED');assert.equal(s.one('SELECT status FROM bookings WHERE id=?',bid).status,'ongoing');
 }
 const report={minutes:35,bowel:'1회',condition:'평소와 같음',note:'공원 한 바퀴, 물을 마셨어요.'};
 s.demoAction(walker.id,bid,'return',report);
 const saved=s.home(owner.id).bookings.find(b=>b.id===bid);assert.deepEqual(JSON.parse(saved.walk_report_json),report);assert.ok(saved.returned_at>=saved.started_at);assert.match(saved.walk_report,/35분/);
 const rejected=s.myRequests(x.walker2.id).find(r=>r.booking_id===bid);assert.equal(rejected.walk_report_json,null);assert.equal(rejected.walk_report,null);assert.equal(rejected.started_at,null);
 s.confirmEnd(walker.id,bid,true);s.confirmEnd(owner.id,bid,true);
 assert.equal(s.home(walker.id).bookings.find(b=>b.id===bid).status,'completed');
 assert.deepEqual(JSON.parse(s.exportDemo(owner.id).requests.find(r=>r.booking_id===bid).walk_report_json),report);
});
test('일정 변경 수락 후 모집·주간 현황·재모집 시각을 함께 갱신하고 다른 요청과 충돌 차단',()=>{
 const x=fixture(),{s,owner}=x,{r,first}=candidate(x),bid=s.selectRequest(owner.id,first.id),walker=first.walker_id;
 const start=r.start_at+H;
 const q=s.requestReschedule(owner.id,bid,start,start+H);
 assert.equal(s.myRequests(owner.id).find(t=>t.id===r.id).start_at,r.start_at);
 assert.equal(s.respondReschedule(walker,q,true),'accepted');
 assert.equal(s.myRequests(owner.id).find(t=>t.id===r.id).start_at,start);
 const clash=s.myRequests(owner.id).find(t=>t.status==='open');
 const q2=s.requestReschedule(owner.id,bid,clash.start_at,clash.end_at);
 error(()=>s.respondReschedule(walker,q2,true),'CONFLICT');
 assert.equal(s.one('SELECT start_at FROM bookings WHERE id=?',bid).start_at,start);
 assert.equal(s.one('SELECT status FROM resched WHERE id=?',q2).status,'pending');
 s.cancelBooking(owner.id,bid);const reopened=s.myRequests(owner.id).find(t=>t.id===r.id);
 assert.equal(reopened.status,'open');assert.equal(reopened.start_at,start);
});
test('동네는 지역에 속해야 하고 지난 모집은 자동 만료되어 새 신청을 받지 않음',()=>{
 const x=fixture(),{s,owner}=x,{r}=candidate(x);
 const dog=s.home(owner.id).dogs[0].id,start=owner.week_start+8*DAY+10*H;
 error(()=>s.createRequests(owner.id,dog,[{start_at:start,end_at:start+H}],{...opts,neighborhood:'역삼동'}),'BAD_NEIGHBORHOOD');
 x.time=r.start_at+1;assert.equal(s.myRequests(owner.id).find(t=>t.id===r.id).status,'expired');
 assert.ok(!s.requestBoard(x.walker.id).some(t=>t.id===r.id));
});
function candidate(x){const r=x.s.myRequests(x.owner.id).find(r=>r.status==='open'&&r.candidates.length===2);return {r,first:r.candidates[0],second:r.candidates[1]};}

test('독립 시연 공간과 자격증명: 다른 방문자의 요청·심사·백업 접근 차단',()=>{
 const x=fixture(),{s,owner,walker}=x,other=s.startDemo('owner');
 assert.equal(s.myRequests(other.id).length,3);
 assert.equal(s.requestBoard(walker.id).some(r=>s.one('SELECT owner_id FROM walk_requests WHERE id=?',r.id).owner_id===other.id),false);
 const otherDog=s.home(other.id).dogs[0].id,otherReq=s.myRequests(other.id)[0];
 error(()=>s.demoReviewDog(owner.id,otherDog,'listed'),'DEMO_ONLY');error(()=>s.applyRequest(walker.id,otherReq.id),'NOT_PARTY');
 const ownBackup=s.exportDemo(owner.id);assert.equal(ownBackup.users.length,3);assert.ok(!JSON.stringify(ownBackup).includes('token'));assert.ok(!JSON.stringify(ownBackup).includes('access_hash'));
 const live=s.signup('walker','일반사용자');s.completeSetup(live,'노원구','평일 저녁','경험',true,true);
 error(()=>s.pilotMetrics(live),'DEMO_ONLY');error(()=>s.startDemo('owner','wrong-ticket'),'DEMO_EXPIRED');assert.deepEqual(s.appPolicy().real_solo_enabled,false);
});
test('여러 신청자 중 한 명을 선택하면 양측 일정 확정, 중복 선택·제3자 선택 차단',()=>{
 const x=fixture(),{s,owner,walker}=x,{r,first,second}=candidate(x);
 error(()=>s.selectRequest(walker.id,first.id),'NOT_PARTY');const bid=s.selectRequest(owner.id,first.id);
 assert.equal(s.one('SELECT status FROM bookings WHERE id=?',bid).status,'accepted');
 assert.equal(s.one('SELECT status FROM request_apps WHERE id=?',second.id).status,'not_selected');
 error(()=>s.selectRequest(owner.id,second.id),'REQUEST_CLOSED');
 const weekly=s.weekSummary(owner.id,dayKey(owner.week_start));assert.equal(weekly.requested,3);assert.equal(weekly.matched,2);
});
test('취소 후 같은 요청을 재모집하고 다른 친구 선택: 신청권 중복 차감 없음',()=>{
 const x=fixture(),{s,owner,walker2}=x,{r,first,second}=candidate(x),used=s.demoPlan(owner.id).used;
 const b1=s.selectRequest(owner.id,first.id);s.cancelBooking(owner.id,b1);
 let next=s.myRequests(owner.id).find(q=>q.id===r.id);assert.equal(next.status,'open');assert.equal(next.rematch_count,1);assert.equal(s.demoPlan(owner.id).used,used);
 s.applyRequest(walker2.id,r.id);const b2=s.selectRequest(owner.id,second.id);assert.notEqual(b1,b2);
 assert.equal(s.one('SELECT status FROM bookings WHERE id=?',b1).status,'cancelled');assert.equal(s.one('SELECT status FROM bookings WHERE id=?',b2).status,'accepted');
});
test('주 3회 생성은 원자적이며 중복·잘못된 시각·월 13회 한도를 서버에서 강제',()=>{
 const x=fixture(),{s,owner}=x,dog=s.home(owner.id).dogs[0].id,start=owner.week_start+8*DAY+10*H;
 const count=s.myRequests(owner.id).length;
 error(()=>s.createRequests(owner.id,dog,[{start_at:start,end_at:start+H},{start_at:start,end_at:start+H}],opts),'CONFLICT');assert.equal(s.myRequests(owner.id).length,count);
 error(()=>s.createRequests(owner.id,dog,[null],opts),'BAD_TIME');error(()=>s.createRequests(owner.id,dog,[{start_at:NaN,end_at:start}],opts),'BAD_TIME');
 for(let i=0;i<10;i++)s.createRequests(owner.id,dog,[{start_at:start+i*DAY,end_at:start+i*DAY+H}],opts);
 assert.equal(s.demoPlan(owner.id).remaining,0);error(()=>s.createRequests(owner.id,dog,[{start_at:start+20*DAY,end_at:start+20*DAY+H}],opts),'MONTHLY_LIMIT');
 const open=s.myRequests(owner.id).find(q=>q.status==='open');s.cancelRequest(owner.id,open.id);assert.equal(s.demoPlan(owner.id).remaining,1);
});
test('단독 자격·시간 충돌은 선택 순간 재검증하고 실패 시 요청과 신청 상태를 유지',()=>{
 const x=fixture(),{s,owner,walker}=x,{r,first}=candidate(x);
 const rel=s.one('SELECT id FROM rels WHERE owner_id=? AND walker_id=? AND dog_id=?',owner.id,walker.id,r.dog_id);
 s.soloConsent(walker.id,rel.id,false);error(()=>s.selectRequest(owner.id,first.id),'SOLO_LOCKED');
 assert.equal(s.one('SELECT status FROM walk_requests WHERE id=?',r.id).status,'open');
 s.soloConsent(walker.id,rel.id,true);
 const conflicting=s.proposeBooking(owner.id,rel.id,'solo',r.start_at,r.end_at,'공원');s.acceptBooking(walker.id,conflicting);
 error(()=>s.selectRequest(owner.id,first.id),'CONFLICT');assert.equal(s.one('SELECT status FROM request_apps WHERE id=?',first.id).status,'submitted');
});
test('공개 목록에 인계 장소·건강·소유자 식별정보를 노출하지 않고 날짜·지역·종류 필터 적용',()=>{
 const x=fixture(),{s,walker,owner}=x,rows=s.requestBoard(walker.id,{region:'노원구',neighborhood:'중계동',kind:'solo',activity:'walking',size:'small',date:dayKey(owner.week_start+18*H)});
 assert.equal(rows.length,1);for(const key of ['public_place','health','owner_id','demo_space'])assert.equal(key in rows[0],false);
 assert.equal(s.requestBoard(walker.id,{region:'다른구'}).length,0);
});
test('러닝은 보호자·반려견 적합성·친구 동의를 요구하며 동의 철회 후 시작 차단',()=>{
 const x=fixture(),{s,owner,walker}=x,dog=s.home(owner.id).dogs[0].id,slot={start_at:owner.week_start+8*DAY+10*H,end_at:owner.week_start+8*DAY+10.5*H},runOpts={...opts,activity:'running',runConsent:true};
 error(()=>s.createRequests(owner.id,dog,[slot],runOpts),'RUN_CONSENT_REQUIRED');s.setDogActivity(owner.id,dog,'small',true);
 const [id]=s.createRequests(owner.id,dog,[slot],runOpts);error(()=>s.applyRequest(walker.id,id),'RUN_CONSENT_REQUIRED');
 const a=s.applyRequest(walker.id,id,true),bid=s.selectRequest(owner.id,a);
 s.demoAction(owner.id,bid,'handoff');s.demoAction(walker.id,bid,'handoff');s.setDogActivity(owner.id,dog,'small',false);
 error(()=>s.demoAction(walker.id,bid,'start'),'RUN_CONSENT_REQUIRED');
});
test('시연 시간 이동도 양측 인계·권한·리포트·귀가 확인을 우회하지 않음',()=>{
 const x=fixture(),{s,owner,walker,walker2}=x,{first}=candidate(x),bid=s.selectRequest(owner.id,first.id);
 error(()=>s.demoAction(walker.id,bid,'start'),'HANDOFF_REQUIRED');error(()=>s.demoAction(walker2.id,bid,'handoff'),'DEMO_ONLY');
 s.demoAction(owner.id,bid,'handoff');s.demoAction(walker.id,bid,'handoff');s.demoAction(walker.id,bid,'start');
 error(()=>s.demoAction(walker.id,bid,'return',''),'REPORT_REQUIRED');s.demoAction(walker.id,bid,'return','배변 1회, 컨디션 양호');
 assert.equal(s.confirmEnd(walker.id,bid,true),'pending');assert.equal(s.confirmEnd(owner.id,bid,true),'completed');
 assert.equal(s.weekSummary(owner.id,dayKey(owner.week_start)).completed,1);
 const live=s.signup('walker','외부');error(()=>s.demoAction(live,bid,'start'),'DEMO_ONLY');
});
test('첫 동행도 일정별 모집으로 연결되고 별도 단독 전환 동의가 필요',()=>{
 const x=fixture(),{s,owner,walker}=x,dog=s.home(owner.id).dogs.find(d=>d.name==='보리').id;
 const [id]=s.createRequests(owner.id,dog,[{start_at:owner.week_start+DAY+12*H,end_at:owner.week_start+DAY+12.5*H}],{...opts,kind:'first'});
 const aid=s.applyRequest(walker.id,id),bid=s.selectRequest(owner.id,aid);
 s.demoAction(walker.id,bid,'start');s.demoAction(walker.id,bid,'return');s.confirmEnd(walker.id,bid,true);s.confirmEnd(owner.id,bid,true);
 const rel=s.one('SELECT rel_id FROM bookings WHERE id=?',bid).rel_id;
 s.firstMeetConsent(owner.id,rel,true);s.firstMeetConsent(walker.id,rel,true);assert.equal(s.soloConsent(owner.id,rel,true),'active_accompanied');assert.equal(s.soloConsent(walker.id,rel,true),'active_solo');
});
test('긴급 신고는 검토 상태로 유지하며 자동 재매칭하지 않음',()=>{
 const x=fixture(),{s,owner,walker}=x,{r,first}=candidate(x),bid=s.selectRequest(owner.id,first.id),rel=s.one('SELECT rel_id FROM bookings WHERE id=?',bid).rel_id;
 s.report(walker.id,rel,'urgent','위험 상황');const req=s.myRequests(owner.id).find(q=>q.id===r.id);assert.equal(req.status,'review');assert.equal(req.booking_status,'incident');
});
test('구독은 가상이며 활성화로 사용량이 초기화되지 않고 갱신·기간 말 해지를 분리',()=>{
 const x=fixture(),{s,owner,walker}=x;const used=s.demoPlan(owner.id).used;
 s.setDemoPlan(owner.id,'activate');assert.equal(s.demoPlan(owner.id).used,used);assert.equal(s.demoPlan(owner.id).real_payment,false);
 error(()=>s.setDemoPlan(owner.id,'renew'),'BAD_STATE');error(()=>s.setDemoPlan(walker.id,'activate'),'NOT_OWNER');s.setDemoPlan(owner.id,'cancel');assert.equal(s.demoPlan(owner.id).status,'cancel_at_end');
 x.time=Date.parse('2027-01-02T10:00:00+09:00');assert.equal(s.demoPlan(owner.id).status,'expired');s.setDemoPlan(owner.id,'renew');assert.equal(s.demoPlan(owner.id).status,'demo_active');assert.equal(s.demoPlan(owner.id).used,0);
});
test('KPI는 표본이 없으면 0% 대신 null, 실제 결제율과 갱신율을 꾸미지 않음',()=>{
 const x=fixture(),{s,owner,walker}=x;let m=s.pilotMetrics(owner.id);assert.equal(m.reach48.rate,null);assert.equal(m.retention4w.rate,null);assert.equal(m.real_payment_rate,null);assert.equal(m.real_renewal_rate,null);
 const r=s.myRequests(owner.id).find(q=>q.status==='open');s.run('UPDATE walk_requests SET created_at=?,first_applied_at=? WHERE id=?',x.time-3*DAY,x.time-2*DAY,r.id);
 s.run('INSERT INTO activity_days(uid,day,at) VALUES(?,?,?)',walker.id,dayKey(x.time-29*DAY),x.time-29*DAY);s.home(walker.id);
 m=s.pilotMetrics(owner.id);assert.equal(m.reach48.rate,1);assert.equal(m.retention4w.rate,1);assert.equal(m.sample_data,true);
});
test('KST 주간 경계와 날짜 검증',()=>{
 const t=Date.parse('2026-12-07T00:30:00+09:00');assert.equal(dayKey(weekStart(t)),'2026-12-07');assert.equal(dayStart('2026-12-07'),weekStart(t));error(()=>dayStart('2026-02-31'),'BAD_TIME');
});
