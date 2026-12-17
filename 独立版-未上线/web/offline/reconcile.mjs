// In the downloaded reader only. No transport, browser storage, or output with
// content or identifiers. Input is a validated backup and these selected files.
import {localArchivePreview,toNotes} from '../archive.js';
import {archiveRecords} from '../archive-format.mjs';
const exact=(row,note)=>row?.body===note.body&&row.title===note.title.trim()&&row.facts.length===0;
export async function reconcileSnapshot(files,latest,ordered){
  if(!files.length||files.length>24)throw Error('请选择 1 至 24 个聊天 ZIP 或 JSON 文件。');
  if(!globalThis.crypto?.subtle)throw Error('此浏览器不支持本机档案指纹。请换桌面 Chromium 浏览器。');
  const {chats,stats}=await localArchivePreview(files,undefined,{tolerateUnreadable:true});
  const byKey=new Map(), familySize=new Map();
  for(const row of ordered){
    // Only exact importer part identifiers. Copies and ordinary notes can never match.
    if(!/^archive-[0-9a-f]{40}-[1-9][0-9]*$/u.test(row.source_key))continue;
    const prior=byKey.get(row.source_key)??[];
    const group=row.source_key.slice(0,48);
    if(!prior.length)familySize.set(group,(familySize.get(group)??0)+1);
    prior.push(row);byKey.set(row.source_key,prior);
  }
  const names=['current','historical','partial','missing','mismatch','unknownBranch','noIdentity','unreadable'];
  const make=()=>Object.fromEntries(names.map(x=>[x,0]));
  const totals=make(),archived=make(),parts={current:0,historical:0,mismatch:0,missing:0,snapshotExtra:0};
  for(const chat of chats){
    let outcome;
    if(chat.branchKnown!==true)outcome='unknownBranch';
    else if(!chat.id.trim())outcome='noIdentity';
    else{
      const notes=await toNotes(chat);
      if(!notes.length||notes.some(note=>!archiveRecords(note.body)))outcome='unreadable';
      else{
        let now=0,before=0,conflict=0,listed=0;
        for(const note of notes){
          const head=latest.get(note.source);if(head)listed++;
          if(exact(head,note)){now++;parts.current++;}
          else if(byKey.get(note.source)?.some(row=>exact(row,note))){before++;parts.historical++;}
          else if(head){conflict++;parts.mismatch++;}
          else parts.missing++;
        }
        const extra=(familySize.get(notes[0].source.slice(0,48))??0)-listed;
        parts.snapshotExtra+=extra;
        outcome=!extra&&now===notes.length?'current':(!extra&&now+before===notes.length)?'historical':
          (now+before>0)?'partial':(conflict||extra)?'mismatch':'missing';
      }
    }
    totals[outcome]++;if(chat.archived)archived[outcome]++;
  }
  return {totals,archived,parts,input:{
    files:stats.selectedFiles,readParts:stats.readParts,failedFiles:stats.failedFiles,failedParts:stats.failedParts,
    conflicting:stats.conflictingConversations,duplicates:stats.duplicateEntries,unreadable:stats.unreadableEntries,
    empty:stats.emptyEntries,attachmentReferences:stats.attachmentReferenceMessages
  }};
}
