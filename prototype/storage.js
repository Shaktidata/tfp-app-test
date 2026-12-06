/* TFP production prototype — local device storage (IndexedDB). No libraries.
   Three stores:
     entries  : shots, setup events and machine-counter readings, one record each (key: id)
     sessions : one record per production session, open or closed (key: id)
     meta     : app state (signed-in operator, next-session details, language), migration record (key: key)
   Records are only ever added or updated here; nothing in this file deletes production data
   except clearAll(), which is used only by the prototype's "Reset sample data" button. */
(function(){
  'use strict';
  const DB_NAME='tfp-production', DB_VERSION=1;
  const LEGACY_KEY='tfp-operator-proto-2';   // old localStorage data: read for migration, never changed or removed
  let db=null;

  const req2p=r=>new Promise((res,rej)=>{r.onsuccess=()=>res(r.result);r.onerror=()=>rej(r.error)});
  const txDone=tx=>new Promise((res,rej)=>{tx.oncomplete=()=>res();tx.onerror=()=>rej(tx.error||new Error('transaction failed'));tx.onabort=()=>rej(tx.error||new Error('transaction aborted'))});

  function open(){
    return new Promise((res,rej)=>{
      if(!('indexedDB' in window)||!window.indexedDB){rej(new Error('IndexedDB not available'));return}
      let r;try{r=indexedDB.open(DB_NAME,DB_VERSION)}catch(e){rej(e);return}
      r.onupgradeneeded=()=>{const d=r.result;
        if(!d.objectStoreNames.contains('entries')){const s=d.createObjectStore('entries',{keyPath:'id'});s.createIndex('sid','sid');s.createIndex('st','st');s.createIndex('type','type')}
        if(!d.objectStoreNames.contains('sessions')){const s=d.createObjectStore('sessions',{keyPath:'id'});s.createIndex('status','status')}
        if(!d.objectStoreNames.contains('meta'))d.createObjectStore('meta',{keyPath:'key'});
      };
      r.onsuccess=()=>{db=r.result;db.onversionchange=()=>db.close();res(db)};
      r.onerror=()=>rej(r.error||new Error('IndexedDB open failed'));
      r.onblocked=()=>rej(new Error('IndexedDB blocked by another open tab'));
    });
  }

  async function loadAll(){
    const tx=db.transaction(['entries','sessions','meta'],'readonly');
    const [entries,sessions,meta]=await Promise.all([req2p(tx.objectStore('entries').getAll()),req2p(tx.objectStore('sessions').getAll()),req2p(tx.objectStore('meta').getAll())]);
    const m={};meta.forEach(x=>m[x.key]=x);return {entries,sessions,meta:m};
  }

  /* One all-or-nothing write. Resolves only when the browser confirms the transaction is complete. */
  async function write({entries=[],sessions=[],meta=[]}){
    if(window.TFP_TEST&&TFP_TEST.writeDelay)await new Promise(r=>setTimeout(r,TFP_TEST.writeDelay));
    const tx=db.transaction(['entries','sessions','meta'],'readwrite');const done=txDone(tx);
    try{
      entries.forEach(r=>tx.objectStore('entries').put(r));
      sessions.forEach(r=>tx.objectStore('sessions').put(r));
      meta.forEach(r=>tx.objectStore('meta').put(r));
      if(window.TFP_TEST&&TFP_TEST.failNextWrite){TFP_TEST.failNextWrite=false;const e=new DOMException('Simulated storage failure','QuotaExceededError');tx.abort();throw e}
    }catch(e){done.catch(()=>{});throw e}
    await done;
  }

  async function clearAll(){const tx=db.transaction(['entries','sessions','meta'],'readwrite');['entries','sessions','meta'].forEach(n=>tx.objectStore(n).clear());await txDone(tx)}

  /* ---------- Migration from the old single-block localStorage data ---------- */
  const counterId=(sid,c)=>`ctr|${sid}|${c.t}|${c.kind}|${c.val}`;
  function legacyToRecords(L){
    const sessById={};
    (L.closed||[]).forEach(c=>{if(c&&c.id)sessById[c.id]=c});
    if(L.sess&&L.sess.id)sessById[L.sess.id]=L.sess;
    const entries=[],sessions=[];
    const evs=[...(Array.isArray(L.hist)?L.hist:[]),...(Array.isArray(L.ev)?L.ev:[])];
    for(const e0 of evs){
      if(!e0||!e0.id)continue;
      const e=JSON.parse(JSON.stringify(e0));
      if(!e.sid&&L.sess)Object.assign(e,{sid:L.sess.id,machine:L.sess.machine,mould:L.sess.mould,shift:L.sess.shift});
      const s=sessById[e.sid];if(s&&!e.dept)e.dept=s.dept;
      if(!e.v)e.v=1;if(!e.st)e.st='pending';
      entries.push(e);
    }
    const addCounters=(sid,list,s)=>(list||[]).forEach(c=>{if(c&&c.t!=null)entries.push({id:counterId(sid,c),type:'counter',sid,t:c.t,val:c.val,kind:c.kind,machine:s&&s.machine,mould:s&&s.mould,shift:s&&s.shift,dept:s&&s.dept,by:s&&s.by,v:1,st:'pending'})});
    for(const c of (L.closed||[])){if(!c||!c.id)continue;const {counters,...rest}=c;sessions.push({...rest,status:'closed'});addCounters(c.id,counters,c)}
    if(L.sess&&L.sess.id){sessions.push({...L.sess,status:'open'});addCounters(L.sess.id,L.counters,L.sess)}
    const meta=[{key:'state',user:L.user??null,next:L.next??null,thOnly:!!L.thOnly}];
    return {entries,sessions,meta};
  }

  async function migrate(){
    const tx0=db.transaction('meta','readonly');const mark=await req2p(tx0.objectStore('meta').get('migration'));
    if(mark&&mark.done)return {already:true,mark};
    let raw=null;try{raw=localStorage.getItem(LEGACY_KEY)}catch(e){raw=null}
    let L=null;if(raw){try{L=JSON.parse(raw)}catch(e){throw new Error('Old browser data could not be read; it has been left untouched.')}}
    const recs=L?legacyToRecords(L):{entries:[],sessions:[],meta:[]};
    const tx=db.transaction(['entries','sessions','meta'],'readwrite');const done=txDone(tx);
    const E=tx.objectStore('entries'),S=tx.objectStore('sessions'),M=tx.objectStore('meta');
    // add a record only if it is not there yet, or if the imported version is newer (re-runs never duplicate or roll back)
    const putIfNewer=async(store,r)=>{const cur=await req2p(store.get(r.id));if(!cur||(cur.v||1)<(r.v||1))store.put(r)};
    try{
      for(const r of recs.entries)await putIfNewer(E,r);
      for(const r of recs.sessions){const cur=await req2p(S.get(r.id));if(!cur)S.put(r)}
      const st=await req2p(M.get('state'));if(!st)recs.meta.forEach(r=>M.put(r));
      if(window.TFP_TEST_FAIL_MIGRATION){tx.abort();throw new Error('Simulated interruption during migration')}
      // verify inside the same transaction before marking complete
      const keys=new Set(await req2p(E.getAllKeys()));const skeys=new Set(await req2p(S.getAllKeys()));
      const missing=recs.entries.filter(r=>!keys.has(r.id)).length+recs.sessions.filter(r=>!skeys.has(r.id)).length;
      if(missing){tx.abort();throw new Error(missing+' records could not be copied; old data left untouched.')}
      M.put({key:'migration',done:true,at:Date.now(),source:L?LEGACY_KEY:'none',sourceLength:raw?raw.length:0,
        counts:{entries:recs.entries.filter(r=>r.type!=='counter').length,counters:recs.entries.filter(r=>r.type==='counter').length,sessions:recs.sessions.length}});
    }catch(e){done.catch(()=>{});throw e}
    await done;
    return {already:false,counts:recs.entries.length};
  }

  async function requestPersistence(){
    const out={supported:false,persisted:null};
    try{if(navigator.storage&&navigator.storage.persist){out.supported=true;out.persisted=await navigator.storage.persisted();if(!out.persisted)out.persisted=await navigator.storage.persist()}}catch(e){out.error=String(e)}
    return out;
  }

  window.TFPStore={open,loadAll,write,migrate,clearAll,requestPersistence,legacyToRecords,LEGACY_KEY,DB_NAME};
})();
