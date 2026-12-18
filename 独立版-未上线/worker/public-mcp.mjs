const PUBLIC_MCP_ENDPOINT='https://mcp.deepwiki.com/mcp';
const PUBLIC_MCP_PROTOCOL='2025-11-25';
const PUBLIC_MCP_VERSIONS=new Set([PUBLIC_MCP_PROTOCOL,'2025-06-18','2025-03-26']);
const PUBLIC_MCP_TOOL='read_wiki_structure';
const PUBLIC_REPO=/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/(?!\.{1,2}$)[a-z0-9_.-]{1,100}$/iu;

async function readPublicMcpMessage(response,id){
  if(!response.ok||!response.body)throw Error('Public MCP request failed');
  const type=response.headers.get('content-type')??'';
  if(/^application\/json(?:;|$)/iu.test(type)){
    const data=await repReadSearchPayload(response);
    if(data?.id!==id||data.jsonrpc!=='2.0'||data.error||!data.result)throw Error('Invalid public MCP response');
    return data.result;
  }
  if(!/^text\/event-stream(?:;|$)/iu.test(type))throw Error('Invalid public MCP response type');
  const reader=response.body.getReader(),decoder=new TextDecoder('utf-8',{fatal:true});
  let buffer='',total=0;
  try{
    while(true){
      const {value,done}=await reader.read();
      if(done)throw Error('Incomplete public MCP stream');
      total+=value.length;
      if(total>512*1024)throw Error('Public MCP response too large');
      buffer+=decoder.decode(value,{stream:true});
      let frame;
      while((frame=/\r?\n\r?\n/u.exec(buffer))){
        const event=buffer.slice(0,frame.index).split(/\r?\n/u);
        buffer=buffer.slice(frame.index+frame[0].length);
        const encoded=event.filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trimStart()).join('\n');
        if(!encoded)continue;
        const data=JSON.parse(encoded);
        if(data?.id!==id)continue;
        if(data.jsonrpc!=='2.0'||data.error||!data.result)throw Error('Invalid public MCP response');
        return data.result;
      }
    }
  }finally{
    await reader.cancel().catch(()=>{});
  }
}

async function queryPublicRepo(repo,stillAllowed){
  if(!PUBLIC_REPO.test(repo))throw Error('Invalid public repository identifier');
  const signal=AbortSignal.timeout(16_000);
  const headers={'Accept':'application/json, text/event-stream','Content-Type':'application/json'};
  let sequence=0;
  async function send(method,params,notification=false){
    if(!await stillAllowed())throw Error('Public tool is no longer allowed');
    const id=notification?null:++sequence;
    const response=await fetch(PUBLIC_MCP_ENDPOINT,{method:'POST',headers:{...headers},redirect:'error',signal,
      body:JSON.stringify({jsonrpc:'2.0',...(notification?{}:{id}),method,...(params?{params}:{})})});
    if(notification){
      if(response.status!==202)throw Error('MCP initialization not acknowledged');
      return null;
    }
    const result=await readPublicMcpMessage(response,id);
    if(method==='initialize'){
      if(!PUBLIC_MCP_VERSIONS.has(result.protocolVersion)||!result.capabilities?.tools)
        throw Error('Unsupported public MCP server');
      headers['MCP-Protocol-Version']=result.protocolVersion;
      const session=response.headers.get('mcp-session-id');
      if(session){
        if(!/^[\x21-\x7E]{1,256}$/u.test(session))throw Error('Invalid public MCP session');
        headers['Mcp-Session-Id']=session;
      }
    }
    return result;
  }
  await send('initialize',{protocolVersion:PUBLIC_MCP_PROTOCOL,capabilities:{},
    clientInfo:{name:'personal-cognitive-twin',version:'1.0.0'}});
  await send('notifications/initialized',undefined,true);
  const list=await send('tools/list');
  const tool=Array.isArray(list.tools)&&list.tools.find(item=>item?.name===PUBLIC_MCP_TOOL);
  if(!tool||!Object.hasOwn(tool.inputSchema?.properties??{},'repoName'))throw Error('Public repository tool unavailable');
  const answer=await send('tools/call',{name:PUBLIC_MCP_TOOL,arguments:{repoName:repo}});
  if(answer.isError||!Array.isArray(answer.content))throw Error('Public repository unavailable');
  const lines=answer.content.filter(item=>item?.type==='text'&&typeof item.text==='string')
    .flatMap(item=>item.text.split(/\r?\n/u)).map(line=>repPlain(line,220)).filter(Boolean);
  if(!lines.length)return [];
  const slug=repo.split('/').map(encodeURIComponent).join('/');
  return [{title:repo+' · DeepWiki 文档目录',url:'https://deepwiki.com/'+slug,snippet:lines.slice(0,14).join('\n')},
    {title:repo+' · GitHub 仓库',url:'https://github.com/'+slug,snippet:''}];
}
