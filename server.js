import http from 'node:http';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, svc } from './core.js';

const USER = 'soloConsent confirmHandoff completeSetup registerDog createListing apply withdrawApp decide proposeBooking acceptBooking cancelBooking reportNoShow startBooking endBooking confirmEnd requestReschedule respondReschedule firstMeetConsent endRelation report home block listings apps resched setProfile notifs readNotifs checkNearby editDog setListingStatus myListings activity withdrawAccount'.split(' ');
USER.push(...'setDogActivity createRequests requestBoard myRequests applyRequest withdrawRequestApp selectRequest cancelRequest weekSummary demoPlan setDemoPlan pilotMetrics demoInfo demoReviewDog demoAction exportDemo'.split(' '));
const ADMIN = 'reviewDog setUserStatus investigateReport resolveReport adminList resolveDispute stats resetAccess'.split(' ');
const send = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(body)); };
const tokenOf = req => String(req.headers.authorization || '').match(/^Bearer (\S+)$/)?.[1] || '';

export function createServer({ db = openDb(process.env.DB || 'mvp.db'), adminKey = process.env.ADMIN_KEY, now } = {}) {
  const s = svc(db, now);
  const timer = setInterval(() => { try { s.expireApps(); s.expireReschedules(); s.expireSessions(); } catch {} }, 60e3);
  timer.unref();

  const server = http.createServer((req, res) => {
    const path = req.url.split('?')[0];
    if (req.method === 'GET' && ['/', '/admin', '/classic', '/demo', '/demo-phone'].includes(path)) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      const page = path==='/demo'?'demo.html':path==='/'||path==='/demo-phone'?'index.html':'classic.html';
      return res.end(readFileSync(new URL('./'+page, import.meta.url)));
    }
    if (req.method !== 'POST' || !path.startsWith('/api/')) return send(res, 404, { code: 'NO_METHOD' });

    const chunks = []; let bytes = 0, big = false;
    req.on('data', c => {
      if (big) return;
      const b = Buffer.isBuffer(c) ? c : Buffer.from(c); // 문자열 청크도 바이트로 셈(한글 3바이트)
      bytes += b.length; chunks.push(b);
      if (bytes > 65536) { big = true; chunks.length = 0; send(res, 413, { code: 'TOO_LARGE' }); req.resume(); }
    }).on('end', async () => {
      if (big) return;
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        const m = path.slice(5), { args = [] } = raw ? JSON.parse(raw) : {};
        let out;
        if (m === 'signupPassword'||m==='loginPassword') out=await s[m](...args);
        else if (m === 'startDemo') out=s.startDemo(...args);
        else if (m === 'appPolicy') out=s.appPolicy();
        else if (m === 'signup') {
          const id = s.signup(...args), credentials = s.createCredentials(id);
          out = { id, ...credentials };
        } else if (m === 'login') {
          const id = Number(args[0]);
          out = { id, token: s.login(id, args[1]) };
        } else if (m === 'soloBook') out = s.soloBook(...args);
        else if (m === 'publicListings') out = s.publicListings(...args);
        else if (ADMIN.includes(m)) {
          if (!adminKey || req.headers['x-admin'] !== adminKey) return send(res, 403, { code: 'NOT_ADMIN' });
          out = s[m](0, ...args);
        } else {
          const token = tokenOf(req), uid = s.authenticate(token);
          if (m === 'logout') out = s.logout(token);
          else if (USER.includes(m)) out = s[m](uid, ...args);
          else return send(res, 404, { code: 'NO_METHOD' });
        }
        send(res, 200, { ok: out ?? null });
      } catch (e) {
        const status = ['AUTH_BUSY','AUTH_THROTTLED'].includes(e.code)?429:['AUTH_REQUIRED', 'AUTH_INVALID'].includes(e.code) ? 401 : e.code ? 400 : 500;
        send(res, status, { code: e.code || 'INTERNAL', msg: e.message });
      }
    });
  });
  server.service = s;
  server.on('close', () => clearInterval(timer));
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = process.env.PORT || 3000;
  createServer().listen(port, () => console.log('http://localhost:' + port));
}
