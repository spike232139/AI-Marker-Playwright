import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.mjs';

async function fixture(context) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'marker-body-'));
  const app = await createApp({ root });
  context.after(async () => {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const home = await fetch(app.url);
  const headers = { Cookie: home.headers.get('set-cookie').split(';')[0], Origin: app.url, 'Content-Type': 'application/json' };
  const post = (route, body) => fetch(app.url + route, { method: 'POST', headers, body, duplex: 'half' });
  const child = await (await post('/api/workspaces', '{}')).json();
  assert.ok(child.id);
  const name = async suffix => (await (await fetch(app.url + '/api/settings' + suffix, { headers })).json()).workspaceName;
  return { app, post, name, childSuffix: `?workspace=${child.id}` };
}

test('本地和代理请求跨分块拆开 UTF-8 字符时保留原文', { timeout: 10000 }, async context => {
  const { app, post, name, childSuffix } = await fixture(context);
  for (const suffix of ['', childSuffix]) {
    const expected = '题目与答案📚';
    const body = Buffer.from(JSON.stringify({ name: expected }));
    const split = body.indexOf('题') + 1;
    const firstChunk = new Promise(resolve => app.server.prependOnceListener('request', request => request.once('data', resolve)));
    async function* chunks() {
      yield body.subarray(0, split);
      await firstChunk;
      yield body.subarray(split);
    }
    const response = await post('/api/workspace-name' + suffix, chunks());
    assert.equal(response.status, 200);
    assert.equal(await name(suffix), expected);
  }
});

test('请求体恰好 25 MiB 可用，声明长度和分块上传超出一字节均返回 413 且不修改任务', async context => {
  const { post, name, childSuffix } = await fixture(context);
  const limit = 25 * 1024 * 1024;
  const body = Buffer.alloc(limit + 1, ' ');
  body.write('{"name":"原名"}');
  assert.equal((await post('/api/workspace-name', body.subarray(0, limit))).status, 200);
  body.write('{"name":"改名"}');
  async function* chunks() {
    yield body.subarray(0, limit);
    yield body.subarray(limit);
  }
  for (const [suffix, payload] of [['', body], [childSuffix, chunks()]]) {
    const before = await name(suffix);
    const response = await post('/api/workspace-name' + suffix, payload);
    assert.equal(response.status, 413);
    assert.match((await response.json()).error, /请求体过大.*25 MiB/);
    assert.equal(await name(suffix), before);
  }
});
