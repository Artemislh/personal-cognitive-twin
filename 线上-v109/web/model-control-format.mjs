export const MODEL_CONTROL_KEY='~model-control-v1';
export const MODEL_CONTROL_TITLE='模型使用设置';
export function parseModelControl(body){
  try{
    const p=JSON.parse(body);
    return p&&Object.keys(p).length===2&&p.version===1&&typeof p.allowCloud==='boolean'
      ?{version:1,allowCloud:p.allowCloud}:null;
  }catch{return null;}
}
