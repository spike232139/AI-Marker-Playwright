import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {launchBrowser} from '../src/browser.mjs';
import {createApp} from '../src/server.mjs';

let browser;
before(async()=>{browser=await launchBrowser({headless:true});});
after(async()=>{await browser?.close();});

const text=value=>typeof value==='string'?value:value?.text;

async function fixture(context) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'marker-save-actions-'));
  const app=await createApp({root});
  const session=await browser.newContext({viewport:{width:1440,height:1000}});
  const page=await session.newPage(),errors=[];
  page.setDefaultTimeout(10000);
  page.on('pageerror',error=>errors.push(error.message));
  context.after(async()=>{await session.close();await app.close();fs.rmSync(root,{recursive:true,force:true});assert.deepEqual(errors,[]);});
  await page.goto(app.url);
  await page.waitForFunction(()=>document.querySelector('#phase').textContent==='待开始'&&document.querySelector('#workspaceCards').children.length>0);
  const settings=()=>JSON.parse(fs.readFileSync(path.join(root,'config.json'),'utf8'));
  return {root,app,page,session,settings};
}

async function delayFirstSave(page,endpoint) {
  const entered=Promise.withResolvers(),released=Promise.withResolvers();
  let count=0;
  await page.route(`**${endpoint}*`,async route=>{
    if(route.request().method()==='POST'&&++count===1){entered.resolve();await released.promise;}
    await route.continue();
  });
  return {entered:entered.promise,release:released.resolve,get count(){return count;}};
}

const scenarios=[
  {name:'preset',tab:'presets',field:'#rubric',button:'#savePreset',endpoint:'/api/settings',first:'首次保存的评分标准',final:'排队保存的最终评分标准',saved:({settings})=>text(settings().presets['我的方案'].rubric)},
  {name:'workflow',tab:'workflows',field:'#primaryModel',button:'#saveWorkflow',endpoint:'/api/settings',first:'first-model',final:'queued-final-model',saved:({settings})=>settings().workflows['我的工作流'].model.model},
  {name:'provider',tab:'models',field:'#endpoint',button:'#saveProvider',endpoint:'/api/providers',first:'http://127.0.0.1:9/first',final:'http://127.0.0.1:9/final',saved:({root})=>Object.values(JSON.parse(fs.readFileSync(path.join(root,'shared-providers.json'),'utf8')))[0].endpoint}
];

for(const scenario of scenarios)test(`${scenario.name} save pressed during another action persists the latest edits`,async context=>{
  const current=await fixture(context),{page}=current;
  await page.locator(`[data-tab="${scenario.tab}"]`).click();
  if(scenario.tab==='models')await page.locator('#editProvider').click();
  await page.locator(scenario.field).fill(scenario.first);
  const delay=await delayFirstSave(page,scenario.endpoint);
  await page.locator(scenario.button).click();await delay.entered;
  try {
    await page.locator(scenario.field).fill(scenario.final);
    assert.equal(await page.locator(scenario.button).isDisabled(),false);
    await page.locator(scenario.button).click();
    assert.notEqual(scenario.saved(current),scenario.final);
  } finally {delay.release();}
  await page.waitForFunction(()=>document.querySelector('#dirtyBadge').hidden,undefined,{timeout:5000});
  assert.equal(delay.count,2);
  assert.equal(scenario.saved(current),scenario.final);
});

test('queued saves run before a previously requested task switch and do not overwrite the destination',async context=>{
  const current=await fixture(context),{root,app,page,session,settings}=current;
  const response=await session.request.post(app.url+'/api/workspaces',{headers:{Origin:app.url},data:{}});
  assert.equal(response.ok(),true);
  const {id}=await response.json();
  const childFile=path.join(root,'sessions',id,'config.json');
  const originalChild=JSON.parse(fs.readFileSync(childFile,'utf8'));
  await page.locator(`[data-workspace="${id}"]`).waitFor();
  await page.locator('[data-tab="presets"]').click();
  await page.locator('#rubric').fill('原任务首次保存的评分标准');
  const delay=await delayFirstSave(page,'/api/settings');
  await page.locator('#savePreset').click();await delay.entered;
  page.on('dialog',dialog=>dialog.accept());
  try {
    await page.locator('#rubric').fill('切换任务前排队保存的最终标准');
    await page.locator(`[data-workspace="${id}"]`).click();
    await page.locator('#savePreset').click();
  } finally {delay.release();}
  await page.waitForFunction(workspace=>document.querySelector('.workspace-card.active')?.dataset.workspace===workspace,id);
  assert.equal(text(settings().presets['我的方案'].rubric),'切换任务前排队保存的最终标准');
  assert.deepEqual(JSON.parse(fs.readFileSync(childFile,'utf8')),originalChild);
  assert.equal(delay.count,2);
});
