// 기존 텍스트 리포트는 그대로 받고 새 입력만 구조화한다.
export function prepareWalkReport(value) {
  if(typeof value==='string'&&value.trim()&&value.trim().length<=1000)return {text:value.trim(),json:null};
  const bad=()=>{throw Object.assign(new Error('REPORT_REQUIRED'),{code:'REPORT_REQUIRED'});};
  if(!value||typeof value!=='object'||Array.isArray(value))return bad();
  const {minutes,bowel,condition,note=''}=value;
  if(!Number.isInteger(minutes)||minutes<1||minutes>180||!['없음','1회','2회 이상'].includes(bowel)||!['좋음','평소와 같음','피곤해 보여요'].includes(condition)||typeof note!=='string'||note.trim().length>600)return bad();
  const report={minutes,bowel,condition,note:note.trim()||'특이사항 없음'};
  return {text:`산책 시간: ${minutes}분\n배변: ${bowel}\n컨디션: ${condition}\n특이사항: ${report.note}`,json:JSON.stringify(report)};
}
