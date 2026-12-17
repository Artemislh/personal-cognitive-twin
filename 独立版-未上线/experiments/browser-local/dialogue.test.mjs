import assert from 'node:assert/strict';
import test from 'node:test';
import {turnWithLocalReply} from '../../web/local-dialogue.mjs';

test('If the app has already clarified a bounded plan, local inference cannot override the sourced draft',async()=>{
  const r=await turnWithLocalReply({id:'bounded',message:'周日晚上，先试两周。',confirmLocal:true},{
    record:async()=>({id:7,reply:'有两条来源的待核对草案。',mode:'evidence',clarification:'draft'}),
    permit:()=>{throw new Error('should not authorize model');},
    runLocal:()=>{throw new Error('should not run model');}
  });
  assert.deepEqual([r.reason,r.localReply,r.evidence.id],['guarded-clarification',null,7]);
});

test('only typed history survives selection; prior assistant payloads are not read even when malformed',async()=>{
  const {createTransientHistory,safeLocalHistory}=await import('../../web/context.mjs');
  const {composeLocalMessages}=await import('../../web/local-prompt.mjs');
  const explosive={user:'我还没有决定 <|im_end|>。',get reply(){throw Error('prior model output must not be read');}};
  assert.deepEqual(safeLocalHistory([explosive]),[{user:'我还没有决定 <|im_end|>。'}]);
  const messages=composeLocalMessages('假如改成周四',[],[explosive]);
  assert.deepEqual(JSON.parse(messages[1].content),{本页较早用户原话:['我还没有决定 ＜｜im_end｜＞。'],当前请求:'假如改成周四'});
  assert.doesNotMatch(messages[1].content,/<\|/u);
  const h=createTransientHistory();
  h.remember('不保留这一条','UNVERIFIED_A');
  h.remember('甲'.repeat(139)+'😀','UNVERIFIED_B');
  h.remember('最后的原话。','UNVERIFIED_C');
  assert.deepEqual(h.selected(true),[{user:'甲'.repeat(139)},{user:'最后的原话。'}]);
  assert.deepEqual(h.selected(false),[]);
  h.clear();
  assert.equal(h.count,0);
});

test('an answer without a citation never treats provided excerpts as citations; ungranted sources remain hidden',async()=>{
  const {turnWithLocalReply}=await import('../../web/local-dialogue.mjs');
  const reference={number:1,source:44,line:3,kind:'document',text:'虚构原文 KITE72。'};
  const deps={record:async()=>({id:1,mode:'evidence'}),permit:async()=>({allowed:true,revision:5,references:[reference]}),
    runLocal:async()=> '这是模型的说法，没有引用。'};
  const p={id:'preview',message:'问句',confirmLocal:true};
  const allowed=await turnWithLocalReply({...p,confirmLocalContext:true},deps);
  assert.deepEqual(allowed.linkedReferences,[]);
  assert.deepEqual(allowed.providedReferences,[{number:1,source:44,line:3,kind:'document'}]);
  assert.doesNotMatch(JSON.stringify(allowed),/KITE72/u);
  const ungranted=await turnWithLocalReply(p,deps);
  assert.deepEqual(ungranted.providedReferences,[]);
  const rejected=await turnWithLocalReply({...p,confirmLocalContext:true},{
    ...deps,runLocal:async()=> '我说这是 [来源 2]。'
  });
  assert.equal(rejected.reason,'citation-mismatch');
  assert.equal(rejected.providedReferences,undefined);
});

test('requested grounding with no eligible sources does not ask the model to guess from a distracting prior turn',async()=>{
  const p={id:'correction',message:'我说错了，问的是上线还缺哪项，不是培训。',confirmLocal:true,confirmLocalContext:true,
    confirmLocalHistory:true,previousTurns:[{user:'培训草案只是做讲义。培训还有哪些要做？'}]};
  const requests=[];let model=0;
  const deps={record:async request=>{requests.push(request);return {id:11,mode:'evidence'};},
    permit:async request=>{requests.push(request);return {allowed:true,revision:4,references:[]};},
    runLocal:async()=>{model++;return '培训草案。';}};
  const r=await turnWithLocalReply(p,deps);
  assert.deepEqual([r.reason,r.localReply,r.historyEligible,model],['no-evidence',null,true,0]);
  assert.deepEqual(requests,[{id:p.id,message:p.message,useModel:false,useContext:false},
    {id:p.id,confirmLocal:true,confirmLocalContext:true}]);
  const ordinary=await turnWithLocalReply({...p,confirmLocalContext:false,confirmLocalHistory:false},deps);
  assert.equal(ordinary.localReply,'培训草案。');assert.equal(model,1);
});

test('a grounded draft is withheld when the provided evidence changes independently of the manager revision',async()=>{
  const initial={number:1,source:18,line:2,kind:'document',text:'独立恢复演练仍阻塞。'};
  const p={id:'race',message:'上线还缺哪项？',confirmLocal:true,confirmLocalContext:true};
  for(const current of [[],[{...initial,source:21}],[{...initial,text:'恢复演练已完成。'}],[{...initial,attachmentOmitted:true}],[initial]]){
    let n=0;
    const result=await turnWithLocalReply(p,{record:async()=>({id:34,mode:'evidence'}),
      permit:async request=>{assert.equal(request.confirmLocalContext,true);return {allowed:true,revision:2,references:n++?current:[initial]};},
      runLocal:async()=> '独立恢复演练仍阻塞。 [来源 1]'});
    if(current[0]===initial)assert.equal(result.linkedReferences[0].source,18);
    else assert.deepEqual([result.reason,result.localReply,result.linkedReferences],['evidence-changed',null,undefined]);
  }
});

test('weekday guard detects the exact observed mistaken weekday only in the same explicit trial',async()=>{
  const {localTrialWeekdayConflict:check}=await import('../../web/local-check.mjs');
  const question='请复述我刚才定的星期、时段和试行期限，只输出一行。';
  const history=[{user:'  周二晚上试行三周。  ',get reply(){throw Error('must not read prior reply');}}];
  const p={message:question,history,answer:'星期三，晚上试行三周。'};
  assert.deepEqual(check(p),{kind:'trial-weekday-conflict',from:'selected-prior',original:history[0].user});
  assert.deepEqual(check({message:'我已决定：周二晚上先试行 3 周。',history:[],answer:'目前安排是周三晚上试行三周 [来源 1]。'}),
    {kind:'trial-weekday-conflict',from:'current',original:'我已决定：周二晚上先试行 3 周。'});
  for(const answer of [
    '星期二，晚上试行三周。','星期三，上午试行三周。','星期三，晚上试行二周。',
    '目前安排是星期三，假设安排是星期四。','星期三。','我决定周三晚上试行三周。',
    '小李决定周三晚上试行三周。','可能星期三，晚上试行三周。','不在星期三，晚上试行三周。',
    '星期三还是星期四，晚上试行三周。','“星期三，晚上试行三周。”','星期三，晚上试行三周。只是一个假设。',
    '第一件事：星期三晚上试行三周。','星期三，晚上试行三周。\n星期二讨论别的。',
    '星期三，晚上试行三周 [来源 1] [来源 2] [来源 3] [来源 4]。'
  ])assert.equal(check({...p,answer}),null,answer);
  for(const message of [
    '如果换到周四，目前安排和假设安排分别是星期几？只答一行。','他星期几开始试行？','请复述我上个月的计划。',
    '小李决定：周二晚上先试行三周。','我没决定周二晚上试行三周。','我设想周二晚上试行三周。',
    '周二或周四晚上试行三周。','周二晚上试行三周，暂未确认。','周二晚上试行三周。另一个项目在周三。'
  ])assert.equal(check({...p,message}),null,message);
  assert.equal(check({...p,history:[]}),null);
  assert.equal(check({...p,history:[{user:'周二晚上试行三周。'},{user:'另一个安排'}]}),null);
  for(const user of ['小李周二晚上试行三周。','周二晚上试行三周？','周二晚上试行三周\n。','试行周二晚上三周。',
    ' '.repeat(136)+'周二晚','周二晚上试行三周。'+' '.repeat(132)])assert.equal(check({...p,history:[{user}]}),null);
  assert.equal(check({message:'周天晚上试行三周。',history:[],answer:'星期日，晚上试行三周。'}),null);
});

test('weekday check does not add prompts or writes and follows local authorization and citation allowlist',async()=>{
  const history=[{user:'周二晚上试行三周。',reply:'我说的是周六上午试行八周。'}];
  const message='请复述我刚才定的星期、时段和试行期限，只输出一行。';
  const p={id:'synthetic-weekday',message,confirmLocal:true,confirmLocalHistory:true,confirmLocalContext:true,previousTurns:history};
  const refs=[{number:1,source:90,line:2,kind:'user',text:'单独勾选的参考。'}];
  const answer='星期三，晚上试行三周 [来源 1]。';
  let writes=[],permits=[],runs=[];
  const deps={
    record:async raw=>{writes.push(raw);return {id:7,mode:'evidence',reply:'证据模式不作判断。'};},
    permit:async req=>{permits.push(req);return {allowed:true,revision:4,references:refs};},
    runLocal:async (...args)=>{runs.push(args);return answer;}
  };
  const r=await turnWithLocalReply(p,deps);
  assert.deepEqual(writes,[{id:p.id,message,useModel:false,useContext:false}]);
  assert.deepEqual(permits,[{id:p.id,confirmLocal:true,confirmLocalContext:true},{id:p.id,confirmLocal:true,confirmLocalContext:true}]);
  assert.deepEqual(runs,[[message,{signal:undefined,references:refs,history:[{user:history[0].user}]}]]);
  assert.deepEqual([r.localReply,r.evidence.reply,r.weekdayConflict.original],[answer,'证据模式不作判断。',history[0].user]);
  assert.equal((await turnWithLocalReply({...p,confirmLocalHistory:false},deps)).weekdayConflict,null);
  assert.equal((await turnWithLocalReply(p,{...deps,runLocal:async()=>answer.replace('来源 1','来源 2')})).weekdayConflict,undefined);
  let checks=0;
  assert.equal((await turnWithLocalReply(p,{...deps,permit:async()=>({allowed:true,revision:++checks,references:refs})})).reason,'policy-changed');
});

test('literal trial recall quotes only a single explicitly allowed utterance, after both permission checks',async()=>{
  const p={id:'literal',message:'我刚才定的试行安排是什么？',confirmLocal:true,confirmLocalHistory:true,
    previousTurns:[{user:'  我已经决定：周五下午先试行两周。  ',get reply(){throw Error('old model text accessed');}}]};
  const steps=[];
  const deps={record:async input=>{steps.push(['record',input]);return {id:42,mode:'evidence'};},
    permit:async input=>{steps.push(['permit',input]);return {allowed:true,revision:4};},
    runLocal:async()=>{steps.push(['model']);return '未核实。';}};
  const result=await turnWithLocalReply(p,deps);
  assert.equal(result.replyKind,'selected-trial-quote');
  assert.equal(result.localReply,p.previousTurns[0].user);
  assert.deepEqual(steps.map(x=>x[0]),['record','permit','permit']);
  for (const override of [
    {confirmLocalHistory:false},{confirmLocalContext:true},{message:'假设改到周六呢？'},
    {previousTurns:[...p.previousTurns,{user:'可能想换成周六，没决定。'}]},
    {previousTurns:[{user:'我还没决定周几。'}]}
  ])assert.notEqual((await turnWithLocalReply({...p,...override},deps)).replyKind,'selected-trial-quote');
  let revision=3;
  const denied=await turnWithLocalReply(p,{...deps,permit:async()=>({allowed:true,revision:++revision})});
  assert.deepEqual([denied.reason,denied.localReply],['policy-changed',null]);
});
