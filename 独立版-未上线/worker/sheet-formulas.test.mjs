import test from 'node:test';
import assert from 'node:assert/strict';
import {analyzeWorkbook,shiftShared} from '../web/sheet-formulas.mjs';
import {compareRevisionText} from '../dist/server/index.js';

const cell=(ref,value)=>({ref,value:String(value),...(typeof value==='number'?{number:value}:{})});
const formula=(ref,formula,saved='')=>({...cell(ref,saved),formula});
const table=(sheet,cells)=>({sheet,cells});
function analyze(cells,others=[],definitions=[],hidden){
  analyzeWorkbook([table('汇总',cells),...others],definitions,hidden);
  return cells.map(c=>c.calc);
}

test('Compound formulas follow visible inputs, selected IF branches and scoped named ranges across sheet boundaries',()=>{
  const cells=[formula('A1',"ROUND(SUM('O''Brien 支出'!$C$2:C3)*(1-折扣),2)",225),
    formula('A2','IF(A1>200,ROUND(A1/10,2),秘密!B1)'),
    formula('A3','LET(amount,A1,rate,折扣,amount*rate)')];
  const [total,check,local]=analyze(cells,[
    table("O'Brien 支出",[cell('A2',120),cell('B2',2),formula('C2','A2*B2'),cell('C3',50)]),
    table('参数',[cell('B1',.1)])],[{name:'折扣',formula:'参数!$B$1'}]);
  assert.deepEqual(total.inputs,["O'Brien 支出!C2","O'Brien 支出!C3",'参数!B1']);
  assert.equal(total.names.折扣,'参数!$B$1');
  assert.equal(total.result,'261');assert.equal(total.mismatch,true);
  assert.ok(total.steps.includes('290 × 0.9 = 261'));
  assert.equal(cells[0].value,'225');
  assert.equal(check.result,'26.1');assert.deepEqual(check.inputs,['汇总!A1']);
  assert.equal(local.result,'26.1');
});

test('Criteria, paired arrays, lookup and error handling are computed using workbook values',()=>{
  const source=table('明细',[cell('A1','甲'),cell('A2','乙'),cell('A3','甲'),cell('B1',10),cell('B2',20),cell('B3',30),
    cell('C1',1),cell('C2',2),cell('C3',3)]);
  const formulas=[
    'SUMIFS(明细!B1:B3,明细!A1:A3,"甲",明细!C1:C3,">1")',
    'SUMPRODUCT(明细!B1:B3,明细!C1:C3)',
    'SUMPRODUCT((明细!A1:A3="甲")*明细!B1:B3)',
    'VLOOKUP("乙",明细!A1:C3,2,FALSE)',
    '_xlfn.XLOOKUP("甲",明细!A1:A3,明细!C1:C3)',
    'INDEX(明细!B1:B3,MATCH("乙",明细!A1:A3,0))',
    'IFERROR(1/0,ROUND(-1.255,2))',
    'COUNTIF(明细!A1:A3,"甲")','AVERAGEIF(明细!A1:A3,"甲",明细!B1:B3)'
  ];
  assert.deepEqual(analyze(formulas.map((s,i)=>formula('A'+(i+1),s)),[source]).map(c=>c.result),
    ['30','140','40','20','1','20','-1.26','2','20']);
});

test('Shared formulas translate relative references but keep absolute parts, quoted sheet names and string literals',()=>{
  assert.equal(shiftShared('IF(A1="B1",SUM(汇总!A1:$B2),C$3+$D$4)','A2','B4'),
    'IF(B3="B1",SUM(汇总!B3:$B4),D$3+$D$4)');
  assert.equal(shiftShared("'Q1'!B2+'O''Brien 支出'!A1",'D2','D3'),"'Q1'!B3+'O''Brien 支出'!A2");
  assert.equal(shiftShared('A1','B2','A1'),'#REF!');
});

test('No evaluation of links or unsupported calls, no hidden data or fake result from errors or oversize ranges',()=>{
  const cells=[formula('A1','A2+1',10),formula('A2','A1+1',11),formula('A3',"'[other.xlsx]外部'!A1",81),
    formula('A4','IFERROR(WEBSERVICE("https://example.invalid"),7)'),formula('A5','SUM(B1:B1000000)'),
    formula('A6','SUM(明细!A1:A3)'),formula('A7','UNSUPPORTED(明细!A1)',23),formula('A8','INDIRECT("明细!A1")')];
  const values=analyze(cells,[table('明细',[cell('A1',8),cell('A3',9)])],[],
    new Map([['明细',{columns:new Uint8Array(3),rows:new Set([2])}]]));
  assert.ok(values.every(c=>c.issue&&c.result===undefined));
  assert.match(values[0].issue,/循环/);assert.match(values[2].issue,/外部/);
  assert.match(values[5].issue,/隐藏/);assert.deepEqual(values[6].inputs,['明细!A1']);
  assert.deepEqual(values[7].inputs,[]);assert.equal(cells[6].value,'23');
});

test('Diff separates formula-only, cached result and recalculation changes, including identically named embedded sheets',()=>{
  function revision(i){
    const cells=[cell('A1',i),formula('B1',i===1?'1+1':'2*1',2),formula('C1','1+1',i),formula('D1','A1*3')];
    analyze(cells);
    return [{id:i,sheet:'指标',page:2,visual:{kind:'object',index:1,detail:'内表「指标」',label:'对象 1'},cells,body:'1\n2\n3\n4'}];
  }
  const {changes}=compareRevisionText(revision(1),revision(2));
  assert.deepEqual(changes.map(c=>c.next.visual.ref),['A1','B1','C1','D1']);
  assert.deepEqual(changes.slice(1).map(c=>c.next.changed),['公式变化','表内值变化','复算值变化']);
  assert.match(changes.at(-1).old.text,/本机复算 3/);
  assert.match(changes.at(-1).next.text,/本机复算 6/);
});

test('Array formulas retain shape, intermediate spill results and nested calculations',()=>{
  const cells=[
    {...formula('A1','_xlfn.SORT(_xlfn.UNIQUE(_xlfn._xlws.FILTER({3;2;3;1},{1;0;1;1})))'),array:true,shape:[2,1]},
    {...cell('A2',99),spillFrom:'A1',offset:1},
    formula('B1','SUM(_xlfn.ANCHORARRAY(A1))'),
    formula('B2','SUM(IF(A1#>1,A1#*2,0))'),
    formula('B3','SUM(MMULT({1,2;3,4},{2;3}))'),
    formula('B4','SUM(TRANSPOSE(SEQUENCE(2,2,1,2)))'),
    formula('B5','SUM(ROUND({1.5;2.1}*{1,2},0))'),
    formula('B6','SUM(TAKE(SORTBY(VSTACK({1;2},3),{3;2;1}),2))'),
    formula('B7','SUM(DROP(HSTACK({1;2},{3;4}),1))'),
    {...formula('B8','SEQUENCE(10,10)'),array:true,shape:[3,1]},
    formula('B9','SUM(SEQUENCE(10001))')
  ];
  const results=analyze(cells);
  assert.deepEqual(results.slice(0,9).map(c=>c.result),['1','3','4','6','26','16','11','5','6']);
  assert.deepEqual(results[0].shape,[2,1]);
  assert.deepEqual(results[1].inputs,['汇总!A1']);
  assert.equal(results[1].mismatch,true);
  assert.equal(cells[1].value,'99');
  assert.match(results[9].issue,/范围/u);
  assert.match(results[10].issue,/超限/u);
});

test('Scoped workbook links follow multiple hops, reject hidden ranges and stop cross-file cycles',()=>{
  const main=[formula('D1',"'C:\\temp\\[订 单.xlsx]汇总'!A1*2"),formula('D2','[1]汇总!B1'),
    formula('D3','SUM([1]汇总!C1:C3)'),formula('D4','[1]汇总!D1')];
  const line=[formula('A1','[价格.xlsx]明细!A1+1'),formula('B1','[主表.xlsx]汇总!D2'),
    {...cell('C1',7),mask:{columns:[],rows:[2]}},cell('C3',6)];
  const parts=[{book:'a',sheet:'汇总',cells:main},{book:'b',sheet:'汇总',cells:line},{book:'c',sheet:'明细',cells:[cell('A1',8)]}];
  analyzeWorkbook(parts,[],new Map(),(key,ref)=>({book:key==='a'?'b':ref.book==='主表.xlsx'?'a':'c'}));
  assert.equal(main[0].calc.result,'18');
  assert.equal(main[0].calc.targets['[订 单.xlsx]汇总!A1'],'b');
  assert.equal(line[0].calc.targets['[价格.xlsx]明细!A1'],'c');
  assert.match(main[1].calc.issue,/循环/u);
  assert.match(main[2].calc.issue,/隐藏/u);
  assert.match(main[3].calc.issue,/为空或不可见/u);
});
