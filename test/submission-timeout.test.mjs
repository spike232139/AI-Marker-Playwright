import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { ZhixuePlatform } from '../src/platform.mjs';
import { SuitePlatform } from '../src/suite-platform.mjs';
import { Runner } from '../src/runner.mjs';

function submissionFixture(Platform, {
  json = async () => ({ success: true }),
  requestBody = { paperId: 'synthetic-paper', scores: [2] },
  waitForResponse,
  onClick = async () => {}
} = {}) {
  let clicks = 0, evaluations = 0;
  const request = { method: () => 'POST', postData: () => JSON.stringify(requestBody) };
  const response = {
    request: () => request,
    url: () => 'https://fixture.test/submit',
    status: () => 200,
    ok: () => true,
    json
  };
  const page = {
    url: () => 'https://fixture.test/marking',
    waitForResponse: waitForResponse || (predicate => {
      assert.equal(predicate(response), true);
      return Promise.resolve(response);
    })
  };
  const platform = new Platform(page, { platform: {
    verified: true,
    paperIdSelector: '#paper',
    identityRequestField: 'paperId',
    scoresRequestField: 'scores',
    submitResponseUrlPattern: '/submit$',
    submitTimeoutMs: 20
  } }, '.');
  const click = async () => { clicks++; await onClick(); };
  platform.assertCurrent = async () => {};
  platform.frame = async () => ({
    locator: selector => selector === platform.inputSelector()
      ? { count: async () => 1, nth: () => ({ inputValue: async () => '2' }) }
      : { click },
    evaluate: async () => {
      evaluations++;
      if (evaluations === 1) return ['2'];
      await click();
      return true;
    }
  });
  const snapshot = {
    identity: 'task:synthetic-paper',
    taskId: 'task',
    paperId: 'synthetic-paper',
    strongIdentity: true,
    units: []
  };
  if (Platform === SuitePlatform) snapshot.adapterId = 'synthetic-adapter';
  return { platform, snapshot, clicks: () => clicks };
}

for (const Platform of [ZhixuePlatform, SuitePlatform]) {
  test(`${Platform.name} bounds unfinished submission bodies and ignores late success`, { timeout: 5000 }, async () => {
    const body = Promise.withResolvers();
    const fixture = submissionFixture(Platform, { json: () => body.promise });
    const attempt = fixture.platform.submit(fixture.snapshot, [2]).then(value => ({ value }), error => ({ error }));
    let watchdog;
    try {
      const outcome = await Promise.race([attempt, new Promise(resolve => {
        watchdog = setTimeout(() => resolve({ blocked: true }), 300);
      })]);
      assert.match(outcome.error?.message || '', /提交状态不明.*提交响应正文读取超时/);
      assert.equal(fixture.clicks(), 1);
      body.resolve({ success: true });
      assert.equal(await attempt, outcome);
    } finally {
      clearTimeout(watchdog);
      body.resolve({ success: true });
      await attempt;
    }
  });

  test(`${Platform.name} retains submission identity, scores and business-result validation`, async () => {
    const scenarios = [
      { options: {}, expected: null },
      { options: { requestBody: { paperId: 'another-paper', scores: [2] } }, expected: /答卷ID/ },
      { options: { requestBody: { paperId: 'synthetic-paper', scores: [1] } }, expected: /分数/ },
      { options: { json: async () => ({ success: false }) }, expected: /业务结果/ },
      { options: { json: async () => { throw Error('synthetic invalid JSON'); } }, expected: /synthetic invalid JSON/ }
    ];
    for (const { options, expected } of scenarios) {
      const fixture = submissionFixture(Platform, options);
      if (expected) await assert.rejects(fixture.platform.submit(fixture.snapshot, [2]), expected);
      else assert.equal((await fixture.platform.submit(fixture.snapshot, [2])).confirmed, true);
      assert.equal(fixture.clicks(), 1);
    }
  });

  test(`${Platform.name} body timeout persists uncertain state and blocks rerun`, { timeout: 5000 }, async () => {
    const body = Promise.withResolvers();
    const fixture = submissionFixture(Platform, { json: () => body.promise });
    fixture.platform.ready = async () => fixture.snapshot;
    fixture.platform.images = async () => [{ data: 'synthetic-image', hash: 'synthetic-hash' }];
    fixture.platform.fill = async () => {};
    fixture.platform.diagnostic = async () => {};
    const records = new Map();
    const store = {
      records: () => [...records.values()],
      save: record => records.set(record.id, structuredClone(record)),
      log() {},
      images: async () => []
    };
    const settings = {
      active: 'p',
      mode: 'unattended',
      batchLimit: 1,
      presets: { p: { answer: 'synthetic answer', rubric: 'synthetic rubric', scoring: { maxScore: 4, units: [] } } }
    };
    const grade = async () => ({ score: 2, subScores: [], comment: 'synthetic grading' });
    const createRunner = () => new Runner(fixture.platform, store, settings, async () => 'submit', grade);
    const attempt = createRunner().run();
    let watchdog;
    try {
      const outcome = await Promise.race([attempt, new Promise(resolve => {
        watchdog = setTimeout(() => resolve({ blocked: true }), 300);
      })]);
      assert.equal(outcome.paused, true);
      assert.equal(outcome.count, 0);
      assert.match(outcome.reason, /提交响应正文读取超时/);
      const [record] = store.records();
      assert.equal(record.state, 'uncertain');
      assert.equal(record.receipt, undefined);
      assert.equal(record.result.score, 2);
      body.resolve({ success: true });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(store.records()[0].state, 'uncertain');
      const restarted = await createRunner().run();
      assert.match(restarted.reason, /状态不明/);
      assert.equal(fixture.clicks(), 1);
    } finally {
      clearTimeout(watchdog);
      body.resolve({ success: true });
      await attempt;
    }
  });
}

test('submission listeners handle rejection while a button is still pending', { timeout: 10000 }, () => {
  const script = [
    `import { ZhixuePlatform } from ${JSON.stringify(new URL('../src/platform.mjs', import.meta.url).href)};`,
    `import { SuitePlatform } from ${JSON.stringify(new URL('../src/suite-platform.mjs', import.meta.url).href)};`,
    `import assert from 'node:assert/strict';`,
    submissionFixture.toString(),
    `const unhandled = [];
     process.on('unhandledRejection', error => unhandled.push(error.message));
     process.on('rejectionHandled', () => {});
     for (const Platform of [ZhixuePlatform, SuitePlatform]) {
       const fixture = submissionFixture(Platform, {
         waitForResponse: () => Promise.reject(Error('synthetic header timeout')),
         onClick: () => new Promise(resolve => setTimeout(resolve, 30))
       });
       await assert.rejects(fixture.platform.submit(fixture.snapshot, [2]), /提交状态不明.*synthetic header timeout/);
     }
     console.log(JSON.stringify(unhandled));`
  ].join('\n');
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), []);
});
