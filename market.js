import { createHash, randomBytes } from 'node:crypto';

const DAY = 86400e3, KST = 9 * 3600e3;
const fail = code => { throw Object.assign(new Error(code), { code }); };
const clean = (v, max=200) => { if (typeof v !== 'string' || !v.trim() || v.trim().length>max) fail('BAD_INFO'); return v.trim(); };
const digest = v => createHash('sha256').update(String(v)).digest('hex');
export const AREAS={노원구:['중계동','상계동','공릉동'],강남구:['역삼동','삼성동','대치동'],서초구:['서초동','방배동','반포동']};
export const dayKey = ms => new Date(ms+KST).toISOString().slice(0,10);
export const dayStart = value => { if (!/^\d{4}-\d{2}-\d{2}$/.test(value||'')) fail('BAD_TIME'); const ms=Date.parse(value+'T00:00:00+09:00'); if (!Number.isFinite(ms)||dayKey(ms)!==value) fail('BAD_TIME'); return ms; };
export const weekStart = ms => { const d=new Date(ms+KST), day=(d.getUTCDay()+6)%7; return dayStart(dayKey(ms))-day*DAY; };
const monthWindow = ms => { const d=new Date(ms+KST); return [Date.UTC(d.getUTCFullYear(),d.getUTCMonth(),1)-KST,Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+1,1)-KST]; };

export function marketSchema(db) {
  const add = (t,n,type) => { if(!db.prepare(`PRAGMA table_info(${t})`).all().some(c=>c.name===n))db.exec(`ALTER TABLE ${t} ADD COLUMN ${n} ${type}`); };
  add('users','demo_space','TEXT'); add('dogs','size',"TEXT DEFAULT 'small'"); add('dogs','running_ok','INT DEFAULT 0'); add('bookings','request_id','INT');
  add('bookings','walk_report_json','TEXT');add('bookings','started_at','INT');add('bookings','returned_at','INT');
  db.exec(`
    CREATE TABLE IF NOT EXISTS walk_requests(id INTEGER PRIMARY KEY,owner_id INT NOT NULL,dog_id INT NOT NULL,region TEXT NOT NULL,neighborhood TEXT NOT NULL,start_at INT NOT NULL,end_at INT NOT NULL,kind TEXT NOT NULL,activity TEXT NOT NULL,public_place TEXT NOT NULL,note TEXT NOT NULL DEFAULT '',status TEXT NOT NULL DEFAULT 'open',created_at INT NOT NULL,first_applied_at INT,booking_id INT,rematch_count INT NOT NULL DEFAULT 0,demo_space TEXT);
    CREATE TABLE IF NOT EXISTS request_apps(id INTEGER PRIMARY KEY,request_id INT NOT NULL,walker_id INT NOT NULL,status TEXT NOT NULL DEFAULT 'submitted',applied_at INT NOT NULL,selected_at INT,booking_id INT,run_consent INT NOT NULL DEFAULT 0,UNIQUE(request_id,walker_id));
    CREATE TABLE IF NOT EXISTS demo_plans(uid INT PRIMARY KEY,status TEXT NOT NULL,period_start INT NOT NULL,period_end INT NOT NULL,activated_at INT NOT NULL);
    CREATE TABLE IF NOT EXISTS activity_days(uid INT NOT NULL,day TEXT NOT NULL,at INT NOT NULL,PRIMARY KEY(uid,day));
    CREATE TABLE IF NOT EXISTS demo_spaces(token_hash TEXT PRIMARY KEY,id TEXT UNIQUE NOT NULL,owner_uid INT,walker_uid INT,walker2_uid INT,week_start INT,created_at INT NOT NULL);
    CREATE INDEX IF NOT EXISTS request_time ON walk_requests(start_at,status);
    CREATE INDEX IF NOT EXISTS request_app_request ON request_apps(request_id,status);
  `);
}

export function extendMarket(s, now, atTime) {
  const {one,all,run,tx}=s, oldHome=s.home.bind(s), oldCancel=s.cancelBooking.bind(s),oldStart=s.startBooking.bind(s),oldRespond=s.respondReschedule.bind(s);
  const record = (actor, action, detail) => run('INSERT INTO audit(at,actor,action,detail) VALUES(?,?,?,?)',now(),actor,action,JSON.stringify(detail));
  const notify = (uid,msg) => run('INSERT INTO notifs(uid,at,msg,read) VALUES(?,?,?,0)',uid,now(),msg);
  const qualified = uid => { const u=s.user(uid); if(u.status!=='active')fail('ACCOUNT_'+u.status.toUpperCase()); if(!u.setup_done||!u.consent_at||!u.safety_done||!u.region||!u.time||(u.role==='walker'&&!u.experience))fail('SETUP_INCOMPLETE'); return u; };
  const dogOf = (uid,id) => { const d=one('SELECT * FROM dogs WHERE id=?',id); if(!d)fail('NO_DOG'); if(d.owner_id!==uid)fail('NOT_PARTY'); if(d.status!=='listed')fail('DOG_NOT_LISTED'); return d; };
  const pairBlocked = (a,b) => !!one('SELECT 1 FROM blocks WHERE (a=? AND b=?) OR (a=? AND b=?)',a,b,b,a);
  const sameSpace = (a,b) => (a.demo_space||null)===(b.demo_space||null);
  const relation = (o,w,d) => one("SELECT * FROM rels WHERE owner_id=? AND walker_id=? AND dog_id=? AND status NOT IN ('ended','blocked') ORDER BY id DESC LIMIT 1",o,w,d);
  const request = id => one('SELECT * FROM walk_requests WHERE id=?',id)??fail('NO_REQUEST');
  const own = (uid,id) => { const r=request(id); if(r.owner_id!==uid)fail('NOT_PARTY'); return r; };
  const appEligible = (uid,r,runConsent) => {
    const w=qualified(uid),o=qualified(r.owner_id),d=dogOf(o.id,r.dog_id);
    if(w.role!=='walker')fail('NOT_WALKER'); if(!sameSpace(w,o))fail('NOT_PARTY'); if(pairBlocked(w.id,o.id))fail('BLOCKED');
    const rel=relation(o.id,w.id,d.id);
    if(r.kind==='solo'&&(!rel||rel.status!=='active_solo'||!rel.solo_ok_owner||!rel.solo_ok_walker))fail('SOLO_LOCKED');
    if(r.kind==='regular'&&(!rel||!['active_accompanied','active_solo'].includes(rel.status)))fail('REL_STATE');
    if(r.kind==='first'&&rel&&rel.status!=='meet_pending')fail('REL_STATE');
    if(r.activity==='running'&&(!d.running_ok||runConsent!==true))fail('RUN_CONSENT_REQUIRED');
    return rel;
  };
  const sync = () => {
    for(const r of all("SELECT r.*,b.status booking_status,b.start_at booking_start,b.end_at booking_end FROM walk_requests r JOIN bookings b ON b.id=r.booking_id WHERE r.status='matched'")) {
      if(r.start_at!==r.booking_start||r.end_at!==r.booking_end){run('UPDATE walk_requests SET start_at=?,end_at=? WHERE id=?',r.booking_start,r.booking_end,r.id);r.start_at=r.booking_start;r.end_at=r.booking_end;}
      if(r.booking_status==='cancelled') {
        const o=s.user(r.owner_id),d=one('SELECT status FROM dogs WHERE id=?',r.dog_id);
        const next=r.start_at>now()&&o.status==='active'&&d?.status==='listed'?'open':'cancelled';
        run('UPDATE request_apps SET status=? WHERE request_id=? AND booking_id=?','cancelled',r.id,r.booking_id);
        run('UPDATE walk_requests SET status=?,booking_id=NULL,rematch_count=rematch_count+1 WHERE id=?',next,r.id);
        record(0,'request_rematch',{requestId:r.id,priorBooking:r.booking_id,status:next});
        notify(r.owner_id,next==='open'?'취소된 산책을 다시 모집해요. 다른 친구를 선택해주세요.':'산책 요청이 종료되었어요.');
      } else if(['incident','disputed','no_show_reported'].includes(r.booking_status)) {
        run("UPDATE walk_requests SET status='review' WHERE id=?",r.id);
      }
    }
    run("UPDATE request_apps SET status='expired' WHERE status='submitted' AND request_id IN (SELECT id FROM walk_requests WHERE status='open' AND start_at<=?)",now());
    run("UPDATE walk_requests SET status='expired' WHERE status='open' AND start_at<=?",now());
  };
  const plan = uid => {
    const u=s.user(uid); if(u.role!=='owner')return {status:'free_friend',limit:null,used:0,remaining:null,real_payment:false};
    const p=one('SELECT * FROM demo_plans WHERE uid=?',uid), window=monthWindow(now());
    const start=p&&p.period_end>now()?p.period_start:window[0],end=p&&p.period_end>now()?p.period_end:window[1];
    const used=one("SELECT COUNT(*) n FROM walk_requests WHERE owner_id=? AND created_at>=? AND created_at<? AND status!='cancelled'",uid,start,end).n;
    return {status:p?(p.period_end<=now()?'expired':p.status):'trial',limit:13,used,remaining:Math.max(0,13-used),period_start:start,period_end:end,price:19900,real_payment:false};
  };
  const assertQuota = (uid,count) => { const p=plan(uid); if(p.status==='expired')fail('DEMO_PLAN_ENDED'); if(count>p.remaining)fail('MONTHLY_LIMIT'); };
  const publicRow = r => ({id:r.id,name:r.name,region:r.region,neighborhood:r.neighborhood,start_at:r.start_at,end_at:r.end_at,kind:r.kind,activity:r.activity,note:r.note,status:r.status,size:r.size,behavior:r.behavior,safety:r.safety,candidate_count:r.candidate_count,rematch_count:r.rematch_count});
  return {
    home(uid) { const h=oldHome(uid); if(h.user.status==='active')run('INSERT OR IGNORE INTO activity_days(uid,day,at) VALUES(?,?,?)',uid,dayKey(now()),now()); return h; },
    appPolicy() { return {mode:'demonstration',real_solo_enabled:false,legal_verified:false,insurance_verified:false,real_payments:false,weekly_goal:3,monthly_limit:13}; },
    setDogActivity(uid,dogId,size,running) {
      return tx(()=>{const u=qualified(uid);if(u.role!=='owner')fail('NOT_OWNER'); const d=one('SELECT * FROM dogs WHERE id=?',dogId);if(!d||d.owner_id!==uid)fail('NOT_PARTY');if(!['small','medium','large'].includes(size)||typeof running!=='boolean')fail('BAD_INFO');run('UPDATE dogs SET size=?,running_ok=? WHERE id=?',size,running?1:0,dogId);record(uid,'dog_activity',{dogId,size,running});});
    },
    createRequests(uid,dogId,slots,options={}) {
      return tx(()=>{
        const u=qualified(uid);if(u.role!=='owner')fail('NOT_OWNER');const d=dogOf(uid,dogId);
        if(!Array.isArray(slots)||slots.length<1||slots.length>3)fail('BAD_SLOTS');assertQuota(uid,slots.length);
        if(!options||typeof options!=='object'||Array.isArray(options))fail('BAD_INFO');
        const {kind='solo',activity='walking'}=options;
        if(!['first','regular','solo'].includes(kind)||!['walking','running'].includes(activity))fail('BAD_KIND');
        if(activity==='running'&&(!d.running_ok||options.runConsent!==true))fail('RUN_CONSENT_REQUIRED');
        const neighborhood=clean(options.neighborhood,60),place=clean(options.place),note=typeof options.note==='string'?options.note.trim():'';
        if(AREAS[u.region]&&!AREAS[u.region].includes(neighborhood))fail('BAD_NEIGHBORHOOD');
        if(note.length>300)fail('BAD_INFO');
        const ids=[];
        for(const slot of slots) {
          if(!slot||typeof slot!=='object')fail('BAD_TIME');
          const start=slot.start_at,end=slot.end_at;
          if(!Number.isFinite(start)||!Number.isFinite(end)||start<=now()||end<=start||end-start>90*60000)fail('BAD_TIME');
          if(one("SELECT id FROM walk_requests WHERE dog_id=? AND status IN ('open','matched','review') AND start_at<? AND end_at>?",dogId,end,start))fail('CONFLICT');
          if(one("SELECT b.id FROM bookings b JOIN rels r ON r.id=b.rel_id WHERE r.dog_id=? AND b.status IN ('proposed','accepted','ongoing') AND b.start_at<? AND b.end_at>?",dogId,end,start))fail('CONFLICT');
          const id=Number(run('INSERT INTO walk_requests(owner_id,dog_id,region,neighborhood,start_at,end_at,kind,activity,public_place,note,created_at,demo_space) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',uid,dogId,u.region,neighborhood,start,end,kind,activity,place,note,now(),u.demo_space).lastInsertRowid);
          ids.push(id);record(uid,'request_create',{requestId:id,dogId,kind,activity});
        }
        return ids;
      });
    },
    requestBoard(uid,filters={}) {
      sync();const u=s.user(uid), f=filters||{};
      const from=f.date?dayStart(f.date):f.week?weekStart(dayStart(f.week)):now(),to=f.date?from+DAY:f.week?from+7*DAY:now()+90*DAY;
      const rows=all(`SELECT r.*,d.name,d.size,d.behavior,d.safety,(SELECT COUNT(*) FROM request_apps a WHERE a.request_id=r.id AND a.status='submitted') candidate_count FROM walk_requests r JOIN dogs d ON d.id=r.dog_id JOIN users o ON o.id=r.owner_id WHERE r.status='open' AND r.start_at>=? AND r.start_at<? AND d.status='listed' AND o.status='active' ORDER BY r.start_at,r.id`,from,to);
      return rows.filter(r=>(r.demo_space||null)===(u.demo_space||null)&&(!f.region||r.region===f.region)&&(!f.neighborhood||r.neighborhood===f.neighborhood)&&(!f.kind||r.kind===f.kind)&&(!f.activity||r.activity===f.activity)&&(!f.size||r.size===f.size)&&!pairBlocked(uid,r.owner_id)).map(r=>{
        const a=one('SELECT id,status FROM request_apps WHERE request_id=? AND walker_id=?',r.id,uid);
        let eligible=true,reason=null;
        if(u.role==='walker')try{appEligible(uid,r,true);}catch(e){eligible=false;reason=e.code;}
        return {...publicRow(r),own:r.owner_id===uid,application:a||null,eligible,eligibility_reason:reason};
      });
    },
    myRequests(uid) {
      sync();s.user(uid);
      return all(`SELECT DISTINCT r.*,d.name,d.size,b.status booking_status,b.walk_report,b.walk_report_json,b.started_at,b.returned_at,w.name walker_name FROM walk_requests r JOIN dogs d ON d.id=r.dog_id LEFT JOIN bookings b ON b.id=r.booking_id LEFT JOIN rels rel ON rel.id=b.rel_id LEFT JOIN users w ON w.id=rel.walker_id WHERE r.owner_id=? OR EXISTS(SELECT 1 FROM request_apps a WHERE a.request_id=r.id AND a.walker_id=?) ORDER BY r.start_at`,uid,uid).map(r=>{
        const isOwner=r.owner_id===uid;
        const candidates=all(`SELECT a.id,a.status,a.applied_at,a.selected_at,a.walker_id,u.name,u.region,u.time,u.experience,u.safety_done,(SELECT COUNT(*) FROM bookings b JOIN rels rel ON rel.id=b.rel_id WHERE rel.walker_id=a.walker_id AND rel.dog_id=? AND b.status='completed') together_count FROM request_apps a JOIN users u ON u.id=a.walker_id WHERE a.request_id=? ${isOwner?'':'AND a.walker_id=?'} ORDER BY a.applied_at`,r.dog_id,r.id,...(isOwner?[]:[uid]));
        const party=isOwner||candidates.some(a=>a.status==='selected');
        return {...r,public_place:party?r.public_place:null,walk_report:party?r.walk_report:null,walk_report_json:party?r.walk_report_json:null,started_at:party?r.started_at:null,returned_at:party?r.returned_at:null,candidates};
      });
    },
    applyRequest(uid,requestId,runConsent=false) {
      return tx(()=>{sync();const r=request(requestId);if(r.status!=='open'||r.start_at<=now())fail('REQUEST_CLOSED');appEligible(uid,r,runConsent);
        const old=one('SELECT * FROM request_apps WHERE request_id=? AND walker_id=?',r.id,uid);
        if(old&&['submitted','selected','cancelled'].includes(old.status))fail('DUPLICATE');
        run("INSERT INTO request_apps(request_id,walker_id,applied_at,run_consent) VALUES(?,?,?,?) ON CONFLICT(request_id,walker_id) DO UPDATE SET status='submitted',applied_at=excluded.applied_at,run_consent=excluded.run_consent",r.id,uid,now(),runConsent===true?1:0);
        run('UPDATE walk_requests SET first_applied_at=COALESCE(first_applied_at,?) WHERE id=?',now(),r.id);notify(r.owner_id,'산책 일정에 새 신청이 왔어요. 친구를 비교하고 선택해주세요.');record(uid,'request_apply',{requestId:r.id});
        return one('SELECT id FROM request_apps WHERE request_id=? AND walker_id=?',r.id,uid).id;
      });
    },
    withdrawRequestApp(uid,appId) {
      return tx(()=>{const a=one('SELECT * FROM request_apps WHERE id=?',appId)??fail('NO_APP');if(a.walker_id!==uid)fail('NOT_PARTY');if(a.status!=='submitted')fail('BAD_STATE');run("UPDATE request_apps SET status='withdrawn' WHERE id=?",appId);record(uid,'request_withdraw',{appId});notify(request(a.request_id).owner_id,'산책 신청 한 건이 철회됐어요.');});
    },
    selectRequest(uid,appId) {
      return tx(()=>{sync();qualified(uid);const a=one('SELECT * FROM request_apps WHERE id=?',appId)??fail('NO_APP'),r=own(uid,a.request_id);
        if(r.status!=='open'||r.start_at<=now()||a.status!=='submitted')fail('REQUEST_CLOSED');
        let rel=appEligible(a.walker_id,r,a.run_consent===1);
        if(!rel){const id=Number(run("INSERT INTO rels(owner_id,walker_id,dog_id,status) VALUES(?,?,?,'meet_pending')",uid,a.walker_id,r.dog_id).lastInsertRowid);rel=one('SELECT * FROM rels WHERE id=?',id);}
        // 신청은 이 시각의 참여 동의이며, 보호자의 선택으로 양측 수락을 확정한다.
        const bid=s.proposeBooking(uid,rel.id,r.kind,r.start_at,r.end_at,r.public_place);s.acceptBooking(a.walker_id,bid);
        run('UPDATE bookings SET request_id=? WHERE id=?',r.id,bid);
        run("UPDATE request_apps SET status='selected',selected_at=?,booking_id=? WHERE id=?",now(),bid,appId);
        for(const other of all("SELECT id,walker_id FROM request_apps WHERE request_id=? AND id!=? AND status='submitted'",r.id,appId)){run("UPDATE request_apps SET status='not_selected' WHERE id=?",other.id);notify(other.walker_id,'이번 산책은 다른 친구로 확정됐어요. 다음 모집에 참여해주세요.');}
        run("UPDATE walk_requests SET status='matched',booking_id=? WHERE id=?",bid,r.id);record(uid,'request_select',{requestId:r.id,appId,bid});notify(a.walker_id,'보호자가 선택했어요. 산책 일정이 확정됐습니다.');return bid;
      });
    },
    respondReschedule(uid,id,accept) {return tx(()=>{
      const result=oldRespond(uid,id,accept);
      if(result==='accepted'){
        const b=one('SELECT b.*,r.dog_id FROM resched q JOIN bookings b ON b.id=q.booking_id JOIN rels r ON r.id=b.rel_id WHERE q.id=?',id);
        if(b.request_id){
          if(b.end_at-b.start_at>90*60000)fail('BAD_TIME');
          if(one("SELECT id FROM walk_requests WHERE dog_id=? AND id!=? AND status IN ('open','matched','review') AND start_at<? AND end_at>?",b.dog_id,b.request_id,b.end_at,b.start_at))fail('CONFLICT');
        }
        sync();
      }
      return result;
    });},
    cancelBooking(uid,bid) { return tx(()=>{oldCancel(uid,bid);sync();}); },
    startBooking(uid,bid) { return tx(()=>{
      const r=one('SELECT r.*,d.running_ok FROM walk_requests r JOIN dogs d ON d.id=r.dog_id WHERE r.booking_id=?',bid);
      if(r?.activity==='running'&&(!r.running_ok||!one('SELECT id FROM request_apps WHERE booking_id=? AND run_consent=1',bid)))fail('RUN_CONSENT_REQUIRED');
      return oldStart(uid,bid);
    }); },
    cancelRequest(uid,id) {
      return tx(()=>{const r=own(uid,id);if(!['open','matched'].includes(r.status))fail('BAD_STATE');if(r.booking_id){const b=one('SELECT status FROM bookings WHERE id=?',r.booking_id);if(!['accepted','proposed'].includes(b?.status))fail('ACTIVE_BOOKING');}
        run("UPDATE walk_requests SET status='cancelled' WHERE id=?",id);if(r.booking_id)oldCancel(uid,r.booking_id);
        for(const a of all("SELECT walker_id FROM request_apps WHERE request_id=? AND status IN ('submitted','selected')",id))notify(a.walker_id,'보호자가 산책 요청을 취소했어요.');
        run("UPDATE request_apps SET status='cancelled' WHERE request_id=? AND status IN ('submitted','selected')",id);record(uid,'request_cancel',{requestId:id});
      });
    },
    weekSummary(uid,date=null) {
      sync();const u=s.user(uid),start=date?weekStart(dayStart(date)):weekStart(now()),end=start+7*DAY;
      const rows=this.myRequests(uid).filter(r=>r.start_at>=start&&r.start_at<end&&r.status!=='cancelled');
      const relevant=u.role==='owner'?rows:rows.filter(r=>r.candidates.some(a=>a.walker_id===uid&&a.status==='selected'));
      const matched=relevant.filter(r=>r.status==='matched'&&!['cancelled','incident','disputed','no_show_reported'].includes(r.booking_status)).length;
      return {start,end,goal:3,requested:relevant.length,matched,completed:relevant.filter(r=>r.booking_status==='completed').length,fill_rate:relevant.length?matched/relevant.length:null,days:Array.from({length:7},(_,i)=>({date:dayKey(start+i*DAY),requests:relevant.filter(r=>dayKey(r.start_at)===dayKey(start+i*DAY))}))};
    },
    demoPlan:plan,
    setDemoPlan(uid,action) {
      return tx(()=>{const u=qualified(uid);if(u.role!=='owner')fail('NOT_OWNER');const [start,end]=monthWindow(now()),old=one('SELECT * FROM demo_plans WHERE uid=?',uid);
        if(!['activate','renew','cancel'].includes(action))fail('BAD_INFO');
        if(action==='cancel'){if(!old||old.period_end<=now())fail('BAD_STATE');run("UPDATE demo_plans SET status='cancel_at_end' WHERE uid=?",uid);}
        else {if(action==='renew'&&old&&old.period_end>now())fail('BAD_STATE');run("INSERT INTO demo_plans(uid,status,period_start,period_end,activated_at) VALUES(?,'demo_active',?,?,?) ON CONFLICT(uid) DO UPDATE SET status='demo_active',period_start=excluded.period_start,period_end=excluded.period_end",uid,start,end,now());}
        record(uid,'demo_subscription',{action,realPayment:false});return plan(uid);
      });
    },
    pilotMetrics(uid) {
      const u=s.user(uid);if(!u.demo_space)fail('DEMO_ONLY');sync();
      const requests=all('SELECT r.*,b.status booking_status FROM walk_requests r LEFT JOIN bookings b ON b.id=r.booking_id WHERE r.demo_space=?',u.demo_space),users=all('SELECT id,role FROM users WHERE demo_space=?',u.demo_space);
      const ids=users.map(u=>u.id),visits=all('SELECT a.* FROM activity_days a JOIN users u ON u.id=a.uid WHERE u.demo_space=?',u.demo_space),mature=requests.filter(r=>r.created_at<=now()-2*DAY&&r.status!=='cancelled');
      const reached=mature.filter(r=>r.first_applied_at&&r.first_applied_at-r.created_at<=2*DAY).length;
      const selections=all('SELECT a.*,r.end_at FROM request_apps a JOIN walk_requests r ON r.id=a.request_id WHERE r.demo_space=? AND a.selected_at IS NOT NULL AND r.end_at<=?',u.demo_space,now());
      const done=selections.filter(a=>one("SELECT id FROM bookings WHERE id=? AND status='completed'",a.booking_id)).length;
      const walkers=users.filter(u=>u.role==='walker'),matureWalkers=walkers.filter(w=>visits.some(v=>v.uid===w.id&&v.at<=now()-28*DAY));
      const retained=matureWalkers.filter(w=>visits.some(v=>v.uid===w.id&&v.at>=now()-7*DAY)).length;
      return {sample_data:true,dau:new Set(visits.filter(v=>v.day===dayKey(now())).map(v=>v.uid)).size,mau:new Set(visits.filter(v=>v.at>=now()-30*DAY).map(v=>v.uid)).size,owners:users.filter(u=>u.role==='owner').length,friends:walkers.length,requests:requests.filter(r=>r.status!=='cancelled').length,reach48:{numerator:reached,denominator:mature.length,rate:mature.length?reached/mature.length:null},completion:{numerator:done,denominator:selections.length,rate:selections.length?done/selections.length:null},retention4w:{numerator:retained,denominator:matureWalkers.length,rate:matureWalkers.length?retained/matureWalkers.length:null},real_payment_rate:null,real_renewal_rate:null,active_demo_plans:all("SELECT p.uid FROM demo_plans p JOIN users u ON u.id=p.uid WHERE u.demo_space=? AND p.period_end>? AND p.status='demo_active'",u.demo_space,now()).length};
    },
    demoInfo(uid) {const u=s.user(uid);if(!u.demo_space)return null;const space=one('SELECT * FROM demo_spaces WHERE id=?',u.demo_space);return {week_start:space.week_start,roles:all('SELECT id,name,role FROM users WHERE demo_space=? ORDER BY id',u.demo_space),mode:'isolated_demo',real_solo_enabled:false};},
    demoReviewDog(uid,id,status) {const u=s.user(uid),d=one('SELECT d.*,u.demo_space FROM dogs d JOIN users u ON u.id=d.owner_id WHERE d.id=?',id);if(!u.demo_space||!d||d.demo_space!==u.demo_space)fail('DEMO_ONLY');if(!['listed','review_pending'].includes(status))fail('BAD_STATE');s.reviewDog(uid,id,status,status==='listed'?'시연 공간 내 심사 승인':null);},
    demoAction(uid,bid,action,report=null) {
      const u=s.user(uid),b=one('SELECT b.*,r.owner_id,r.walker_id FROM bookings b JOIN rels r ON r.id=b.rel_id WHERE b.id=?',bid)??fail('NO_BOOKING');
      if(!u.demo_space||![b.owner_id,b.walker_id].includes(uid)||s.user(b.owner_id).demo_space!==u.demo_space||s.user(b.walker_id).demo_space!==u.demo_space)fail('DEMO_ONLY');
      const v=atTime(()=>Math.max(now(),b.start_at+1000));
      if(action==='handoff')return v.confirmHandoff(uid,bid);
      if(action==='start')return v.startBooking(uid,bid);
      if(action==='return')return v.endBooking(uid,bid,report);
      fail('BAD_INFO');
    },
    exportDemo(uid) {
      const u=s.user(uid);if(!u.demo_space)fail('DEMO_ONLY');const users=all('SELECT id,name,role,region,time,experience FROM users WHERE demo_space=?',u.demo_space);
      return {format:'mungfriend-demo-1',exported_at:now(),notice:'시연용 자료입니다. 로그인 자격증명은 포함하지 않습니다.',users,requests:this.myRequests(one('SELECT owner_uid FROM demo_spaces WHERE id=?',u.demo_space).owner_uid),metrics:this.pilotMetrics(uid)};
    },
    startDemo(role='owner',ticket=null) {
      if(!['owner','walker','walker2'].includes(role))fail('BAD_ROLE');
      return tx(()=>{
        let space=ticket?one('SELECT * FROM demo_spaces WHERE token_hash=?',digest(ticket)):null;
        if(ticket&&!space)fail('DEMO_EXPIRED');
        if(!space){
          ticket=randomBytes(32).toString('base64url');const id=randomBytes(12).toString('hex');
          const owner=s.signup('owner','김민지'),walker=s.signup('walker','이수연'),walker2=s.signup('walker','박정호');
          for(const uid of [owner,walker,walker2]){run('UPDATE users SET demo_space=? WHERE id=?',id,uid);s.completeSetup(uid,'노원구',uid===walker2?'평일 저녁 18~21시':'평일 저녁 18~20시',uid===owner?null:uid===walker?'소형견 돌봄 3년 · 낯가리는 반려견과 천천히 걷는 산책을 선호해요.':'중형견 산책 2년 · 공원 산책과 활동적인 반려견에 익숙해요.',true,true);}
          const week=weekStart(now())+7*DAY;
          run('INSERT INTO demo_spaces(token_hash,id,owner_uid,walker_uid,walker2_uid,week_start,created_at) VALUES(?,?,?,?,?,?,?)',digest(ticket),id,owner,walker,walker2,week,now());
          const dog=s.registerDog(owner,'콩이','사람을 좋아하고 천천히 걸어요','특이사항 없음','하네스와 이중 리드줄 필수');s.reviewDog(0,dog,'listed','시연용 반려견');
          const dog2=s.registerDog(owner,'보리','처음에는 낯을 가려요','슬개골 주의','짧은 산책부터 시작해요');s.reviewDog(0,dog2,'listed','시연용 반려견');
          this.setDogActivity(owner,dog2,'medium',false);
          for(const w of [walker,walker2]){
            const rel=Number(run("INSERT INTO rels(owner_id,walker_id,dog_id,status,first_ok_owner,first_ok_walker,solo_ok_owner,solo_ok_walker) VALUES(?,?,?,'active_solo',1,1,1,1)",owner,w,dog).lastInsertRowid);
            const history=weekStart(now())-DAY+9*3600e3;
            run("INSERT INTO bookings(rel_id,kind,start_at,end_at,status,proposer,ok_owner,ok_walker,public_place) VALUES(?,'first',?,?,'completed',?,1,1,'중계근린공원 입구')",rel,history,history+.5*3600e3,owner);
          }
          run("INSERT INTO demo_plans(uid,status,period_start,period_end,activated_at) VALUES(?,'demo_active',?,?,?)",owner,...monthWindow(now()),now());
          const ids=this.createRequests(owner,dog,[0,2,4].map(d=>({start_at:week+d*DAY+18*3600e3,end_at:week+d*DAY+18.5*3600e3})),{kind:'solo',neighborhood:'중계동',place:'중계근린공원 입구',note:'30분 천천히 걸어요. 하네스를 준비해둘게요.'});
          this.applyRequest(walker,ids[0]);this.applyRequest(walker2,ids[0]);
          const a=this.applyRequest(walker,ids[1]);this.selectRequest(owner,a);this.applyRequest(walker2,ids[2]);
          run('INSERT OR IGNORE INTO activity_days(uid,day,at) VALUES(?,?,?)',owner,dayKey(now()),now());
          space=one('SELECT * FROM demo_spaces WHERE id=?',id);
        }
        const uid=space[role==='owner'?'owner_uid':role==='walker'?'walker_uid':'walker2_uid'];
        // 역할 전환마다 새 세션을 발급하며 실제 계정이나 관리자 키를 공유하지 않는다.
        const c=s.createCredentials(uid);return {id:uid,token:c.token,ticket,role,name:s.user(uid).name,week_start:space.week_start};
      });
    },
  };
}
