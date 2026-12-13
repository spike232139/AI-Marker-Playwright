import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {requestModel,grade,listModels} from '../src/models.mjs';
import { MAX_MODEL_RESPONSE_BYTES } from '../src/model-client.mjs';

test('模型响应恰好达到字节上限仍可解析，超过上限的 HTTP 错误和模型目录不再读取', async context => {
  const provider = { endpoint: 'http://127.0.0.1', apiKey: 'fixture', stream: false, serverErrorBackoffMs: [1] };
  const body = Buffer.alloc(MAX_MODEL_RESPONSE_BYTES, ' ');
  body.write(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '结果' } }] }));
  let requests = 0, cancelled = 0;
  context.mock.method(globalThis, 'fetch', async () => {
    requests++;
    if (requests === 1) return new Response(body, { headers: { 'Content-Length': body.byteLength } });
    const stream = new ReadableStream({ cancel() { cancelled++; } });
    return new Response(stream, { status: requests === 2 ? 503 : 200, headers: { 'Content-Length': body.byteLength + 1 } });
  });
  assert.equal(await requestModel(provider, 'fixture', 'prompt', []), '结果');
  await assert.rejects(requestModel(provider, 'fixture', 'prompt', []), { code: 'MODEL_RESPONSE_TOO_LARGE' });
  await assert.rejects(listModels(provider), { code: 'MODEL_RESPONSE_TOO_LARGE' });
  assert.equal(requests, 3);
  assert.equal(cancelled, 2);
});

test('双评流式响应按实际字节累计，超限取消读取且不重试、不转仲裁', async context => {
  const calls = [];
  let cancelled = false;
  context.mock.method(globalThis, 'fetch', async (_url, init) => {
    const { model } = JSON.parse(init.body);
    calls.push(model);
    if (model === 'primary') {
      const chunk = Buffer.alloc(3 * 1024 * 1024, '题');
      const stream = new ReadableStream({
        start(controller) {
          for (let bytes = 0; bytes <= MAX_MODEL_RESPONSE_BYTES + chunk.length; bytes += chunk.length) controller.enqueue(chunk);
          controller.close();
        },
        cancel() { cancelled = true; }
      });
      return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
    }
    const content = JSON.stringify({ score: 2, studentAnswer: 'fixture', comment: 'fixture', subScores: [], scoringDetails: [{ label: '评分点', score: 2, maxScore: 2 }] });
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
  });
  const entry = model => ({ provider: 'fixture', model });
  const settings = {
    providers: { fixture: { endpoint: 'http://127.0.0.1', apiKey: 'fixture' } },
    workflows: { workflow: { model: entry('primary'), dualEval: { enabled: true, secondary: entry('secondary'), arbitration: entry('arbitration') } } }
  };
  const config = { answer: 'fixture', rubric: '评分点：2分', workflowId: 'workflow', scoring: { maxScore: 2 } };
  await assert.rejects(grade(config, settings, []), error => {
    assert.match(error.message, /模型响应过大/);
    assert.equal(error.modelRequestFailure.code, 'MODEL_RESPONSE_TOO_LARGE');
    assert.equal(error.modelRequestFailure.attempts, 1);
    assert.equal(error.modelRequestFailure.limitBytes, MAX_MODEL_RESPONSE_BYTES);
    return true;
  });
  assert.equal(cancelled, true);
  assert.deepEqual(calls, ['primary', 'secondary']);
});

test('断线有限重试、持续失败诊断、鉴权不重试及暂停取消',async t=>{
  let calls=0, mode='once';
  const server=http.createServer((req,res)=>{
    calls++;
    if(mode==='reset'||mode==='once'&&calls===1){req.socket.destroy();return;}
    if(mode==='auth'){res.writeHead(401);res.end('{}');return;}
    if(mode==='slow'){setTimeout(()=>{if(!res.destroyed)res.end('{}');},1500);return;}
    res.setHeader('Content-Type','application/json');res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{content:'{"score":2}'}}]}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));
  const provider={endpoint:`http://127.0.0.1:${server.address().port}`,apiKey:'test'};
  const call=(signal,budget={remaining:6})=>requestModel(provider,'fixture','prompt',[],signal,budget);
  assert.equal(await call(),JSON.stringify({score:2}));assert.equal(calls,2);
  mode='reset';calls=0;await assert.rejects(call(),error=>{assert.match(error.message,/重试后仍失败/);assert.equal(error.modelRequestFailure.attempts,2);return true;});assert.equal(calls,2);
  calls=0;await assert.rejects(call(undefined,{remaining:1}),/网络连接/);assert.equal(calls,1);
  mode='auth';calls=0;await assert.rejects(call(),/HTTP 401/);assert.equal(calls,1);
  mode='reset';calls=0;const controller=new AbortController();const pending=call(controller.signal);setTimeout(()=>controller.abort(Error('用户暂停')),100);await assert.rejects(pending,/用户暂停/);assert.equal(calls,1);
  mode='slow';calls=0;await assert.rejects(requestModel({...provider,timeoutMs:1000},'fixture','prompt',[]),/请求超时/);assert.equal(calls,1);
});

test('无效JSON和合计冲突重试时发送针对性纠错提示',async t=>{
  let requests=[];
  const server=http.createServer(async(req,res)=>{let body='';for await(const chunk of req)body+=chunk;const prompt=JSON.parse(body).messages.flatMap(m=>Array.isArray(m.content)?m.content.filter(p=>p.type==='text').map(p=>p.text):[m.content]).join('\n');requests.push(prompt);const content=requests.length===1?'not json':JSON.stringify({studentAnswer:'fixture',recognition:{status:'clear',coverageChecked:true,notes:[],issues:[]},score:1,comment:'fixture',diligenceLevel:0,subScores:[],scoringDetails:[{label:'内容',score:1,maxScore:2}]});res.setHeader('Content-Type','application/json');res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{content}}]}));});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));
  const config={answer:'fixture',rubric:'内容：2分',workflowId:'w',scoring:{maxScore:2,units:[]}};
  const settings={providers:{p:{endpoint:`http://127.0.0.1:${server.address().port}`,apiKey:'test'}},workflows:{w:{model:{provider:'p',model:'fixture'}}}};
  const result=await grade(config,settings,[],new AbortController().signal);
  assert.equal(requests.length,2);assert.match(requests[1],/上一版不是完整合法的JSON/);assert.equal(result.score,1);
});
