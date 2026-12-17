import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {execFileSync,spawn} from 'node:child_process';
import {mkdtempSync,mkdirSync,rmSync} from 'node:fs';
import {once} from 'node:events';
import {pathToFileURL} from 'node:url';
import {resolve,join} from 'node:path';
const require=createRequire(import.meta.url), {chromium}=require('playwright');
const run=mkdtempSync(resolve('scope-browser-fixture-'));
mkdirSync(join(run,'package'));
let app,browser;
const errors=[],check=(condition,message)=>assert.ok(condition,message);
try{
  execFileSync('tar',['-xzf','dist/standalone.tar.gz','-C',join(run,'package')]);
  const dataDir=join(run,'data');
  app=spawn(process.execPath,[join(run,'package','start.mjs'),dataDir],{stdio:['ignore','pipe','pipe']});
  const ended=once(app,'exit');
  let output='', launchTimer;
  const htmlPath=await Promise.race([
    new Promise(resolveOutput=>app.stdout.on('data',chunk=>{
      output+=chunk;
      const path=/仅在本机运行。打开文件：(.+)。结束时按 Ctrl\+C。/u.exec(output)?.[1];
      if(path)resolveOutput(path);
    })),
    ended.then(([code])=>{throw new Error('Packaged CLI exited before opening: '+code);}),
    new Promise((_,reject)=>{launchTimer=setTimeout(()=>reject(new Error('Packaged CLI entry was not announced')),15000);}),
  ]).finally(()=>clearTimeout(launchTimer));
  assert.equal(resolve(htmlPath),htmlPath);
  assert.ok(htmlPath.startsWith(dataDir+'/'));
  browser=await chromium.launch({...(process.env.TWIN_TEST_CHROMIUM?{executablePath:process.env.TWIN_TEST_CHROMIUM}:{}),headless:true,chromiumSandbox:true});
  const page=await browser.newPage({viewport:{width:1360,height:900}});
  page.setDefaultTimeout(12000);
  page.on('pageerror',e=>errors.push(e.message));
  page.on('dialog',async dialog=>dialog.accept());
  await page.goto(pathToFileURL(htmlPath).href);
  const appURL=new URL(await page.locator('form').getAttribute('action')).origin+'/';
  const locked=await browser.newPage();
  assert.equal((await locked.goto(appURL)).status(),401,'fresh profile stays locked before explicit unlock');
  await page.getByRole('button',{name:'打开本机分身'}).click();
  await page.getByRole('link',{name:'进入本机数字分身'}).click();
  assert.equal((await locked.goto(appURL)).status(),401,'separate clean profile remains locked');
  await locked.close();
  console.log('Fresh browser: packaged file unlock, authenticated navigation and second profile isolation passed.');
  await page.getByRole('link',{name:'资料库',exact:true}).click();
  await page.getByRole('heading',{name:'资料库',exact:true}).waitFor();
  await page.getByRole('link',{name:'知识图谱',exact:true}).waitFor();
  await page.getByRole('link',{name:'知识空间',exact:true}).click();
  await page.getByRole('heading',{name:'知识空间',exact:true}).waitFor();
  check(!(await page.locator('#scope-pane').isVisible()),'empty base panel is hidden');
  const [a,b]=await page.evaluate(async()=>{
    const call=async(action,p={})=>{
      const r=await fetch('/api/scoped-knowledge',{method:'POST',headers:{'Content-Type':'application/json','X-Twin-Request':'1'},
        body:JSON.stringify({action,...p})});
      if(!r.ok)throw Error('fixture '+action+' '+r.status);return r.json();
    };
    const bases=[];
    for(const [name,delay] of [['验收空间 A','一秒'],['验收空间 B','九秒']]){
      const {space}=await call('create-space',{name,confirm:true});
      await call('policy',{spaceId:space.id,revision:space.revision,recall:true,capture:true,confirm:true});
      const {base}=await call('create-base',{spaceId:space.id,name:'同名资料',confirm:true});
      const keys={spaceId:space.id,baseId:base.id};
      await call('capture-message',{...keys,text:'指数退避：连续投递失败时，应该逐步拉长重试间隔，先等'+delay+'。\n\n'+'这是验收用长原文，末尾不限制换行。'.repeat(24),confirm:true});
      if(name.endsWith(' A')){
        await call('capture-message',{...keys,text:'A request is admitted only after its nonce passes validation.',confirm:true});
        await call('capture-message',{...keys,text:'Encryption keys expire every seven days.',confirm:true});
      }
      bases.push(keys);
    }
    return bases;
  });
  await page.reload();
  const status=page.locator('#scope-index-status'),button=page.getByRole('button',{name:'重建此库索引',exact:true});
  async function choose(keys){
    await page.locator('#scope-space').selectOption(keys.spaceId);
    await page.locator('#scope-base option[value="'+keys.baseId+'"]').waitFor({state:'attached'});
    await page.locator('#scope-base').selectOption(keys.baseId);
    await status.waitFor();
  }
  async function statusSays(text){
    await page.waitForFunction(t=>document.querySelector('#scope-index-status')?.textContent.includes(t),text);
  }
  await choose(a);await statusSays('还没有');
  await button.click();await statusSays('已应用');
  await choose(b);await statusSays('还没有');
  await button.click();await statusSays('已应用');
  await choose(a);await statusSays('已应用');
  let rebuilds=0;
  page.on('request',req=>{if(req.url().endsWith('/api/scoped-knowledge')&&req.method()==='POST'&&req.postDataJSON()?.action==='index-rebuild')rebuilds++;});
  await page.getByRole('link',{name:'此库的解析与分块'}).click();
  await page.waitForFunction(()=>document.querySelector('#material-settings [name="overlap"]')?.value==='80');
  await page.getByLabel('大小').fill('160');
  await page.getByRole('button',{name:'保存设置',exact:true}).click();
  await page.getByText('分块大小需为 160–1800 字，重叠须小于分块大小的一半。',{exact:true}).waitFor();
  await page.getByLabel('重叠').fill('20');
  await page.getByRole('button',{name:'保存设置',exact:true}).click();
  await page.getByText('设置已保存。',{exact:true}).waitFor();
  assert.equal(rebuilds,0);
  await page.getByRole('link',{name:'返回当前知识库'}).click();
  await statusSays('新设置尚未生效');
  assert.equal(await page.locator('#scope-space').inputValue(),a.spaceId);
  assert.equal(await page.locator('#scope-base').inputValue(),a.baseId);
  let release, seen;
  const unblock=new Promise(resolve=>release=resolve), delayed=new Promise(resolve=>seen=resolve);
  const handler=async route=>{
    if(route.request().postDataJSON()?.action!=='index-rebuild')return route.continue();
    seen();await unblock;
    await route.fulfill({json:{outcome:'failed',phase:'previous',desiredRevision:1,activeRevision:0}});
  };
  await page.route('**/api/scoped-knowledge',handler);
  const submit=button.click();await delayed;await submit;
  check(await page.locator('#scope-base').isDisabled(),'switch is guarded while rebuilding');
  check(await button.isDisabled(),'duplicate build is guarded');
  await page.locator('#scope-index-rebuild').evaluate(b=>{b.click();b.click();});
  release();await statusSays('新设置尚未生效');assert.equal(rebuilds,1);
  await page.unroute('**/api/scoped-knowledge',handler);
  await choose(b);await statusSays('已应用');
  const ask=async(delay)=>{
    const panel=page.locator('#scope-ask-panel');
    if((await panel.getAttribute('open'))===null)await panel.locator('summary').click();
    await page.getByLabel('你的问题').fill('指数退避如何安排重试间隔？');
    await page.getByRole('button',{name:'找答案和原文',exact:true}).click();
    await page.locator('#scope-ask-result').getByText(new RegExp('先等'+delay)).first().waitFor();
    assert.doesNotMatch(await page.locator('#scope-ask-result').innerText(),delay==='一秒'?/九秒/u:/一秒/u);
  };
  await ask('九秒');
  await choose(a);await statusSays('新设置尚未生效');
  await ask('一秒');
  await button.click();await statusSays('已应用');
  assert.equal(rebuilds,2);
  await ask('一秒');
  const citation=page.getByRole('button',{name:/核对第 .* 行原文/u}).first();
  await citation.focus();await page.keyboard.press('Enter');
  await page.locator('#scope-ask-result mark').first().waitFor();
  assert.match(await page.locator('#scope-ask-result mark').first().textContent(),/一秒/u);
  await page.getByRole('button',{name:'收起原文',exact:true}).click();
  assert.equal(await page.locator('#scope-ask-result mark').count(),0);
  assert.equal(await page.getByLabel('你的问题').inputValue(),'指数退避如何安排重试间隔？');
  await page.setViewportSize({width:390,height:844});
  await citation.focus();await page.keyboard.press('Enter');
  await page.locator('#scope-ask-result mark').first().waitFor();
  const width=await page.evaluate(()=>({view:window.innerWidth,page:document.documentElement.scrollWidth}));
  check(width.page<=width.view,'mobile content does not overflow: '+JSON.stringify(width));
  if(process.env.TWIN_E5_DIR){
    const picker=page.getByLabel('本库向量模型');
    await picker.getByRole('option',{name:'E5 多语言'}).waitFor({state:'attached'});
    const e5=await picker.getByRole('option',{name:'E5 多语言'}).getAttribute('value');
    await picker.selectOption(e5);
    await page.getByRole('button',{name:'保存模型设置'}).click();
    await statusSays('新设置尚未生效');
    await page.getByText(/当前索引使用：BGE 中文/u).waitFor();
    await choose(b);await statusSays('已应用');
    await page.getByText(/当前索引使用：BGE 中文/u).waitFor();
    await choose(a);await statusSays('新设置尚未生效');
    await button.click();await statusSays('已应用');
    await page.getByText(/当前索引使用：E5 多语言/u).waitFor();
    const panel=page.locator('#scope-ask-panel');
    if((await panel.getAttribute('open'))===null)await panel.locator('summary').click();
    await page.getByLabel('你的问题').fill('请求在满足什么条件后才会被接收？');
    const answered=page.waitForResponse(response=>response.url().endsWith('/api/scoped-knowledge')&&
      response.request().method()==='POST'&&response.request().postDataJSON()?.action==='ask');
    await page.getByRole('button',{name:'找答案和原文',exact:true}).click();
    const data=await (await answered).json();
    assert.ok(data.evidence?.some(e=>e.text==='A request is admitted only after its nonce passes validation.'),
      'expected cross-language original in synthetic candidates: '+JSON.stringify(data));
    const top=page.locator('#scope-ask-result article').filter({hasText:'A request is admitted only after its nonce passes validation.'}).first();
    await top.getByText('A request is admitted only after its nonce passes validation.',{exact:true}).waitFor();
    await top.getByRole('button',{name:/核对第.*行原文/u}).click();
    await top.locator('mark').getByText(/nonce passes validation/u).waitFor();
    console.log('Real BGE/E5 scope switch through standalone UI and cross-language original citation passed.');
  }
  await page.getByRole('link',{name:/返回资料库/u}).click();
  await page.getByRole('heading',{name:'资料库',exact:true}).waitFor();
  check(await page.getByRole('link',{name:'知识图谱',exact:true}).isVisible(),'main navigation remains available on return');
  assert.deepEqual(errors,[]);
  console.log('Desktop and 390px Chromium: authenticated packaged app, real healthy rebuild and citation; simulated delayed failure; scope and no-overflow checks passed.');
}finally{
  await browser?.close();
  if(app&&app.exitCode===null&&app.signalCode===null){
    const exited=once(app,'exit');app.kill('SIGTERM');
    const hardStop=setTimeout(()=>app.kill('SIGKILL'),5000);
    try{await exited;}finally{clearTimeout(hardStop);}
  }
  rmSync(run,{recursive:true,force:true});
}
