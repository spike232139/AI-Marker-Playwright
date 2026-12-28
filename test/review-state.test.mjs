import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import sharp from 'sharp';
import { createApp } from '../src/server.mjs';
import { launchBrowser } from '../src/browser.mjs';

test('unchanged multi-unit review preserves scoring metadata and does not create a correction', { timeout: 30000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'marker-review-state-'));
  const image = await sharp({ create: { width: 160, height: 80, channels: 3, background: '#fff' } }).png().toBuffer();
  let paperNumber = 1;
  const fixture = http.createServer((req, res) => {
    if (req.url === '/image') { res.setHeader('Content-Type', 'image/png'); res.end(image); return; }
    if (req.url === '/next') { paperNumber++; res.end('ok'); return; }
    res.setHeader('Content-Type', 'text/html');
    res.end('<div id="task">task</div><div id="paper" data-paper-id="paper-' + paperNumber + '"></div><div name="topicImg"><img src="/image"></div><input name="topicTxt" data-label="A" score="2"><input name="topicTxt" data-label="B" score="2"><button id="bnt_save">提交</button>');
  });
  await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
  const fixtureUrl = 'http://127.0.0.1:' + fixture.address().port;
  const browser = await launchBrowser({ headless: true });
  const config = JSON.parse(fs.readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  config.browser.url = fixtureUrl;
  config.platform = { paperIdSelector: '#paper', taskIdSelector: '#task' };
  config.presets[config.active] = {
    answer: '模拟参考答案',
    rubric: 'A：满分0.3分\nB：满分0.3分',
    workflowId: '我的工作流',
    scoring: { maxScore: 0.6, roundStep: 0.1, roundMethod: 'round', units: [{ label: 'A', maxScore: 0.3, roundStep: 0.1 }, { label: 'B', maxScore: 0.3, roundStep: 0.1 }] }
  };
  config.providers = { fixture: { endpoint: fixtureUrl, apiKey: 'fixture-key' } };
  config.workflows['我的工作流'] = { model: { provider: 'fixture', model: 'fixture-model' }, dualEval: { enabled: false } };
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(config));

  let app, gradingPage;
  t.after(async () => {
    await app?.close();
    await browser.close();
    await new Promise(resolve => fixture.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  app = await createApp({
    root,
    browserFactory: async () => {
      const context = await browser.newContext();
      gradingPage = await context.newPage();
      return context;
    },
    gradeFunction: async () => ({
      score: 0.3,
      studentAnswer: '模拟作答',
      comment: 'A得0.1分，B得0.2分。',
      subScores: [{ label: 'A', score: 0.1 }, { label: 'B', score: 0.2 }]
    })
  });
  const pageResponse = await fetch(app.url);
  const cookie = pageResponse.headers.get('set-cookie').split(';')[0];
  const request = async (url, body) => fetch(app.url + url, {
    method: 'POST',
    headers: { cookie, origin: app.url, 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });

  assert.equal((await request('/api/open', {})).status, 200);
  assert.equal((await request('/api/start', {})).status, 200);
  const deadline = Date.now() + 10000;
  while (!app.state.review && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(app.state.review, true, app.state.reason);
  assert.deepEqual(app.state.liveRecord.result.subScores.map(({ label, score, maxScore }) => ({ label, score, maxScore })), [
    { label: 'A', score: 0.1, maxScore: 0.3 },
    { label: 'B', score: 0.2, maxScore: 0.3 }
  ]);
  const invalidStepReview = await request('/api/review', { decision: 'fill', recordId: app.state.liveRecord.id, scores: [0.15, 0.15] });
  assert.equal(invalidStepReview.status, 400);
  assert.equal(app.state.review, true);

  const review = await request('/api/review', {
    decision: 'fill',
    recordId: app.state.liveRecord.id,
    scores: [0.1, 0.2]
  });
  assert.equal(review.status, 200);
  while (app.state.running && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  const [record] = app.store.records();
  assert.equal(record.state, 'filled');
  assert.equal(record.originalResult, undefined);
  assert.equal(record.correctionReason, undefined);
  assert.equal(record.result.score, 0.3);
  assert.deepEqual(record.result.subScores.map(({ label, score, maxScore }) => ({ label, score, maxScore })), [
    { label: 'A', score: 0.1, maxScore: 0.3 },
    { label: 'B', score: 0.2, maxScore: 0.3 }
  ]);

  await gradingPage.locator('#paper').evaluate(element => element.dataset.paperId = 'paper-2');
  assert.equal((await request('/api/start', {})).status, 200);
  const nextDeadline = Date.now() + 10000;
  while (!app.state.review && Date.now() < nextDeadline) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(app.state.review, true, app.state.reason);
  const changedReview = await request('/api/review', {
    decision: 'fill',
    recordId: app.state.liveRecord.id,
    scores: [0.2, 0.1],
    reason: '第二份答卷确认改分'
  });
  assert.equal(changedReview.status, 200);
  while (app.state.running && Date.now() < nextDeadline) await new Promise(resolve => setTimeout(resolve, 20));
  const changedRecord = app.store.records().find(item => item.identity.endsWith('paper-2'));
  assert.equal(changedRecord.state, 'filled');
  assert.equal(changedRecord.originalResult.score, 0.3);
  assert.equal(changedRecord.correctionReason, '第二份答卷确认改分');
  assert.deepEqual(changedRecord.result.subScores.map(({ label, score, maxScore }) => ({ label, score, maxScore })), [
    { label: 'A', score: 0.2, maxScore: 0.3 },
    { label: 'B', score: 0.1, maxScore: 0.3 }
  ]);
});
