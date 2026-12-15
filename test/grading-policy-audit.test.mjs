import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { auditGradingResult, gradingPolicyIssues, policyRetryPrompt } from '../src/grading-policy-audit.mjs';
import { parseResult, promptFor } from '../src/domain.mjs';
import { grade } from '../src/models.mjs';
import { generateRubric } from '../src/rubric-generator.mjs';
import { Runner } from '../src/runner.mjs';
import { summarizeTaskMetrics } from '../src/task-metrics.mjs';

const baseConfig = {
  workflowId: 'w',
  answer: '12m；3m/s；0.75m',
  rubric: '第（1）问：满分3分\n第（2）问：满分3分\n第（3）问：满分4分\n学科：物理。\n评分口径：正常；给分方式为按要点／步骤给分。',
  scoring: { strictness: 'lenient', maxScore: 10, units: [] }
};

function makeResult({ score = 9, last = 3, reason = '结果正确，有效简要过程正确。', comment = `总分：${score}分。`, gradingMode = 'lenient', reportedScore, details } = {}) {
  return {
    gradingMode,
    score,
    ...(reportedScore !== undefined ? { reportedScore } : {}),
    studentAnswer: 'x1=12m; v2=3m/s; x3=0.75m',
    comment,
    recognition: { status: 'clear', coverageChecked: true, notes: [], issues: [] },
    gradingIssues: [],
    subScores: [],
    scoringDetails: details || [
      { label: '第（1）问', score: 3, maxScore: 3, reason: '计算正确，得3分。' },
      { label: '第（2）问', score: 3, maxScore: 3, reason: '计算正确，得3分。' },
      { label: '第（3）问', score: last, maxScore: 4, reason }
    ]
  };
}

test('B1: explicit strict deductions are caught in multiple phrasings, but exemptions and strict mode pass', () => {
  for (const reason of [
    '从严评分，未单列文字说明扣1分。',
    '结果正确，扣1分，属严格核对要求。',
    '严格扣1分，缺少书面方向说明。',
    '依据严格细则不给分。'
  ]) {
    const audit = auditGradingResult(baseConfig, makeResult({ score: 9, last: 3, reason }));
    assert.ok(audit.policyIssues.some(i => /非严格口径出现严格扣分依据/.test(i)), reason);
  }

  for (const reason of [
    '若按严格标准可扣1分，但本次不扣；本项另有计算错误。',
    '即使按严格要求也不扣分，此处因数值代入错误扣1分。',
    '非严格模式免扣分，因公式代入错误扣1分。'
  ]) {
    assert.deepEqual(gradingPolicyIssues(baseConfig, makeResult({ score: 9, last: 3, reason })), []);
  }

  assert.deepEqual(
    gradingPolicyIssues(
      { ...baseConfig, scoring: { ...baseConfig.scoring, strictness: 'strict' } },
      makeResult({ score: 9, last: 3, gradingMode: 'strict', reason: '按严格标准扣1分。' })
    ),
    []
  );
});

test('结构化标准审计核对评分详情ID、分值与细则原文',()=>{
  const rubric='方法：满分2分\n方法正确给2分。\n\n结果：满分2分\n结果正确给2分。';
  const config={...baseConfig,rubric,scoring:{strictness:'normal',maxScore:4,roundStep:1,units:[]},rubricItems:{version:1,sourceText:rubric,items:[
    {id:'rubric-item-1',label:'方法',maxScore:2,criteria:'方法正确给2分。'},
    {id:'rubric-item-2',label:'结果',maxScore:2,criteria:'结果正确给2分。'}
  ]}};
  const result={score:3,comment:'总分3分。',scoringDetails:[
    {id:'rubric-item-1',label:'方法',maxScore:2,criteria:'方法正确给2分。',score:2,reason:'方法正确，得2分。'},
    {id:'rubric-item-2',label:'结果',maxScore:2,criteria:'结果正确给2分。',score:1,reason:'结果尚不完整，本项实得1分。'}
  ]};
  assert.deepEqual(auditGradingResult(config,result).consistencyIssues,[]);

  const altered=structuredClone(result);
  altered.scoringDetails[0].criteria='模型改写的细则';
  const audit=auditGradingResult(config,altered);
  assert.ok(audit.consistencyIssues.some(issue=>/rubric-item-1评分细则与标准不一致/u.test(issue)));
  const retry=policyRetryPrompt({system:'固定系统指令',user:'当前评分请求'},config,altered,audit.issues);
  assert.match(retry.user,/criteria只采用当前标准中的原文/u);
});

test('结构化标准归一化前的差异仍能审计，旧文本标准不采信模型细则', () => {
  const rubric = '推导：满分2分\n推导正确给2分。';
  const item = { id: 'rubric-item-1', label: '推导', maxScore: 2, criteria: '推导正确给2分。' };
  const config = { rubric, scoring: { maxScore: 2 }, rubricItems: { version: 1, sourceText: rubric, items: [item] } };
  const parse = (settings, detail) => parseResult(JSON.stringify({ score: 2, scoringDetails: [{ ...detail, score: 2, reason: '推导正确。' }] }), settings);
  for (const [change, issue] of [
    [{ id: undefined }, /编号/], [{ label: '结论' }, /名称/], [{ maxScore: 3 }, /满分/], [{ criteria: '只看结论' }, /评分细则/]
  ]) {
    const parsed = parse(config, { ...item, ...change });
    const [detail] = parsed.scoringDetails;
    assert.equal(detail.criteria, item.criteria);
    assert.equal(detail.label, item.label);
    assert.equal(detail.maxScore, item.maxScore);
    assert.equal(detail.id, item.id);
    assert.match(auditGradingResult(config, parsed).consistencyIssues.join(''), issue);
  }
  const edited = { ...config, rubric: `${rubric}\n教师补充说明。` };
  const legacy = parse(edited, { label: '推导', maxScore: 2, criteria: '只看结论' });
  assert.equal(legacy.scoringDetails[0].criteria, undefined);
  assert.doesNotMatch(promptFor(edited), /criteria/);
  assert.deepEqual(auditGradingResult(edited, legacy).issues, []);
});

test('生成标准经模型评分后核验原始冲突，重试或仲裁通过才清除警告', async context => {
  const generated = await generateRubric({ providers: { fixture: {} } }, {
    version: 2, provider: 'fixture', model: 'offline', subject: 'mathematics', strictness: 'normal',
    scoringMethod: 'points', question: '计算', answer: '2', maxScore: 2
  }, async () => JSON.stringify({ question: '计算', answer: '2', items: [{ label: '结果', maxScore: 2, criteria: '结果为2得2分。' }] }));
  const config = { ...generated, workflowId: 'w', scoring: { maxScore: 2, units: [{ label: '总分', maxScore: 2 }] } };
  const entry = model => ({ provider: 'fixture', model });
  const settings = { providers: { fixture: { endpoint: 'http://127.0.0.1:1/v1', apiKey: 'fixture' } }, workflows: { w: { model: entry('primary') } } };
  const requests = [];
  let recover = true;
  context.mock.method(globalThis, 'fetch', async (_url, init) => {
    const request = JSON.parse(init.body);
    requests.push(request);
    const detail = { id: 'rubric-item-1', label: '结果', maxScore: 2, score: 2, reason: '结果为2，得2分。' };
    if (request.model === 'primary' && (!recover || requests.length === 1)) detail.criteria = '任意结果得2分。';
    const reply = makeResult({ gradingMode: 'normal', score: 2, details: [detail] });
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(reply) } }] });
  });

  const verified = await grade(config, settings, []);
  assert.equal(requests.length, 2);
  assert.match(JSON.stringify(requests[1].messages), /按当前结构化评分标准|与当前结构化评分标准/);
  assert.equal(verified.policyVerification.status, 'verified');
  assert.match(verified.policyVerification.previous.policyWarning, /评分细则与标准不一致/);
  assert.equal(verified.formatWarning, undefined);
  assert.equal(verified.scoringDetails[0].criteria, '结果为2得2分。');

  requests.length = 0;
  recover = false;
  const unresolved = await grade(config, settings, []);
  assert.equal(requests.length, 2);
  assert.equal(unresolved.policyVerification.status, 'unresolved');
  assert.match(unresolved.formatWarning, /评分细则与标准不一致.*人工核对/);
  assert.equal(unresolved.scoringDetails[0].criteria, '结果为2得2分。');

  settings.workflows.w.dualEval = { enabled: true, questionType: 'objective', secondary: entry('secondary'), arbitration: entry('arbitration') };
  const arbitrated = await grade(config, settings, []);
  assert.equal(arbitrated.dualEval.result, 'arbitration');
  assert.match(arbitrated.dualEval.a.policyWarning, /评分细则与标准不一致/);
  assert.equal(arbitrated.formatWarning, undefined);
  assert.equal(arbitrated.scoringDetails[0].criteria, '结果为2得2分。');
});

test('B4: humanities and holistic over-strict reference-wording deductions trigger while substantive exemptions pass', () => {
  const zhConfig = {
    workflowId: 'w',
    answer: '人物勇敢担当，顺叙揭示主旨',
    rubric: '第（1）问：满分4分\n依据文本合理概括即可。\n学科：语文。\n评分口径：宽松；给分方式为按要点／步骤给分。',
    scoring: { strictness: 'lenient', maxScore: 4, units: [] }
  };
  const makeZh = (reason, score = 3) => makeResult({
    score,
    gradingMode: 'lenient',
    details: [{ label: '第（1）问', score, maxScore: 4, reason }],
    comment: `总分${score}分。`
  });

  for (const reason of [
    '学生大意准确，但未命中参考答案原词，扣1分。',
    '语序与参考答案不同，扣1分。',
    '文言翻译意思准确，但未逐字对译，扣1分。',
    '立意与范文不同，扣2分。'
  ]) {
    const issues = gradingPolicyIssues(zhConfig, makeZh(reason, 2));
    assert.ok(issues.some(i => /不得仅因未使用参考原词、句式或范文表达而扣分/.test(i)), reason);
  }

  for (const reason of [
    '默写出现错别字，该空扣1分。',
    '审题偏差跑题，仅给三档分。',
    '仅抄录材料未联系材料分析原理，扣1分。'
  ]) {
    assert.deepEqual(gradingPolicyIssues(zhConfig, makeZh(reason, 3)), [], reason);
  }

  const politicsConfig = {
    ...zhConfig,
    rubric: '第（1）问：满分4分\n限定哲学原理。\n学科：政治。\n评分口径：正常；给分方式为按要点／步骤给分。',
    scoring: { strictness: 'normal', maxScore: 4, units: [] }
  };
  assert.deepEqual(gradingPolicyIssues(politicsConfig, { ...makeZh('跨模块原理回答，不给分。', 0), gradingMode: 'normal' }), []);
  assert.deepEqual(
    gradingPolicyIssues({ ...zhConfig, scoring: { strictness: 'strict', maxScore: 4, units: [] } }, { ...makeZh('未命中参考答案原词，按严格要求扣1分。', 3), gradingMode: 'strict' }),
    []
  );
});

test('B2 & B3: implicit over-deductions trigger in lenient/normal while genuine omissions, proofs, task requirements and custom rubrics are exempt', () => {
  for (const reason of [
    '结果正确，但未采用参考答案解法扣1分。',
    '未单列中间量扣1分。',
    '未单独声明正方向文字说明扣1分。',
    '省略了常规代入运算扣1分。'
  ]) {
    for (const strictness of ['lenient', 'normal']) {
      const cfg = { ...baseConfig, scoring: { ...baseConfig.scoring, strictness } };
      const issues = gradingPolicyIssues(cfg, makeResult({ score: 9, last: 3, gradingMode: strictness, reason }));
      assert.ok(issues.length >= 1, `${strictness}: ${reason}`);
    }
  }

  for (const reason of [
    '未单列原始方程扣1分。',
    '过程过于简略，按小问标准扣1分。',
    '省略中间步骤导致未达到参考步骤数量，扣1分。',
    '不影响含义的单位省略扣1分。',
    '过程不够严谨，扣1分。',
    '过程不完整，扣1分。',
    '跳步过多，扣1分。'
  ]) {
    const lenientIssues = gradingPolicyIssues(baseConfig, makeResult({ score: 9, last: 3, reason }));
    assert.ok(lenientIssues.some(i => /宽松口径出现疑似过度扣分依据/.test(i)), reason);
  }

  // Normal allows partial deduction for genuine critical omission, but blocks zeroing incomplete work.
  assert.deepEqual(
    gradingPolicyIssues(
      { ...baseConfig, scoring: { ...baseConfig.scoring, strictness: 'normal' } },
      makeResult({ score: 9, last: 3, gradingMode: 'normal', reason: '关键推理步骤缺失，扣1分。' })
    ),
    []
  );

  for (const strictness of ['lenient', 'normal']) {
    const zeroPartial = gradingPolicyIssues(
      { ...baseConfig, scoring: { ...baseConfig.scoring, strictness } },
      makeResult({ score: 6, last: 0, gradingMode: strictness, reason: '过程过于简略，按不完整判零。', comment: '总分6分。' })
    );
    assert.ok(zeroPartial.some(i => /不得因过程简略、不完整或不够严谨而判零/.test(i)), strictness);
  }

  // Exemptions
  for (const reason of [
    '题目明确要求列出原始方程，未单列扣1分。',
    '证明题关键论证缺失，过程过于简略扣2分。',
    '学生只写了最终答案，未写过程，扣3分。',
    '单位省略不扣分；因速度代入错误扣1分。'
  ]) {
    assert.deepEqual(gradingPolicyIssues(baseConfig, makeResult({ score: 9, last: 3, reason })), [], reason);
  }
  assert.deepEqual(
    gradingPolicyIssues(baseConfig, makeResult({ score: 6, last: 0, reason: '公式错误且推导无效，过程过于简略判零。', comment: '总分6分。' })),
    []
  );
  assert.deepEqual(
    gradingPolicyIssues(
      { ...baseConfig, rubricGeneration: { strictness: 'custom', useCustomPrompt: true }, rubric: '评分口径：自定义。\n第（1）问：满分10分', scoring: { maxScore: 10, units: [] } },
      makeResult({ score: 9, last: 3, gradingMode: 'custom', reason: '未单列中间量扣1分。' })
    ),
    []
  );
});

test('C: answers scoring method forbids process/step partial credit while allowing valid incomplete multiple-choice credit', () => {
  const answersConfig = {
    workflowId: 'w',
    answer: 'AB',
    rubric: '第（1）问：满分6分\n学科：物理。\n评分口径：正常；给分方式为按答案逐项给分。',
    scoring: { maxScore: 6, units: [] }
  };
  const violation = makeResult({
    gradingMode: 'normal',
    score: 3,
    comment: '总分3分。',
    details: [{ label: '第（1）问', score: 3, maxScore: 6, reason: '答案不完整，但酌情给予过程分3分。' }]
  });
  assert.ok(gradingPolicyIssues(answersConfig, violation).some(i => /不得增加过程分/.test(i)));

  const validMultiChoice = makeResult({
    gradingMode: 'normal',
    score: 3,
    comment: '总分3分。',
    details: [{ label: '第（1）问', score: 3, maxScore: 6, reason: '正确选项AB，学生选A漏选B，不设过程分，按标准漏选得3分。' }]
  });
  assert.deepEqual(gradingPolicyIssues(answersConfig, validMultiChoice), []);
});

test('D1-D4: consistency audit detects hidden deductions and prose/score mismatches without false positives on subpoints or repaired totals', () => {
  // D1: full-mark item or full total with unnegated deduction vs negated/conditional rules
  const d1Item = makeResult({ score: 10, last: 4, reason: '基本思路成立，但缺少必要单位扣1分。' });
  assert.ok(auditGradingResult(baseConfig, d1Item).consistencyIssues.some(i => /得分已为满分4分/.test(i)));

  const d1Total = makeResult({
    score: 10,
    last: 4,
    reason: '正确，得4分。',
    comment: '总评：总体不错，但第三问扣1分。最终总分：10分。'
  });
  assert.ok(auditGradingResult(baseConfig, d1Total).consistencyIssues.some(i => /总分已为满分10分/.test(i)));

  const negatedDeduction = makeResult({
    score: 10,
    last: 4,
    reason: '按标准原应扣1分，但宽松口径不扣分；若漏公式才扣2分，最多扣2分，本问扣0分。',
    comment: '总分：$3+3+4=10$分。'
  });
  assert.deepEqual(gradingPolicyIssues(baseConfig, negatedDeduction), []);

  // D2: deducted item praising full marks or spotless work vs valid partial credit
  const d2Hidden = makeResult({ score: 9, last: 3, reason: '作答全部正确，无扣分。' });
  assert.ok(auditGradingResult(baseConfig, d2Hidden).consistencyIssues.some(i => /疑似暗扣/.test(i)));

  const d2FullClaim = makeResult({ score: 8, last: 2, reason: '关键关系成立，本问应得满分。', comment: '总分8分。' });
  assert.ok(auditGradingResult(baseConfig, d2FullClaim).consistencyIssues.some(i => /评语写明给满分/.test(i)));

  const d2ValidDefect = makeResult({ score: 9, last: 3, reason: '单位省略不扣分，但末尾计算错误仅得3分。' });
  assert.deepEqual(gradingPolicyIssues(baseConfig, d2ValidDefect), []);

  // D3: item stated score mismatch & zero-work claim on positive score, but subpoint breakdown passes
  const d3StatedMismatch = makeResult({ score: 8, last: 2, reason: '前两步得2分，本问实得3分。', comment: '总分8分。' });
  assert.ok(auditGradingResult(baseConfig, d3StatedMismatch).consistencyIssues.some(i => /评语写明得分3分，但分项score为2分/.test(i)));

  const d3BlankPositive = makeResult({ score: 8, last: 2, reason: '未作答。', comment: '总分8分。' });
  assert.ok(auditGradingResult(baseConfig, d3BlankPositive).consistencyIssues.some(i => /评语写明未作答或不得分/.test(i)));

  const d3SubpointsOk = makeResult({ score: 8, last: 2, reason: '列式得1分，代入计算得1分。', comment: '总分8分。' });
  assert.deepEqual(gradingPolicyIssues(baseConfig, d3SubpointsOk), []);

  // D4: comment total mismatch (including LaTeX), ignoring per-question sums
  const d4LatexOk = makeResult({
    score: 10,
    last: 4,
    reason: '过程完整，得4分。',
    comment: '（1）得3分。\n（2）得3分。\n（3）得4分。\n总分：$3+3+4=10$分。'
  });
  assert.deepEqual(gradingPolicyIssues(baseConfig, d4LatexOk), []);

  const d4LatexMismatch = makeResult({
    score: 9,
    last: 3,
    reason: '计算正确3分，扣1分。',
    comment: '（1）列式1分，结果2分，合计3分；\n（2）合计3分；\n总分：$3+3+4=10$分。'
  });
  assert.ok(auditGradingResult(baseConfig, d4LatexMismatch).consistencyIssues.some(i => /评语写明总分10分，但score为9分/.test(i)));

  const d4LocalSumOnly = makeResult({
    score: 9,
    last: 3,
    reason: '计算正确3分，扣1分。',
    comment: '（1）列式1分，计算2分，合计3分。\n（2）第1问+第2问得分6分。\n（3）得3分。'
  });
  assert.deepEqual(gradingPolicyIssues(baseConfig, d4LocalSumOnly), []);

  // Repaired totals bypass category D so totalVerification retains ownership
  const withRepaired = makeResult({
    score: 9,
    reportedScore: 10,
    last: 3,
    reason: '本问实得4分。',
    comment: '总分：10分。'
  });
  assert.deepEqual(auditGradingResult(baseConfig, withRepaired).consistencyIssues, []);

  // policyRetryPrompt preserves system prompt and appends consistency guidance
  const partsPrompt = policyRetryPrompt({ system: 'SYS_FIXED', user: 'USR' }, baseConfig, d2Hidden, ['分项评语与得分矛盾（第（3）问）：疑似暗扣。']);
  assert.equal(partsPrompt.system, 'SYS_FIXED');
  assert.match(partsPrompt.user, /评分口径核验重试：/);
  assert.match(partsPrompt.user, /消除自相矛盾与暗扣/);
});

test('E2E: implicit over-deduction and hidden deduction trigger bounded single retry with identical system prompt; unresolved blocks unattended runner', async t => {
  const requests = [];
  let scenario = 'implicit_recover';
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push(body);
    let reply;
    if (scenario === 'implicit_recover') {
      reply = requests.length === 1
        ? makeResult({ score: 9, last: 3, reason: '过程过于简略，扣1分。' })
        : makeResult({ score: 10, last: 4, reason: '有效简要过程足以支持结论，得4分。', comment: '总分：10分。' });
    } else if (scenario === 'hidden_recover') {
      reply = requests.length === 1
        ? makeResult({ score: 9, last: 3, reason: '步骤全部正确，无扣分。', comment: '总分9分。' })
        : makeResult({ score: 10, last: 4, reason: '所有有效步骤及结论均正确，得4分。', comment: '总分10分。' });
    } else {
      reply = makeResult({ score: 9, last: 3, reason: '作答全部正确，无扣分。', comment: '总分9分。' });
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(reply) } }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const settings = {
    requestBudget: 6,
    providers: { p: { endpoint: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'fixture' } },
    workflows: { w: { model: { provider: 'p', model: 'primary' }, dualEval: { enabled: false } } }
  };

  const implicitResult = await grade(baseConfig, settings, []);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].messages[0].content, requests[1].messages[0].content);
  assert.equal(implicitResult.score, 10);
  assert.equal(implicitResult.policyAudit, undefined);
  assert.equal(implicitResult.policyVerification.previous.policyAudit.policyIssues.length, 1);
  assert.equal(implicitResult.policyVerification.status, 'verified');
  assert.equal(implicitResult.formatWarning, undefined);
  assert.match(implicitResult.formatNote, /评分口径冲突已按原答卷和当前要求重新核验/);

  requests.length = 0;
  scenario = 'hidden_recover';
  const hiddenResult = await grade(baseConfig, settings, []);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].messages[0].content, requests[1].messages[0].content);
  assert.equal(hiddenResult.score, 10);
  assert.equal(hiddenResult.policyAudit, undefined);
  assert.equal(hiddenResult.policyVerification.previous.policyAudit.consistencyIssues.length, 1);
  assert.equal(hiddenResult.policyVerification.status, 'verified');
  assert.equal(hiddenResult.formatWarning, undefined);
  assert.match(hiddenResult.formatNote, /评分评语与分值冲突已按原答卷和当前要求重新核验/);

  requests.length = 0;
  scenario = 'unresolved';
  const unresolved = await grade(baseConfig, settings, []);
  assert.equal(requests.length, 2);
  assert.equal(unresolved.score, 9);
  assert.equal(unresolved.policyAudit.consistencyIssues.length, 1);
  assert.equal(unresolved.policyVerification.status, 'unresolved');
  assert.match(unresolved.formatWarning, /评分自洽冲突.*疑似暗扣/);

  requests.length = 0;
  scenario = 'implicit_recover';
  const budgetBlocked = await grade(baseConfig, { ...settings, requestBudget: 1 }, []);
  assert.equal(budgetBlocked.policyAudit.policyIssues.length, 1);
  const metrics = summarizeTaskMetrics([
    { id: 'u-1', state: 'review', result: unresolved },
    { id: 'u-2', state: 'review', result: budgetBlocked }
  ]);
  assert.equal(metrics.verification.consistencyIssueCount, 1);
  assert.equal(metrics.verification.policyIssueCount, 1);

  let filled = false;
  let reviewMode;
  const records = [];
  const runner = new Runner(
    { ready: async () => ({ identity: 'hidden-deduction', taskId: 't', units: [] }), images: async () => [], fill: async () => { filled = true; } },
    { records: () => [], save: r => records.push(structuredClone(r)), log: () => {}, images: async () => [] },
    { active: 'p', presets: { p: baseConfig }, mode: 'unattended' },
    async (_record, mode) => { reviewMode = mode; return 'stop'; },
    async () => unresolved
  );
  await runner.run();
  assert.equal(reviewMode, 'trial');
  assert.equal(filled, false);
  assert.equal(records.at(-1).state, 'paused');
});

test('deduction sum mismatch recovers after HTTP timeout retry or escalates cleanly to dual-eval arbitration', async t => {
  const counts = new Map();
  const secondaryPrompts = [];
  let scenario = 'timeout_then_recover';

  const cleanResult = score => ({
    gradingMode: 'lenient',
    score,
    studentAnswer: 'v=6m/s; x=9.6m',
    comment: `第（1）问得2分。总分：${score}分。`,
    recognition: { status: 'clear', coverageChecked: true, notes: [], issues: [] },
    gradingIssues: [],
    subScores: [],
    scoringDetails: [
      {
        label: '第（1）问', maxScore: 4, score: 2, reason: '漏计竖直分量及结果错误，扣2分，得2分。',
        deductions: [{ points: 2, category: 'substantive', evidence: '漏计竖直分量及结果错误' }]
      },
      {
        label: '第（2）问', maxScore: 6, score: score - 2, reason: `扣${8 - score}分，得${score - 2}分。`,
        deductions: [{ points: 8 - score, category: 'substantive', evidence: '结果错误' }]
      }
    ]
  });

  const badDeductionSum = {
    ...cleanResult(6),
    scoringDetails: [
      {
        label: '第（1）问', maxScore: 4, score: 2, reason: 'A1与结果分不给，扣2分，实得2分。',
        deductions: [{ points: 1, category: 'substantive', evidence: '合并漏计竖直分量与结果分' }]
      },
      cleanResult(6).scoringDetails[1]
    ]
  };

  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const model = body.model;
    const n = (counts.get(model) || 0) + 1;
    counts.set(model, n);
    if (model === 'secondary') {
      secondaryPrompts.push(body.messages.map(m => typeof m.content === 'string' ? m.content : m.content.filter(p => p.type === 'text').map(p => p.text).join('\n')).join('\n'));
      if (scenario === 'timeout_then_recover' && n === 1) {
        await new Promise(resolve => setTimeout(resolve, 250));
        if (!res.destroyed && !res.writableEnded) res.end('{}');
        return;
      }
      if (scenario === 'timeout_then_recover' && n === 2) {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(badDeductionSum) } }] }));
        return;
      }
      if (scenario === 'escalate_to_arb' || scenario === 'arb_fails') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(badDeductionSum) } }] }));
        return;
      }
    }
    const payload = model === 'primary'
      ? cleanResult(7)
      : model === 'arbitration' && scenario === 'arb_fails'
        ? badDeductionSum
        : cleanResult(6);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(payload) } }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const cfg = {
    workflowId: 'w',
    answer: 'v1=12m/s; x=26.4m',
    rubric: '第（1）问：满分4分\n第（2）问：满分6分\n学科：物理。\n评分口径：宽松；给分方式为按要点／步骤给分。',
    scoring: { strictness: 'lenient', maxScore: 10, units: [] }
  };
  const settings = {
    requestBudget: 8,
    providers: { p: { endpoint: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'fixture', timeoutMs: 90 } },
    workflows: {
      w: {
        model: { provider: 'p', model: 'primary' },
        dualEval: {
          enabled: true,
          questionType: 'subjective',
          threshold: 2,
          secondary: { provider: 'p', model: 'secondary' },
          arbitration: { provider: 'p', model: 'arbitration' }
        }
      }
    }
  };

  // Scenario 1: Secondary times out once, then returns bad deduction sum, gets targeted retry prompt and recovers cleanly.
  const recovered = await grade(cfg, settings, []);
  assert.equal(counts.get('secondary'), 3);
  assert.equal(counts.get('arbitration') || 0, 0);
  assert.doesNotMatch(secondaryPrompts[1], /上一版未通过校验/);
  assert.match(secondaryPrompts[2], /maxScore-deductions各points之和=score/);
  assert.equal(recovered.dualEval.result, 'average');
  assert.equal(recovered.formatWarning, undefined);
  assert.equal(recovered.score, 6.5);

  // Scenario 2: Unresolved deduction sum conflict after secondary retry escalates automatically to arbitration and resolves cleanly.
  counts.clear();
  secondaryPrompts.length = 0;
  scenario = 'escalate_to_arb';
  const arbitrated = await grade(cfg, settings, []);
  assert.equal(counts.get('secondary'), 2);
  assert.equal(counts.get('arbitration'), 1);
  assert.equal(arbitrated.dualEval.result, 'arbitration');
  assert.equal(arbitrated.score, 6);
  assert.equal(arbitrated.formatWarning, undefined);
  assert.match(arbitrated.formatNote, /初评存在评分自洽或口径冲突，已由仲裁模型独立重新评分/);

  // Scenario 3: If arbitration itself still fails consistency, formatWarning is retained for manual confirmation.
  counts.clear();
  scenario = 'arb_fails';
  const stillBroken = await grade(cfg, settings, []);
  assert.equal(stillBroken.dualEval.result, 'arbitration');
  assert.match(stillBroken.formatWarning, /分项扣分明细与得分矛盾/);
});
