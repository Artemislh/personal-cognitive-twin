// Shared selection invariants. The server receives exactly one vetted record,
// never the full backup, saved configuration, or original relationships.
export const RECOVERY_PREFIX='recovered-';
export function recoveryOrdinaryKey(key){
  return typeof key==='string'&&key.length<=100&&key.trim()===key&&!!key&&
    !/[\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(key)&&
    !/^(?:~|archive-|recovered-)/iu.test(key);
}
export function normalizeRecovery(entry){
  if(!entry||typeof entry!=='object'||Array.isArray(entry)||
    Object.keys(entry).sort().join(',')!=='body,originalKey,originalRev,title'||
    !recoveryOrdinaryKey(entry.originalKey)||
    !Number.isSafeInteger(entry.originalRev)||entry.originalRev<1||
    typeof entry.title!=='string'||!entry.title.trim()||entry.title.length>120||
    /[\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(entry.title)||
    typeof entry.body!=='string'||!entry.body.trim()||entry.body.length>20000||
    /[\u0000\uD800-\uDFFF]/u.test(entry.body))throw Error('不是可单条恢复的笔记或文档原文。');
  return {originalKey:entry.originalKey,originalRev:entry.originalRev,title:entry.title,body:entry.body};
}
export function recoveryCanonical(entry){
  return JSON.stringify([entry.originalKey,entry.originalRev,entry.title,entry.body]);
}
export function recoveredTitle(entry){
  const prefix='[备份副本 · 原 v'+entry.originalRev+'] ';
  return prefix+entry.title.slice(0,120-prefix.length).replace(/[\uD800-\uDBFF]$/u,'');
}

// No stable identifiers leave the browser in the read-only preflight.
// A fresh nonce reduces cross-request correlation; this is not anonymization.
export const recoveryCompareInput=(nonce, domain, value)=>JSON.stringify(['twin-backup-compare-v1',nonce,domain,value]);
