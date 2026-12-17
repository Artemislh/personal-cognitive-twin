// Read-only graph projection, derived only from indexed archive user lines.
// A match means "the user mentioned this topic", not an asserted fact or approved memory.
const ARCHIVE_MAP_PATH='/api/graph/archive-topics';
const ARCHIVE_MAP_BUDGET=360, ARCHIVE_MAP_BATCH=24, ARCHIVE_MAP_LIMIT=8;
const ARCHIVE_MAP_TOPICS=Object.freeze([
  ['java','Java 与 Spring',['Java','JDK','Spring Boot','Spring','JVM','Maven','Feign']],
  ['data','数据库与缓存',['MySQL','PostgreSQL','SQLite','Redis','ClickHouse','Elasticsearch','数据库','缓存','索引','事务']],
  ['architecture','架构与分布式',['架构','微服务','分布式','设计模式','幂等','消息队列','高并发','一致性']],
  ['cloud','云原生与运维',['Docker','Kubernetes','K8s','systemd','CentOS','云原生','服务部署','负载均衡']],
  ['bigdata','大数据与数据平台',['Hadoop','Hive','Spark','Flink','HBase','Linkis','数仓','数据平台','大数据','数据看板']],
  ['ai','AI 与模型工程',['AI','Agent','LLM','RAG','CUDA','大模型','推理','机器学习','深度学习','智能体','训练优化']],
  ['memory','个人知识与数字分身',['知识库','知识图谱','数字分身','认知分身','个人知识','Harness','记忆系统']],
  ['learning','学习与求职',['面试','简历','软考','学习路线','备考','学习计划','复习','算法题']],
  ['photo','摄影与影像',['摄影','街拍','镜头','索尼','哈苏','修图','照片','调色','富士']],
  ['hardware','设备与机器人',['机器人','ROS','IoT','物联网','传感器','单片机','微控制器']],
  ['creative','内容与设计',['排版','配色','3D 建模','3D建模','插画','品牌设计','文案','网页设计']],
  ['management','项目与协作',['项目管理','工作流','需求','发布','整改','回归测试','研发','看板']]
]);
function archiveMapTerm(word){
  const safe=word.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  return new RegExp((/^[a-z0-9]/iu.test(word)?'(?<![a-z0-9_])':'')+safe+(/[a-z]$/iu.test(word)?'(?![a-z_])':'') ,'iu');
}
const archiveMapGroups=ARCHIVE_MAP_TOPICS.map(([key,label,aliases])=>({key,label,rules:aliases.map(archiveMapTerm)}));
async function archiveTopicProjection(db,owner,p){
  if(Object.keys(p).some(k=>!['topic','keyword','page'].includes(k))||p.topic!==undefined&&p.keyword!==undefined)fail('请选择一个主题，或输入一个关键词。');
  const topic=p.topic,keyword=p.keyword;
  const selectedGroup=topic===undefined?null:archiveMapGroups.find(t=>t.key===topic);
  if(topic!==undefined&&!selectedGroup)fail('这个聊天主题不存在。');
  if(keyword!==undefined&&(typeof keyword!=='string'||!/^[-\p{L}\p{N} .+#_]{2,36}$/u.test(keyword.trim())||archiveSensitiveHints({title:keyword,messages:[]}).codes.length))fail('请输入 2 至 36 个字的普通关键词。');
  const literal=keyword===undefined?null:{key:null,label:keyword.trim(),rules:[archiveMapTerm(keyword.trim())]};
  const page=p.page??1;
  if(!Number.isInteger(page)||page<1||page>Math.ceil(ARCHIVE_MAP_BUDGET/ARCHIVE_MAP_LIMIT))fail('页码超出范围。');
  const gate=await governance(db,owner);
  if(!gate.enabled)return {paused:true};
  const groups=literal?[literal]:archiveMapGroups;
  const hits=new Map(groups.map(g=>[g.key,new Map()]));
  const chats=new Set(), readableChats=new Set();
  let before=Number.MAX_SAFE_INTEGER, scanned=0, scanLimited=false;
  function consider(row){
    // Exact validation remains here; D1 limits SQL GLOB patterns to 50 bytes.
    if(!isIndexedPartKey(row.source_key))return;
    const chatKey=row.source_key.split('-')[1];
    chats.add(chatKey);
    if(!row.body.startsWith(ARCHIVE_V2+'\n'))return;
    const spans=archiveEvidenceSpans(row.body);
    if(!spans.length)return;
    const title=row.body.slice(0,row.body.indexOf('\n\n')).split('\n').find(l=>l.startsWith('原始标题：'))?.slice('原始标题：'.length)||'未命名聊天';
    // Title is for orientation only. It never creates a link, and filtered titles do not enter the returned map.
    const titleSafe=archiveSensitiveHints({title,messages:[]}).titleFlagged?'有敏感标题的对话':title;
    for(const e of spans){
      if(e.author!=='user'||e.branch!=='selected'||e.fiction||e.quotedAssistant||e.labeledExternalAdvice||!e.text.trim())continue;
      if(archiveSensitiveHints({title:'',messages:[{text:e.text}]}).codes.length)continue;
      readableChats.add(chatKey);
      for(const group of groups){
        const bucket=hits.get(group.key);
        if(bucket.has(chatKey))continue;
        for(const rule of group.rules){
          const match=rule.exec(e.text);
          if(!match||!exactQuoteSpan(e.text,{start:match.index,end:match.index+match[0].length}))continue;
          bucket.set(chatKey,{id:row.id,title:titleSafe,rev:row.rev,line:e.line,time:e.time,span:{start:match.index,end:match.index+match[0].length}});
          break;
        }
      }
    }
  }
  while(scanned<ARCHIVE_MAP_BUDGET){
    const limit=Math.min(ARCHIVE_MAP_BATCH,ARCHIVE_MAP_BUDGET-scanned);
    const rows=(await db.prepare(`SELECT v.id,v.source_key,v.rev,v.body FROM note_versions v
      WHERE v.owner=? AND v.id<? AND substr(v.source_key,1,8)='archive-'
      AND length(v.source_key) BETWEEN 50 AND 58 AND substr(v.source_key,49,1)='-'
      AND v.rev=(SELECT MAX(o.rev) FROM note_versions o WHERE o.owner=v.owner AND o.source_key=v.source_key)
      ORDER BY v.id DESC LIMIT ?`).bind(owner,before,limit+1).all()).results;
    for(const row of rows.slice(0,limit)){consider(row);before=row.id;scanned++;}
    scanLimited=rows.length>limit;
    if(!scanLimited)break;
  }
  const latest=await governance(db,owner);
  if(!latest.enabled||gate.revision!==latest.revision)return {paused:true};
  const facets=groups.map(({key,label})=>({key,label,count:hits.get(key).size}))
    .filter(g=>g.count>0).sort((a,b)=>b.count-a.count);
  const active=literal??selectedGroup??facets[0]??null;
  const rows=active?[...hits.get(active.key).values()]:[];
  const start=(page-1)*ARCHIVE_MAP_LIMIT;
  return {paused:false,coverage:{parts:scanned,chats:chats.size,withUserEvidence:readableChats.size,limited:scanLimited},
    topics:literal?[]:facets,view:active?{key:active.key,label:active.label,total:rows.length,page,size:ARCHIVE_MAP_LIMIT,
      conversations:rows.slice(start,start+ARCHIVE_MAP_LIMIT)}:null};
}
