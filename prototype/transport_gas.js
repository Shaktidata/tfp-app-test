/* TFP production app — connection to the Google Apps Script receiver (Stage I2a; I2c adds signin() and the server clock).
   Same contract as sync.js: TFPTransport.send(batch) → confirmations [{key, v}].
   It is used only on a device that has been set up (device ID + device key + receiver address);
   on any other device the simulated store in sync.js stays in use, unchanged.

   What send() adds to the plain list of confirmations (extra array properties, ignored by code that does not know them):
     .rejected = [{key, v, error, temp}]  records the receiver refused; temp:false = permanent (the app holds them)
     .error    = text                     some requests failed temporarily (those records stay pending)
   It throws only when nothing could be sent at all (temporary), or with err.code='unauthorised' when the
   receiver does not know this device. Production data is never changed here; nothing is stored here.

   Rules (docs/03_integration_plan.md, revision 2, §5):
   - at most 100 records and 20 shift tokens per request; requests are sent one after another;
   - 60 s timeout; network error, timeout, unreadable reply, busy, unknown action → temporary;
   - 'too large' / 'batch must have…' → split the request in half at once; one record still too large → permanent;
   - 'bad json' or a server error → temporary; records involved get a strike; a record with 3+ strikes is sent in
     smaller and smaller requests (halved per further strike, down to 1) so it can never block the others.
     Strikes never make a record permanent;
   - per-record refusals: the receiver's own temp flag if present; otherwise 'month not ready…' and
     'time in the future' are temporary, the receiver's known validation refusals are permanent, anything else temporary.
   Request bodies (which contain the device key) are never logged or put into error text.
   I2c (plan §4, §7): every readable reply's serverTime is passed to cfg.onServerTime (clock offset); signin(operator, pin)
   asks the receiver for a shift token, retrying busy / retry / timeout / network errors (3 attempts, about 20 s).
   The PIN is sent only in the sign-in request body and is never stored, logged or returned. */
(function(){
  'use strict';
  const MAX_RECORDS=100, MAX_TOKENS=20, TIMEOUT_MS=60000;
  const PERMANENT=new Set(['not an object','kind','unsafe or invalid key','version','data','unknown machine','unknown mould','shift','dept',
    'no valid shift token','operator does not match shift token','session key/id','startCounter','startedAt','closing details',
    'unsafe or invalid session id','time','counter kind','counter value','counter key mismatch','entry key/id mismatch',
    'rr result','rl result','rr defect','rl defect','rr others description','rl others description','rr defect on O','rl defect on O',
    'setup end','trial shots','entry type','recorded before sign-in','recorded after shift token expired']);
  const KNOWN_TEMP=new Set(['busy','retry','unknown action']);
  function isTemporary(r){
    if(r&&typeof r.temp==='boolean')return r.temp;
    const e=String(r&&r.error||'');
    if(e.startsWith('month not ready')||e==='time in the future')return true;
    return !PERMANENT.has(e);               // anything unrecognised: temporary (safe default)
  }
  const T=()=>window.TFP_TEST||{};
  const id=it=>it.key+'@'+it.v;
  const toks=it=>[it.shift,it.shiftEnd].filter(Boolean);

  function create(cfg){
    const strikes=new Map();                 // key@v → consecutive 'bad json' / server-error failures
    const sizeFor=it=>{const s=strikes.get(id(it))||0;return s<3?MAX_RECORDS:Math.max(1,MAX_RECORDS>>(s-2))};

    /* Groups records into requests: ≤ size records and ≤ 20 distinct tokens each. */
    function chunks(items){
      const bySize=new Map();
      items.forEach(it=>{const n=sizeFor(it);if(!bySize.has(n))bySize.set(n,[]);bySize.get(n).push(it)});
      const out=[];
      [...bySize.keys()].sort((a,b)=>b-a).forEach(n=>{
        let cur=[],set=new Set();
        for(const it of bySize.get(n)){
          const t=toks(it),grown=new Set([...set,...t]);
          if(cur.length&&(cur.length>=n||grown.size>MAX_TOKENS)){out.push(cur);cur=[];set=new Set()}
          cur.push(it);t.forEach(x=>set.add(x));
        }
        if(cur.length)out.push(cur);
      });
      return out;
    }

    async function post(body,timeoutMs){
      const ms=timeoutMs||T().gasTimeoutMs||cfg.timeoutMs||TIMEOUT_MS,ctl=new AbortController(),timer=setTimeout(()=>ctl.abort(),ms);
      try{
        const r=await fetch(cfg.url,{method:'POST',headers:{'Content-Type':'text/plain;charset=utf-8'},body:JSON.stringify(body),signal:ctl.signal,redirect:'follow',cache:'no-store'});
        const text=await r.text();let j=null;try{j=JSON.parse(text)}catch(e){}
        if(!j||typeof j!=='object')return {temp:'reply could not be read (HTTP '+r.status+')'};
        if(typeof j.serverTime==='number'&&cfg.onServerTime){try{cfg.onServerTime(j.serverTime)}catch(e){}}
        return {j};
      }catch(e){const to=e&&e.name==='AbortError';return {temp:to?'no reply within '+Math.round(ms/1000)+' s':'network error',network:!to}}
      finally{clearTimeout(timer)}
    }
    const wire=({kind,key,v,shift,shiftEnd,data})=>shiftEnd?{kind,key,v,shift,shiftEnd,data}:{kind,key,v,shift,data};

    async function send(batch){
      const secrets=(cfg.secrets&&cfg.secrets())||{},acks=[];acks.rejected=[];
      let tempErr=null;const ready=[];
      for(const it of batch){
        if(!it.shift||toks(it).some(t=>!secrets[t])){acks.rejected.push({key:it.key,v:it.v,error:'shift token not available on this device',temp:true});continue}
        ready.push(it);
      }
      const queue=chunks(ready);
      while(queue.length){
        const ch=queue.shift(),shifts={};ch.forEach(it=>toks(it).forEach(t=>shifts[t]=secrets[t]));
        const res=await post({device:cfg.device,token:cfg.token,action:'submit',shifts,batch:ch.map(wire)});
        if(res.temp){tempErr=res.temp;break}                       // connection problem: the rest would fail too
        const j=res.j;
        if(j.ok===false){
          const e=String(j.error||'server error');
          if(e==='unauthorised'){const x=new Error('This device is not registered or has been deactivated');x.code='unauthorised';throw x}
          if(e==='too large'||e.startsWith('batch must have')){
            if(ch.length>1){const h=Math.ceil(ch.length/2);queue.unshift(ch.slice(0,h),ch.slice(h));continue}
            acks.rejected.push({key:ch[0].key,v:ch[0].v,error:'record too large to send',temp:false});continue;
          }
          if(!KNOWN_TEMP.has(e))ch.forEach(it=>strikes.set(id(it),(strikes.get(id(it))||0)+1));   // 'bad json' or server error
          tempErr='receiver: '+e.slice(0,120);continue;
        }
        ch.forEach(it=>strikes.delete(id(it)));
        (j.acks||[]).forEach(a=>acks.push({key:a.key,v:a.v}));
        (j.rejected||[]).forEach(r=>acks.rejected.push({key:r.key,v:r.v,error:String(r.error||'refused'),temp:isTemporary(r)}));
      }
      if(tempErr){if(!acks.length&&!acks.rejected.length){const x=new Error(tempErr);x.code='temporary';throw x}acks.error=tempErr}
      return acks;
    }

    /* Registration check without any test-only receiver action: an empty submit is refused with 'unauthorised'
       for an unknown device, and with 'batch must have…' (after the device check passed) for a registered one. */
    async function checkRegistration(){
      const res=await post({device:cfg.device,token:cfg.token,action:'submit',shifts:{},batch:[]});
      if(res.temp)return {state:'unreachable',detail:res.temp};
      const e=String(res.j.error||'');
      if(e==='unauthorised')return {state:'not registered'};
      if(e.startsWith('batch must have'))return {state:'registered'};
      return {state:'unexpected reply',detail:e.slice(0,120)};
    }
    /* Operator sign-in (plan §7). Returns {state:'ok', token:{id, secret, op, recordFrom, recordUntil, submitUntil}} or
       {state:'failed'} (wrong ID or PIN — same answer for every case), {state:'locked', retryAfterS}, {state:'unauthorised'}
       (device not registered), {state:'offline'} (no connection on every attempt) or {state:'busy', detail} (server busy,
       timeout or an unexpected reply on every attempt). busy / retry / timeout / network errors are retried automatically and
       never count as a wrong PIN. */
    async function signin(operator,pin){
      const waits=(T().signinWaitsMs||[4000,8000]).map(x=>x*(T().retryScale||1));let last=null,allNetwork=true;
      for(let i=0;i<=waits.length;i++){
        const res=await post({device:cfg.device,token:cfg.token,action:'signin',operator:String(operator),pin:String(pin)},T().signinTimeoutMs||20000);
        if(res.temp){if(!res.network)allNetwork=false;last={state:'busy',detail:res.temp}}
        else{const j=res.j,e=String(j.error||'');allNetwork=false;
          if(j.ok===true&&typeof j.shift==='string'&&typeof j.secret==='string')
            return {state:'ok',token:{id:j.shift,secret:j.secret,op:String(j.operator||operator),recordFrom:+j.recordFrom,recordUntil:+j.recordUntil,submitUntil:+j.submitUntil}};
          if(e==='sign-in failed')return {state:'failed'};
          if(e==='locked')return {state:'locked',retryAfterS:+j.retryAfterS||0};
          if(e==='unauthorised')return {state:'unauthorised'};
          last={state:'busy',detail:e.slice(0,120)||'unexpected reply'};}          // busy, retry, unknown action, error …
        if(i<waits.length)await new Promise(r=>setTimeout(r,waits[i]));
      }
      return allNetwork?{state:'offline'}:last;
    }
    return {send,checkRegistration,signin,requiresToken:true,name:'apps-script',_strikes:strikes};
  }
  window.TFPTransportGAS={create,isTemporary,MAX_RECORDS,MAX_TOKENS};
})();
