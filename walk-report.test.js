import test from 'node:test';
import assert from 'node:assert/strict';
import {prepareWalkReport} from './walk-report.js';
test('기존 자유 입력 리포트는 그대로 유지하고 빈 내용은 거절',()=>{
 assert.deepEqual(prepareWalkReport('  기존 리포트\n컨디션 양호  '),{text:'기존 리포트\n컨디션 양호',json:null});
 for(const v of [null,' ',[],false,'a'.repeat(1001)])assert.throws(()=>prepareWalkReport(v),e=>e.code==='REPORT_REQUIRED');
});
test('리포트의 시간·배변·컨디션은 허용값만 저장하고 특이사항은 기본값 제공',()=>{
 const report=prepareWalkReport({minutes:30,bowel:'없음',condition:'좋음',unexpected:'저장 안 함'});
 assert.deepEqual(JSON.parse(report.json),{minutes:30,bowel:'없음',condition:'좋음',note:'특이사항 없음'});
 for(const patch of [{minutes:181},{minutes:1.5},{minutes:'30'},{bowel:'많음'},{condition:'모름'},{note:{}}])assert.throws(()=>prepareWalkReport({minutes:30,bowel:'없음',condition:'좋음',...patch}),e=>e.code==='REPORT_REQUIRED');
});
