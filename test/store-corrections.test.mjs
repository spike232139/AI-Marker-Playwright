import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.mjs';
import { selectFewShotCorrections } from '../src/correction-feedback.mjs';

test('Store correction lookup limits parsed history to corrected records for one preset', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'marker-correction-lookup-'));
  const store = new Store(directory);
  t.after(() => {
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const records = [
    { id: 'target-a', state: 'submitted', time: '2026-12-01T01:00:00Z', presetName: '方案A', correctionReason: '认可等价表达', originalResult: { score: 3 }, result: { score: 4, studentAnswer: 'v=8' } },
    { id: 'target-b', state: 'submitted', time: '2026-12-01T02:00:00Z', presetName: '方案A', correctionReason: '认可等价表达', originalResult: { score: 2 }, result: { score: 4, studentAnswer: 'v=8.0' } },
    { id: 'other-preset', state: 'submitted', time: '2026-12-01T03:00:00Z', presetName: '方案B', correctionReason: '不可跨方案引用', originalResult: { score: 1 }, result: { score: 4, studentAnswer: 'v=8' } },
    { id: 'uncorrected', state: 'submitted', time: '2026-12-01T04:00:00Z', presetName: '方案A', result: { score: 4, studentAnswer: 'v=8' } }
  ];
  for (const record of records) store.save(record);

  const corrections = store.correctionRecords('方案A');
  assert.deepEqual(
    store.recordsByPreset('方案A').map(record => record.id).sort(),
    records.filter(record => record.presetName === '方案A').map(record => record.id).sort()
  );
  assert.deepEqual(store.recordsByPreset(''), []);
  assert.deepEqual(corrections.map(record => record.id).sort(), ['target-a', 'target-b']);
  assert.deepEqual(
    selectFewShotCorrections(corrections, '方案A'),
    selectFewShotCorrections(records, '方案A')
  );
  assert.deepEqual(store.correctionRecords('方案B').map(record => record.id), ['other-preset']);
  assert.deepEqual(store.correctionRecords(''), []);

  const indexes = store.db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='records'").all().map(row => row.name);
  assert.ok(indexes.includes('idx_records_preset_name'));
});
