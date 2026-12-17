import {archiveRecords,exactQuoteSpan} from './archive-format.mjs';

// Source clauses shared by live curation and offline restore validation.
const clauseLines=value=>value.split(/\r\n|\n|\r/u);
const typed=/^我(?:的)?(?:已决定|决定|确认|现在改为|目前选择|更倾向于|倾向于|正在考虑|在考虑|考虑|偏好|更喜欢|喜欢|计划)(?:[:：]\s*)?/u;
function assistantLine(s){
  const text=s.trim().normalize('NFKC').toLowerCase().replace(/^[>\s]+/u,'').replace(/^(?:[-+*]|\d{1,2}[.)])\s+/u,'')
    .replace(/\*\*/gu,'').replace(/&#x20;|&nbsp;/gu,'').replace(/\s+/gu,' ').trim();
  return text.length>=8&&text.length<=500?text:'';
}
export function parseMemoryClause(line){
  const t=line.trim(), m=typed.exec(t);
  if(!m)return null;
  const statement=t.slice(m[0].length).replace(/[。！!]+$/u,'').trim();
  if(statement.length<2||statement.length>240||/[?？]/u.test(statement))return null;
  const state=/考虑|倾向/u.test(m[0])?'considering':/计划/u.test(m[0])?'planned':/喜欢|偏好/u.test(m[0])?'preference':'decided';
  const explicit=/^([^：:;；]{1,36})[:：]\s*(.+)$/u.exec(statement);
  return {state,label:explicit?.[1]?.trim()??'',value:explicit?.[2]??statement};
}
export function separatedMemoryClauses(line){
  if(!/[；;]/u.test(line))return [{quote:line}];
  const pairs={'“':'”','‘':'’','「':'」','『':'』','《':'》','（':'）','(' :')', '"':'"', '`':'`'};
  const stack=[],ends=[];
  for(let i=0;i<line.length;i++){
    const c=line[i];
    if(c===stack.at(-1)){stack.pop();continue;}
    if(Object.hasOwn(pairs,c)){stack.push(pairs[c]);if(stack.length>8)return [{quote:line}];continue;}
    if(!stack.length&&(c==='；'||c===';')){
      ends.push(i);if(ends.length>24)return [{quote:line}];
    }
  }
  ends.push(line.length);
  const possible=[];let start=0;
  for(const end of ends){possible.push({start,end,quote:line.slice(start,end)});start=end+1;}
  if(!parseMemoryClause(possible[0].quote)?.label)return [{quote:line}];
  const starts=[0];
  for(let j=1;j<possible.length;j++){
    if(parseMemoryClause(possible[j].quote)?.label)starts.push(possible[j].start);
    if(starts.length>8)return [{quote:line}];
  }
  if(starts.length===1)return [{quote:line}];
  return starts.map((start,i)=>{
    const end=i+1<starts.length?starts[i+1]-1:line.length;
    const span={start,end};return {quote:exactQuoteSpan(line,span)??'',span};
  });
}
export function assistantSpans(replies){
  return new Set(replies.flatMap(reply=>clauseLines(reply).slice(0,120)
    .flatMap(line=>[line,...separatedMemoryClauses(line).map(x=>x.quote)]).map(assistantLine)).filter(Boolean));
}
// The quote label is supplied by the owner, not verification of who wrote it.
export function quotedExternalCritique(raw){
  if(typeof raw!=='string'||raw.length>900)return null;
  const lead=/^\s*(?:以下是|这是一段)?(?:另一个\s*AI|其他\s*AI|外部\s*AI)\s*(?:的建议|给的建议|的输出)[：:]\s*([「『“])/iu.exec(raw);
  if(!lead)return null;
  const open=lead[1],close={'「':'」','『':'』','“':'”'}[open],at=raw.indexOf(close,lead[0].length);
  if(at<0||raw.slice(lead[0].length,at).includes(open))return null;
  const advice=raw.slice(lead[0].length,at),rest=raw.slice(at+1).trim();
  const draft=/^(?:我(?:的想法|的草案|的初步想法|想先)是)[：:]?\s*([\s\S]{1,360}?)[。！？!?]?\s*(?:你|请)?帮我(?:指出哪里不对|挑错|提意见|看看哪里有问题)[。！？!?]?$/u.exec(rest)?.[1];
  return advice.trim()&&draft?{advice,draft,firstQuoteLine:clauseLines(raw.slice(0,lead[0].length)).length-1,
    lastQuoteLine:clauseLines(raw.slice(0,at)).length-1}:null;
}
// Recognize the owner's explicit backward attribution, not the content or the author of the quote.
export function trailingQuoteFrame(raw){
  if(typeof raw!=='string'||raw.length>18000)return null;
  const rows=clauseLines(raw);
  if(rows.length>240)return null;
  const marker=/^(?:以上|上面|前面)(?:这些|这段(?:文字|内容)?|内容)?(?:都是|是|来自)[：:]?\s*(?:由\s*)?(?:另一个|其他|别的|外部)\s*(?:AI|人工智能)\s*(?:给的|提供的|生成的|写的|的)?\s*(?:(?:整改|评审|分析|实施|优化)\s*)?(?:总结|建议|输出|回复|分析|内容)[。！!]?$/iu;
  let seam=-1,fence=null;
  for(let i=0;i<rows.length;i++){
    const t=rows[i].trim(),delimiter=/^(\x60{3,}|~{3,})(.*)$/u.exec(t);
    if(delimiter){
      if(!fence)fence=delimiter[1];
      else if(fence[0]===delimiter[1][0]&&delimiter[1].length>=fence.length&&!delimiter[2].trim())fence=null;
      continue;
    }
    if(fence||!marker.test(t))continue;
    if(i===0||seam>=0||!rows.slice(0,i).some(l=>l.trim()))return null;
    seam=i;
  }
  if(seam<1)return null;
  const own=/^(?:我自己的|我本人的|我本人提出的)(?:要求|标准|规范|想法)(?:是|[：:])/u;
  const pending=/^(?:(?:先|仅|还要)\s*(?:评审|讨论|核对)[，,；;。]\s*)?(?:是否[^。！？?]{1,80}(?:还没决定|还未决定|尚未决定|待确认|未确认)|(?:适用范围|是否适用|是否采纳)\s*[：:]\s*(?:未定|待确认|未确认))[。！？?]?$/u;
  const labels=rows.map((line,i)=>{
    if(i<seam)return line.trim()?'external-quote':null;
    if(i===seam)return 'quote-label';
    const t=line.trim();
    if(pending.test(t))return 'pending-applicability';
    if(own.test(t))return 'owner-requirement';
    return null;
  });
  return {labels,needsReview:labels.includes('pending-applicability')};
}

// Treat only explicit creative frames as fiction. Never infer fiction from first person or topic alone.
export function explicitFiction(raw){
  const first=clauseLines(raw)[0].trim();
  if(/^(?:(?:这|以下)是|我的)?(?:一段|一份)?(?:小说草稿|虚构故事草稿|虚构情节草稿)(?:$|[。！!]|[：:])/u.test(first))
    return 'draft';
  if(first.length<=180&&/^(?:请(?:你)?)?\s*(?:帮我)?\s*(?:编写|创作|编|写)(?:一段|一个|一篇)[^\r\n]{0,155}(?:第一人称故事|虚构故事|小说)[。！!]?$/u.test(first))
    return 'request';
  return null;
}
export function memoryCandidates(body,archived,copied=new Set(),splitClauses=true,legacyVerified=false){
  const records=archived?(archiveRecords(body)??[]):[{author:'user',branch:'selected',text:body,line:1}];
  const out=[];
  for(const m of records){
    if(m.branch!=='selected')continue;
    if(m.author==='assistant'){
      if(!m.split)for(const span of assistantSpans([m.text]))copied.add(span);
      continue;
    }
    if(!legacyVerified&&explicitFiction(m.text))continue;
    if(quotedExternalCritique(m.text))continue; // Explicit quote plus draft asking for critique is not adoption.
    // Older backed-up confirmations still use their original validation rules; this is not a new approval.
    const frame=legacyVerified?null:trailingQuoteFrame(m.text);
    if(frame?.needsReview)continue; // No adoption from a scope explicitly under review.
    if(m.split)continue; // A long message can carry an open quotation fence across a source part.
    let fence=false;
    for(const [i,line] of clauseLines(m.text).entries()){
      const t=line.trim();
      if(frame?.labels[i]==='external-quote'||frame?.labels[i]==='quote-label')continue;
      if(t.startsWith('```')||t.startsWith('~~~')){fence=!fence;continue;}
      if(fence)continue;
      // A pasted transcript is still raw text. Do not promote its contents as a decision.
      if(/^\[(?:[+-]?\d{4,6}-\d{2}-\d{2}T[^\]]*|时间未记录)\] (?:我|助手)(?:（[^）]*）)*[：:]$/u.test(t))break;
      if(copied.has(assistantLine(t)))continue;
      for(const part of splitClauses?separatedMemoryClauses(line):[{quote:line}]){
        if(copied.has(assistantLine(part.quote)))continue;
        const parsed=parseMemoryClause(part.quote);
        if(!parsed)continue;
        out.push({line:m.line+i,...part,...parsed});
        if(out.length===24)return out;
      }
    }
  }
  return out;
}
