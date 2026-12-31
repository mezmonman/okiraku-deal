// お知らせ表示、共有、ゲームへの直接リンク、利用回数の集計
(()=>{
const hit=e=>{try{navigator.sendBeacon('/api/hit',JSON.stringify({e}))}catch(x){}};
hit('view');
const $=i=>document.getElementById(i);
const news=$('news');
if(news)fetch('/api/news').then(r=>r.ok?r.json():[]).then(list=>{if(!list.length)return;const h=document.createElement('h2');h.textContent='お知らせ';news.appendChild(h);
 for(const n of list){const p=document.createElement('p');p.textContent=`${n.date}　${n.text}`;news.appendChild(p)}}).catch(()=>{});
const share=$('share');
if(share)share.onclick=async()=>{hit('share');const data={title:'丁半横丁',text:'登録なしで遊べるチンチロ対戦「丁半横丁」',url:location.origin+'/'};
 try{if(navigator.share)await navigator.share(data);else{await navigator.clipboard.writeText(data.text+' '+data.url);share.textContent='コピーしました'}}catch(e){}};
if(!$('t0'))return;
const tabs={chin:'t0',bj:'t1',poker:'t2',rl:'t3',slot:'t4',bac:'t5'},names={online:'オンライン対戦',sports:'スポーツ予想'};
const byText=t=>[...document.querySelectorAll('main button')].find(b=>b.textContent===t);
document.addEventListener('click',e=>{const b=e.target.closest('button');if(!b||b.disabled)return;
 if(b.id==='play'){const k=Object.keys(tabs).find(k=>$(tabs[k]).getAttribute('aria-pressed')==='true')||'chin';hit(k)}
 else if(b.id==='adb')hit('pachinko');
 else for(const k in names)if(b.textContent===names[k]&&b.closest('main'))hit(k)},true);
const want=new URLSearchParams(location.search).get('play');
if(want){const b=tabs[want]?$(tabs[want]):byText(names[want]);if(b)b.click()}
})();
