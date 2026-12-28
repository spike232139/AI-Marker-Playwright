import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getEventListeners } from 'node:events';
import sharp from 'sharp';
import { Store } from '../src/store.mjs';
import { Runner } from '../src/runner.mjs';
import { blackRatio, detectBlank } from '../src/blank.mjs';
import {
  grade,
  requestModel,
  resetModelCapabilityCache,
  parseRetryAfterMs,
  extractHttpErrorSummary,
  DEFAULT_RATE_LIMIT_BACKOFF_MS,
  DEFAULT_SERVER_ERROR_BACKOFF_MS
} from '../src/models.mjs';
import { createApp } from '../src/server.mjs';
import { launchBrowser } from '../src/browser.mjs';

test('Store indexes, point queries getById/hasStates/hasIdentityInStates and Runner integration', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marker-store-hardening-'));
  const store = new Store(dir);
  try {
    const indexes = store.db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='records'").all().map(r => r.name);
    assert.ok(indexes.includes('idx_records_updated'));
    assert.ok(indexes.includes('idx_records_state_updated'));

    assert.equal(store.getById('missing'), null);
    assert.equal(store.getById(''), null);
    assert.equal(store.hasStates(['submitting', 'uncertain']), false);

    store.save({ id: 'rec-1', state: 'submitted', identity: 'task1:paper1', time: '2026-11-21T01:00:00Z', result: { score: 4, subScores: [] } });
    store.save({ id: 'rec-2', state: 'uncertain', identity: 'task1:paper2', time: '2026-11-21T02:00:00Z', result: { score: 2, subScores: [] } });

    assert.equal(store.getById('rec-1')?.identity, 'task1:paper1');
    assert.equal(store.hasStates(['submitting', 'uncertain']), true);
    assert.equal(store.hasStates(['filled']), false);
    assert.equal(store.hasIdentityInStates('task1:paper1', ['submitted']), true);
    assert.equal(store.hasIdentityInStates('task1:paper2', ['submitted']), false);

    // Runner stops cleanly on unresolved states via store.hasStates
    const runner = new Runner(
      { ready: async () => { throw Error('should not be reached'); }, diagnostic: async () => {} },
      store,
      { active: 'p', presets: {}, mode: 'trial' },
      async () => 'stop'
    );
    const blocked = await runner.run();
    assert.equal(blocked.paused, true);
    assert.match(blocked.reason, /提交状态不明/);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('independent Store connections atomically reserve a paper before parallel runners grade it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marker-store-claim-race-'));
  const firstStore = new Store(dir, { identityClaimTtlMs: 100 });
  const secondStore = new Store(dir, { identityClaimTtlMs: 100 });
  const settings = JSON.parse(fs.readFileSync(new URL('../config.example.json', import.meta.url)));
  settings.mode = 'unattended';
  settings.batchLimit = 1;
  settings.presets[settings.active] = {
    answer: 'synthetic answer',
    rubric: 'synthetic rubric',
    workflowId: Object.keys(settings.workflows)[0],
    scoring: { maxScore: 4, units: [] }
  };
  const snapshot = {
    identity: 'synthetic-shared-paper',
    taskId: 'synthetic-task',
    paperId: 'synthetic-shared-paper',
    strongIdentity: true,
    images: [{ url: 'https://fixture.test/image.png', ready: true }],
    units: []
  };
  let readyCalls = 0;
  const bothReady = Promise.withResolvers();
  const gradingStarted = Promise.withResolvers();
  let submissions = 0;
  const platform = {
    options: { verified: true, paperIdSelector: '#paper', submitResponseUrlPattern: '/submit$' },
    async ready() {
      readyCalls++;
      if (readyCalls === 2) bothReady.resolve();
      await bothReady.promise;
      return snapshot;
    },
    async images() { return [{ data: 'synthetic-image', buffer: Buffer.from('synthetic image'), hash: 'synthetic-hash' }]; },
    async fill() {},
    async submit() { submissions++; await new Promise(resolve => setTimeout(resolve, 20)); return { confirmed: true }; },
    async diagnostic() {}
  };
  const grade = async () => {
    gradingStarted.resolve();
    await new Promise(resolve => setTimeout(resolve, 350));
    return { score: 2, subScores: [], comment: 'synthetic grading' };
  };

  try {
    const runners = [firstStore, secondStore].map(store => new Runner(platform, store, settings, async () => 'submit', grade));
    const outcomesPromise = Promise.all(runners.map(runner => runner.run()));
    await gradingStarted.promise;
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(secondStore.claimIdentity(snapshot.identity, 'synthetic-probe'), false);
    const outcomes = await outcomesPromise;
    assert.equal(submissions, 1);
    assert.equal(outcomes.filter(outcome => outcome.count === 1).length, 1);
    assert.equal(outcomes.filter(outcome => outcome.paused && /正在处理同一答卷/.test(outcome.reason)).length, 1);
    assert.equal(firstStore.records().filter(record => record.identity === snapshot.identity && record.state === 'submitted').length, 1);
  } finally {
    firstStore.close();
    secondStore.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('identity claims renew while active, expire after a closed Store, and cannot release a replacement owner', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marker-store-claim-expiry-'));
  const firstStore = new Store(dir, { identityClaimTtlMs: 100 });
  const secondStore = new Store(dir, { identityClaimTtlMs: 100 });
  try {
    assert.equal(firstStore.claimIdentity('paper', 'owner-one'), true);
    assert.equal(secondStore.claimIdentity('paper', 'owner-two'), false);
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(firstStore.renewIdentityClaim('paper', 'owner-one'), true);
    firstStore.close();
    await new Promise(resolve => setTimeout(resolve, 120));
    assert.equal(secondStore.claimIdentity('paper', 'owner-two'), true);
    assert.equal(secondStore.releaseIdentityClaim('paper', 'owner-one'), false);
    assert.equal(secondStore.claimIdentity('paper', 'owner-three'), false);
  } finally {
    try { firstStore.close(); } catch {}
    secondStore.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('identity claims reject renewal after expiry before another owner claims them', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marker-store-expired-renewal-'));
  const store = new Store(dir);
  try {
    assert.equal(store.claimIdentity('paper', 'expired-owner'), true);
    store.db.prepare('UPDATE identity_claims SET expires_at=? WHERE identity=?').run(Date.now() - 1, 'paper');
    assert.equal(store.renewIdentityClaim('paper', 'expired-owner'), false);
    assert.equal(store.claimIdentity('paper', 'new-owner'), true);
    assert.equal(store.releaseIdentityClaim('paper', 'expired-owner'), false);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Runner rechecks protected record states after acquiring a paper claim', async t => {
  for (const state of ['submitted', 'filled', 'filling', 'submitting', 'uncertain']) {
    await t.test(state, async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marker-store-claim-state-'));
      const firstStore = new Store(dir), secondStore = new Store(dir);
      const settings = JSON.parse(fs.readFileSync(new URL('../config.example.json', import.meta.url)));
      settings.mode = 'unattended';
      settings.batchLimit = 1;
      settings.presets[settings.active] = { answer: 'synthetic answer', rubric: 'synthetic rubric', scoring: { maxScore: 4, units: [] } };
      const snapshot = { identity: 'synthetic-claim-state', taskId: 'synthetic-task', strongIdentity: true, units: [] };
      let grades = 0, fills = 0, submissions = 0;
      const platform = {
        options: { verified: true, submitResponseUrlPattern: '/submit$' },
        async ready() { return snapshot; },
        async images() { return [{ data: 'synthetic-image', buffer: Buffer.from('synthetic'), hash: 'synthetic' }]; },
        async fill() { fills++; },
        async submit() { submissions++; return { confirmed: true }; },
        async diagnostic() {}
      };
      const claim = secondStore.claimIdentity.bind(secondStore);
      secondStore.claimIdentity = (...args) => {
        // Another connection finishes or pauses between the initial lookup and acquisition.
        firstStore.save({ id: 'earlier-record', identity: snapshot.identity, state, result: { score: 2 } });
        return claim(...args);
      };
      try {
        const runner = new Runner(platform, secondStore, settings, async () => 'submit', async () => {
          grades++;
          return { score: 2, subScores: [], comment: 'synthetic grading' };
        });
        const outcome = await runner.run();
        assert.equal(outcome.paused, true);
        assert.equal(outcome.count, 0);
        assert.equal(grades, 0);
        assert.equal(fills, 0);
        assert.equal(submissions, 0);
        assert.equal(firstStore.records().length, 1);
        assert.equal(claim(snapshot.identity, 'replacement'), true);
      } finally {
        firstStore.close();
        secondStore.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

test('Runner pauses promptly when its paper claim is lost during manual review', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marker-store-claim-review-'));
  const firstStore = new Store(dir, { identityClaimTtlMs: 100 }), secondStore = new Store(dir);
  const settings = JSON.parse(fs.readFileSync(new URL('../config.example.json', import.meta.url)));
  settings.mode = 'trial';
  settings.presets[settings.active] = { answer: 'synthetic answer', rubric: 'synthetic rubric', scoring: { maxScore: 4, units: [] } };
  const snapshot = { identity: 'synthetic-claim-review', taskId: 'synthetic-task', strongIdentity: true, units: [] };
  const reviewStarted = Promise.withResolvers(), reviewDecision = Promise.withResolvers();
  let fills = 0;
  const platform = {
    async ready() { return snapshot; },
    async images() { return [{ data: 'synthetic-image', buffer: Buffer.from('synthetic'), hash: 'synthetic' }]; },
    async fill() { fills++; },
    async diagnostic() {}
  };
  const runner = new Runner(platform, firstStore, settings, () => {
    reviewStarted.resolve();
    return reviewDecision.promise;
  }, async () => ({ score: 2, subScores: [], comment: 'synthetic grading' }));
  const outcomePromise = runner.run();
  let timeout;
  try {
    await reviewStarted.promise;
    secondStore.db.prepare('UPDATE identity_claims SET expires_at=? WHERE identity=?').run(Date.now() - 1, snapshot.identity);
    assert.equal(secondStore.claimIdentity(snapshot.identity, 'replacement'), true);
    const outcome = await Promise.race([outcomePromise, new Promise((_, reject) => {
      timeout = setTimeout(() => reject(Error('Runner did not leave manual review after losing its claim')), 1000);
    })]);
    assert.equal(outcome.paused, true);
    assert.match(outcome.reason, /答卷占用已失效/);
    assert.equal(firstStore.records()[0].state, 'paused');
    assert.equal(fills, 0);
    assert.equal(getEventListeners(runner.controller.signal, 'abort').length, 0);
    assert.equal(secondStore.claimIdentity(snapshot.identity, 'third-owner'), false);
    reviewDecision.reject(Error('synthetic late review failure'));
    await new Promise(resolve => setImmediate(resolve));
  } finally {
    clearTimeout(timeout);
    reviewDecision.resolve('stop');
    await outcomePromise;
    firstStore.close();
    secondStore.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('model-client capability cache isolates models, handles double 429 with Retry-After, and sanitizes HTTP errors', async t => {
  resetModelCapabilityCache();

  assert.equal(parseRetryAfterMs('0'), 50);
  assert.equal(parseRetryAfterMs('2'), 2000);
  assert.equal(parseRetryAfterMs('120'), 15000);
  assert.equal(parseRetryAfterMs('invalid'), null);
  assert.ok(parseRetryAfterMs(new Date(Date.now() + 5000).toUTCString()) >= 50);

  assert.equal(
    extractHttpErrorSummary(JSON.stringify({ error: { message: 'Invalid Bearer secret_token_123 and sk-1234567890abcdef at https://x.test?api_key=abc999' } })),
    'Invalid Bearer [redacted] and sk-[redacted] at https://x.test?api_key=[redacted]'
  );
  assert.equal(extractHttpErrorSummary('<!doctype html><html><body>502 Bad Gateway</body></html>'), '');

  let mode = 'cache_test';
  const bodies = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    bodies.push(body);
    res.setHeader('Content-Type', 'application/json');

    if (mode === 'cache_test') {
      if (body.model === 'legacy-m' && (body.response_format || body.messages.some(m => m.role === 'system'))) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: { message: 'response_format unsupported and system role not allowed' } }));
        return;
      }
      res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '{"score":4}' } }] }));
      return;
    }

    if (mode === 'rate_limit_recover') {
      if (bodies.length <= 2) {
        res.writeHead(429, { 'Retry-After': '0' });
        res.end(JSON.stringify({ error: { message: 'Rate limit exceeded' } }));
        return;
      }
      res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '{"score":4}' } }] }));
      return;
    }

    if (mode === 'rate_limit_exhausted') {
      res.writeHead(429, { 'Retry-After': '0' });
      res.end(JSON.stringify({ error: { message: 'Quota exceeded for sk-abcdefgh123456' } }));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const provider = { endpoint: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'test-key', jsonMode: true };
  const prompt = { system: 'SYS', user: 'USR' };

  // First call downgrades legacy-m after 400 and caches it
  await requestModel(provider, 'legacy-m', prompt, [], undefined, { remaining: 6 });
  assert.equal(bodies.length, 2);

  // Second call to legacy-m uses cache directly in 1 request
  bodies.length = 0;
  await requestModel(provider, 'legacy-m', prompt, [], undefined, { remaining: 6 });
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].response_format, undefined);
  assert.equal(bodies[0].messages.length, 1);

  // Different model on same endpoint is not downgraded
  bodies.length = 0;
  await requestModel(provider, 'modern-m', prompt, [], undefined, { remaining: 6 });
  assert.equal(bodies.length, 1);
  assert.deepEqual(bodies[0].response_format, { type: 'json_object' });
  assert.equal(bodies[0].messages[0].role, 'system');

  // Double 429 recovers on 3rd attempt when Retry-After is small
  mode = 'rate_limit_recover';
  bodies.length = 0;
  const recovered = await requestModel(provider, 'modern-m', prompt, [], undefined, { remaining: 6 });
  assert.equal(recovered, '{"score":4}');
  assert.equal(bodies.length, 3);

  // Exhausted 429 surfaces sanitized upstream summary after all stepped retries
  mode = 'rate_limit_exhausted';
  bodies.length = 0;
  const budget = { remaining: 2 };
  await assert.rejects(
    requestModel(provider, 'modern-m', prompt, [], undefined, budget),
    /模型服务HTTP 429：Quota exceeded for sk-\[redacted\]/
  );
  assert.equal(bodies.length, 1 + DEFAULT_RATE_LIMIT_BACKOFF_MS.length);
  // Transient 429 retries must not consume extra logical budget slots beyond the 1 request call
  assert.equal(budget.remaining, 1);
});

test('dual review on same provider staggers secondary, coordinates 429 cooldown slots, and preserves requestBudget for arbitration', async t => {
  resetModelCapabilityCache();
  assert.deepEqual(DEFAULT_RATE_LIMIT_BACKOFF_MS, [3000, 8000, 15000, 30000]);
  assert.deepEqual(DEFAULT_SERVER_ERROR_BACKOFF_MS, [1000, 4000, 10000]);

  const arrivals = [];
  const counts = { primary: 0, secondary: 0, arbitration: 0 };
  const makePayload = score => ({
    gradingMode: 'normal',
    score,
    studentAnswer: 'x=2',
    comment: `得分${score}`,
    subScores: [],
    scoringDetails: [{ id: 'scoring-item-question-1', label: '第（1）问', score, maxScore: 10, studentAnswer: 'x=2', reason: `给${score}分` }],
    recognition: { status: 'clear', coverageChecked: true, notes: [], issues: [] },
    gradingIssues: []
  });

  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const model = body.model;
    counts[model] = (counts[model] || 0) + 1;
    arrivals.push({ model, attempt: counts[model], at: Date.now() });
    res.setHeader('Content-Type', 'application/json');

    // Simulate exact real-world failure: primary hits 429 twice, secondary hits 429 -> 503 -> 503 before recovering!
    if (model === 'primary' && counts.primary <= 2) {
      res.writeHead(429);
      res.end(JSON.stringify({ error: { message: 'Upstream rate limit exceeded, please retry later' } }));
      return;
    }
    if (model === 'secondary' && counts.secondary === 1) {
      res.writeHead(429);
      res.end(JSON.stringify({ error: { message: 'Upstream rate limit exceeded, please retry later' } }));
      return;
    }
    if (model === 'secondary' && counts.secondary <= 3) {
      res.writeHead(503);
      res.end(JSON.stringify({ error: { message: 'Service temporarily busy' } }));
      return;
    }
    // Primary gives 6, secondary gives 10 -> triggers arbitration (which requires remaining budget!)
    const score = model === 'primary' ? 6 : model === 'secondary' ? 10 : 8;
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(makePayload(score)) } }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const config = {
    workflowId: 'w',
    answer: 'x=2',
    rubric: '① 第（1）问：满分10分\n完整正确得10分。',
    scoring: { strictness: 'normal', maxScore: 10, units: [] }
  };
  const settings = {
    requestBudget: 6,
    providers: {
      sharedProxy: {
        endpoint: `http://127.0.0.1:${server.address().port}/v1`,
        apiKey: 'same-key',
        staggerMs: 80,
        cooldownSpacingMs: 60,
        rateLimitBackoffMs: [90, 120, 150, 180],
        serverErrorBackoffMs: [60, 90, 120]
      }
    },
    workflows: {
      w: {
        model: { provider: 'sharedProxy', model: 'primary' },
        dualEval: {
          enabled: true,
          questionType: 'subjective',
          threshold: 2,
          secondary: { provider: 'sharedProxy', model: 'secondary' },
          arbitration: { provider: 'sharedProxy', model: 'arbitration' }
        }
      }
    }
  };

  const progressEvents = [];
  const result = await grade(config, settings, [], undefined, e => progressEvents.push(e));
  assert.equal(result.score, 8);
  assert.equal(result.dualEval.result, 'arbitration');
  assert.equal(counts.primary, 3);
  assert.equal(counts.secondary, 4);
  assert.equal(counts.arbitration, 1);

  const firstPrimary = arrivals.find(a => a.model === 'primary' && a.attempt === 1);
  const firstSecondary = arrivals.find(a => a.model === 'secondary' && a.attempt === 1);
  // Secondary staggered + gated behind primary's initial 429 cooldown instead of colliding at t=0
  assert.ok(firstSecondary.at - firstPrimary.at >= 70, `expected stagger/cooldown gap, got ${firstSecondary.at - firstPrimary.at}ms`);
  assert.ok(progressEvents.some(e => e.role === '主评' && /接口限流\(429\)/.test(e.message || '')));
});

test('cli.mjs models uses listModels without response.ok() TypeError and saves models atomically', async t => {
  let requestedUrl = '';
  const server = http.createServer((req, res) => {
    requestedUrl = req.url;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ data: [{ id: 'cli-model-1' }, { id: 'cli-model-2' }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marker-cli-models-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    version: 1,
    active: 'p',
    presets: { p: { answer: 'a', rubric: 'r', scoring: { maxScore: 4 } } },
    providers: { main: { protocol: 'chat', endpoint: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'cli-key', models: [] } },
    workflows: { w: { model: { provider: 'main', model: '' } } }
  }, null, 2));

  const cliPath = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, 'models', configPath, 'main'], { encoding: 'utf8' });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', status => resolve({ status, stdout, stderr }));
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /保存2个模型ID/);
  assert.equal(requestedUrl, '/v1/models');
  const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.deepEqual(saved.providers.main.models, ['cli-model-1', 'cli-model-2']);
});

test('CLI models merges private settings after the request and rejects deleted or changed providers', { timeout: 30000 }, async t => {
  let holdNextModelResponse = false;
  let modelRequestArrived;
  let releaseModelResponse;
  const server = http.createServer(async (_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (holdNextModelResponse) {
      holdNextModelResponse = false;
      modelRequestArrived();
      await new Promise(resolve => { releaseModelResponse = resolve; });
      releaseModelResponse = undefined;
    }
    res.end(JSON.stringify({ data: [{ id: 'fresh-model' }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marker-cli-private-provider-race-'));
  const configPath = path.join(dir, 'config.json');
  const configForRefresh = () => ({
    version: 1,
    active: 'p',
    presets: { p: { answer: 'a', rubric: 'r', scoring: { maxScore: 4 } } },
    providers: { main: { protocol: 'chat', endpoint: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'private-fixture-key', models: [] } },
    workflows: { w: { model: { provider: 'main', model: 'old-model' } } },
    mode: 'trial'
  });
  const cliPath = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));

  t.after(async () => {
    releaseModelResponse?.();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function refreshDuringEdit(edit) {
    fs.writeFileSync(configPath, JSON.stringify(configForRefresh(), null, 2));
    const requestArrived = new Promise(resolve => { modelRequestArrived = resolve; });
    holdNextModelResponse = true;
    const resultPromise = new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [cliPath, 'models', configPath, 'main'], {
        env: { ...process.env, AI_MARKER_DATA_ROOT: dir }
      });
      let stdout = '', stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', status => resolve({ status, stdout, stderr }));
    });
    await requestArrived;
    const latest = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    edit(latest);
    fs.writeFileSync(configPath, JSON.stringify(latest, null, 2));
    releaseModelResponse();
    const result = await resultPromise;
    return { result, saved: JSON.parse(fs.readFileSync(configPath, 'utf8')) };
  }

  const merged = await refreshDuringEdit(latest => {
    latest.mode = 'manual';
    latest.presets.p.calibrationNotes = 'concurrent teacher correction';
  });
  assert.equal(merged.result.status, 0, merged.result.stderr);
  assert.equal(merged.saved.mode, 'manual');
  assert.equal(merged.saved.presets.p.calibrationNotes, 'concurrent teacher correction');
  assert.deepEqual(merged.saved.providers.main.models, ['fresh-model']);

  const changed = await refreshDuringEdit(latest => {
    latest.providers.main.endpoint = 'http://127.0.0.1:9/changed';
    latest.mode = 'manual';
  });
  assert.equal(changed.result.status, 1);
  assert.match(changed.result.stderr, /接口已变化，请重新获取目录/);
  assert.equal(changed.saved.mode, 'manual');
  assert.equal(changed.saved.providers.main.endpoint, 'http://127.0.0.1:9/changed');
  assert.deepEqual(changed.saved.providers.main.models, []);

  const deleted = await refreshDuringEdit(latest => {
    delete latest.providers.main;
    latest.mode = 'manual';
  });
  assert.equal(deleted.result.status, 1);
  assert.match(deleted.result.stderr, /接口已变化，请重新获取目录/);
  assert.equal(deleted.saved.mode, 'manual');
  assert.equal(Object.hasOwn(deleted.saved.providers, 'main'), false);
});

test('CLI reads UI shared providers for root and session settings, then saves model lists to the shared file', async t => {
  let requestedUrl = '';
  let holdNextModelResponse = false;
  let modelRequestArrived;
  let releaseModelResponse;
  const server = http.createServer(async (req, res) => {
    requestedUrl = req.url;
    res.setHeader('Content-Type', 'application/json');
    if (holdNextModelResponse) {
      holdNextModelResponse = false;
      modelRequestArrived();
      await new Promise(resolve => { releaseModelResponse = resolve; });
    }
    res.end(JSON.stringify({ data: [{ id: 'ui-provider-model' }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'marker-cli-shared-providers-'));
  const app = await createApp({ root, browserFactory: async () => { throw Error('browser should not launch'); } });
  t.after(async () => {
    await app.close();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });

  const cliPath = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const home = await fetch(app.url);
  const cookie = home.headers.get('set-cookie').split(';')[0];
  const uiProvider = {
    protocol: 'chat',
    endpoint: `http://127.0.0.1:${server.address().port}/v1`,
    apiKey: 'local-test-key',
    models: []
  };
  async function saveProviders(providers) {
    return await fetch(`${app.url}/api/providers`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: app.url, 'Content-Type': 'application/json' },
      body: JSON.stringify({ providers })
    });
  }
  const saveProvidersResponse = await saveProviders({ 'UI 本地接口': uiProvider });
  assert.equal(saveProvidersResponse.status, 200);

  const settings = await fetch(`${app.url}/api/settings`, { headers: { Cookie: cookie } });
  assert.equal(settings.status, 200);
  assert.equal((await settings.json()).providers['UI 本地接口'].endpoint, uiProvider.endpoint);

  async function refreshModels(configPath) {
    return await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [cliPath, 'models', configPath, 'UI 本地接口']);
      let stdout = '', stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', status => resolve({ status, stdout, stderr }));
    });
  }

  const rootConfig = path.join(root, 'config.json');
  const rootResult = await refreshModels(rootConfig);
  assert.equal(rootResult.status, 0, rootResult.stderr);
  assert.equal(requestedUrl, '/v1/models');

  const created = await fetch(`${app.url}/api/workspaces`, {
    method: 'POST',
    headers: { Cookie: cookie, Origin: app.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: '共享接口子任务' })
  });
  assert.equal(created.status, 200);
  const { id } = await created.json();
  const childConfig = path.join(root, 'sessions', id, 'config.json');
  const childResult = await refreshModels(childConfig);
  assert.equal(childResult.status, 0, childResult.stderr);

  const sharedProviders = JSON.parse(fs.readFileSync(path.join(root, 'shared-providers.json'), 'utf8'));
  assert.deepEqual(sharedProviders['UI 本地接口'].models, ['ui-provider-model']);
  const staleRootConfig = JSON.parse(fs.readFileSync(rootConfig, 'utf8'));
  assert.equal(Object.hasOwn(staleRootConfig.providers, 'UI 本地接口'), false);
  const childSettings = await fetch(`${app.url}/api/settings?workspace=${id}`, { headers: { Cookie: cookie } });
  assert.deepEqual((await childSettings.json()).providers['UI 本地接口'].models, ['ui-provider-model']);

  const requestArrived = new Promise(resolve => { modelRequestArrived = resolve; });
  holdNextModelResponse = true;
  const pendingRefresh = refreshModels(childConfig);
  await requestArrived;
  const concurrentProviders = JSON.parse(fs.readFileSync(path.join(root, 'shared-providers.json'), 'utf8'));
  concurrentProviders['UI 本地接口'] = { ...concurrentProviders['UI 本地接口'], apiKey: 'updated-local-test-key' };
  concurrentProviders['Concurrent UI interface'] = { protocol: 'chat', endpoint: 'http://127.0.0.1:9/v1', apiKey: 'concurrent-local-test-key', models: [] };
  const concurrentSave = await saveProviders(concurrentProviders);
  assert.equal(concurrentSave.status, 200);
  releaseModelResponse();
  const changedProviderResult = await pendingRefresh;
  assert.equal(changedProviderResult.status, 1);
  assert.match(changedProviderResult.stderr, /接口已变化，请重新获取目录/);
  const latestProviders = JSON.parse(fs.readFileSync(path.join(root, 'shared-providers.json'), 'utf8'));
  assert.equal(latestProviders['UI 本地接口'].apiKey, 'updated-local-test-key');
  assert.deepEqual(latestProviders['UI 本地接口'].models, ['ui-provider-model']);
  assert.ok(latestProviders['Concurrent UI interface']);
});

test('CLI resolves records inside AI_MARKER_DATA_ROOT', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'marker-cli-data-root-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const store = new Store(path.join(root, 'data'));
  store.save({ id: 'root-record', state: 'uncertain', identity: 'fixture-paper', time: new Date().toISOString(), result: { score: 2, subScores: [] } });
  store.close();

  const cliPath = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, 'resolve', 'root-record', 'submitted'], {
      env: { ...process.env, AI_MARKER_DATA_ROOT: root }
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', status => resolve({ status, stdout, stderr }));
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /人工核对结果已保存/);
  const resolvedStore = new Store(path.join(root, 'data'));
  try {
    assert.equal(resolvedStore.getById('root-record').state, 'submitted');
  } finally {
    resolvedStore.close();
  }
});

test('blank.mjs computes exact pixel ratios without Array spread allocation', async () => {
  const white = await sharp({ create: { width: 100, height: 100, channels: 3, background: '#ffffff' } }).png().toBuffer();
  const black = await sharp({ create: { width: 100, height: 100, channels: 3, background: '#000000' } }).png().toBuffer();

  const wRatio = await blackRatio(white, 128);
  const bRatio = await blackRatio(black, 128);
  assert.equal(wRatio.ratio, 0);
  assert.equal(bRatio.ratio, 1);

  assert.equal((await detectBlank([{ buffer: white }], [wRatio])).isBlank, true);
  assert.equal((await detectBlank([{ buffer: black }], [wRatio])).isBlank, false);
});

test('/api/workspace-name updates config.json atomically without leaking shared-providers.json', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'marker-workspace-atomic-'));
  const browser = await launchBrowser({ headless: true });
  const app = await createApp({ root, browserFactory: async () => await browser.newContext() });
  t.after(async () => {
    await app.close();
    await browser.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const sharedPath = path.join(root, 'shared-providers.json');
  fs.writeFileSync(sharedPath, JSON.stringify({ secretProvider: { protocol: 'chat', endpoint: 'https://api.example.com/v1', apiKey: 'do-not-leak' } }, null, 2));

  const page = await browser.newPage();
  await page.goto(app.url);
  await page.waitForFunction(() => document.querySelector('#phase').textContent === '待开始');
  const res = await page.evaluate(async () => {
    const response = await fetch('/api/workspace-name', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '原子任务名' })
    });
    return await response.json();
  });
  assert.equal(res.ok, true);

  const localCfg = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
  assert.equal(localCfg.workspaceName, '原子任务名');
  assert.equal(Object.hasOwn(localCfg.providers || {}, 'secretProvider'), false);
});
