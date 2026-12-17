// Keep loading decisions explicit: a failed file is never replaced by a network download.
export const CPU_WEIGHTS=Object.freeze({
  url:'https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/resolve/9217f5db79a29953eb74d5343926648285ec7e67/qwen2.5-0.5b-instruct-q4_k_m.gguf',
  size:491400032,
  sha256:'74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db'
});
export const CPU_WASM=Object.freeze({
  url:'https://cdn.jsdelivr.net/npm/@wllama/wllama@4.0.0/esm/wasm/wllama.wasm',
  size:10838652,
  sha256:'b012436a101ede8c877f2d26644c3181429d4fb8da4fd90c356110d86bfd74a6'
});
// Process sequentially to avoid holding both crypto digest buffers at once.
export async function readOfflineArtifacts({file,wasmFile,signal}){
  if(!(file instanceof Blob)||!(wasmFile instanceof Blob))
    throw Error('请选择本机 WASM 运行文件和 GGUF 模型文件。');
  if(wasmFile.size!==CPU_WASM.size)throw Error('WASM 运行文件大小不符，请换成使用说明中指定的文件。');
  if(file.size!==CPU_WEIGHTS.size)throw Error('GGUF 模型文件大小不符，请换成使用说明中指定的文件。');
  signal?.throwIfAborted();
  const wasm=await checkOffline('WASM 运行文件',CPU_WASM,wasmFile);
  signal?.throwIfAborted();
  const weights=await checkOffline('GGUF 模型文件',CPU_WEIGHTS,file);
  signal?.throwIfAborted();
  return {wasm,weights};
}
async function checkOffline(label,expected,file){
  if(await browserSha256(file)!==expected.sha256)throw Error(label+'校验失败。请换成使用说明中指定的文件。');
  return file;
}
export async function readPinnedWeights({mode,file=null,fetchArtifact,expected=CPU_WEIGHTS,digest}){
  if(mode==='file'){
    if(!file||file.size!==expected.size)throw Error('文件大小与指定模型不符');
    const actual=await digest(file);
    if(actual!==expected.sha256)throw Error('文件校验失败，不是指定的模型');
    return file;
  }
  if(mode!=='download')throw Error('请明确选择下载或使用已下载的模型');
  const res=await fetchArtifact(expected.url,{credentials:'omit',referrerPolicy:'no-referrer'});
  if(!res.ok)throw Error('模型下载失败（HTTP '+res.status+'）');
  const weights=await res.blob();
  if(weights.size!==expected.size)throw Error('模型文件长度不符');
  return weights;
}

export async function browserSha256(blob){
  // Web Crypto needs a contiguous buffer. Keep this optional until measured on target devices.
  const bytes=await crypto.subtle.digest('SHA-256',await blob.arrayBuffer());
  return Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
}
