/* TFP production prototype — connection to the central store.
   The app calls only TFPTransport.send(batch) and gets back confirmations [{key, v}].
   This file holds the SIMULATED central store used for testing. The Google Apps Script stage replaces this file only;
   recording logic does not change.
   batch item: {kind:'entry'|'counter'|'session', key, v, data}
   The store saves by key + version: a version it already has is ignored, so a resend never creates a duplicate. */
(function(){
  'use strict';
  const SERVER_KEY='tfp-proto-server';
  const T=()=>window.TFP_TEST||{};

  function receive(batch){
    let db;try{db=JSON.parse(localStorage.getItem(SERVER_KEY))||{records:{},receipts:{}}}catch(e){db={records:{},receipts:{}}}
    if(T().failAlways)throw new Error('Central store unreachable (simulated)');
    if(T().failNext==='network'){T().failNext=null;throw new Error('network')}
    for(const it of batch){
      const k=it.key+'@'+it.v;db.receipts[k]=(db.receipts[k]||0)+1;
      const cur=db.records[it.key];if(!cur||cur.v<it.v)db.records[it.key]={...it.data,v:it.v,recordType:it.kind};
    }
    localStorage.setItem(SERVER_KEY,JSON.stringify(db));
    if(T().failNext==='ackLost'){T().failNext=null;throw new Error('no confirmation')}
    return batch.map(it=>({key:it.key,v:it.v}));
  }

  /* Simulates network latency; fails if the connection is lost before delivery. */
  function send(batch,{isOnline}={}){
    const latency=T().syncLatency!=null?T().syncLatency:1500;
    return new Promise((resolve,reject)=>setTimeout(()=>{
      if(isOnline&&!isOnline()){reject(new Error('offline'));return}
      try{resolve(receive(batch))}catch(e){reject(e)}
    },latency));
  }

  window.TFPTransport={send,SERVER_KEY,name:'simulated'};
})();
