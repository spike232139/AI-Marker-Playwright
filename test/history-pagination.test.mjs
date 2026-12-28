import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Store} from '../src/store.mjs';
import {createApp} from '../src/server.mjs';

test('历史分页在数据库内筛选并返回稳定页数与仲裁记录', t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'marker-history-page-'));
  const store=new Store(root);t.after(()=>{store.close();fs.rmSync(root,{recursive:true,force:true});});
  for(let i=0;i<123;i++)store.save({id:String(i),state:i%2?'submitted':'review',time:new Date(1700000000000+i).toISOString(),presetName:i%3?'方案A':'方案B',result:{score:i,studentAnswer:i===77?'目标内容':'普通内容',comment:'评分依据',...(i===77?{dualEval:{result:'arbitration'}}:{})}});
  const second=store.historyPage({page:2,pageSize:50});
  assert.equal(second.total,123);assert.equal(second.items.length,50);assert.equal(second.page,2);assert.equal(second.totalPages,3);
  const filtered=store.historyPage({page:1,pageSize:50,state:'submitted',search:'目标内容',arbitrated:true});
  assert.equal(filtered.total,1);assert.equal(filtered.items[0].id,'77');
  const clamped=store.historyPage({page:99,pageSize:50});assert.equal(clamped.items.length,23);assert.equal(clamped.page,3);
  assert.equal(store.historyPage({page:1,pageSize:500}).pageSize,200);
});

test('游标分页遇到新记录时保持页边界稳定，旧offset调用仍兼容', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'marker-history-cursor-'));
  const store = new Store(root);
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const save = (id, updated) => {
    store.save({ id, state: 'submitted', time: updated, result: { score: 1 } });
    store.db.prepare('UPDATE records SET updated=? WHERE id=?').run(updated, id);
  };
  save('r1', '2026-12-28T01:00:00.000Z');
  save('r2', '2026-12-28T02:00:00.000Z');
  save('r3', '2026-12-28T03:00:00.000Z');

  const first = store.historyPage({ page: 1, pageSize: 2, cursor: 'first' });
  assert.deepEqual(first.items.map(record => record.id), ['r3', 'r2']);
  assert.equal(first.totalPages, 2);
  assert.equal(typeof first.nextCursor, 'string');

  save('r1', '2026-12-28T05:00:00.000Z');
  save('r4', '2026-12-28T04:00:00.000Z');
  const second = store.historyPage({ page: 2, pageSize: 2, cursor: first.nextCursor });
  assert.deepEqual(second.items.map(record => record.id), ['r1']);
  assert.equal(second.total, 3);
  assert.equal(second.totalPages, 2);
  assert.equal(second.nextCursor, null);

  assert.deepEqual(store.historyPage({ page: 2, pageSize: 2 }).items.map(record => record.id), ['r3', 'r2']);
});

test('历史HTTP接口接收游标，旧客户端无cursor时仍使用offset', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'marker-history-cursor-api-'));
  const app = await createApp({ root });
  t.after(async () => { await app.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const home = await fetch(app.url);
  const cookie = home.headers.get('set-cookie').split(';')[0];
  for (const [id, time] of [['r1', '2026-12-28T01:00:00.000Z'], ['r2', '2026-12-28T02:00:00.000Z'], ['r3', '2026-12-28T03:00:00.000Z']]) {
    app.store.save({ id, state: 'submitted', time, result: { score: 1 } });
    app.store.db.prepare('UPDATE records SET updated=? WHERE id=?').run(time, id);
  }
  const read = async params => {
    const response = await fetch(app.url + '/api/history?' + params, { headers: { Cookie: cookie } });
    return { status: response.status, body: await response.json() };
  };
  const first = await read(new URLSearchParams({ page: '1', pageSize: '2', cursor: 'first' }));
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.items.map(record => record.id), ['r3', 'r2']);
  const second = await read(new URLSearchParams({ page: '2', pageSize: '2', cursor: first.body.nextCursor }));
  assert.equal(second.status, 200);
  assert.deepEqual(second.body.items.map(record => record.id), ['r1']);
  const legacy = await read(new URLSearchParams({ page: '2', pageSize: '2' }));
  assert.equal(legacy.status, 200);
  assert.deepEqual(legacy.body.items.map(record => record.id), ['r1']);
  const changedFilter = await read(new URLSearchParams({ page: '2', pageSize: '2', cursor: first.body.nextCursor, state: 'paused' }));
  assert.equal(changedFilter.status, 400);
});

test('游标快照固定筛选成员，刷新后页数可纳入新记录', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'marker-history-cursor-filter-'));
  const store = new Store(root);
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  store.save({ id: 'older-review', state: 'review', time: '2026-12-28T01:00:00.000Z', result: { score: 1 } });
  store.db.prepare('UPDATE records SET updated=? WHERE id=?').run('2026-12-28T01:00:00.000Z', 'older-review');
  store.save({ id: 'submitted-1', state: 'submitted', time: '2026-12-28T02:00:00.000Z', result: { score: 2 } });
  store.db.prepare('UPDATE records SET updated=? WHERE id=?').run('2026-12-28T02:00:00.000Z', 'submitted-1');
  store.save({ id: 'submitted-2', state: 'submitted', time: '2026-12-28T03:00:00.000Z', result: { score: 3 } });
  store.db.prepare('UPDATE records SET updated=? WHERE id=?').run('2026-12-28T03:00:00.000Z', 'submitted-2');

  const first = store.historyPage({ page: 1, pageSize: 1, state: 'submitted', cursor: 'first' });
  assert.equal(first.total, 2);
  assert.equal(first.totalPages, 2);
  store.save({ id: 'older-review', state: 'submitted', time: '2026-12-28T04:00:00.000Z', result: { score: 1 } });
  const second = store.historyPage({ page: 2, pageSize: 1, state: 'submitted', cursor: first.nextCursor });
  assert.deepEqual(second.items.map(record => record.id), ['submitted-1']);
  assert.equal(second.total, 2);
  assert.equal(second.totalPages, 2);

  store.save({ id: 'new-submission', state: 'submitted', time: '2026-12-28T05:00:00.000Z', result: { score: 4 } });
  const refreshed = store.historyPage({ page: 1, pageSize: 1, state: 'submitted', cursor: 'first' });
  assert.equal(refreshed.total, 4);
  assert.equal(refreshed.totalPages, 4);
});
