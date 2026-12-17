// This is a literal check for one trial-schedule recall format, not a verifier
// of natural language, citations or the rest of a model reply.
const TIME='(早上|上午|中午|下午|傍晚|晚上)';
const DAY='(?:星期|周)([一二三四五六日天])';
const LENGTH='([一二三四五六七八九十两123456789][0-9]?)\\s*周';
const trialClaim=(start,finish='[。！!]?',withComma=false)=>new RegExp(
  '^'+start+DAY+(withComma?'\\s*[,，]?\\s*':'\\s*')+TIME+'\\s*(?:先)?试行\\s*'+LENGTH+finish+'$','u');
const ownerTrial=trialClaim('(?:(?:我(?:刚才)?(?:已|已经)?决定[：:]?|目前决定)[ \\t]*)?');
const replyTrial=trialClaim('(?:(?:你(?:刚才)?(?:已|已经)?决定|你定的是|目前安排是)[：:]?[ \\t]*)?', '[。！!]?', true);
const recall=/^(?:请)?(?:帮我)?(?:复述|核对)我刚才(?:定|决定)的星期[、，,](?:时段)(?:和|与|、)试行期限(?:[，,]只输出一行)?[。！!？?]?$/u;
const dayNumber=Object.freeze({一:1,二:2,三:3,四:4,五:5,六:6,日:7,天:7});
const numberWord=Object.freeze({一:'1',二:'2',两:'2',三:'3',四:'4',五:'5',六:'6',七:'7',八:'8',九:'9',十:'10'});
function parseClaim(pattern,text){
  if(typeof text!=='string'||text.length>120||/[\r\n]/u.test(text))return null;
  const m=pattern.exec(text.trim());
  if(!m||!Object.hasOwn(numberWord,m[3])&&!/^(?:[1-9]|[1-9][0-9])$/u.test(m[3]))return null;
  return {day:dayNumber[m[1]],time:m[2],length:numberWord[m[3]]??m[3]};
}
// For literal recall only: show the single complete, explicitly selected
// utterance verbatim. A second utterance, question or qualification is ambiguous.
export function selectedTrialQuote(message,history){
  if(typeof message!=='string'||message.length>100||/[\r\n]/u.test(message)||history?.length!==1)return null;
  const question=message.trim();
  if(!recall.test(question)&&!/^(?:请)?(?:帮我)?(?:复述|核对)我刚才(?:定|决定)的试行安排[。！？!?]?$/u.test(question)
    && !/^我刚才(?:定|决定)的试行安排是什么[。！？!?]?$/u.test(question))return null;
  const text=history[0]?.user;
  return parseClaim(ownerTrial,text)?text:null;
}
export function localTrialWeekdayConflict({message,history,answer}){
  if(typeof answer!=='string'||answer.length>170||typeof message!=='string')return null;
  const current=parseClaim(ownerTrial,message);
  // A follow-up uses exactly one already-selected, complete prior excerpt. More
  // than one turn may change the referent; a clipped excerpt cannot prove it.
  const quoted=current?message:(message.length<=100&&recall.test(message.trim())&&history?.length===1&&
    typeof history[0]?.user==='string'&&history[0].user.length<139?history[0].user:null);
  const original=current??parseClaim(ownerTrial,quoted);
  if(!original)return null;
  // Strip recognized trailing reference markers only after the caller's
  // citation allowlist check. A marker is not evidence for a new assertion.
  const checkedReply=answer.replace(/(?:[ \t]*\[来源[ \t]*\d{1,14}\]){1,3}[ \t]*([。！!]?[ \t]*)$/u,'$1');
  const model=parseClaim(replyTrial,checkedReply);
  if(!model||model.day===original.day||model.time!==original.time||model.length!==original.length)return null;
  return {kind:'trial-weekday-conflict',from:current?'current':'selected-prior',original:quoted};
}

// Recognize only single-topic requests for the current confirmed decision.
// Never treat a raw utterance (or a tentative, planned or historical value) as
// a decision. An absent match means only that this turn has no such reference.
const decisionTopic='([\\p{Script=Han}A-Za-z0-9_· -]{2,55})';
const confirmedPrompt=new RegExp('^'+decisionTopic+'目前已确认的决定是什么[？?]?$','u');
const latestPrompt=new RegExp('^关于'+decisionTopic+'[，,]我最后确认的是(?:哪个安排|什么)[？?]?$','u');
const verifyPrompt=new RegExp('^'+decisionTopic+'改成([^，,。！？!?\\r\\n]{1,70})[，,]已经确认了吗[？?]?$','u');
export function confirmedDecisionAnswer(message,references){
  if(typeof message!=='string'||message.length>140)return null;
  const q=message.trim();
  const m=confirmedPrompt.exec(q)??latestPrompt.exec(q)??verifyPrompt.exec(q);
  if(!m)return null;
  const topic=m[1].trim(), asked=m[2]?.trim();
  const candidates=references.filter(r=>r?.kind==='approved-memory'&&r.state==='decided'&&
    typeof r.text==='string'&&r.text.startsWith(topic+'：')&&r.text.length<155&&!/[\r\n]/u.test(r.text)&&
    Number.isSafeInteger(r.source)&&r.source>0&&Number.isSafeInteger(r.line)&&r.line>0&&
    Number.isSafeInteger(r.number)&&r.number>=1&&r.number<=3&&r.text.length>topic.length+1);
  if(candidates.length!==1)return {text:'本轮参考里没有能唯一核实的当前决定。',reference:null};
  const r=candidates[0],value=r.text.slice(topic.length+1);
  return {text:asked===undefined?'当前已确认的是：'+r.text
    :asked===value?'和当前已确认的记忆一致：'+r.text
    :'本轮没有依据确认这项变更。当前已确认的是：'+r.text,reference:r};
}
