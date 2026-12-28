import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHistoryUI } from '../../ui/history.js';

class FakeElement {
  constructor(tagName) {
    this.tagName = tagName;
    this.children = [];
    this.hidden = false;
    this.value = '';
    this.disabled = false;
  }

  append(...elements) { this.children.push(...elements); }
  replaceChildren(...elements) { this.children = elements; }
}

test('history cursor resets across query scopes and recovers from an expired page cursor', async t => {
  const originalDocument = globalThis.document;
  globalThis.document = { createElement: tagName => new FakeElement(tagName) };
  t.after(() => { globalThis.document = originalDocument; });

  const controls = new Map([
    ['historyPageSize', { value: '2' }], ['historyFilter', { value: '' }],
    ['historySearch', { value: '' }], ['arbitrationFilter', { value: '' }],
    ...['historyEmpty', 'historyCount', 'historyMetrics', 'historyPage', 'historyPrev', 'historyNext', 'historyRows'].map(id => [id, new FakeElement(id)])
  ]);
  const requests = [];
  let workspace = 'default';
  let page = 1;
  let expireCursorOnce = false;
  let delayNextHistoryRequest = false;
  let rejectPendingHistoryRequest;
  const api = async path => {
    if (path === '/api/metrics') return null;
    const url = new URL(path, 'http://fixture.test');
    const cursor = url.searchParams.get('cursor');
    requests.push({ cursor, page: url.searchParams.get('page'), pageSize: url.searchParams.get('pageSize'), search: url.searchParams.get('search') || '', workspace });
    if (delayNextHistoryRequest) {
      delayNextHistoryRequest = false;
      await new Promise((resolve, reject) => { rejectPendingHistoryRequest = reject; });
    }
    if (cursor !== 'first' && expireCursorOnce) {
      expireCursorOnce = false;
      throw Error('历史分页快照已过期，请重新查询');
    }
    const resultPage = Number(url.searchParams.get('page'));
    return {
      items: [{ id: resultPage === 1 ? 'first-page-record' : 'later-page-record', state: 'submitted', time: new Date().toISOString(), result: { score: 1 } }],
      total: 3,
      page: resultPage,
      pageSize: Number(url.searchParams.get('pageSize')),
      totalPages: 2,
      currentCursor: cursor === 'first' ? 'canonical-page-1' : cursor,
      nextCursor: resultPage === 1 ? 'cursor-page-2' : null
    };
  };
  const history = createHistoryUI({
    $: id => controls.get(id),
    api,
    states: { submitted: '已提交' },
    getPage: () => page,
    setPage: value => { page = value; },
    setSelectedRecord() {},
    renderImages() {},
    getWorkspace: () => workspace
  });

  await history.renderHistory();
  assert.deepEqual(requests.at(-1), { cursor: 'first', page: '1', pageSize: '2', search: '', workspace: 'default' });
  page = 2;
  await history.renderHistory();
  assert.deepEqual(requests.at(-1), { cursor: 'cursor-page-2', page: '2', pageSize: '2', search: '', workspace: 'default' });
  page = 1;
  await history.renderHistory();
  assert.equal(requests.at(-1).cursor, 'canonical-page-1');
  page = 2;
  await history.renderHistory();
  assert.equal(requests.at(-1).cursor, 'cursor-page-2');

  controls.get('historySearch').value = 'filtered';
  await history.renderHistory();
  assert.equal(page, 1);
  assert.equal(requests.at(-1).cursor, 'first');
  assert.equal(requests.at(-1).search, 'filtered');

  controls.get('historyPageSize').value = '1';
  await history.renderHistory();
  assert.equal(requests.at(-1).cursor, 'first');
  assert.equal(requests.at(-1).pageSize, '1');

  workspace = 'another-workspace';
  await history.renderHistory();
  assert.equal(requests.at(-1).cursor, 'first');
  assert.equal(requests.at(-1).workspace, 'another-workspace');

  page = 2;
  expireCursorOnce = true;
  await history.renderHistory();
  assert.equal(page, 1);
  assert.equal(requests.at(-2).cursor, 'cursor-page-2');
  assert.equal(requests.at(-1).cursor, 'first');

  page = 2;
  history.resetCursor();
  await history.renderHistory();
  assert.equal(page, 1);
  assert.equal(requests.at(-1).cursor, 'first');

  expireCursorOnce = true;
  await history.renderHistory();
  assert.equal(page, 1);
  assert.equal(requests.at(-2).cursor, 'canonical-page-1');
  assert.equal(requests.at(-1).cursor, 'first');

  page = 2;
  delayNextHistoryRequest = true;
  const staleRequest = history.renderHistory();
  controls.get('historySearch').value = 'latest-filter';
  await history.renderHistory();
  page = 2;
  await history.renderHistory();
  const latestRequestCount = requests.length;
  rejectPendingHistoryRequest(Error('历史分页快照已过期，请重新查询'));
  await staleRequest;
  assert.equal(page, 2);
  assert.equal(requests.length, latestRequestCount);
  assert.equal(requests.at(-1).search, 'latest-filter');
});
