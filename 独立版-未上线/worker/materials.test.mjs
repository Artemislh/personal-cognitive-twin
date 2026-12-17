import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {inspectMaterial,readSavedHtml,readDocxXml} from '../web/materials.mjs';

test('plain material keeps exact UTF-8 BOM, CRLF, astral characters and whitespace across parts',async()=>{
  const literal='\uFEFF  '+"甲".repeat(13996)+'😀\r\n'+' '.repeat(14012)+'末尾  ';
  const file=new File([literal],'模拟学习.md');
  const one=await inspectMaterial(file), two=await inspectMaterial(file);
  assert.ok(one.parts.length>1);
  assert.equal(one.parts.map(n=>n.body).join(''),literal);
  for(const n of one.parts)assert.doesNotMatch(n.body,/[\uD800-\uDFFF]/u);
  assert.deepEqual(one.parts,two.parts);
  assert.notEqual(one.parts[0].source,(await inspectMaterial(new File([literal+'不同'],'模拟学习.md'))).parts[0].source);
  await assert.rejects(inspectMaterial(new File([new Uint8Array([0xff])],'test.txt')),/UTF-8/u);
});

test('saved HTML preview is text only and has no executing DOM or resource loading',async()=>{
  const code='<title>不入正文</title><main><h1>学习 &amp; 复盘</h1><script>throw Error("DONT_EXECUTE")</script>'+
  '<iframe src="https://example.test/remote">hide</iframe><img src="https://example.test/secret.png">'+
  '<div hidden>隐藏表单口令</div><p>用卡片说出答案。</p><a href="https://example.test/secret">链接文字</a></main>';
  const text=readSavedHtml(code);
  assert.match(text,/学习 & 复盘/u);
  assert.match(text,/用卡片说出答案/u);
  assert.match(text,/链接文字/u);
  assert.doesNotMatch(text,/example\.test|不入正文|DONT_EXECUTE|隐藏表单/u);
  assert.equal((await inspectMaterial(new File([code],'saved-page.html'))).label,'离线网页文字');
});

test('DOCX opens only the main text XML, excludes embedded references and rejects DTD',async()=>{
  const tmp=mkdtempSync(join(tmpdir(),'material-docx-'));
  const f=join(tmp,'synthetic.docx');
  try{
    const xml='<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'+
      '<w:p><w:r><w:t>第一段 &amp; 测试</w:t></w:r><w:del><w:r><w:t>旧版本</w:t></w:r></w:del></w:p>'+
      '<w:p><w:r><w:t>第二段</w:t><w:tab/><w:t>新内容</w:t></w:r></w:p></w:body></w:document>';
    const py='import zipfile,sys\nwith zipfile.ZipFile(sys.argv[1],"w",zipfile.ZIP_DEFLATED) as z:\n z.writestr("word/document.xml",sys.stdin.read())\n z.writestr("word/media/mock.png","NOT_TEXT")\n z.writestr("word/_rels/document.xml.rels","https://example.test/private")';
    assert.equal(spawnSync('python3',['-c',py,f],{input:xml}).status,0);
    const data=await inspectMaterial(new File([readFileSync(f)],'样例.docx'));
    assert.equal(data.parts[0].body,'第一段 & 测试\n第二段\t新内容');
    assert.throws(()=>readDocxXml('<!DOCTYPE doc SYSTEM "https://example.test/entity">'+xml),/XML/u);
  }finally{rmSync(tmp,{recursive:true,force:true});}
});

test('document classifier labels likely secrets without substituting or returning matched values in warnings',async()=>{
  const data=await inspectMaterial(new File(['password: TEST_ONLY_FAKE_HOST_PASSWORD\n'],'settings.txt'));
  assert.deepEqual(data.hints.codes,['password']);
  assert.doesNotMatch(JSON.stringify(data.hints),/TEST_ONLY/u);
  assert.match(data.parts[0].body,/TEST_ONLY/u);
});
