/*@config*/
/* ===== CONFIG: from the server (window.SHIKI_CFG, injected by site/server.mjs page()) ===== */
const CFG=Object.assign({node:location.origin,rate:'0.0004',chainId:4663,usdg:'0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168',vault:null,settler:null,treasury:null,buyback:null,
  treasuryBps:3000,dailyCap:'5',ca:null,symbol:'SHIKI',tiers:[],npm:'shikigami-cli',github:'',x:'',explorer:'https://robinhoodchain.blockscout.com',rpc:'https://rpc.mainnet.chain.robinhood.com'},window.SHIKI_CFG||{});
const RATE=Number(CFG.rate)||0.0004,CAP=Number(CFG.dailyCap)||5,TP=Math.round((Number(CFG.treasuryBps)||3000)/100),BP=100-TP;
const XH=String(CFG.x||'').replace(/^https?:\/\/(www\.)?(x|twitter)\.com\//,'').replace(/^@/,'').replace(/\/.*$/,'');
const CONFIG={
  brand:"SHIKIGAMI",
  ticker:"$"+(CFG.symbol||"SHIKI"),
  pkg:CFG.npm||"shikigami-cli",
  xHandle:XH?'@'+XH:'',
  links:{github:GH_LIVE&&CFG.github?CFG.github:'',npm:NPM_LIVE?'https://www.npmjs.com/package/'+(CFG.npm||'shikigami-cli'):'',x:XH?'https://x.com/'+XH:'',proof:'/proof'},
  explorer:CFG.explorer||'',
  vault:CFG.vault||'',token:CFG.ca||'',treasury:CFG.treasury||'',buyback:CFG.buyback||'',
  rate:RATE,cap:CAP,
  tiers:[{k:'無',name:'None',min:0,free:0}].concat((CFG.tiers||[]).map((t,i)=>({k:'足侍将武神'[i]||'印',name:String(t.n),min:Number(t.min)||0,free:Number(t.seconds)||0})))
};

/*@links*/
$$('[data-link]').forEach(a=>{const k=a.dataset.link,u=CONFIG.links[k];if(u){a.href=u;if(/^https?:/.test(u)){a.target='_blank';a.rel='noopener'}return}
  // not public yet: no dead links. Icons and menu entries go, footer entries say when
  if(a.classList.contains('ico')||a.closest('.sheet')){a.remove();return}
  const s=document.createElement('span');s.className='soon-l';s.textContent=k==='x'?'X · soon':(k==='github'?'GitHub':k==='npm'?'npm':k)+' · at launch';a.replaceWith(s)});
$$('[data-tp]').forEach(e=>e.textContent=TP);$$('[data-bp]').forEach(e=>e.textContent=BP);
$$('[data-cap]').forEach(e=>e.textContent=fmt(CAP,CAP%1?2:0));$$('[data-cap2]').forEach(e=>e.textContent=fmt(CAP,2));
if(CFG.vault){const p=$('#hpill-t'),h=$('#hero-vault');if(p)p.textContent='Live on Robinhood Chain · settled in USDG';if(h)h.textContent='Paid runs'}

/*@copy*/
if(NPM_LIVE)$$('[data-copy-pkg]').forEach(b=>b.addEventListener('click',()=>copyText('npx '+CONFIG.pkg,b)));
else $$('[data-copy-pkg]').forEach(b=>{const e=document.createElement('em');e.className='soon';e.textContent='at launch';b.replaceWith(e)});

/*@core*/
/* ===== live core: your account key, the node, its receipts, your wallet ===== */
// Your SHIKIGAMI account is an ed25519 key kept in this browser (same scheme as the CLI). Requests to the node are signed with it.
const HP='x-shiki';   // the node's auth header prefix (src/auth.js)
const b64=b=>{const u=new Uint8Array(b);let s='';for(let i=0;i<u.length;i++)s+=String.fromCharCode(u[i]);return btoa(s)};
const unb64=s=>Uint8Array.from(atob(s),c=>c.charCodeAt(0));
const api=async(p,o)=>{const r=await fetch(p,o);const j=await r.json().catch(()=>({}));if(!r.ok)throw Object.assign(new Error(j.error||('HTTP '+r.status)),{status:r.status,data:j});return j};
const EXP=(k,a)=>CONFIG.explorer+'/'+k+'/'+a;
const usd=s=>Number(String(s??'0').split(' ')[0])||0;
const H={};   // per-page hooks, called by onPage()
let KEY=null,ED_OK=true,NODEINFO=null;
async function loadKey(){if(KEY)return KEY;let saved=null;try{saved=localStorage.getItem('shiki-key')}catch(e){}
  if(saved){try{const j=JSON.parse(saved);const priv=await crypto.subtle.importKey('pkcs8',unb64(j.priv),{name:'Ed25519'},false,['sign']);return KEY={priv,pub:j.pub,id:j.id}}catch(e){}}
  const kp=await crypto.subtle.generateKey({name:'Ed25519'},true,['sign','verify']);
  const pub=b64(await crypto.subtle.exportKey('spki',kp.publicKey)),priv=b64(await crypto.subtle.exportKey('pkcs8',kp.privateKey));
  const id='0x'+hex(await crypto.subtle.digest('SHA-256',unb64(pub))).slice(0,40);
  try{localStorage.setItem('shiki-key',JSON.stringify({pub,priv,id}))}catch(e){}
  return KEY={priv:kp.privateKey,pub,id}}
async function signed(method,path,obj){const k=await loadKey(),body=obj?JSON.stringify(obj):'';
  const ts=String(Date.now()),nonce=hex(crypto.getRandomValues(new Uint8Array(12)));
  const m=[method,path,ts,nonce,hex(await crypto.subtle.digest('SHA-256',enc(body)))].join('\n');
  const sig=b64(await crypto.subtle.sign('Ed25519',k.priv,enc(m)));
  return fetch(CFG.node+path,{method,body:body||undefined,headers:{'content-type':'application/json',[HP+'-key']:k.pub,[HP+'-ts']:ts,[HP+'-nonce']:nonce,[HP+'-sig']:sig}})}
const sapi=async(method,path,obj)=>{const r=await signed(method,path,obj);const j=await r.json().catch(()=>({}));if(!r.ok)throw Object.assign(new Error(j.error||('HTTP '+r.status)),{status:r.status,data:j});return j};
const nodeP=api(CFG.node+'/v1/node').then(n=>NODEINFO=n).catch(()=>null);
// a receipt is valid when its ed25519 signature (base64, over the canonical JSON of every other field) matches node.pub,
// and node.id is the sha256 of that key. `ours` says whether that key is this node's (from /v1/node).
async function verifyRc(r){if(!r||typeof r!=='object'||!r.sig||!r.node||!r.node.pub)return{ok:false,reason:'not a receipt (it needs node and sig)'};
  try{const der=unb64(r.node.pub);const id='0x'+hex(await crypto.subtle.digest('SHA-256',der)).slice(0,40);if(id!==r.node.id)return{ok:false,reason:'node id does not match its public key'};
    const{sig,file,...body}=r;const key=await crypto.subtle.importKey('spki',der,{name:'Ed25519'},false,['verify']);
    const ok=await crypto.subtle.verify({name:'Ed25519'},key,unb64(sig),enc(canon(body)));
    if(!ok)return{ok:false,reason:'the signature does not match these fields'};
    await nodeP;return{ok:true,ours:!!(NODEINFO&&NODEINFO.node&&NODEINFO.node.id===r.node.id)}}
  catch(e){return{ok:false,reason:e&&e.name==='NotSupportedError'?'this browser cannot check ed25519':'malformed key or signature'}}}
const rcache=new Map();
async function receipt(id){if(rcache.has(id))return rcache.get(id);const r=await api(CFG.node+'/v1/receipts/'+id);rcache.set(id,r);return r}
const S={wallet:null,acct:null,acctErr:'',scheds:[],stats:null,onchain:null,refundAt:0,refundReady:false,vlog:[],last:null};
async function loadStats(){try{S.stats=await api(CFG.node+'/v1/stats')}catch(e){}return S.stats}
async function loadAccount(){try{S.acct=await sapi('GET','/v1/account');S.acctErr=''}catch(e){S.acctErr=e.message}return S.acct}
async function loadScheds(){try{S.scheds=(await sapi('GET','/v1/schedules')).schedules||[]}catch(e){}return S.scheds}
/* wallet: EIP-6963 picker (site/wallet.js), Robinhood Chain */
let W=null,WAL=null;const wal=()=>WAL||(WAL=import('/wallet.js'));
async function connect(){const m=await wal();const w=await m.getWallet();const a=await m.pickAccount(w.provider);W=w.provider;S.wallet=a.toLowerCase();
  try{const cid=await W.request({method:'eth_chainId'});if(parseInt(cid,16)!==CFG.chainId){const hx='0x'+CFG.chainId.toString(16);
    try{await W.request({method:'wallet_switchEthereumChain',params:[{chainId:hx}]})}
    catch(e){if(e&&e.code===4902)await W.request({method:'wallet_addEthereumChain',params:[{chainId:hx,chainName:'Robinhood Chain',nativeCurrency:{name:'Ether',symbol:'ETH',decimals:18},rpcUrls:[CFG.rpc],blockExplorerUrls:[CFG.explorer]}]})}}}catch(e){}
  if(W.on&&!W.__shiki){W.__shiki=1;W.on('accountsChanged',x=>{S.wallet=(x&&x[0]||'').toLowerCase()||null;paintWallet();if(shown==='console'&&H.console)H.console()})}
  paintWallet();return S.wallet}
function paintWallet(){const b=$('#connect');b.textContent=S.wallet?short(S.wallet):'Connect';b.title=S.wallet?'Connected · click to disconnect':'Connect a wallet on Robinhood Chain'}
const pad=h=>String(h).replace(/^0x/,'').toLowerCase().padStart(64,'0');
const amt6=a=>BigInt(Math.round(Number(a)*1e6));
async function rpc(method,params){if(W)return W.request({method,params});const r=await fetch(CFG.rpc,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});return (await r.json()).result}
const ethCall=(to,data)=>rpc('eth_call',[{to,data},'latest']);
async function sendTx(data,to){const h=await W.request({method:'eth_sendTransaction',params:[{from:S.wallet,to,data}]});
  for(let i=0;i<90;i++){const rc=await W.request({method:'eth_getTransactionReceipt',params:[h]}).catch(()=>null);if(rc){if(rc.status!=='0x1')throw new Error('The transaction failed on chain.');return h}await wait(1500)}return h}
async function chainNow(){try{const b=await rpc('eth_getBlockByNumber',['latest',false]);return parseInt(b.timestamp,16)*1000}catch(e){return Date.now()}}

/*@connect*/
$('#connect').addEventListener('click',async()=>{try{if(S.wallet){(await wal()).forgetWallet();S.wallet=null;W=null;paintWallet();toast('Wallet disconnected');if(shown==='console'&&H.console)H.console();return}
  await connect();toast('Connected '+short(S.wallet));if(shown==='console'&&H.console)H.console()}catch(e){toast(e&&e.code===4001?'Cancelled in the wallet':(e&&e.message||String(e)))}});

/*@ticker*/
/* hero receipt ticker: the latest real receipts from the node (/v1/stats), each checked in this browser */
{const seen=new Set();let q=[],first=true;
  function paint(r,ok){$('#rcAlg').textContent=ok?'ed25519 · verified in your browser':'ed25519 · check failed';
    const ex=(r.execs&&r.execs[0]&&r.execs[0].sha256)||r.output||'';
    const v={session:short(r.session,8,6),seconds:r.seconds+' s',paid:String(r.paid),sha:short(String(ex).replace(/^sha256:/,''),8,6),sig:short(hex(unb64(r.sig)),8,6)};
    for(const [k,val] of Object.entries(v)){const row=$('.rcpt .row[data-k="'+k+'"]');row.classList.remove('fresh');void row.offsetWidth;row.classList.add('fresh');$('b',row).textContent=val}
    const h=$('#heroHanko');h.classList.remove('on');void h.offsetWidth;h.classList.add('on')}
  async function tickRc(){if(shown!=='home'||document.hidden)return;
    if(!q.length){const st=await loadStats();if(!st){$('#rcAlg').textContent='node unreachable, retrying…';return}
      const rec=st.recent||[];if(!rec.length){$('#rcAlg').textContent='no runs yet · be the first in Play';return}
      const fresh=rec.filter(r=>!seen.has(r.session));fresh.forEach(r=>seen.add(r.session));
      q=first?fresh.slice(0,5).reverse():fresh.reverse();first=false;if(!q.length)return}
    const x=q.shift();try{const r=await receipt(x.session);paint(r,(await verifyRc(r)).ok)}catch(e){}}
  setTimeout(tickRc,700);setInterval(tickRc,4200)}

/*@paper*/
/* life of a run: the receipt on the right is the node's latest real run (fields from /v1/receipts, signature checked here) */
const PAPER={sec:1,paid:'0.000400'};
(async()=>{try{const st=await loadStats();const x=st&&st.recent&&st.recent[0];if(!x)return;const r=await receipt(x.session);const v=await verifyRc(r);
  const f=(sel,val)=>{const e=$(sel);if(e)e.textContent=val};const sh=h=>short(String(h||'').replace(/^sha256:/,''),6,6);
  PAPER.sec=Number(r.seconds)||0;PAPER.paid=String(r.paid).split(' ')[0];
  f('#pHead','latest real run · '+(v.ok?'signature valid':'check failed'));f('#pSes',short(r.session,8,6));f('#pBox',r.worker+' · net:none · ro:/');
  f('#pBud',r.budget);f('#pSha',sh(r.execs&&r.execs[0]&&r.execs[0].sha256));f('#pOut',sh(r.output));f('#pSig','ed25519:'+short(hex(unb64(r.sig)),4,4));
  f('#pSet',r.settlement==='ledger'?'trial ledger · no USDG moved':(r.settle_tx?short(r.settle_tx,6,4):r.settlement));
  const ps=$('#pSec');if(ps&&ps.textContent!=='0.000')ps.textContent=PAPER.sec.toFixed(3);
  const pp=$('#pPaid');if(pp&&!/^0\.000000/.test(pp.textContent))pp.textContent=PAPER.paid+' USDG'}catch(e){}})();

/*@preview*/
/* console preview on Home: live numbers from the node (/v1/stats), not a mock-up. Your own account is on the Console page. */
{const T={Overview:()=>{const st=S.stats||{};return'<div class="tiles"><div class="tile"><small>Runs on the node</small><b>'+fmt(st.sessions||0,0)+'</b><em>every one receipted</em></div><div class="tile"><small>Seconds metered</small><b>'+fmt(st.seconds||0,0)+'</b><em>billed '+esc(st.paid||'0')+' USDG</em></div><div class="tile"><small>Accounts</small><b>'+fmt(st.accounts||0,0)+'</b><em>ed25519 keys, no sign-up</em></div><div class="tile"><small>'+esc(CONFIG.ticker)+' burned</small><b>'+(CONFIG.ca?'on Burns':'—')+'</b><em>'+(CONFIG.ca?'read on chain':'starts at launch')+'</em></div></div><div class="spark" id="spark"></div>'},
  Sandboxes:()=>rows(['Session','Worker','Seconds','State'],(S.stats&&S.stats.recent||[]).map(r=>[short(r.session,8,6),esc(r.worker),esc(r.seconds)+' s','<span class="pill">closed</span>'])),
  Schedules:()=>'<p class="note" style="margin:0">Active schedules on the node right now: <b>'+fmt(S.stats&&S.stats.schedules||0,0)+'</b>. Add one from the <a href="#console">Console</a>: every 1 to 1440 minutes, each run in its own sandbox with its own receipt.</p>',
  Receipts:()=>rows(['Session','Seconds','Paid','Signature'],(S.stats&&S.stats.recent||[]).map(r=>['<a href="/scan/'+esc(r.session)+'">'+short(r.session,8,6)+'</a>',esc(r.seconds),esc(r.paid),'<span class="pill" data-vr="'+esc(r.session)+'">checking…</span>'])),
  Vault:()=>'<div class="tiles" style="grid-template-columns:repeat(3,minmax(0,1fr))"><div class="tile"><small>Deposited on the node</small><b>'+esc((S.stats&&S.stats.deposited)||'0.000000')+'</b></div><div class="tile"><small>Daily cap</small><b>'+fmt(CONFIG.cap,2)+'</b><em>USDG per account</em></div><div class="tile"><small>Owner withdraw</small><b style="color:var(--shu2)">None</b></div></div><p class="note">'+(CONFIG.vault?'Vault <a href="'+EXP('address',CONFIG.vault)+'" target="_blank" rel="noopener">'+short(CONFIG.vault)+'</a>, read on chain on the Console page.':'The vault contract is not deployed yet, so no deposits are taken and no USDG moves. Runs use free trial seconds.')+'</p>',
  Burns:()=>CONFIG.ca?'<p class="note" style="margin:0">Every burn is read from the chain on the <a href="#burns">Burns</a> page.</p>':'<div class="empty"><span class="kj">焼</span>No burns yet. The burn log reads the chain and starts with the token.</div>'};
  function rows(h,rs){if(!rs.length)return'<div class="empty"><span class="kj">空</span>No runs on the node yet. Start one in <a href="#play">Play</a>.</div>';return'<table class="stack"><thead><tr>'+h.map((x,i)=>'<th'+(i&&i<h.length-1?' class="n"':'')+'>'+x+'</th>').join('')+'</tr></thead><tbody>'+rs.map(r=>'<tr>'+r.map((c,i)=>'<td'+(i===0?' class="m"':i<h.length-1?' class="n"':'')+'>'+c+'</td>').join('')+'</tr>').join('')+'</tbody></table>'}
  const tabs=$('#cTabs');tabs.innerHTML=Object.keys(T).map((k,i)=>'<button class="tab" role="tab" type="button" aria-selected="'+(i===0)+'">'+k+'</button>').join('');
  function show(k){$('#cPane').innerHTML=T[k]();$('#cPane').classList.remove('swap');void $('#cPane').offsetWidth;$('#cPane').classList.add('swap');$$('.tab',tabs).forEach(b=>b.setAttribute('aria-selected',b.textContent===k));if(k==='Overview')drawSpark();
    $$('[data-vr]').forEach(async p=>{try{const v=await verifyRc(await receipt(p.dataset.vr));p.className='pill'+(v.ok?' s':'');p.textContent=v.ok?'印 valid':'✗ invalid'}catch(e){p.textContent='unreachable'}})}
  tabs.addEventListener('click',e=>{const b=e.target.closest('.tab');if(b)show(b.textContent)});
  let sro;function drawSpark(){const s=$('#spark');if(!s)return;const data=((S.stats&&S.stats.recent)||[]).map(r=>Number(r.seconds)||0).reverse();if(data.length<2){s.innerHTML='<p class="note" style="padding:14px">Seconds per run appear here as runs come in.</p>';return}
    const draw=()=>{const W=s.clientWidth,H=s.clientHeight;if(!W)return;const m=Math.max(1,...data),px=i=>12+i*(W-24)/(data.length-1),py=v=>H-18-v/m*(H-44);const d=data.map((v,i)=>(i?'L':'M')+px(i).toFixed(1)+' '+py(v).toFixed(1)).join(' ');
      s.innerHTML='<svg width="'+W+'" height="'+H+'" aria-label="seconds per recent run"><path d="'+d+'" fill="none" stroke="var(--shu2)" stroke-width="2"/></svg>'};
    draw();if(!sro&&window.ResizeObserver){sro=new ResizeObserver(draw);sro.observe(s)}}
  show('Overview');loadStats().then(()=>{const a=$('.tab[aria-selected=true]',tabs);show(a?a.textContent:'Overview')})}

/*@holders*/
/* holders: tiers from the site config, balances read on Robinhood Chain by the site (/api/holder/tier) */
{$('#tiers').innerHTML=CONFIG.tiers.map((t,i)=>'<div class="tier" data-i="'+i+'"><span class="kj">'+t.k+'</span><div><b>'+esc(t.name)+'</b><small>'+(t.min?'Hold '+fmt(t.min,0)+' '+esc(CONFIG.ticker)+' or more':'No balance needed')+'</small></div><span class="fs">'+fmt(t.free,0)+' s<small>free per day</small></span></div>').join('');
  async function check(a){const r=$('#wRes');a=String(a||'').trim();$$('.tier').forEach(t=>t.classList.remove('hit'));
    if(!/^0x[0-9a-fA-F]{40}$/.test(a)){r.innerHTML='That doesn’t look like an address. It should be <b>0x</b> followed by 40 hex characters.';return}
    r.textContent='Reading the '+CONFIG.ticker+' balance on Robinhood Chain…';
    try{const t=await api('/api/holder/tier?wallet='+a);
      if(!t.live){r.innerHTML='Valid address <b>'+esc(short(a,6,4))+'</b>. Tiers switch on when '+esc(CONFIG.ticker)+' is live; until then every wallet is <b>None</b>.';$('.tier[data-i="0"]').classList.add('hit');return}
      const k=Math.max(0,CONFIG.tiers.findIndex(x=>x.name===t.tier));
      r.innerHTML='<b>'+esc(short(a,6,4))+'</b> holds <b>'+fmt(t.holding,0)+'</b> '+esc(CONFIG.ticker)+' · tier <b>'+esc(t.tier)+'</b> · '+fmt(t.seconds,0)+' free seconds a day. Link it in the <a href="#console">Console</a> to receive them.';
      const el=$('.tier[data-i="'+k+'"]');if(el)el.classList.add('hit')}catch(e){r.textContent=e.message}}
  $('#wGo').onclick=()=>check($('#wAddr').value);$('#wAddr').addEventListener('keydown',e=>{if(e.key==='Enter')check(e.target.value)});
  $('#wDemo').onclick=async()=>{try{if(!S.wallet)await connect();$('#wAddr').value=S.wallet;check(S.wallet)}catch(e){toast(e&&e.code===4001?'Cancelled in the wallet':(e&&e.message||String(e)))}}}

/*@ledger*/
function renderLedger(){const pend='<code style="color:var(--dim)">set at launch</code><span></span>';
  const rows=[['Vault contract (USDG)',CFG.vault,1],[esc(CONFIG.ticker)+' token',CFG.ca,1],['Treasury',CFG.treasury,1],['Buyback and burn',CFG.buyback,1],['Node settler',CFG.settler,1],['USDG',CFG.usdg,1],['Burn address','0x000000000000000000000000000000000000dEaD',1],['Node key (ed25519 id)',NODEINFO&&NODEINFO.node?NODEINFO.node.id:null,0]];
  $('#ledger').innerHTML=rows.map(([l,a,x])=>'<div class="lrow"><span>'+l+'</span>'+(a?'<code>'+esc(a)+'</code><span class="acts"><button class="copy" type="button" data-a="'+esc(a)+'" aria-label="Copy address"><svg class="i"><use href="#i-copy"/></svg></button>'+(x&&CONFIG.explorer?'<a class="x" href="'+esc(EXP('address',a))+'" target="_blank" rel="noopener">Explorer ↗</a>':'')+'</span>':pend)+'</div>').join('')
    +'<div class="lrow"><span>Vault source</span><code>Solidity 0.8.24</code><span class="acts">'+(CONFIG.links.github?'<a class="x" href="'+esc(CONFIG.links.github)+'" target="_blank" rel="noopener">GitHub ↗</a>':'<span class="x" style="color:var(--dim)">opens at launch</span>')+'</span></div><div class="lrow"><span>Burn log</span><code>Every burn, with its transaction</code><span class="acts"><a class="x" href="#burns">Open ↗</a></span></div>';
  $$('#ledger [data-a]').forEach(b=>b.onclick=()=>copyText(b.dataset.a,b))}
renderLedger();nodeP.then(renderLedger);

/*@play*/
/* ===== PLAY: a real run on the node, in a sealed sandbox, on your free trial seconds ===== */
{const P={'Signal check':'// agent.mjs: runs sealed on the node. No network.\nconst prices = [41.2, 41.9, 40.7, 42.4, 43.1];\nconst avg = prices.reduce((a, b) => a + b) / prices.length;\nconsole.log("window avg:", avg.toFixed(2));\nconsole.log(avg > 41.5 ? "signal: hold" : "signal: wait");',
  'Prime sieve (CPU)':'// counts primes below 2 million\nconst N = 2_000_000, s = new Uint8Array(N);\nlet n = 0;\nfor (let i = 2; i < N; i++) {\n  if (!s[i]) { n++; for (let j = i * i; j < N; j += i) s[j] = 1; }\n}\nconsole.log("primes below", N, "=", n);',
  'Try the network':'// the box has no network, so this fails\nconsole.log("calling out…");\nawait fetch("https://example.com");\nconsole.log("you will not see this line");',
  'Runaway loop':'// never ends. The time budget kills it.\nconsole.log("spinning…");\nwhile (true) {}'};
  const sel=$('#preset');sel.innerHTML=Object.keys(P).map(k=>'<option>'+k+'</option>').join('');const code=$('#code');code.value=P['Signal check'];
  sel.onchange=()=>code.value=P[sel.value];
  const bud=$('#budget');const fb=()=>{$('#oBudget').textContent=bud.value+' s';bud.style.setProperty('--p',((bud.value-bud.min)/(bud.max-bud.min)*100)+'%')};bud.oninput=fb;fb();
  const ST=[['封','Seal'],['秒','Run'],['印','Sign'],['算','Settle'],['検','Verify']];$('#stages').innerHTML=ST.map(([k,t])=>'<div class="stg"><span class="kj">'+k+'</span>'+t+'</div>').join('');
  const log=$('#log');const L=(t,c='')=>{const s=document.createElement('span');s.className=c;s.textContent=t+'\n';log.appendChild(s);log.scrollTop=log.scrollHeight};
  const stg=(i,st)=>{const e=$$('.stg')[i];e.classList.remove('run','done');if(st)e.classList.add(st)};
  const WHY={network_limit:'Free trial limit reached on your network today. Link a '+CONFIG.ticker+' wallet for daily free seconds, or deposit USDG in the Console.',daily_pool_empty:'Today’s free trial pool is used up. It refills at 00:00 UTC.'};
  const noSeconds=w=>WHY[w]||'No free seconds left on this account. Deposit USDG in the Console, or link a '+CONFIG.ticker+' wallet for daily free seconds.';
  async function setTrial(){const a=await loadAccount();if(!a){$('#trial').textContent='—';if(S.acctErr&&!log.dataset.ran)log.innerHTML='<span class="e">'+esc(S.acctErr)+'</span>';return}
    const fs=Math.floor(usd(a.free)/RATE),bs=Math.floor(usd(a.balance)/RATE);$('#trial').textContent=fmt(fs,0)+(bs?' + '+fmt(bs,0)+' vault':'');
    if(!fs&&!bs&&a.trialReason&&!log.dataset.ran)log.innerHTML='<span class="d">'+esc(noSeconds(a.trialReason))+'</span>'}
  H.play=setTrial;
  let running=false;
  $('#runBtn').onclick=async()=>{if(running)return;running=true;const btn=$('#runBtn');btn.disabled=true;const btnHTML=btn.innerHTML;btn.innerHTML='<i class="spin"></i> Running…';
    log.innerHTML='';log.dataset.ran=1;$('#outCard').style.display='none';$$('.stg').forEach((_,i)=>stg(i));$('#meter').style.width='0%';$('#meterTxt').textContent='0.000 s';
    const budget=Math.min(30,Math.max(2,+bud.value||5));let sid=null,raf=0;
    const pdl=$('#pdoll');pdl.classList.remove('summon','burn');void pdl.getBoundingClientRect();pdl.classList.add('summon');stg(0,'run');
    L('▸ summoning shikigami · opening a sealed sandbox on the node · budget '+budget+' s','d');
    try{if(!ED_OK)throw Object.assign(new Error('x'),{name:'NotSupportedError'});
      const s=await sapi('POST','/v1/sessions',{worker:'node',seconds:budget,source:'web'});sid=s.session;
      L('封 sandbox '+short(sid,10,6)+' sealed · net:none','d');stg(0,'done');stg(1,'run');
      const src='(async () => {\n'+code.value+'\n})().catch(e => { console.error(e && e.cause && e.cause.code ? "NetworkDenied: " + e.cause.code : String(e && e.message || e)); process.exit(1); });';
      const cmd="cat > agent.mjs <<'SHIKI_EOF'\n"+src+"\nSHIKI_EOF\nnode agent.mjs";
      const t0=performance.now();const meter=()=>{const x=(performance.now()-t0)/1000;$('#meterTxt').textContent=x.toFixed(3)+' s';$('#meter').style.width=Math.min(100,x/budget*100)+'%';raf=requestAnimationFrame(meter)};meter();
      const r=await signed('POST','/v1/sessions/'+sid+'/exec',{cmd});if(!r.ok){const j=await r.json().catch(()=>({}));throw Object.assign(new Error(j.error||'the node refused the run'),{status:r.status,data:j})}
      const rd=r.body.getReader(),dec=new TextDecoder();let buf='',exit=null;const part={stdout:'',stderr:''};
      const flush=(t,all)=>{let i;while((i=part[t].indexOf('\n'))>=0){L(part[t].slice(0,i),t==='stderr'?'e':'o');part[t]=part[t].slice(i+1)}if(all&&part[t]){L(part[t],t==='stderr'?'e':'o');part[t]=''}};
      for(;;){const{value,done}=await rd.read();if(done)break;buf+=dec.decode(value,{stream:true});let i;
        while((i=buf.indexOf('\n'))>=0){const line=buf.slice(0,i);buf=buf.slice(i+1);if(!line)continue;let m;try{m=JSON.parse(line)}catch(e){continue}
          if(m.t==='exit')exit=m;else if(m.d!=null&&part[m.t]!=null){part[m.t]+=new TextDecoder().decode(unb64(m.d));flush(m.t)}}}
      flush('stdout',1);flush('stderr',1);cancelAnimationFrame(raf);
      if(exit&&exit.code!==0)L(exit.signal||exit.code===137||exit.code===null?'■ time budget reached, process killed':'✕ exited with code '+exit.code,'e');
      stg(1,'done');stg(2,'run');L('▸ closing: the node hashes the command and the output (sha256) and signs the receipt','d');
      const{receipt:rc}=await sapi('POST','/v1/sessions/'+sid+'/stop');sid=null;rcache.set(rc.session,rc);S.last=rc;
      $('#meterTxt').textContent=rc.seconds+' s billed';$('#meter').style.width=Math.min(100,rc.seconds/budget*100)+'%';
      L('印 signed by node '+short(rc.node.id,8,6)+' (ed25519)','d');stg(2,'done');stg(3,'run');await wait(reduce?0:250);
      L('▸ settled: '+rc.seconds+' s × '+rc.rate+' = '+rc.paid+' · refund '+rc.refund+' · free seconds are used first','d');stg(3,'done');stg(4,'run');
      const v=await verifyRc(rc);L(v.ok?'検 signature checked in your browser against the node key: valid':'✕ '+v.reason,v.ok?'d':'e');stg(4,v.ok?'done':'');
      L('焼 shikigami dismissed','d');pdl.classList.add('burn');
      $('#rcJson').textContent=JSON.stringify(rc,null,2);$('#outCard').style.display='';$('#outCard').classList.remove('swap');void $('#outCard').offsetWidth;$('#outCard').classList.add('swap')}
    catch(e){cancelAnimationFrame(raf);L('✕ '+(e.status===402?noSeconds((e.data&&e.data.trialReason)||(S.acct&&S.acct.trialReason)):e.name==='NotSupportedError'?'This browser cannot make an ed25519 key. Update it and try again.':e.message),'e');
      $$('.stg').forEach((x,i)=>{if(x.classList.contains('run'))stg(i)});pdl.classList.remove('summon');if(sid)sapi('POST','/v1/sessions/'+sid+'/stop').catch(()=>{})}
    finally{running=false;btn.disabled=false;btn.innerHTML=btnHTML;setTrial()}};
  $('#copyRc').onclick=e=>copyText($('#rcJson').textContent,e.currentTarget);
  $('#toScan').addEventListener('click',()=>{if(S.last)scanPending=S.last.session})}

/*@scan*/
/* ===== SCAN: verify real node receipts in this browser ===== */
let scanPending=null;
{const inp=$('#scanIn');const show=r=>JSON.stringify(r,null,2);
  function verdict(kind,h,b){const s=$('#vStamp');s.className='vstamp'+(kind?' '+kind:'');s.textContent=kind==='ok'?'真':kind==='bad'?'偽':'?';void s.offsetWidth;$('#vHead').textContent=h;$('#vBody').textContent=b}
  async function latest(){if(S.last)return S.last;const st=await loadStats();const x=st&&st.recent&&st.recent[0];return x?receipt(x.session):null}
  async function load(id){try{const r=id?await receipt(id):await latest();if(!r){verdict('bad','No runs yet','Nothing has run on this node yet. Start one in the Playground.');return null}
      inp.value=show(r);verdict('','Loaded','Session '+short(r.session,10,6)+'. Press Verify, or tamper with it first.');return r}
    catch(e){verdict('bad','Could not load',e.status===404?'No closed session with that id on this node.':e.message);return null}}
  async function check(){let t=inp.value.trim();if(!t){verdict('bad','Nothing to check','Paste a receipt or a session id, or load the latest one.');return}
    if(/^0x[0-9a-fA-F]{64}$/.test(t)){if(!await load(t.toLowerCase()))return;t=inp.value}
    let o;try{o=JSON.parse(t)}catch(e){verdict('bad','Not valid JSON','The receipt could not be read: '+e.message);return}
    verdict('','Checking…','Rebuilding the canonical JSON and checking the ed25519 signature.');
    const v=await verifyRc(o);
    if(v.ok)verdict('ok','VALID · the signature holds',(v.ours?'Signed by this SHIKIGAMI node ('+short(o.node.id,8,6)+').':'Signed by key '+short(o.node.id,8,6)+', which is not this node’s key.')+' '+o.seconds+' s, paid '+o.paid+'. Nothing has changed since it was signed.');
    else verdict('bad','TAMPERED · the signature does not match','Broken: '+v.reason+'. At least one byte differs from what the node signed. Do not trust this receipt.')}
  $('#vLatest').onclick=()=>load();$('#vBtn').onclick=check;
  $('#vTamper').onclick=async()=>{if(!inp.value.trim()&&!await load())return;try{const o=JSON.parse(inp.value);const was=o.paid;o.paid=(usd(o.paid)+0.25).toFixed(6);inp.value=show(o);verdict('','Edited','paid '+was+' → '+o.paid+'. Now press Verify.');toast('Price raised by 0.25 USDG. Now verify.')}catch(e){toast('Fix the JSON first')}};
  H.scan=async()=>{if(scanPending){const id=scanPending;scanPending=null;if(await load(id))check()}}}

/*@console*/
/* ===== CONSOLE: your account on the node, the USDG vault on Robinhood Chain, schedules, receipts ===== */
{const DEP='6503126e',REQ='8ec35108',REF='5a8f9b81';   // deposit(bytes20,uint256), requestRefund(bytes20,uint256), refund(bytes20)
  const B20=()=>KEY.id.slice(2).toLowerCase()+'0'.repeat(24);
  const msg=(t,kind)=>{const m=$('#cMsg');m.textContent=t;m.style.color=kind==='bad'?'var(--shu2)':kind==='ok'?'var(--ink)':''};
  // the vault's view of this account, and of the connected wallet as one of its depositors (refund rights are per depositor)
  async function vaultAcct(){if(!CFG.vault||!KEY)return null;const r=await ethCall(CFG.vault,'0xc1e28f41'+B20()).catch(()=>null);if(!r||r.length<2+64*6)return null;
    const w=(x,i)=>x.slice(2+64*i,2+64*(i+1));const v={balance:Number(BigInt('0x'+w(r,0)))/1e6,credit:0,refundAt:0,refundAmount:0};
    if(S.wallet){const d=await ethCall(CFG.vault,'0x58fa85a1'+B20()+pad(S.wallet)).catch(()=>null);
      if(d&&d.length>=2+64*3){v.credit=Number(BigInt('0x'+w(d,0)))/1e6;v.refundAt=Number(BigInt('0x'+w(d,1)))*1000;v.refundAmount=Number(BigInt('0x'+w(d,2)))/1e6}}
    S.onchain=v;S.refundAt=v.refundAt||0;S.refundReady=!!v.refundAt&&(await chainNow())>=v.refundAt;return v}
  const refMax=()=>S.onchain&&S.wallet?Math.min(S.onchain.credit,S.onchain.balance):(S.acct?usd(S.acct.balance):0);
  function renderTop(){const a=S.acct;
    $('#cWho').textContent=(KEY?'Account '+short(KEY.id,8,6)+' (an ed25519 key kept in this browser)':'Creating your account key…')+(S.wallet?' · wallet '+short(S.wallet):' · connect a wallet to deposit, refund or link holder seconds')+(a&&a.refundPending?' · refund pending':'');
    $('#cBal').textContent=fmt(a?usd(a.balance):0,2);
    $('#cRefund').textContent=!CFG.vault?'Opens with the vault at launch':S.refundReady?'Ready to complete':S.refundAt?'Unlocks at '+new Date(S.refundAt).toISOString().slice(11,16)+' UTC':'Request, wait 10 min, complete';
    $('#cDone').disabled=!S.refundReady;
    $('#cLinked').textContent=a&&a.wallet?short(a.wallet):'—';$('#cFree').textContent=a?fmt(Math.floor(usd(a.free)/RATE),0)+' s':'—';
    $('#hGo').disabled=!CFG.ca;const hm=$('#hMsg');if(!hm.dataset.set)hm.innerHTML='Account <span class="mono">'+(KEY?esc(short(KEY.id,8,6)):'…')+'</span>. '+(CFG.ca?'One free signature, no transaction.':'Holder links open when '+esc(CONFIG.ticker)+' is live.')}
  function renderTx(){const dep=(S.acct&&S.acct.deposits||[]).map(d=>({a:'Deposit',v:usd(d.amount),tx:d.tx,t:Date.parse(d.at)}));const rows=S.vlog.concat(dep.filter(d=>!S.vlog.some(x=>x.tx===d.tx)));
    $('#cTx').innerHTML=rows.length?rows.slice(0,10).map(t=>'<tr><td>'+esc(t.a)+'</td><td class="n">'+fmt(t.v,2)+'</td><td class="m"><a href="'+esc(EXP('tx',t.tx))+'" target="_blank" rel="noopener">'+esc(short(t.tx,8,6))+'</a></td><td>'+esc(new Date(t.t).toLocaleTimeString('en-GB'))+'</td></tr>').join('')
      :'<tr><td colspan="4"><div class="empty"><span class="kj">金</span>'+(CFG.vault?'No deposits or refunds yet.':'The vault opens at launch. Until then, run free in the <a href="#play">Playground</a>.')+'</div></td></tr>'}
  function renderS(){$('#sBody').innerHTML=S.scheds.length?S.scheds.map(s=>{const run=s.state==='running',off=s.state==='paused'||s.state==='stopped';
      return '<tr><td>'+esc(s.name)+'</td><td>'+(s.until?'Every '+esc(s.every)+' min until '+esc(String(s.until).slice(11,16))+' UTC':'Every '+esc(s.every)+' min')+'</td><td>'+esc(s.worker||'')+'</td><td class="m">'+esc(String(s.cmd||'').slice(0,80))+'</td><td class="n">'+fmt(usd(s.today&&s.today.spent),4)+' / '+fmt(usd(s.cap),2)+'</td><td><span class="pill'+(run?' s':'')+'" title="'+esc(s.why||'')+'">'+esc(s.state)+'</span></td><td>'+(s.state==='done'?'':'<button class="btn" style="min-height:36px;padding:0 12px" type="button" data-t="'+esc(s.id)+'" data-act="'+(off?'resume':'pause')+'">'+(off?'Resume':'Pause')+'</button> ')+'<button class="btn" style="min-height:36px;padding:0 12px" type="button" data-d="'+esc(s.id)+'">Delete</button></td></tr>'}).join('')
      :'<tr><td colspan="7"><div class="empty"><span class="kj">時</span>No schedules. Add one above.</div></td></tr>'}
  function renderRc(){const list=(S.acct&&S.acct.sessions||[]).filter(s=>s.status!=='open');
    $('#cRc').innerHTML=list.length?list.map(r=>'<tr><td class="m"><a href="#scan" data-r="'+esc(r.id)+'">'+esc(short(r.id,10,6))+'</a></td><td>'+esc(r.source||'api')+'</td><td class="n">'+esc(r.seconds??'–')+'</td><td class="n">'+esc(r.paid??'–')+'</td><td><span class="pill s">印 '+esc(r.status)+'</span></td><td>'+esc(new Date(r.closed||r.opened).toLocaleTimeString('en-GB'))+'</td></tr>').join('')
      :'<tr><td colspan="6"><div class="empty"><span class="kj">印</span>No receipts yet. Run something in the <a href="#play">Playground</a>.</div></td></tr>'}
  async function renderConsole(){if(!ED_OK){msg('This browser cannot make an ed25519 key, so it cannot hold a SHIKIGAMI account. Update it and reload.','bad');return}
    await loadKey();renderTop();await Promise.all([loadAccount(),loadScheds(),vaultAcct().catch(()=>null)]);
    if(!S.acct&&S.acctErr)msg('The node did not answer: '+S.acctErr,'bad');
    renderTop();renderTx();renderS();renderRc()}
  H.console=renderConsole;
  $$('[data-amt]').forEach(b=>b.onclick=async()=>{if(b.dataset.amt!=='max'){$('#cAmt').value=b.dataset.amt;return}
    if(S.onchain&&S.wallet&&S.onchain.credit>0){$('#cAmt').value=String(refMax());return}
    if(S.wallet){const r=await ethCall(CFG.usdg,'0x70a08231'+pad(S.wallet)).catch(()=>null);if(r&&r!=='0x'){$('#cAmt').value=String(Number(BigInt(r))/1e6);return}}
    msg('Connect a wallet to fill in its USDG balance.')});
  const needVault=()=>{if(CFG.vault)return false;msg('The vault opens at launch. Until then, run free in the Playground.','bad');return true};
  async function tx(btn,fn){btn.disabled=true;try{if(!S.wallet)await connect();await loadKey();await fn()}
    catch(e){msg(e&&e.code===4001?'You declined in the wallet. Nothing was sent.':(e&&e.message||String(e)),'bad')}
    finally{btn.disabled=false;setTimeout(renderConsole,4000)}}
  $('#cDep').onclick=e=>{if(needVault())return;const a=parseFloat($('#cAmt').value);if(!(a>0)){msg('Enter an amount above zero.','bad');return}
    tx(e.currentTarget,async()=>{const v=amt6(a);const allow=BigInt(await ethCall(CFG.usdg,'0xdd62ed3e'+pad(S.wallet)+pad(CFG.vault))||'0x0');
      if(allow<v){msg('Approve USDG for the vault in your wallet…');await sendTx('0x095ea7b3'+pad(CFG.vault)+v.toString(16).padStart(64,'0'),CFG.usdg)}
      msg('Confirm the deposit in your wallet…');const h=await sendTx('0x'+DEP+B20()+v.toString(16).padStart(64,'0'),CFG.vault);
      S.vlog.unshift({a:'Deposit',v:a,tx:h,t:Date.now()});renderTx();$('#cAmt').value='';msg('Deposited '+fmt(a,2)+' USDG ✓ It shows in your balance after 3 confirmations.','ok')})};
  $('#cReq').onclick=e=>{if(needVault())return;tx(e.currentTarget,async()=>{const oc=await vaultAcct();if(!oc)throw new Error('Could not read the vault. Try again in a moment.');
      if(!(oc.credit>0))throw new Error('This wallet has no deposit in this account. Each wallet can refund up to what it deposited.');
      if(S.refundAt)throw new Error(S.refundReady?'Your refund is ready: press Complete refund.':'A refund is already pending; it unlocks at '+new Date(S.refundAt).toISOString().slice(11,16)+' UTC.');
      const most=Math.min(oc.credit,oc.balance),want=parseFloat($('#cAmt').value),a=want>0?Math.min(want,most):most;
      msg('Confirm the refund request in your wallet…');const h=await sendTx('0x'+REQ+B20()+amt6(a).toString(16).padStart(64,'0'),CFG.vault);
      S.vlog.unshift({a:'Refund requested',v:a,tx:h,t:Date.now()});await vaultAcct();renderTop();renderTx();msg('Requested ✓ In 10 minutes the node has charged the last seconds it ran; then press Complete refund.','ok')})};
  $('#cDone').onclick=e=>{if(needVault())return;tx(e.currentTarget,async()=>{await vaultAcct();if(!S.refundReady)throw new Error(S.refundAt?'Your refund unlocks at '+new Date(S.refundAt).toISOString().slice(11,16)+' UTC.':'Request a refund first.');
      msg('Confirm the refund in your wallet…');const amt=S.onchain?S.onchain.refundAmount:0;const h=await sendTx('0x'+REF+B20(),CFG.vault);
      S.vlog.unshift({a:'Refund',v:amt,tx:h,t:Date.now()});S.refundReady=false;S.refundAt=0;renderTop();renderTx();msg('Refund sent to your wallet ✓','ok')})};
  setInterval(async()=>{if(S.refundAt&&!S.refundReady&&(await chainNow())>=S.refundAt){S.refundReady=true;if(shown==='console'){renderTop();msg('Your refund is ready: press Complete refund.','ok')}}},5000);
  $('#sMode').addEventListener('change',e=>{$('#sUntilW').hidden=e.target.value!=='until'});
  $('#sForm').addEventListener('submit',async e=>{e.preventDefault();const sm=$('#sMsg');sm.textContent='';
    const name=$('#sName').value.trim(),cmd=$('#sCmd').value.trim(),every=Math.min(1440,Math.max(1,+$('#sMin').value||15)),cap=Math.min(CAP,Math.max(.01,+$('#sCap').value||1));
    const body={name,cmd,worker:$('#sWork').value,every,cap:cap.toFixed(2),budget:(10*RATE).toFixed(6)};
    if($('#sMode').value==='until'){const mm=/^(\d{1,2}):(\d{2})$/.exec($('#sUntil').value);if(!mm){sm.textContent='Pick an end time (UTC).';return}
      const d=new Date();d.setUTCHours(+mm[1],+mm[2],0,0);if(d<=new Date())d.setUTCDate(d.getUTCDate()+1);body.until=d.toISOString()}
    try{await sapi('POST','/v1/schedules',body);e.target.reset();$('#sMin').value=15;$('#sCap').value=1;$('#sUntilW').hidden=true;toast('Schedule added · first run within a few seconds');sm.textContent='Each run is a sealed session with its own receipt (budget 10 s).'}
    catch(x){sm.textContent=x.status===402?'This account has no balance for scheduled runs. Deposit in the vault, or link a '+CONFIG.ticker+' wallet.':x.message}
    await loadScheds();renderS()});
  $('#sBody').addEventListener('click',async e=>{const t=e.target.closest('[data-t]'),d=e.target.closest('[data-d]');if(!t&&!d)return;
    try{if(t)await sapi('POST','/v1/schedules/'+t.dataset.t+'/'+t.dataset.act);if(d)await sapi('POST','/v1/schedules/'+d.dataset.d+'/delete')}catch(x){$('#sMsg').textContent=x.message}
    await loadScheds();renderS()});
  $('#cRc').addEventListener('click',e=>{const a=e.target.closest('[data-r]');if(a)scanPending=a.dataset.r});
  setInterval(()=>{if(shown==='console'&&!document.hidden){loadAccount().then(()=>{renderTop();renderTx();renderRc()});loadScheds().then(renderS)}},8000);
  $('#hGo').onclick=async()=>{const m=$('#hMsg');m.dataset.set=1;
    try{if(!S.wallet)await connect();await loadKey();const{ts,message}=await api('/api/holder/message',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({account:KEY.id,wallet:S.wallet})});
      m.textContent='Sign the free message in your wallet…';const sig=await W.request({method:'personal_sign',params:[message,S.wallet]});
      const r=await api('/api/holder/link',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({account:KEY.id,wallet:S.wallet,ts,signature:sig})});
      m.textContent=r.tier?'Linked ✓ '+r.tier+' tier: '+r.seconds+' free seconds today, refreshed every UTC day.':'Linked ✓ This wallet holds '+fmt(r.holding||0,0)+' '+CONFIG.ticker+'. Free seconds start at '+fmt(CONFIG.tiers[1]?CONFIG.tiers[1].min:0,0)+'.';renderConsole()}
    catch(e){m.textContent=e&&e.code===4001?'You declined in the wallet.':(e&&e.message||String(e))}}}

/*@burns*/
/* ===== BURNS: the burn log read from the chain by the site, fee split from the vault config ===== */
{const f=$('#feeIn');$('#fSa').style.width=TP+'%';$('#fSb').style.width=BP+'%';
  const up=()=>{const v=+f.value/100;$('#oFee').textContent=fmt(v,2)+' USDG';$('#fT').textContent=fmt(v*TP/100,3)+' USDG';$('#fB').textContent=fmt(v*BP/100,3)+' USDG';f.style.setProperty('--p',((f.value-1)/499*100)+'%')};f.oninput=up;up();
  H.burns=async()=>{let b;try{b=await api('/api/burns')}catch(e){b={live:false}}
    const st=await loadStats();const settled=st?usd(st.settled):0;$('#bBuy').textContent=fmt(settled*BP/100,2);$('#bTr').textContent=fmt(settled*TP/100,2);
    if(!b.live||!b.burns){$('#bTot').textContent='0';$('#bBody').innerHTML='<tr><td colspan="6"><div class="empty"><span class="kj">焼</span>No burns yet. Every buyback and burn of '+esc(CONFIG.ticker)+' appears here with its transaction, read from the chain, once the token is live.</div></td></tr>';return}
    $('#bTot').textContent=fmt(Math.round(b.burned||0),0);
    $('#bBody').innerHTML=b.burns.length?b.burns.map(x=>'<tr><td class="m"><a href="'+esc(EXP('tx',x.tx))+'" target="_blank" rel="noopener">'+esc(short(x.tx,8,6))+'</a></td><td>'+(x.at?esc(new Date(x.at).toLocaleString('en-GB')):'')+'</td><td>'+(x.kind==='buyback'?'buyback #'+x.n:x.kind==='dev'?'dev burn':'burn')+'</td><td class="n">'+(x.eth?fmt(x.eth,5)+' ETH':'—')+'</td><td class="n">'+(b.burnedPct&&x===b.burns[0]?esc(b.burnedPct)+'% total':'')+'</td><td class="n">'+fmt(Math.round(x.amount||0),0)+'</td></tr>').join('')
      :'<tr><td colspan="6"><div class="empty"><span class="kj">焼</span>No burns yet.</div></td></tr>'}}

/*@boot*/
// path URLs (/play, /scan/0x…) open the matching view
{const m=/^\/(console|scan|burns|play|docs)(?:\/(0x[0-9a-f]{64}))?\/?$/i.exec(location.pathname);if(m){if(m[2])scanPending=m[2].toLowerCase();history.replaceState(null,'','/#'+m[1].toLowerCase())}}
loadKey().catch(()=>{ED_OK=false});
