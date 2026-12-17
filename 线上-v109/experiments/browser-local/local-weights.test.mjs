import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {browserSha256,readPinnedWeights,readOfflineArtifacts,CPU_WASM,CPU_WEIGHTS} from './local-weights.mjs';
const fixture='invented model fixture';
const digest=createHash('sha256').update(fixture).digest('hex');
const expected={url:'https://example.test/fixed-weights',size:fixture.length,sha256:digest};
test('reopening with an exact file uses no network and returns the same Blob',async()=>{
  const file=new Blob([fixture]);
  for(let i=0;i<2;i++)assert.equal(await readPinnedWeights({mode:'file',file,expected,digest:browserSha256,
    fetchArtifact:()=>assert.fail('file route must not fetch')}),file);
});
test('cancel or same-length wrong file cannot silently start downloading',async()=>{
  const base={mode:'file',expected,digest:browserSha256,fetchArtifact:()=>assert.fail('no implied download')};
  await assert.rejects(readPinnedWeights(base),/大小/);
  await assert.rejects(readPinnedWeights({...base,file:new Blob(['x'.repeat(expected.size)])}),/校验失败/);
  await assert.rejects(readPinnedWeights({...base,mode:'automatic'}),/明确选择/);
});
test('explicit download goes only to the pinned URL without credentials',async()=>{
  const actual=await readPinnedWeights({mode:'download',expected,fetchArtifact:async(url,init)=>{
    assert.equal(url,expected.url);assert.equal(init.credentials,'omit');assert.equal(init.referrerPolicy,'no-referrer');
    return new Response(fixture);
  }});
  assert.equal(await actual.text(),fixture);
});

test('offline path fails closed on absent, wrong-size, or equal-size different runtime',async()=>{
  const tiny=new Blob([new Uint8Array(1000000)]);
  const file=new Blob([...Array(491).fill(tiny),new Uint8Array(CPU_WEIGHTS.size-491000000)]);
  const wrong=new Blob([new Uint8Array(CPU_WASM.size)]);
  await assert.rejects(readOfflineArtifacts({file}),/请选择/u);
  await assert.rejects(readOfflineArtifacts({file:new Blob([]),wasmFile:wrong}),/GGUF 模型文件大小/u);
  await assert.rejects(readOfflineArtifacts({file,wasmFile:new Blob([])}),/WASM 运行文件大小/u);
  await assert.rejects(readOfflineArtifacts({file,wasmFile:wrong}),/WASM 运行文件校验失败/u);
  await assert.rejects(readOfflineArtifacts({file,wasmFile:wrong,signal:AbortSignal.abort()}),{name:'AbortError'});
});

test('both exact public fixture files pass the offline-only gate', {
  skip:!process.env.TWIN_TEST_WASM||!process.env.TWIN_TEST_GGUF
}, async()=>{
  const {openAsBlob}=await import('node:fs');
  const [file,wasmFile]=await Promise.all([openAsBlob(process.env.TWIN_TEST_GGUF),openAsBlob(process.env.TWIN_TEST_WASM)]);
  assert.deepEqual(await readOfflineArtifacts({file,wasmFile}),{weights:file,wasm:wasmFile});
});
