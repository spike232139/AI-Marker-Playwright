import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {endpoint,modelListEndpoint,listModels,requestModel,extractResponse} from '../src/models.mjs';
import {importSettings} from '../src/store.mjs';
import {suiteAdapters} from '../src/suite-adapters.mjs';
import {createApp} from '../src/server.mjs';

test('模型接口保留自定义版本路径、按协议切换终点，支持独立目录地址',()=>{
  for(const base of ['https://fixture.test/v1','https://fixture.test/api/v3']){
    assert.equal(endpoint({endpoint:base}),base+'/chat/completions');
    assert.equal(modelListEndpoint({endpoint:base+'/chat/completions'}),base+'/models');
    assert.equal(endpoint({endpoint:base+'/chat/completions',protocol:'responses'}),base+'/responses');
  }
  assert.equal(endpoint({endpoint:'https://fixture.test'}),'https://fixture.test/v1/chat/completions');
  assert.equal(modelListEndpoint({endpoint:'https://fixture.test/v1beta/models',protocol:'gemini'}),'https://fixture.test/v1beta/models');
  assert.equal(modelListEndpoint({endpoint:'https://fixture.test',modelsEndpoint:'https://fixture.test/catalog'}),'https://fixture.test/catalog');
});

test('原插件对象型模型目录导入后保留ID、名称和标签',()=>{
  const imported=importSettings({presets:{active:'p',list:{p:{}}},providers:{providers:{a:{models:{m:{label:'模型名',tags:['轻量']}}}}},workflows:{workflows:{}}});
  assert.deepEqual(imported.providers.a.models,['m']);assert.equal(imported.providers.a.modelMetadata.m.label,'模型名');assert.equal(imported.providers.a.protocol,'chat');
});

test('原生 v1 配置允许名为 list 的预设且不误判为油猴配置', () => {
  for (const active of ['ordinary', 'list', 'active', 'bindings']) {
    const settings = {
      version: 1,
      active,
      presets: { [active]: { answer: 'synthetic' } },
      providers: {},
      workflows: {}
    };
    assert.deepEqual(importSettings(settings), settings);
  }
  const userscript = {
    presets: JSON.stringify({ active: 'list', list: { list: { answer: 'synthetic' } } }),
    providers: JSON.stringify({ providers: {} }),
    workflows: JSON.stringify({ workflows: {} })
  };
  const imported = importSettings(userscript);
  assert.equal(imported.active, 'list');
  assert.equal(imported.presets.list.answer, 'synthetic');
});

test('网页和 CLI 导入支持 list 预设，运行或启动期间拒绝导入时保留配置', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'marker-import-'));
  const app = await createApp({ root });
  t.after(async () => {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const settings = {
    version: 1,
    active: 'list',
    presets: { list: { answer: 'synthetic' } },
    providers: { fixture: { endpoint: 'http://127.0.0.1:9' } },
    workflows: {}
  };
  const input = path.join(root, 'import.json');
  const output = path.join(root, 'cli.json');
  fs.writeFileSync(input, JSON.stringify(settings));
  execFileSync(process.execPath, [fileURLToPath(new URL('../src/cli.mjs', import.meta.url)), 'import', input, output], { timeout: 10000 });
  assert.deepEqual(JSON.parse(fs.readFileSync(output, 'utf8')), settings);

  const home = await fetch(app.url);
  const headers = { Cookie: home.headers.get('set-cookie').split(';')[0], Origin: app.url, 'Content-Type': 'application/json' };
  const post = config => fetch(app.url + '/api/import', { method: 'POST', headers, body: JSON.stringify(config) });
  const response = await post(settings);
  assert.equal(response.status, 200, await response.text());
  const configFile = path.join(root, 'config.json');
  const providersFile = path.join(root, 'shared-providers.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(configFile, 'utf8')), settings);
  const beforeConfig = fs.readFileSync(configFile, 'utf8');
  const beforeProviders = fs.readFileSync(providersFile, 'utf8');

  for (const state of ['running', 'starting']) {
    app.state[state] = true;
    try {
      const rejected = await post({ ...settings, providers: { replacement: { endpoint: 'http://127.0.0.1:8' } } });
      assert.equal(rejected.status, 400);
      assert.match((await rejected.json()).error, /请先暂停阅卷/);
      assert.equal(fs.readFileSync(configFile, 'utf8'), beforeConfig);
      assert.equal(fs.readFileSync(providersFile, 'utf8'), beforeProviders);
    } finally { app.state[state] = false; }
  }
});

test('27个迁入适配器都有取图、评分框、填分、提交及下一份接口',()=>{
  const provenance=JSON.parse(fs.readFileSync(new URL('../vendor/adapters/upstream.json',import.meta.url),'utf8'));
  assert.equal(provenance.version,'1.21.14.0');assert.equal(Object.keys(provenance.files).length,54);
  for(const a of suiteAdapters){
    const source=fs.readFileSync(new URL('../vendor/adapters/'+a.id+'/adapter.js',import.meta.url),'utf8');
    for(const method of ['gatherAnswerImages','getScoreInputs','fillScores','submitGrade','waitForNextPaper'])assert.match(source,new RegExp('\\b'+method+'\\s*\\('),a.id+': '+method);
  }
});

test('模型目录分页、去重、错误格式不当作空列表；截断仅升级一次',async t=>{
  for(const [protocol,json] of [['responses',{incomplete_details:{reason:'max_output_tokens'}}],['gemini',{candidates:[{finishReason:'MAX_TOKENS'}]}]])assert.throws(()=>extractResponse(json,protocol),error=>error.code==='OUTPUT_TRUNCATED');
  let mode='catalog',calls=0,bodies=[];
  const server=http.createServer(async(req,res)=>{
    calls++;res.setHeader('Content-Type','application/json');
    if(mode==='catalog'){assert.equal(req.headers['x-goog-api-key'],'fixture');res.end(JSON.stringify(req.url.includes('pageToken')?{models:[{name:'models/b'},{name:'models/a'}]}:{models:[{name:'models/a'}],nextPageToken:'page2'}));return;}
    if(mode==='invalid'){res.end('{"message":"not a list"}');return;}
    let body='';for await(const chunk of req)body+=chunk;bodies.push(JSON.parse(body));
    res.end(JSON.stringify({choices:[{finish_reason:mode==='always'||calls===1?'length':'stop',message:{content:'ok'}}]}));
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>server.close(r)));
  const provider={endpoint:`http://127.0.0.1:${server.address().port}/api/v3`,apiKey:'fixture'};
  assert.deepEqual(await listModels({...provider,protocol:'gemini'}),['a','b']);assert.equal(calls,2);
  mode='invalid';await assert.rejects(listModels(provider),/保留原目录/);
  mode='once';calls=0;assert.equal(await requestModel({...provider,maxOutputTokens:50},'m','prompt',[]),'ok');assert.equal(calls,2);assert.equal(bodies[0].max_tokens,50);assert.ok(!Object.hasOwn(bodies[1],'max_tokens'));
  mode='always';calls=0;await assert.rejects(requestModel({...provider,maxOutputTokens:50},'m','prompt',[]),/截断/);assert.equal(calls,2);
});

test('模型协议拒绝空根节点和无效目录条目并保留旧目录', async t => {
  const responses = [null, { data: [null] }, { data: [{}] }];
  let responseIndex = 0;
  const server = http.createServer((_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(responses[responseIndex++]));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const provider = { endpoint: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'synthetic', models: ['existing'] };

  for (let index = 0; index < responses.length; index++) {
    const existing = [...provider.models];
    await assert.rejects(listModels(provider), /模型目录(?:响应|条目)格式.*保留原目录/);
    assert.deepEqual(provider.models, existing);
  }
  assert.throws(() => extractResponse(null, 'chat'), /模型接口响应格式无效/);
});

test('网页模型目录刷新拒绝请求设置已变化的旧响应并合并普通配置修改', { timeout: 30000 }, async t => {
  const previousOldKey = process.env.MARKER_CATALOG_RACE_OLD_KEY;
  const previousNewKey = process.env.MARKER_CATALOG_RACE_NEW_KEY;
  process.env.MARKER_CATALOG_RACE_OLD_KEY = 'synthetic-old-key';
  process.env.MARKER_CATALOG_RACE_NEW_KEY = 'synthetic-new-key';
  let pending;
  const upstream = http.createServer(async (req, res) => {
    pending.entered.resolve({ url: req.url, authorization: req.headers.authorization });
    await pending.release.promise;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ data: [{ id: 'fresh-model' }] }));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'marker-web-catalog-race-'));
  const app = await createApp({ root });
  t.after(async () => {
    pending?.release.resolve();
    await app.close();
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
    if (previousOldKey === undefined) delete process.env.MARKER_CATALOG_RACE_OLD_KEY;
    else process.env.MARKER_CATALOG_RACE_OLD_KEY = previousOldKey;
    if (previousNewKey === undefined) delete process.env.MARKER_CATALOG_RACE_NEW_KEY;
    else process.env.MARKER_CATALOG_RACE_NEW_KEY = previousNewKey;
  });
  const home = await fetch(app.url);
  const headers = { Cookie: home.headers.get('set-cookie').split(';')[0], Origin: app.url, 'Content-Type': 'application/json' };
  const post = (route, body) => fetch(app.url + route, { method: 'POST', headers, body: JSON.stringify(body) });
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;
  const scenarios = [
    { name: '独立目录地址变化', edit: providers => { providers.fixture.modelsEndpoint = upstreamUrl + '/replacement'; } },
    { name: '协议变化', edit: providers => { providers.fixture.protocol = 'gemini'; } },
    { name: '环境密钥变化', edit: providers => { providers.fixture.apiKeyEnv = 'MARKER_CATALOG_RACE_NEW_KEY'; } },
    { name: '普通设置变化', merges: true, edit: providers => {
      providers.fixture.temperature = 0.4;
      providers.fixture.endpoint = upstreamUrl + '/another-completion-api';
      providers.additional = { endpoint: upstreamUrl + '/additional', models: ['other-model'] };
    } }
  ];

  for (const scenario of scenarios) await t.test(scenario.name, async () => {
    const providers = { fixture: {
      endpoint: upstreamUrl + '/v1',
      modelsEndpoint: upstreamUrl + '/catalog',
      protocol: 'chat',
      apiKeyEnv: 'MARKER_CATALOG_RACE_OLD_KEY',
      models: ['existing-model']
    } };
    assert.equal((await post('/api/providers', { providers })).status, 200);
    pending = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
    const refreshed = post('/api/models', { name: 'fixture' });
    try {
      assert.deepEqual(await pending.entered.promise, { url: '/catalog', authorization: 'Bearer synthetic-old-key' });
      scenario.edit(providers);
      assert.equal((await post('/api/providers', { providers })).status, 200);
    } finally { pending.release.resolve(); }
    const response = await refreshed;
    assert.equal(response.status, scenario.merges ? 200 : 400);
    if (scenario.merges) providers.fixture.models = ['fresh-model'];
    else assert.match((await response.json()).error, /接口已变化，请重新获取目录/);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'shared-providers.json'), 'utf8')), providers);
  });
});
