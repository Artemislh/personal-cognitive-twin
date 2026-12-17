// Bounded local continuity. Keep only words the owner entered; never retain
// model-generated output in this store or use browser persistence or HTTP.
function clip(text,n){
  return text.slice(0,n).replace(/[\uD800-\uDBFF]$/u,'');
}
export function safeLocalHistory(entries){
  if(!Array.isArray(entries))return [];
  return entries.slice(-2)
    .filter(x=>x&&typeof x.user==='string'&&x.user.trim())
    .map(x=>({user:clip(x.user,140)}));
}
export function createTransientHistory(){
  let turns=[];
  return Object.freeze({
    get count(){return turns.length;},
    remember(user){turns=safeLocalHistory([...turns,{user}]);},
    selected(consented){return consented===true?safeLocalHistory(turns):[];},
    clear(){turns=[];}
  });
}
