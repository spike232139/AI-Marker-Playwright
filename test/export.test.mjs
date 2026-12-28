import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {enrichStudents,exportHistory} from '../src/export.mjs';
test('导出按答卷匹配学生、保留零分分项、核对审计、CSV文本安全及HTML依据',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'marker-export-'));
  try {
    const log=path.join(root,'events.jsonl');fs.writeFileSync(log,JSON.stringify({type:'network-response',body:{code:200,data:{topicInfo:{detail:{scanRecordId:'scan',markingPaperId:'paper',userCode:'00123',classId:'class'},item:{userId:'student'}}}}}));
    const record={id:'r',resolutionAudit:[{outcome:'submitted',at:'2026-12-13T00:00:00.000Z',source:'web',note:'已核对'}],snapshot:{networkTopic:{scanRecordId:'scan',markingPaperId:'paper'}},result:{score:0,studentAnswer:'=1+1',comment:'<script>bad</script>',scoringDetails:[{label:'第一空',score:0,reason:'未作答'}],dualEval:{a:{score:2,comment:'主评依据'},b:{score:0,comment:'复评依据'}}}};
    const rows=enrichStudents([record,{...record,id:'other',snapshot:{networkTopic:{scanRecordId:'other',markingPaperId:'paper'}}}],log);
    assert.equal(rows[0].student.userCode,'00123');assert.equal(rows[1].student,null);
    const csv=path.join(root,'a.csv');exportHistory(rows,csv);const text=fs.readFileSync(csv,'utf8');assert.match(text,/第一空得分/);assert.match(text,/"0"/);assert.match(text,/"'=1\+1"/);assert.match(text,/未保存学生标识/);assert.match(text,/提交核对时间/);assert.match(text,/已核对/);
    const html=path.join(root,'a.html');exportHistory(rows,html);const body=fs.readFileSync(html,'utf8');assert.match(body,/主评依据/);assert.match(body,/复评依据/);assert.match(body,/提交核对：submitted/);assert.ok(!body.includes('<script>bad</script>'));
  } finally {fs.rmSync(root,{recursive:true,force:true});}
});

test('CSV 模型总分兼容缺少 rawScore 的人工改分旧记录并保留零分', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'marker-export-scores-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const records = [
    { id: 'legacy', originalResult: { score: 6 }, result: { score: 8 } },
    { id: 'legacy-zero', originalResult: { score: 0 }, result: { score: 2 } },
    { id: 'raw-score', originalResult: { score: 6 }, result: { rawScore: 0, score: 8 } },
    { id: 'single', result: { score: 3 } }
  ];
  const file = path.join(root, 'scores.csv');
  exportHistory(records, file);
  const [header, ...rows] = fs.readFileSync(file, 'utf8').replace(/^\ufeff/, '').split('\r\n').map(line => line.split(','));
  const modelColumn = header.indexOf('"模型总分"');
  const finalColumn = header.indexOf('"最终分数"');
  assert.ok(modelColumn >= 0);
  assert.ok(finalColumn >= 0);
  assert.deepEqual(rows.map(row => [row[modelColumn], row[finalColumn]]), [
    ['"6"', '"8"'],
    ['"0"', '"2"'],
    ['"0"', '"8"'],
    ['"3"', '"3"']
  ]);
});

test('学生信息补全保留已有记录，重复补全仍按答卷标识匹配', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'marker-export-students-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const log = path.join(root, 'observations.jsonl');
  const student = { userCode: '00123', name: '合成学生' };
  const legacy = { id: 'legacy', student };
  assert.deepEqual(enrichStudents([legacy], log)[0].student, student);

  fs.writeFileSync(log, JSON.stringify({
    type: 'network-response',
    body: {
      code: 200,
      data: {
        topicInfo: { detail: { markingPaperId: 'paper', scanRecordId: 'scan', userCode: 'other' } }
      }
    }
  }));
  const records = [
    { ...legacy, snapshot: { networkTopic: { markingPaperId: 'paper', scanRecordId: 'scan' } } },
    { id: 'matched', snapshot: { networkTopic: { markingPaperId: 'paper', scanRecordId: 'scan' } } },
    { id: 'unmatched', snapshot: { networkTopic: { markingPaperId: 'different', scanRecordId: 'scan' } } }
  ];
  const enriched = enrichStudents(records, log);
  assert.deepEqual(enriched[0].student, student);
  assert.equal(enriched[1].student.userCode, 'other');
  assert.equal(enriched[2].student, null);
  assert.deepEqual(enrichStudents(enriched, path.join(root, 'missing.jsonl')), enriched);
  assert.equal(Object.hasOwn(records[1], 'student'), false);
});
