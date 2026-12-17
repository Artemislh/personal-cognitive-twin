// Shared between the signed-in app, local backup checker and standalone restore.
export const DIALOGUE_USER_HEADER='[你的原话]\n';
export const DIALOGUE_REPLY_HEADER='\n\n[分身回复]\n';
export function decodeDialogue(body,revision,original){
  const raw=revision===1?body:original;
  if(typeof raw!=='string'||!raw.startsWith(DIALOGUE_USER_HEADER))return null;
  const user=raw.slice(DIALOGUE_USER_HEADER.length);
  if(revision===1)return {user,reply:''};
  const prefix=raw+DIALOGUE_REPLY_HEADER;
  if(revision!==2||typeof body!=='string'||!body.startsWith(prefix))return null;
  return {user,reply:body.slice(prefix.length)};
}
export const TRIAL_KEY='~trial-';
export const TRIAL_TOPICS='复盘|学习|练习|写作|读书|摄影|运动';
export const TRIAL_INTENT=new RegExp('^我(?:已)?决定(?:以后|先|之后)?(?:每个)?周末('+TRIAL_TOPICS+')[。！!]?$','u');
export const TRIAL_ANSWER=/^周([六日天])(上午|中午|下午|晚上|早上|傍晚)[,，、 ]*先(?:试|试行)([一二两三四五六七八九十1-9]|10)周[。！!]?$/u;
const trialWeeks=Object.freeze({一:1,二:2,两:2,三:3,四:4,五:5,六:6,七:7,八:8,九:9,十:10});
export const TRIAL_WEEK_MS=7*86400000;
export function extractTrialPlan(first,second){
  const a=TRIAL_INTENT.exec(first.trim()),b=TRIAL_ANSWER.exec(second.trim());
  if(!a||!b)return null;
  return {topic:a[1],day:b[1]==='六'?'周六':'周日',slot:b[2],weeks:trialWeeks[b[3]]??Number(b[3])};
}
function dialogueUser(r){
  if(!r||!/^~dialogue-[0-9a-f-]{36}$/u.test(r.source_key)||!r.body.startsWith('[你的原话]\n'))return null;
  return decodeDialogue(r.body,r.rev,r.original_body)?.user??null;
}
function trialDate(x){return typeof x==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(x)?Date.parse(x):NaN;}
export function consistentTrial(d,row,first,second,confirmationTurn){
  if(!d||!Number.isSafeInteger(d.turn)||d.turn<1||row.source_key!==TRIAL_KEY+d.turn||row.facts.length||
    !['active','revoked'].includes(d.state)||row.rev!==(d.state==='active'?1:2)||
    first?.id!==d.priorSource||second?.id!==d.source||confirmationTurn?.id!==d.turn||
    first?.rev!==2||second?.rev!==1||confirmationTurn?.rev!==2||
    !(first.id<second.id&&second.id<confirmationTurn.id)||
    second?.source_key!==confirmationTurn?.source_key||first?.source_key===second?.source_key||
    !Array.isArray(d.evidence)||d.evidence.length!==2||
    d.evidence[0]?.source!==first.id||d.evidence[1]?.source!==second.id||
    d.evidence.some(x=>x.line!==2))return false;
  const a=dialogueUser(first),b=dialogueUser(second),c=dialogueUser(confirmationTurn);
  const begin=trialDate(d.approvedAt),end=trialDate(d.expiresAt),revoked=trialDate(d.revokedAt);
  const plan=a&&b?extractTrialPlan(a,b):null;
  return !!plan&&b===c&&Object.entries(plan).every(([k,v])=>d[k]===v)&&
    end===begin+plan.weeks*TRIAL_WEEK_MS&&
    (d.state==='active'?d.revokedAt===null:revoked>=begin)&&row.created_at===(d.revokedAt??d.approvedAt);
}
