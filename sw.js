// Daybook: офлайн-кэш оболочки приложения и библиотек; данные хранятся в localStorage и синхронизируются с базой.
// Если сеть обрывает соединение или отвечает дольше 4 секунд, приложение открывается из кэша.
const CACHE='daybook-v38';
const SC=self.registration?self.registration.scope:'/';const R=p=>new URL(p,SC).href;
const PAGE=R('./');
const SHELL=['manifest.webmanifest','icon.svg','icon-192.png'].map(R);
const LIBS=['https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/dist/umd/supabase.js'];
// Ответ после перенаправления (например /index.html → /) нельзя отдавать на открытие страницы — браузер покажет ERR_FAILED.
// Поэтому страницу всегда кладём в кэш «чистой» копией под одним ключом.
async function plain(r){if(!r||!r.redirected)return r;const b=await r.blob();return new Response(b,{status:200,statusText:'OK',headers:r.headers})}
async function savePage(r){try{const c=await caches.open(CACHE);await c.put(PAGE,await plain(r))}catch(e){}}
self.addEventListener('install',e=>{e.waitUntil((async()=>{const c=await caches.open(CACHE);
 await c.addAll(SHELL);
 const p=await fetch(PAGE,{cache:'no-cache'});if(!p.ok)throw new Error('page');await c.put(PAGE,await plain(p));
 for(const u of LIBS){try{await c.add(new Request(u,{mode:'no-cors'}))}catch(err){}}
})());self.skipWaiting()});
// Старые кэши удаляем только после того, как новый полностью собран; библиотеки переносим, если не скачались заново
self.addEventListener('activate',e=>{e.waitUntil((async()=>{const keep=await caches.open(CACHE);
 for(const k of await caches.keys()){if(k===CACHE||k.startsWith('daybook-pics'))continue;const old=await caches.open(k);
  for(const req of await old.keys()){const p=new URL(req.url).pathname;if(p.endsWith('index.html')||req.url===PAGE)continue;if(!(await keep.match(req))){const r=await old.match(req);if(r)await keep.put(req,await plain(r))}}
  await caches.delete(k)}
 await self.clients.claim()})())});
function timeout(ms){return new Promise((_,no)=>setTimeout(()=>no(new Error('timeout')),ms))}
const OFFLINE=`<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Daybook</title>
<body style="font-family:system-ui,sans-serif;background:#f4f2ee;color:#1c1a17;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;padding:24px;box-sizing:border-box;text-align:center">
<div><h1 style="font-size:24px">Нет связи с сервером</h1><p style="color:#6b655c;font-size:17px;line-height:1.5">Мобильный интернет оборвал соединение. Включите и выключите режим полёта или подключитесь к Wi-Fi.</p>
<button onclick="location.reload()" style="font:inherit;font-size:18px;font-weight:700;padding:14px 28px;border:0;border-radius:14px;background:#8d6428;color:#fff">Повторить</button></div></body></html>`;
self.addEventListener('fetch',e=>{const u=new URL(e.request.url);const ext=/^(cdn\.jsdelivr\.net|cdnjs\.cloudflare\.com|fonts\.googleapis\.com|fonts\.gstatic\.com)$/.test(u.hostname);
 if(e.request.method!=='GET'||(u.origin!==location.origin&&!ext))return;
 const nav=e.request.mode==='navigate';
 e.respondWith((async()=>{
  const net=fetch(e.request,{cache:'no-cache'}).then(r=>{if(r&&(r.ok||r.type==='opaque')){const c=r.clone();if(nav)savePage(c);else caches.open(CACHE).then(x=>x.put(e.request,c)).catch(()=>{})}return r});
  try{const r=await (nav?Promise.race([net,timeout(4000)]):net);return nav?await plain(r):r}
  catch(err){
   const c=nav?await caches.match(PAGE):await caches.match(e.request);if(c)return nav?await plain(c):c;
   if(nav){try{return await plain(await net)}catch(e2){}return new Response(OFFLINE,{headers:{'Content-Type':'text/html; charset=utf-8'}})}
   return Response.error()}
 })())});
