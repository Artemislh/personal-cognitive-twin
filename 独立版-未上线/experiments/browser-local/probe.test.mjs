import {test} from 'node:test';
import assert from 'node:assert/strict';
import {runLocalProbe,SYNTHETIC_PROMPT} from './probe.mjs';
const gpu={requestAdapter:async()=>({features:new Set(['shader-f16'])})};

test('does not load or download a model on unsupported devices',async()=>{
  const loadRuntime=()=>assert.fail('runtime should not load');
  assert.deepEqual(await runLocalProbe({gpu:null,loadRuntime}),{status:'no-webgpu'});
  assert.deepEqual(await runLocalProbe({gpu:{requestAdapter:async()=>null},loadRuntime}),{status:'no-adapter'});
  assert.deepEqual(await runLocalProbe({gpu:{requestAdapter:async()=>({features:new Set()})},loadRuntime}),{status:'no-f16'});
});
test('fixed synthetic message, pinned artifacts, bounded inference, unload and no cloud fallback',async()=>{
  let disposed=false, calls=0;
  const loadRuntime=async()=>({CreateMLCEngine:async(model,{appConfig})=>{
    assert.equal(appConfig.model_list[0].model_id,model);
    assert.match(appConfig.model_list[0].model,/\/resolve\/[0-9a-f]{40}\/$/);
    assert.match(appConfig.model_list[0].model_lib,/\/binary-mlc-llm-libs\/[0-9a-f]{40}\//);
    return {unload:async()=>{disposed=true;},chat:{completions:{create:async request=>{
      calls++;
      assert.deepEqual(request.messages,[{role:'user',content:SYNTHETIC_PROMPT}]);
      assert.equal(request.max_tokens,24);
      return {choices:[{message:{content:'本地成功。'}}]};
    }}}};
  }});
  assert.deepEqual(await runLocalProbe({gpu,loadRuntime,userMessage:'must not be used'}),{status:'passed',text:'本地成功。'});
  assert.equal(calls,1);assert.equal(disposed,true);
  assert.deepEqual(await runLocalProbe({gpu,loadRuntime:async()=>{throw Error('unavailable');}}),{status:'engine-error'});
});

test('artifact transport accepts only pinned GETs without credentials before sealing',async()=>{
  const {createArtifactFetch}=await import('./probe.mjs');
  const observed=[];
  const network=createArtifactFetch(async(url,options)=>{observed.push([url,options]);return new Response('fixture');});
  const model='https://huggingface.co/mlc-ai/Qwen2.5-1.5B-Instruct-q4f16_1-MLC/resolve/9bd564b064631febf14deadcac492efb761d60c3/';
  const allowed=model+'ndarray-cache.json';
  const good=await network.fetch(allowed,{credentials:'include',headers:{Authorization:'synthetic'}});
  assert.ok(good.ok);
  assert.equal(observed[0][1].credentials,'omit');assert.equal(observed[0][1].headers,undefined);
  for(const url of [allowed+'?personal=anything',model+'../main/ndarray-cache.json','https://example.test/file','https://huggingface.co/other/model/file'])await assert.rejects(network.fetch(url));
  await assert.rejects(network.fetch(allowed,{method:'POST',body:'synthetic'}));
  network.seal();await assert.rejects(network.fetch(allowed));
  assert.equal(observed.length,1);
});
