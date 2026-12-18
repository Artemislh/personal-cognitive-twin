import assert from 'node:assert/strict';
import test from 'node:test';
import {compareRevisionText} from '../dist/server/index.js';

const part=(body,id=1,page=null,title='资料')=>({body,id,page,title});

test('A split line stays intact across chunks and references every original, including its continuation',()=>{
  const prefix='甲'.repeat(14000);
  const old=[part('\uFEFF'+prefix,1,1,'原件 1/2'),part('旧\r\n结尾\r\n',2,1,'原件 2/2'),part('附页',3,2)];
  const next=[part(prefix+'新\n结尾\n',4,1),part('附页',5,2)];
  const {counts,changes}=compareRevisionText(old,next);
  assert.deepEqual(counts,{added:0,removed:0,modified:1});
  assert.equal(changes[0].old.text,prefix+'旧');
  assert.deepEqual(changes[0].old.more,[{id:2,page:1,line:1,offset:14000}]);
  assert.equal(changes[0].next.id,4);
  assert.deepEqual(compareRevisionText(old,[part(prefix+'旧\n结尾\n',6,1),part('附页',7,2)]).changes,[]);
});

test('Repeated lines, moved paragraphs, blank lines and separated edits retain the full text on both sides',()=>{
  const old=['开头',...Array(500).fill('重复'),'', '位置 A','间隔','位置 B','负责人：甲','结束'];
  const next=['位置 B','开头',...Array(501).fill('重复'),'位置 A','间隔','负责人：乙','结束',''];
  const {changes}=compareRevisionText([part(old.join('\n'))],[part(next.join('\n'),2)]);
  const left=new Set(),right=new Set();
  for(const change of changes){
    if(change.old)left.add(change.old.line);
    if(change.next)right.add(change.next.line);
  }
  assert.deepEqual(old.filter((_,i)=>!left.has(i+1)),next.filter((_,i)=>!right.has(i+1)));
  assert.ok(changes.some(c=>c.type==='modified'&&c.old.text==='负责人：甲'&&c.next.text==='负责人：乙'));
  assert.ok(changes.some(c=>c.type==='added'&&c.next.text===''));
});
