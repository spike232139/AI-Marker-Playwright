import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.mjs';

test('preset corrections and metrics use indexed store queries without loading unrelated history', async context => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'marker-preset-query-'));
  const app = await createApp({ root });
  context.after(async () => {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  app.store.save({ id: 'corrected', presetName: '方案A', state: 'submitted', originalResult: { score: 2 }, correctionReason: '认可等价步骤', result: { score: 3, studentAnswer: 'x=1' } });
  app.store.save({ id: 'uncorrected', presetName: '方案A', state: 'review', result: { score: 4 } });
  app.store.save({ id: 'other', presetName: '方案B', state: 'submitted', result: { score: 10 } });

  const home = await fetch(app.url);
  const headers = { Cookie: home.headers.get('set-cookie').split(';')[0] };
  app.store.records = () => { throw Error('未筛选请求不应读取全量历史'); };

  const correctionsResponse = await fetch(app.url + '/api/corrections?preset=' + encodeURIComponent('方案A'), { headers });
  assert.equal(correctionsResponse.status, 200);
  const corrections = await correctionsResponse.json();
  assert.equal(corrections.totalRecords, 2);
  assert.equal(corrections.correctedCount, 1);
  assert.equal(corrections.items[0].id, 'corrected');

  const metricsResponse = await fetch(app.url + '/api/metrics?preset=' + encodeURIComponent('方案A'), { headers });
  assert.equal(metricsResponse.status, 200);
  const metrics = await metricsResponse.json();
  assert.equal(metrics.total, 2);
  assert.equal(metrics.submittedCount, 1);
  assert.equal(metrics.averageScore, 3.5);
  assert.deepEqual(metrics.byPreset.map(entry => entry.presetName), ['方案A']);
});
