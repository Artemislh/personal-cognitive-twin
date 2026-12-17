export const REP_INTEGRATIONS_KEY='~rep-integrations-v1';
export const REP_INTEGRATIONS_TITLE='网络搜索和 Skill 设置';
const repInvisible=/[\p{Cf}\u0000-\u001F\u007F]/u;
const repSkillSlug=/^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const repPrivateText=/(?:sk-(?:proj-)?[a-z0-9_-]{16,}|(?:token|api[ _-]?key|password|密钥|密码)\s*[:=：]\s*\S{4,}|-----BEGIN .*PRIVATE KEY-----)/iu;
function repLabel(v,max,optional=false){
  return typeof v==='string'&&v.length<=max&&v===v.trim()&&(v.length>0||optional)&&!repInvisible.test(v)&&!repPrivateText.test(v);
}
export function repSkillName(v){return typeof v==='string'&&v.length<=64&&repSkillSlug.test(v);}
export function parseRepIntegrations(body){
  let v;
  try{v=JSON.parse(body);}catch{return null;}
  if(!v||Array.isArray(v)||Object.keys(v).length!==3||v.v!==1||typeof v.web!=='boolean'||!Array.isArray(v.skills)||v.skills.length>30)return null;
  const names=new Set();
  for(const s of v.skills){
    if(!s||Array.isArray(s)||Object.keys(s).length!==5||!repSkillName(s.name)||names.has(s.name)||!repLabel(s.description,360)||
      typeof s.active!=='boolean'||typeof s.mcp!=='boolean'||!Array.isArray(s.steps)||!s.steps.length||s.steps.length>18||
      s.steps.some(line=>!repLabel(line,240))||(!s.active&&s.mcp))return null;
    names.add(s.name);
  }
  return v;
}
