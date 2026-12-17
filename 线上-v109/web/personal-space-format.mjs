export const SPACE_SETTINGS_KEY='~personal-space-v1';
export const SPACE_SETTINGS_TITLE='个人空间设置';
export const SPACE_START_VIEWS=Object.freeze({dialogue:'对话',library:'资料库',graph:'知识图谱',memory:'记忆与复习',settings:'设置与备份'});
export const SPACE_DEFAULTS=Object.freeze({name:'私人工作区',description:'',start:'dialogue'});

export function personalSpaceShape(v){
  if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).length!==3||
      typeof v.name!=='string'||v.name!==v.name.trim()||!v.name||v.name.length>40||
      typeof v.description!=='string'||v.description!==v.description.trim()||v.description.length>240||
      /[\p{Cc}\p{Cs}\u2028\u2029\u202A-\u202E\u2066-\u2069]/u.test(v.name)||
      /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\p{Cs}\u202A-\u202E\u2066-\u2069]/u.test(v.description)||
      typeof v.start!=='string'||!Object.hasOwn(SPACE_START_VIEWS,v.start))return null;
  return {name:v.name,description:v.description,start:v.start};
}

export function readPersonalSpace(body){
  try{return personalSpaceShape(JSON.parse(body));}catch{return null;}
}
