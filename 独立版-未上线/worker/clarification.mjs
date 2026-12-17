// One deliberately narrow no-provider dialogue flow. Interpret only the
// adjacent signed-in owner's words and a question this server actually asked.
const WEEKEND_DRAFT='~trace-weekend-draft-';
const weekendHypothetical=/^如果(?:我)?(?:改|换)(?:成|到|为)?周[六日天][^\r\n]{0,48}[?？]$/u;
const clarificationQuestion=topic=>'你想周六还是周日'+topic+'，大概什么时段？如果先试一段时间，也可以告诉我试多久。';
const hypotheticalReply='这是在讨论一个假设，不会改掉刚才的试行草案，也不会更新画像。只有你明确提出改动，再核对对应原话，才会考虑新安排。';
// Explicit, bounded external advice + owner draft + request for critique.
function cacheScopeCritique(raw){
  const external=quotedExternalCritique(raw);
  if(!external||!/(?:两个|两套|两组|两个不同)[^。；\n]{0,20}列表/u.test(external.advice)||
    !/(?:共用|共享)(?:一份|同一份)?缓存/u.test(external.advice))return null;
  const rule='保留一个入口不等于可以共用同一份缓存。能复用查询代码，不代表能复用不同权限下的返回结果。';
  if(/只能看自己(?:的)?项目/u.test(external.draft)&&/(?:看|查看)所有项目/u.test(external.draft))
    return '如果一个角色只能看自己的项目、另一个可看所有项目，两个查询的可见范围就不同。'+rule+
      '不要用只按筛选条件区分的缓存来共用返回结果；先保留各自的访问范围，确认权限规则后再决定如何缓存。';
  return rule+'这两个列表的调用方能看同一批项目和记录吗，还是一个只能看自己的、另一个能看全部？';
}
function trailingQuoteReply(user){
  const frame=trailingQuoteFrame(user);
  return frame?.needsReview&&frame.labels.includes('owner-requirement')?
    '我会把上面的外部 AI 内容当作你引用的意见，把后面明确标明的要求当作你的通用标准。你还没决定它是否适用于这个具体情况；这条消息不能证明线上现状，也不写入画像。要核对线上现状，需要另看部署记录或接口文档。':null;
}
function savedClarificationKind(user,reply){
  if(trailingQuoteReply(user)===reply)return 'ask';
  const review=cacheScopeCritique(user);
  if(review&&reply===review)return 'ask';
  const m=TRIAL_INTENT.exec(user.trim());
  if(m&&reply===clarificationQuestion(m[1]))return 'ask';
  if(TRIAL_ANSWER.test(user.trim())&&reply.startsWith('试行草案：')&&reply.endsWith('；这还没有写入画像。'))return 'draft';
  return weekendHypothetical.test(user.trim())&&reply===hypotheticalReply?'hypothetical':null;
}
async function boundedClarification(db,owner,turn,message){
  const review=cacheScopeCritique(message)??trailingQuoteReply(message);
  if(review)return {reply:review,kind:'ask'};
  const text=message.trim();
  const intent=TRIAL_INTENT.exec(text);
  if(intent)return {reply:clarificationQuestion(intent[1]),kind:'ask'};
  if(!TRIAL_ANSWER.test(text)&&!weekendHypothetical.test(text))return null;
  // Look at the immediate previous original only. Do not cross another pending
  // message, old context, users, or archives.
  const prior=await db.prepare(`SELECT o.created_at,v.id,v.body,v.rev,o.body AS original_body FROM note_versions o
    LEFT JOIN note_versions v ON v.owner=o.owner AND v.source_key=o.source_key AND v.rev=2
    WHERE o.owner=? AND o.id<? AND substr(o.source_key,1,10)=? AND o.rev=1
    ORDER BY o.id DESC LIMIT 1`).bind(owner,turn,CHAT).first();
  if(!prior?.id||!Number.isFinite(Date.parse(prior.created_at))||Date.now()-Date.parse(prior.created_at)>15*60000)return null;
  if(weekendHypothetical.test(text)){
    if(!await latestFeedback(db,owner,WEEKEND_DRAFT+prior.id))return null;
    return {reply:hypotheticalReply,kind:'hypothetical'};
  }
  const previous=splitTurn(prior), plan=extractTrialPlan(previous.user,text);
  if(!plan||previous.reply!==clarificationQuestion(plan.topic))return null;
  const draft={...plan,
    evidence:[{source:prior.id,line:2},{source:turn,line:2}]};
  return {reply:'试行草案：'+draft.day+draft.slot+draft.topic+'，只先试 '+draft.weeks+' 周。期满后再决定是否继续，不当成长期偏好。\n'+
    '依据是你这两轮的原话 [来源 '+prior.id+'] [来源 '+turn+']；这还没有写入画像。',kind:'draft',draft};
}
