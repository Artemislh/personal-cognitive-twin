export const MODEL_CATALOG_KEY='~model-catalog-v1';
export const MODEL_CATALOG_TITLE='模型目录设置';
export const MODEL_CATALOG_TYPES=['dialogue','embedding','rerank','vision','speech'];
export function validModelSelections(x){
  return x&&Object.getPrototypeOf(x)===Object.prototype&&Object.entries(x).every(([k,v])=>
    MODEL_CATALOG_TYPES.includes(k)&&typeof v==='string'&&/^[a-z][a-z0-9-]{0,39}$/u.test(v));
}
export function parseModelSelections(body){
  try{const x=JSON.parse(body);return x?.version===1&&Object.keys(x).length===2&&validModelSelections(x.selected)?x.selected:null;}catch{return null;}
}
