import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Runner } from '../src/runner.mjs';
import { createApp } from '../src/server.mjs';

function createStore(records) {
  return {
    records: () => records,
    hasStates: states => records.some(record => states.includes(record.state)),
    hasIdentityInStates: (identity, states) => records.some(record => record.identity === identity && states.includes(record.state)),
    images: async () => [],
    save(record) {
      const index = records.findIndex(item => item.id === record.id);
      if (index < 0) records.push(structuredClone(record));
      else records[index] = structuredClone(record);
    },
    log() {}
  };
}

const config = { answer: '参考', rubric: '标准', scoring: { maxScore: 2 } };

test('Runner blocks an unresolved filled answer, but allows retry after explicit not-submitted resolution', async () => {
  let records = [{ id: 'filled', identity: 'paper', state: 'filled', presetName: 'sample' }];
  let modelCalls = 0;
  let runner = new Runner(
    { ready: async () => ({ identity: 'paper' }), diagnostic: async () => {} },
    createStore(records),
    { active: 'sample', presets: { sample: config } },
    async () => 'stop',
    async () => { modelCalls++; return { score: 2, studentAnswer: '答案', comment: '', subScores: [] }; }
  );
  const blocked = await runner.run();
  assert.equal(blocked.paused, true);
  assert.match(blocked.reason, /已填分.*历史记录核实.*还没提交/);
  assert.equal(modelCalls, 0);

  records = [{ id: 'resolved', identity: 'paper', state: 'resolved-not-submitted', presetName: 'sample' }];
  runner = new Runner(
    { ready: async () => ({ identity: 'paper' }), images: async () => [], diagnostic: async () => {} },
    createStore(records),
    { active: 'sample', presets: { sample: config } },
    async () => 'stop',
    async () => { modelCalls++; return { score: 2, studentAnswer: '答案', comment: '', subScores: [] }; }
  );
  const retried = await runner.run();
  assert.equal(retried.paused, undefined);
  assert.match(retried.reason, /评分已保存/);
  assert.equal(modelCalls, 1);
  assert.equal(records.at(-1).state, 'paused');
});

test('Runner persists filling before page mutation and marks interrupted fills for manual resolution', async () => {
  const records = [];
  let stateDuringFill;
  const store = createStore(records);
  const runner = new Runner(
    {
      ready: async () => ({ identity: 'paper', units: [] }),
      images: async () => [],
      fill: async () => { stateDuringFill = records.at(-1).state; throw Error('填分中断'); },
      diagnostic: async () => {}
    },
    store,
    { active: 'sample', presets: { sample: config } },
    async () => 'fill',
    async () => ({ score: 2, studentAnswer: '答案', comment: '', subScores: [] })
  );

  const result = await runner.run();
  assert.equal(stateDuringFill, 'filling');
  assert.equal(records.at(-1).state, 'uncertain');
  assert.match(result.reason, /填分中断/);

  const interrupted = createStore([{ id: 'interrupted', identity: 'paper', state: 'filling' }]);
  const blocked = await new Runner({ diagnostic: async () => {} }, interrupted, {}, async () => {}, async () => {}).run();
  assert.equal(blocked.paused, true);
  assert.match(blocked.reason, /填分或提交状态不明/);
});

test('API manually resolves filled records as submitted or not submitted', async context => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'marker-filled-resolve-'));
  const app = await createApp({ root });
  context.after(async () => {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  app.store.save({ id: 'confirmed', identity: 'paper-a', state: 'filled' });
  app.store.save({ id: 'retryable', identity: 'paper-b', state: 'filled' });
  app.store.save({ id: 'interrupted', identity: 'paper-c', state: 'filling' });
  const home = await fetch(app.url);
  const headers = {
    Cookie: home.headers.get('set-cookie').split(';')[0],
    Origin: app.url,
    'Content-Type': 'application/json'
  };
  const legacyHistory = await fetch(app.url + '/api/history', { headers });
  assert.equal(legacyHistory.status, 200);
  assert.match(legacyHistory.headers.get('warning'), /Unpaged history is deprecated/);
  const resolve = (id, outcome) => fetch(app.url + '/api/resolve', { method: 'POST', headers, body: JSON.stringify({ id, outcome }) });

  assert.equal((await resolve('confirmed', 'submitted')).status, 200);
  assert.equal(app.store.getById('confirmed').state, 'submitted');
  assert.ok(app.store.getById('confirmed').submissionCode);
  assert.equal((await resolve('retryable', 'not-submitted')).status, 200);
  const retryable = app.store.getById('retryable');
  assert.equal(retryable.state, 'resolved-not-submitted');
  assert.equal(retryable.manuallyResolved, true);
  assert.equal(retryable.resolutionAudit[0].fromState, 'filled');
  assert.equal(retryable.resolutionAudit[0].source, 'web');
  assert.equal((await resolve('interrupted', 'submitted')).status, 200);
  const interrupted = app.store.getById('interrupted');
  assert.equal(interrupted.state, 'submitted');
  assert.equal(interrupted.resolutionAudit[0].fromState, 'filling');
  assert.equal((await resolve('retryable', 'invalid')).status, 400);
});
