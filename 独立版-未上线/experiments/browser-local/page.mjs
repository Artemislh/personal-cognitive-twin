const run=document.getElementById('run'),stop=document.getElementById('stop');
const status=document.getElementById('status'),output=document.getElementById('output');
const labels={'no-webgpu':'当前浏览器没有启用 WebGPU。','adapter-error':'没有取得可用的图形设备。',
  'no-adapter':'找不到可用的图形设备。','no-f16':'当前图形设备不支持所需的半精度计算。',
  'engine-error':'模型加载或推理失败。未切换到云端。','empty':'模型没有生成可读文本。',
  'generated-unexpected':'本机生成了文字，但没有按测试要求作答。','passed':'浏览器本机模型自检通过。'};
let worker=null;
function finish(message,value){
  worker?.terminate();worker=null;run.disabled=false;stop.disabled=true;status.textContent=message;
  output.hidden=!value;output.textContent=value||'';
}
run.addEventListener('click',()=>{
  if(worker)return;
  run.disabled=true;stop.disabled=false;status.textContent='正在检查设备…';output.hidden=true;output.textContent='';
  let w;
  try{w=new Worker('./worker.mjs',{type:'module'});}
  catch{finish('浏览器没有启动本机模型进程。');return;}
  worker=w;
  w.onmessage=({data})=>{
    if(worker!==w)return;
    if(data.phase==='loading')status.textContent='正在加载模型：'+Math.round(data.value*100)+'%';
    if(data.phase==='done')finish(labels[data.result.status]??'未完成本机自检。',data.result.text);
  };
  w.onerror=()=>{if(worker===w)finish('浏览器未能加载本机模型组件。');};
  w.postMessage('probe');
});
stop.addEventListener('click',()=>finish('已停止。本机缓存可能保留已下载的模型文件。'));
