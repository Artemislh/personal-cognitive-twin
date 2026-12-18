import {safeLocalHistory} from './context.mjs';
import {localTrialWeekdayConflict,selectedTrialQuote,confirmedDecisionAnswer} from './local-check.mjs';
export {createTransientHistory} from './context.mjs';
// A local engine receives only this turn and separately authorized references, after the owner has opted in and the
// origin has acknowledged recording it. A local reply remains session-only.
export async function turnWithLocalReply({id,message,confirmLocal,confirmLocalContext=false,confirmLocalHistory=false,previousTurns=[],signal},{record,permit,runLocal}){
  if(typeof message!=='string'||!message.trim()||message.length>1800)throw Error('请输入 1 至 1,800 字。');
  const evidence=await record({id,message,useModel:false,useContext:false});
  if(!Number.isSafeInteger(evidence?.id)||evidence.id<1)throw Error('未确认原话已保存。');
  const fallback=reason=>({evidence,localReply:null,reason});
  if(confirmLocal!==true)return fallback('not-selected');
  if(evidence.mode==='paused'||signal?.aborted)return fallback('paused');
  if(evidence.personalMemory===true)return fallback('personal-memory');
  if(['ask','draft','hypothetical'].includes(evidence.clarification))return fallback('guarded-clarification');
  const request={id,confirmLocal:true};
  const scopedRequest=confirmLocalContext===true?{...request,confirmLocalContext:true}:request;
  let allow;
  try{allow=await permit(scopedRequest);}
  catch{return fallback('policy-unavailable');}
  if(allow?.allowed!==true||!Number.isSafeInteger(allow.revision)||signal?.aborted)return fallback('paused');
  const refs=confirmLocalContext===true&&Array.isArray(allow.references)?allow.references.slice(0,3):[];
  const referenceIdentity=r=>[r.number,r.source,r.line,r.kind,r.state,r.text,r.attachmentOmitted===true,r.match];
  const contextHistory=Array.isArray(allow.history)?allow.history:[];
  const prior=contextHistory.length?safeLocalHistory(contextHistory):
    confirmLocalHistory===true?safeLocalHistory(previousTurns):[];
  const quote=confirmLocalContext!==true?selectedTrialQuote(message,prior):null;
  if(quote){
    try{
      const now=await permit(request);
      if(now?.allowed!==true||now.revision!==allow.revision||signal?.aborted)return fallback('policy-changed');
    }catch{return fallback('policy-unavailable');}
    return {evidence,localReply:quote,replyKind:'selected-trial-quote',reason:null,historyCount:1};
  }
  const decision=confirmLocalContext===true&&confirmLocalHistory!==true?confirmedDecisionAnswer(message,refs):null;
  if(decision){
    try{
      const now=await permit({...request,confirmLocalContext:true});
      if(now?.allowed!==true||now.revision!==allow.revision||signal?.aborted)return fallback('policy-changed');
      // Recompute the exact decision against fresh references. A memory can
      // change independently of the governor's policy revision.
      const next=confirmedDecisionAnswer(message,Array.isArray(now.references)?now.references.slice(0,3):[]);
      const identity=r=>r?referenceIdentity(r):null;
      if(next?.text!==decision.text||JSON.stringify(identity(next.reference))!==JSON.stringify(identity(decision.reference)))
        return fallback('decision-changed');
    }catch{return fallback('policy-unavailable');}
    const linked=decision.reference?[decision.reference].map(({number,source,line,kind})=>({number,source,line,kind})):[];
    return {evidence,localReply:decision.text,replyKind:'confirmed-decision',reason:null,providedReferences:linked,
      linkedReferences:linked,referenceCount:linked.length,historyCount:0};
  }
  // An explicitly requested evidence-backed turn must not fall through to a
  // generic model draft when retrieval returned nothing (even with history).
  if(confirmLocalContext===true&&!refs.length&&allow.general!==true)return {...fallback('no-evidence'),historyEligible:true};
  let answer;
  try{answer=await runLocal(message,{signal,references:refs,history:prior});}
  catch{return fallback(signal?.aborted?'cancelled':'local-unavailable');}
  if(signal?.aborted)return fallback('cancelled');
  if(typeof answer!=='string'||!answer.trim())return fallback('empty');
  try{
    const now=await permit(scopedRequest);
    if(now?.allowed!==true||allow.revision!==now.revision||signal?.aborted)return fallback('policy-changed');
    if(confirmLocalContext===true){
      const latest=Array.isArray(now.references)?now.references.slice(0,3):[];
      if(JSON.stringify(latest.map(referenceIdentity))!==JSON.stringify(refs.map(referenceIdentity)))return fallback('evidence-changed');
      if(!refs.length&&now.general!==true)return fallback('evidence-changed');
      if(JSON.stringify(now.history??[])!==JSON.stringify(contextHistory))return fallback('evidence-changed');
    }
  }catch{return fallback('policy-unavailable');}
  const numbers=[...answer.matchAll(/\[来源\s*(\d{1,14})\]/gu)].map(m=>Number(m[1]));
  if(numbers.some(n=>!refs.some(r=>r.number===n)))return fallback('citation-mismatch');
  if(!numbers.length&&refs.some(r=>r.match==='exact-title'))return {...fallback('uncited-title-draft'),historyEligible:true};
  const providedReferences=refs.map(({number,source,line,kind})=>({number,source,line,kind}));
  return {evidence,localReply:answer.slice(0,3000),reason:null,providedReferences,
    linkedReferences:providedReferences.filter(r=>numbers.includes(r.number)),
    referenceCount:refs.length,historyCount:prior.length,
    weekdayConflict:localTrialWeekdayConflict({message,history:prior,answer})};
}
