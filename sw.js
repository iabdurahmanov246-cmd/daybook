// Daybook: офлайн-кэш оболочки приложения и библиотек; данные хранятся в localStorage и синхронизируются с базой.
// Если сеть обрывает соединение или отвечает дольше 4 секунд, приложение открывается из кэша.
const CACHE='daybook-v34';
const SC=self.registration?self.registration.scope:'/';const R=p=>new URL(p,SC).href;
const SHELL=['./','index.html','manifest.webmanifest','icon.svg','icon-192.png'].map(R);
const LIBS=['https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/dist/umd/supabase.js'];
self.addEventListener('install',e=>{e.waitUntil(caches.open(CACHE).then(async c=>{
 await c.addAll(SHELL);
 for(const u of LIBS){try{await c.add(new Request(u,{mode:'no-cors'}))}catch(err){}}
}));self.skipWaiting()});
// Старые кэши удаляем только после того, как новый полностью собран; библиотеки переносим, если не скачались заново
self.addEventListener('activate',e=>{e.waitUntil((async()=>{const keep=await caches.open(CACHE);
 for(const k of await caches.keys()){if(k===CACHE||k.startsWith('daybook-pics'))continue;const old=await caches.open(k);
  for(const req of await old.keys()){if(!(await keep.match(req))){const r=await old.match(req);if(r)await keep.put(req,r)}}
  await caches.delete(k)}
 await self.clients.claim()})())});
function timeout(ms){return new Promise((_,no)=>setTimeout(()=>no(new Error('timeout')),ms))}
self.addEventListener('fetch',e=>{const u=new URL(e.request.url);const ext=/^(cdn\.jsdelivr\.net|cdnjs\.cloudflare\.com|fonts\.googleapis\.com|fonts\.gstatic\.com)$/.test(u.hostname);
 if(e.request.method!=='GET'||(u.origin!==location.origin&&!ext))return;
 const nav=e.request.mode==='navigate';
 e.respondWith((async()=>{
  const net=fetch(e.request,{cache:'no-cache'}).then(r=>{if(r&&(r.ok||r.type==='opaque')){const c=r.clone();caches.open(CACHE).then(x=>x.put(nav?R('index.html'):e.request,c))}return r});
  try{return await (nav?Promise.race([net,timeout(4000)]):net)}
  catch(err){const c=await caches.match(nav?R('index.html'):e.request,{ignoreSearch:nav})||(nav?await caches.match(R('./')):null);if(c)return c;
   if(nav){try{return await net}catch(e2){}}
   return Response.error()}
 })())});
