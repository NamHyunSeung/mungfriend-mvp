import {scrypt,randomBytes,timingSafeEqual} from 'node:crypto';
import {promisify} from 'node:util';
const derive=promisify(scrypt),options={N:65536,r:8,p:2,maxmem:80*1024*1024};
const fail=code=>{throw Object.assign(new Error(code),{code});};
let inFlight=0;
const key=async(password,salt)=>{if(inFlight>=2)fail('AUTH_BUSY');inFlight++;try{return await derive(password,salt,32,options);}finally{inFlight--;}};
const emailOf=value=>{if(typeof value!=='string'||value.length>254||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim()))fail('BAD_EMAIL');return value.trim().toLowerCase();};
const validPassword=value=>typeof value==='string'&&value.length>=12&&value.length<=128;
const dummySalt=randomBytes(16).toString('hex');
export function passwordAuth(s,issueSession,now){
 const attempts=new Map();
 const throttle=email=>{const at=now();for(const [k,v]of attempts)if(v.until<=at)attempts.delete(k);const old=attempts.get(email);if(old?.count>=5)fail('AUTH_THROTTLED');if(!old&&attempts.size>=1000)attempts.delete(attempts.keys().next().value);attempts.set(email,{count:(old?.count||0)+1,until:old?.until||at+15*60000});};
 return {
  async signupPassword(email,password,role,name){
   email=emailOf(email);if(!validPassword(password))fail('BAD_PASSWORD');if(!['owner','walker'].includes(role))fail('BAD_ROLE');if(typeof name!=='string'||!name.trim()||name.trim().length>20)fail('BAD_NAME');
   throttle(email);if(s.one('SELECT uid FROM password_accounts WHERE email=?',email))fail('EMAIL_IN_USE');
   const salt=randomBytes(16).toString('hex'),hash=(await key(password,salt)).toString('hex');
   return s.tx(()=>{if(s.one('SELECT uid FROM password_accounts WHERE email=?',email))fail('EMAIL_IN_USE');const id=s.signup(role,name);
    s.run('INSERT INTO password_accounts(uid,email,password_hash) VALUES(?,?,?)',id,email,`scrypt$${salt}$${hash}`);attempts.delete(email);return {id,token:issueSession(id)};
   });
  },
  async loginPassword(email,password){
   email=emailOf(email);if(typeof password!=='string'||password.length>128)fail('AUTH_INVALID');throttle(email);
   const account=s.one('SELECT a.*,u.status FROM password_accounts a JOIN users u ON u.id=a.uid WHERE a.email=?',email),parts=account?.password_hash.split('$');
   const actual=await key(password,parts?.[1]||dummySalt),expected=Buffer.from(parts?.[2]||'0'.repeat(64),'hex');
   if(!account||account.status==='withdrawn'||parts[0]!=='scrypt'||expected.length!==actual.length||!timingSafeEqual(actual,expected))fail('AUTH_INVALID');
   attempts.delete(email);return {id:account.uid,token:issueSession(account.uid)};
  }
 };
}
