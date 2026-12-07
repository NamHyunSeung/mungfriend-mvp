import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';

const read = f => readFileSync(new URL(f, import.meta.url), 'utf8');

test('static: UI는 HTML 문자열 주입 안 씀', () => {
  const code = read('./index.html').replace(/\/\/.*$/gm, '');
  assert.doesNotMatch(code, /\.(innerHTML|outerHTML)\s*=|insertAdjacentHTML|document\.write/);
});

test('static: 시연·기존 화면의 JavaScript가 구문 오류 없이 로드됨',()=>{
  for(const file of ['./index.html','./classic.html','./demo.html']) new Script(read(file).match(/<script>([\s\S]*)<\/script>/)[1]);
});

test('static: npm 의존성 0', () => {
  const p = JSON.parse(read('./package.json'));
  assert.ok(!p.dependencies && !p.devDependencies && !p.optionalDependencies);
});

test('static: server는 body uid로 인증 안 함', () => {
  const s = read('./server.js');
  assert.doesNotMatch(s, /\buid\s*[:=]\s*(body|args|payload|req\.body)/);
  assert.doesNotMatch(s, /\.(uid|userId)\b/);
  assert.match(s, /uid = s\.authenticate\(token\)/);
});

test('static: 단독 산책 잠금 존재', () => {
  const c = read('./core.js');
  assert.match(c, /soloBook\(\) \{ deny\('SOLO_LOCKED'\)/);
  assert.match(read('./index.html'), /SOLO_LOCKED/);
});
