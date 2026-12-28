import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { trackZhixueTopics, isZhixueApiUrl, matchesZhixueCommitUrl } from '../src/zhixue-receipt.mjs';
import { verifyManualResponse } from '../src/adaptation.mjs';
import { ZhixuePlatform } from '../src/platform.mjs';
import { SuitePlatform } from '../src/suite-platform.mjs';

const hosts = ['pt-ali-bj.zhixue.com', 'pt-ali-bj-re.zhixue.com'];
const info = scan => ({detail:{scanRecordId:scan,markingPaperId:'paper',topicImageIds:['https://fixture.test/image.jpg']},item:{id:'["item"]'},topicNumStr:'12,-1'});
const commit = host => `https://${host}/marking/marking/commitTopic/`;
const body = {markingPaperId:'paper',id:'["item"]',markingScores:"{'12,-1':2}"};

test('两种真实路由均识别当前及预取答卷，仍按来源页面隔离', async () => {
  const context = new EventEmitter(), pages = [{}, {}]; context.pages = () => pages;
  const tracker = trackZhixueTopics(context);
  const emit = (host, page, prefetch = false) => context.emit('response', {
    url:()=>`https://${host}/marking/marking/personal/${prefetch?'preLoadScanrecorddetail':'scanrecorddetail'}/`,
    request:()=>({method:()=> 'POST',frame:()=>({page:()=>page})}),
    json:async()=>({code:200,data:{[prefetch?'nextTopicInfo':'topicInfo']:info(prefetch?'next':host)}})
  });
  for (const [i,host] of hosts.entries()) emit(host,pages[i]);
  for (const [i,host] of hosts.entries()) {
    const topic = await tracker.match(['https://fixture.test/image.jpg'],'paper',pages[i]);
    assert.equal(topic.scanRecordId,host); assert.equal(topic.apiOrigin,`https://${host}`);
    assert.equal(matchesZhixueCommitUrl(commit(host),topic),true);
    assert.equal(matchesZhixueCommitUrl(commit(hosts[1-i]),topic),false);
    assert.equal(await tracker.match(['https://fixture.test/other.jpg'],'paper',pages[i]),null);
    assert.equal(await tracker.match(['https://fixture.test/image.jpg'],'other',pages[i]),null);
  }
  emit('pt-ali-bj.zhixue.com.attacker.test',pages[0]);
  assert.equal((await tracker.match(['https://fixture.test/image.jpg'],'paper',pages[0])).scanRecordId,hosts[0]);
  emit(hosts[0],pages[0],true);
  assert.equal(await tracker.match(['https://fixture.test/image.jpg'],'paper',pages[0]),null);
  tracker.close();
});

test('未结束的答卷响应正文有界等待，超时后保持身份待决直到正文结束', { timeout: 2000 }, async t => {
  const context = new EventEmitter(), page = {};
  context.pages = () => [page];
  const tracker = trackZhixueTopics(context, { responseTimeoutMs: 25 });
  const pendingBody = Promise.withResolvers();
  t.after(() => { pendingBody.resolve({}); tracker.close(); });
  const emit = (path, json) => context.emit('response', {
    url: () => `https://${hosts[0]}/marking/marking/personal/${path}/`,
    request: () => ({ method: () => 'POST', frame: () => ({ page: () => page }) }),
    json
  });
  emit('scanrecorddetail', async () => ({ code: 200, data: { topicInfo: info('current') } }));
  assert.equal((await tracker.match(['https://fixture.test/image.jpg'], 'paper', page)).scanRecordId, 'current');

  emit('preLoadScanrecorddetail', () => pendingBody.promise);
  await assert.rejects(tracker.match(['https://fixture.test/image.jpg'], 'paper', page), /答卷接口响应正文读取超时/);
  await assert.rejects(tracker.match(['https://fixture.test/image.jpg'], 'paper', page), /答卷接口响应正文读取超时/);
  await assert.rejects(tracker.current(), /答卷接口响应正文读取超时/);

  pendingBody.resolve({ code: 200, data: { nextTopicInfo: info('next') } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(await tracker.match(['https://fixture.test/image.jpg'], 'paper', page), null);
});

test('关闭答卷跟踪器立即解除 match 和 current 等待并忽略迟到正文', { timeout: 2000 }, async t => {
  const context = new EventEmitter(), page = {};
  context.pages = () => [page];
  const tracker = trackZhixueTopics(context);
  const pendingBody = Promise.withResolvers();
  t.after(() => { pendingBody.resolve({}); tracker.close(); });
  context.emit('response', {
    url: () => `https://${hosts[0]}/marking/marking/personal/scanrecorddetail/`,
    request: () => ({ method: () => 'POST', frame: () => ({ page: () => page }) }),
    json: () => pendingBody.promise
  });
  const waiting = Promise.all([tracker.match(['https://fixture.test/image.jpg'], 'paper', page), tracker.current()]);
  tracker.close();
  const result = await Promise.race([waiting, new Promise(resolve => setTimeout(() => resolve('blocked'), 100))]);
  assert.deepEqual(result, [null, null]);
  assert.equal(context.listenerCount('response'), 0);

  pendingBody.resolve({ code: 200, data: { topicInfo: info('late') } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(await tracker.current(), null);
  assert.equal(await tracker.match(['https://fixture.test/image.jpg'], 'paper', page), null);
});

test('异步答卷正文完成后核验身份并继续按来源页面隔离', async t => {
  const context = new EventEmitter(), pages = [{}, {}];
  context.pages = () => pages;
  const tracker = trackZhixueTopics(context);
  const pendingBodies = pages.map(() => Promise.withResolvers());
  t.after(() => { pendingBodies.forEach(body => body.resolve({})); tracker.close(); });
  pages.forEach((page, index) => context.emit('response', {
    url: () => `https://${hosts[index]}/marking/marking/personal/scanrecorddetail/`,
    request: () => ({ method: () => 'POST', frame: () => ({ page: () => page }) }),
    json: () => pendingBodies[index].promise
  }));
  let settled = false;
  const matching = tracker.match(['https://fixture.test/image.jpg'], 'paper', pages[0]).then(topic => { settled = true; return topic; });
  pendingBodies[1].resolve({ code: 200, data: { topicInfo: info('page-2') } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  pendingBodies[0].resolve({ code: 200, data: { topicInfo: info('page-1') } });
  assert.equal((await matching).scanRecordId, 'page-1');
  assert.equal((await tracker.match(['https://fixture.test/image.jpg'], 'paper', pages[1])).scanRecordId, 'page-2');
});

test('等待答卷正文时 ready 的加载期限与暂停信号仍生效', { timeout: 2000 }, async t => {
  for (const Platform of [ZhixuePlatform, SuitePlatform]) {
    const context = new EventEmitter();
    const page = { url: () => 'https://www.zhixue.com/marking?markingPaperId=paper' };
    context.pages = () => [page];
    const tracker = trackZhixueTopics(context);
    const pendingBody = Promise.withResolvers();
    t.after(() => { pendingBody.resolve({}); tracker.close(); });
    context.emit('response', {
      url: () => `https://${hosts[0]}/marking/marking/personal/preLoadScanrecorddetail/`,
      request: () => ({ method: () => 'POST', frame: () => ({ page: () => page }) }),
      json: () => pendingBody.promise
    });
    const platform = new Platform(page, { platform: { loadTimeoutMs: 40 } }, '.');
    platform.topicTracker = tracker;
    platform.completed = async () => false;
    platform.frame = async () => ({
      evaluate: async (_callback, options) => options ? {
        images: [{ url: 'https://fixture.test/image.jpg', ready: true }],
        taskId: 'task', url: page.url()
      } : null,
      locator: () => ({ evaluateAll: async () => [{ label: '总分', maxScore: 10 }] })
    });
    const controller = new AbortController();
    const pause = Error('synthetic pause');
    setTimeout(() => controller.abort(pause), 10);
    await assert.rejects(platform.ready(undefined, controller.signal, true), error => error === pause);
    await assert.rejects(platform.ready(undefined, undefined, true), /页面或下一份答卷未就绪/);
  }
});

test('仅接受已观察到的HTTPS路由，提交来源及原答卷分数必须匹配', () => {
  for (const value of ['http://pt-ali-bj.zhixue.com','https://pt-ali-bj.zhixue.com:444','https://pt-ali-bj.zhixue.com.attacker.test','https://evil.zhixue.com','https://user@pt-ali-bj.zhixue.com']) assert.equal(isZhixueApiUrl(value),false);
  for (const host of hosts) {
    const snapshot={networkTopic:{scanRecordId:'scan',markingPaperId:'paper',itemIds:['item'],topicNumStr:'12,-1',apiOrigin:`https://${host}`}};
    const candidate={url:commit(host),status:200,requestBody:body,responseBody:{result:'success'}};
    assert.equal(verifyManualResponse({},snapshot,[2],candidate).confirmed,true);
    assert.throws(()=>verifyManualResponse({},snapshot,[2],{...candidate,url:commit(hosts.find(h=>h!==host))}),/接口/);
    assert.throws(()=>verifyManualResponse({},snapshot,[3],candidate),/分数/);
    assert.throws(()=>verifyManualResponse({},snapshot,[2],{...candidate,requestBody:{...body,id:'["other"]'}}),/编号/);
    assert.throws(()=>verifyManualResponse({},snapshot,[2],{...candidate,responseBody:{result:'failed'}}),/成功/);
  }
});

test('提交跟随当前答卷接口来源，旧测试域名配置不阻塞新路由', async () => {
  for (const host of hosts) {
    let clicked=0;
    const request={method:()=> 'POST',url:()=>commit(host),postData:()=>new URLSearchParams(body).toString()};
    const response={url:()=>commit(host),request:()=>request,ok:()=>true,status:()=>200,json:async()=>({result:'success'})};
    const page={waitForResponse:predicate=>{
      assert.equal(predicate({...response,url:()=>commit(hosts.find(h=>h!==host))}),false);
      assert.equal(predicate(response),true);return Promise.resolve(response);
    }};
    const platform=new ZhixuePlatform(page,{platform:{verified:true,submitResponseUrlPattern:'^https://pt-ali-bj-re\\.zhixue\\.com/marking/marking/commitTopic/$'}},'.');
    platform.assertCurrent=async()=>{};
    platform.frame=async()=>({locator:selector=>selector===platform.inputSelector()?{count:async()=>1,nth:()=>({inputValue:async()=> '2'})}:{click:async()=>{clicked++;}}});
    const topic={scanRecordId:'scan',markingPaperId:'paper',itemIds:['item'],topicNumStr:'12,-1',apiOrigin:`https://${host}`};
    assert.equal((await platform.submit({networkTopic:topic},[2])).confirmed,true);assert.equal(clicked,1);
    await assert.rejects(platform.submit({networkTopic:{...topic,apiOrigin:undefined}},[2]),/来源/);
    assert.equal(clicked,1);
  }
});

test('SuitePlatform 内置智学网回退保留人工提交测试选项', async () => {
  let clicked = 0;
  const topic = { scanRecordId: 'scan', markingPaperId: 'paper', itemIds: ['item'], topicNumStr: '12,-1', apiOrigin: `https://${hosts[0]}` };
  const request = { method: () => 'POST', url: () => commit(hosts[0]), postData: () => new URLSearchParams(body).toString() };
  const response = { url: () => commit(hosts[0]), request: () => request, ok: () => true, status: () => 200, json: async () => ({ result: 'success' }) };
  const page = { url: () => 'https://fixture.test/marking', waitForResponse: predicate => {
    assert.equal(predicate(response), true);
    return Promise.resolve(response);
  } };
  const platform = new SuitePlatform(page, { platform: { manualSubmissionTest: true, submitResponseUrlPattern: '/commitTopic/$' } }, '.');
  platform.assertCurrent = async () => {};
  platform.frame = async () => ({ locator: selector => selector === platform.inputSelector()
    ? { count: async () => 1, nth: () => ({ inputValue: async () => '2' }) }
    : { click: async () => { clicked++; } } });
  await assert.rejects(platform.submit({ networkTopic: topic }, [2]), /禁止自动提交/);
  assert.equal((await platform.submit({ networkTopic: topic }, [2], { manualTest: true })).confirmed, true);
  assert.equal(clicked, 1);
});
