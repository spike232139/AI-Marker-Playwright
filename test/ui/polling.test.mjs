import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchBrowser } from '../../src/browser.mjs';
import { createApp } from '../../src/server.mjs';

test('visibility polling serializes reads and preserves duplicate attention events with distinct IDs', { timeout: 60000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'marker-ui-polling-'));
  const browser = await launchBrowser({ headless: true });
  const app = await createApp({ root, browserFactory: async () => await browser.newContext() });
  t.after(async () => {
    await app.close();
    await browser.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const page = await browser.newPage();
  let delayStateResponses = false;
  let injectDuplicateAttention = false;
  let legacyAttentionCount = 0;
  let activeStateRequests = 0;
  let stateRequestCount = 0;
  let maximumConcurrentStateRequests = 0;
  let stateRequestStarted;
  let secondStateRequestCompleted;
  const firstDelayedStateRequest = new Promise(resolve => { stateRequestStarted = resolve; });
  const secondDelayedStateRequest = new Promise(resolve => { secondStateRequestCompleted = resolve; });
  await page.route('**/api/state*', async route => {
    if (injectDuplicateAttention) {
      const response = await route.fetch();
      const state = await response.json();
      const event = { time: '2026-12-27T12:00:00.000Z', message: '重复提醒测试', level: 'attention' };
      state.events.unshift({ ...event, id: 'attention-event-1' }, { ...event, id: 'attention-event-2' });
      if (legacyAttentionCount) {
        const legacyEvent = { time: '2026-12-27T12:01:00.000Z', message: '旧事件提醒测试', level: 'attention' };
        state.events.unshift(...Array.from({ length: legacyAttentionCount }, () => legacyEvent));
      }
      await route.fulfill({ response, body: JSON.stringify(state) });
      return;
    }
    if (!delayStateResponses) return route.continue();
    stateRequestCount++;
    activeStateRequests++;
    maximumConcurrentStateRequests = Math.max(maximumConcurrentStateRequests, activeStateRequests);
    if (stateRequestCount === 1) stateRequestStarted();
    await new Promise(resolve => setTimeout(resolve, 2200));
    activeStateRequests--;
    await route.continue();
    if (stateRequestCount === 2) secondStateRequestCompleted();
  });

  await page.goto(app.url);
  await page.waitForFunction(() => document.querySelector('#phase').textContent === '待开始');
  const recordedEvents = await page.evaluate(async () => {
    const post = () => fetch('/api/workspace-name', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '' })
    });
    await Promise.all([post(), post()]);
    return (await (await fetch('/api/state')).json()).events;
  });
  const sameMessageEvents = recordedEvents.filter(event => event.message === '任务名称不能为空');
  assert.equal(sameMessageEvents.length, 2);
  assert.ok(sameMessageEvents.every(event => event.id));
  assert.notEqual(sameMessageEvents[0].id, sameMessageEvents[1].id);

  delayStateResponses = true;
  await firstDelayedStateRequest;
  for (let index = 0; index < 3; index++) {
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: false });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    if (index < 2) await page.waitForTimeout(750);
  }
  await secondDelayedStateRequest;
  await page.waitForTimeout(1200);
  assert.equal(stateRequestCount, 2, 'multiple visibility changes should coalesce into one fresh read');
  assert.equal(maximumConcurrentStateRequests, 1);
  assert.equal(stateRequestCount, 2, 'the visibility follow-up should not create a second polling timer chain');

  delayStateResponses = false;
  injectDuplicateAttention = true;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.waitForFunction(() => (document.querySelector('#notice').textContent.match(/重复提醒测试/g) || []).length === 2);
  await page.waitForFunction(() => [...document.querySelectorAll('#events li')].filter(item => item.innerText.includes('重复提醒测试')).length === 2);

  legacyAttentionCount = 2;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.waitForFunction(() => (document.querySelector('#notice').textContent.match(/旧事件提醒测试/g) || []).length === 2);
  await page.waitForFunction(() => [...document.querySelectorAll('#events li')].filter(item => item.innerText.includes('旧事件提醒测试')).length === 2);
  legacyAttentionCount = 3;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.waitForFunction(() => (document.querySelector('#notice').textContent.match(/旧事件提醒测试/g) || []).length === 1);
  await page.waitForFunction(() => [...document.querySelectorAll('#events li')].filter(item => item.innerText.includes('旧事件提醒测试')).length === 3);
});
