import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
const [source,dist]=process.argv.slice(2);
for(const name of ['loader','runner']){
  const js=(await readFile(dist+'/'+name+'.js','utf8')).replace(/<\/script/giu,'<\\/script');
  const digest=createHash('sha256').update(js).digest('base64');
  const template=await readFile(source+'/'+name+'.html','utf8');
  await writeFile(dist+'/'+name+'.html',template.replace("script-src 'self'",`script-src 'sha256-${digest}'`)
    .replace(`<script src="./${name}.js" defer></script>`,()=>'<script>'+js+'</script>'));
}
