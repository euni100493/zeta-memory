(function(){
  'use strict';
  var Core = window.ZetaMemoryBridgeCore;
  if (!Core) throw new Error('ZetaMemoryBridgeCore missing');

  var VERSION='1.7.3';
  var INSTANCE='__ZETA_MEMORY_BRIDGE_FINAL__';
  var BASE=Core.normalizeBaseUrl(window.__ZMB_BASE_URL__||'');
  var VAULT_ID='zmb-vault-frame';
  var session=Core.uuid();
  var rpcSeq=0;
  var rpcPending={};
  var vaultReady=false;
  var authHeaders={};
  var runtime={rooms:{},currentRoomId:'',lastPlotId:'',catalog:null,catalogAt:0,catalogComplete:true,lorebookCache:{},active:true};
  var originalFetch=window.fetch.bind(window);
  var originalXhr={};
  var toastTimer=null;
  var routeTimer=null;
  var initialized=false;
  var HOST_DB_NAME='zeta_memory_bridge_zeta_v1';
  var HOST_STORE='kv';
  var hostDbPromise=null;

  if(window[INSTANCE]){window[INSTANCE].openSettings();return;}
  if(!BASE){alert('제타 메모리 브리지 배포 주소를 찾지 못했습니다.');return;}

  function now(){return Date.now();}
  function sleep(ms){return new Promise(function(r){setTimeout(r,ms);});}

  function openHostDb(){
    if(hostDbPromise)return hostDbPromise;
    hostDbPromise=new Promise(function(resolve,reject){
      var request=indexedDB.open(HOST_DB_NAME,1);
      request.onupgradeneeded=function(){if(!request.result.objectStoreNames.contains(HOST_STORE))request.result.createObjectStore(HOST_STORE);};
      request.onsuccess=function(){resolve(request.result);};
      request.onerror=function(){reject(request.error||new Error('제타 방 저장소 열기 실패'));};
    });
    return hostDbPromise;
  }
  async function hostStorage(action,payload){
    var db=await openHostDb(),data=payload||{};
    if(action==='estimate'){var estimate=navigator.storage&&navigator.storage.estimate?await navigator.storage.estimate():{};var persisted=navigator.storage&&navigator.storage.persisted?await navigator.storage.persisted():null;return {usage:Number(estimate&&estimate.usage)||0,quota:Number(estimate&&estimate.quota)||0,persisted:persisted};}
    if(action==='persist')return navigator.storage&&navigator.storage.persist?navigator.storage.persist():false;
    return new Promise(function(resolve,reject){
      var write=action!=='get'&&action!=='entries'&&action!=='prefixEntries';
      var tx=db.transaction(HOST_STORE,write?'readwrite':'readonly'),store=tx.objectStore(HOST_STORE),out={};
      tx.onerror=function(){reject(tx.error||new Error('제타 방 저장 실패'));};
      if(action==='get'){
        var get=store.get(String(data.key||''));get.onsuccess=function(){resolve(get.result);};get.onerror=function(){reject(get.error);};return;
      }
      if(action==='set'){store.put(data.value,String(data.key||''));tx.oncomplete=function(){resolve(true);};return;}
      if(action==='delete'){store.delete(String(data.key||''));tx.oncomplete=function(){resolve(true);};return;}
      if(action==='clear'){store.clear();tx.oncomplete=function(){resolve(true);};return;}
      if(action==='bulkPut'){Object.keys(data.entries||{}).forEach(function(key){store.put(data.entries[key],key);});tx.oncomplete=function(){resolve(true);};return;}
      if(action==='cas'){
        var casKey=String(data.key||''),currentRequest=store.get(casKey),settled=false;
        currentRequest.onsuccess=function(){
          var current=currentRequest.result,currentRevision=Number(current&&current.__zmbRecord===1&&current.revision)||0;
          if(!data.force&&Number(data.expectedRevision)!==currentRevision){settled=true;try{tx.abort();}catch{}var conflict=new Error('REVISION_CONFLICT:'+currentRevision);conflict.code='REVISION_CONFLICT';reject(conflict);return;}
          if(current!==undefined&&!data.clean)store.put(current,'backup:'+casKey);
          store.put(data.value,casKey);if(data.clearBackup)store.put(data.value,'backup:'+casKey);
        };
        currentRequest.onerror=function(){settled=true;reject(currentRequest.error);};
        tx.oncomplete=function(){if(!settled)resolve(true);};return;
      }
      if(action==='entries'||action==='prefixEntries'){
        var prefix=action==='prefixEntries'?String(data.prefix||''):'';var cursor=store.openCursor();
        cursor.onsuccess=function(){var item=cursor.result;if(!item){resolve(out);return;}var key=String(item.key);if(!prefix||key.indexOf(prefix)===0)out[key]=item.value;item.continue();};cursor.onerror=function(){reject(cursor.error);};return;
      }
      reject(new Error('지원하지 않는 제타 방 저장 작업'));
    });
  }
  function handleHostStorageMessage(msg){
    hostStorage(String(msg.action||''),msg.payload||{}).then(function(result){
      vault.contentWindow.postMessage({type:'ZMB_HOST_STORAGE_RESULT',session:session,id:msg.id,ok:true,result:result},BASE);
    }).catch(function(error){
      vault.contentWindow.postMessage({type:'ZMB_HOST_STORAGE_RESULT',session:session,id:msg.id,ok:false,error:error&&error.message?error.message:String(error)},BASE);
    });
  }
  function currentRoomId(){return Core.parseRoomId(location.pathname);}
  function headersObject(input){
    var out={};
    try{
      if(input instanceof Headers)input.forEach(function(v,k){out[String(k).toLowerCase()]=String(v);});
      else if(Array.isArray(input))input.forEach(function(pair){out[String(pair[0]).toLowerCase()]=String(pair[1]);});
      else Object.keys(input||{}).forEach(function(k){out[String(k).toLowerCase()]=String(input[k]);});
    }catch{}
    return out;
  }
  function scheduleSourceReload(roomId,delay){
    if(!roomId)return;var rt=roomRuntime(roomId);if(rt.reloadTimer)clearTimeout(rt.reloadTimer);
    rt.reloadTimer=setTimeout(function(){rt.reloadTimer=null;loadRoomSources(roomId,true).catch(function(error){showToast(error.message,true);});},Math.max(0,Number(delay)||80));
  }
  function captureHeaders(headers){
    var allowed=Core.copyAllowedHeaders(headersObject(headers));
    var hadAuth=Boolean(authHeaders.authorization);
    if(allowed.authorization)Object.assign(authHeaders,allowed);
    if(!hadAuth&&authHeaders.authorization&&vaultReady){
      var rid=currentRoomId();
      if(rid)scheduleSourceReload(rid,80);
    }
    return allowed;
  }
  function updateIdsFromUrl(url){
    var ids=Core.discoverIdsFromUrl(url);
    if(ids.plotId){
      runtime.lastPlotId=ids.plotId;
      var targetRoom=ids.roomId||currentRoomId();
      if(targetRoom)roomRuntime(targetRoom).plotId=ids.plotId;
      if(targetRoom&&authHeaders.authorization&&vaultReady){
        scheduleSourceReload(targetRoom,60);
      }
    }
  }
  function roomRuntime(roomId){
    // P0-01: 큐를 두 개로 분리한다.
    //  - eventQueue: AI를 호출하지 않는 즉시 처리용 이벤트(삭제/수정 동기화 등). 오래 걸리는
    //    AI 작업 뒤에 줄서서 지연되면 안 되므로 별도 큐를 쓴다.
    //  - aiQueue: 실제로 AI(프록시 LLM)를 호출하는 작업(답변 확정/직전 답변 요약)이 여기서 돈다.
    //    aiRevision/aiController로 "이 작업이 아직 최신인지"를 표시해, 새 턴이 시작되면 이전
    //    작업이 완료 대기 없이도 결과를 버리고(soft-cancel) 즉시 다음 작업으로 넘어갈 수 있게 한다.
    if(!runtime.rooms[roomId])runtime.rooms[roomId]={roomId:roomId,plotId:'',profile:null,sources:null,loadedAt:0,loading:null,configured:false,eventQueue:Promise.resolve(),aiQueue:Promise.resolve(),aiRevision:0,aiController:null,replyState:{},personaFetchFailedToastAt:0,messageJobs:{},loadRevision:0,loadingForce:false,reloadTimer:null,historyImportTimers:[],historyObserver:null,historyImportRunning:false,historyImported:false,historyImportPairs:[],historyApiPairs:[],historyImportStartedAt:0,historyApiFetchPromise:null,historyApiFetchAt:0,profileRefreshTimers:[],profileRefreshRunning:false};
    return runtime.rooms[roomId];
  }
  // P0-01: 현재 aiRevision을 올리고, 앞서 대기 중이던 AI 작업의 컨트롤러가 있으면 취소 신호를 보낸다.
  // 실제 postMessage RPC 자체는 중간에서 끊을 수 없지만, 취소된 컨트롤러의 signal을 관찰하는 쪽에서
  // "더 이상 최신이 아니므로 결과를 적용하지 않는다"고 판단할 수 있게 한다.
  function messageJobKey(messageId,candidateId){return String(messageId||'')+'|'+String(candidateId||'*');}
  function startAiJob(rt,descriptor){
    if(rt.aiController){try{rt.aiController.abort();}catch{}}
    rt.aiRevision=(rt.aiRevision||0)+1;
    var controller=typeof AbortController!=='undefined'?new AbortController():null;
    rt.aiController=controller;rt.messageJobs=rt.messageJobs||{};
    var key=descriptor&&descriptor.messageId?messageJobKey(descriptor.messageId,descriptor.candidateId):'';
    var job={revision:rt.aiRevision,messageId:descriptor&&descriptor.messageId||'',candidateId:descriptor&&descriptor.candidateId||'',signal:controller?controller.signal:null,controller:controller,isStale:function(){return rt.aiRevision!==this.revision||(this.signal&&this.signal.aborted);}};
    if(key)rt.messageJobs[key]=job;
    return job;
  }
  function finishAiJob(rt,job){
    if(!rt||!job)return;var key=messageJobKey(job.messageId,job.candidateId);if(rt.messageJobs&&rt.messageJobs[key]===job)delete rt.messageJobs[key];if(rt.aiController===job.controller)rt.aiController=null;
  }
  function abortMessageJobs(rt,messageId,candidateId,reason){
    if(!rt)return 0;rt.messageJobs=rt.messageJobs||{};var count=0;
    Object.keys(rt.messageJobs).forEach(function(key){var job=rt.messageJobs[key];if(!job)return;if(String(job.messageId||'')!==String(messageId||''))return;if(candidateId&&String(job.candidateId||'')!==String(candidateId||''))return;try{if(job.controller)job.controller.abort(reason||'message superseded');}catch{}delete rt.messageJobs[key];count++;});
    rt.aiRevision=(rt.aiRevision||0)+1;if(rt.aiController){try{rt.aiController.abort(reason||'message superseded');}catch{}rt.aiController=null;}return count;
  }
  function abortAllRoomJobs(rt,reason){
    if(!rt)return;Object.keys(rt.messageJobs||{}).forEach(function(key){var job=rt.messageJobs[key];try{if(job&&job.controller)job.controller.abort(reason||'room reset');}catch{}});rt.messageJobs={};if(rt.aiController){try{rt.aiController.abort(reason||'room reset');}catch{}rt.aiController=null;}rt.aiRevision=(rt.aiRevision||0)+1;
  }
  function profilePayload(identity){
    var profile=identity||Core.extractPersonaIdentity(null);
    return {profileKey:profile.profileKey,profileLabel:profile.label,personaId:profile.personaId,profileIdentitySource:profile.source};
  }
  function performancePlot(roomId){
    try{return Core.discoverPlotId(performance.getEntriesByType('resource'),roomId);}catch{return '';}
  }
  function currentPlot(roomId){return roomRuntime(roomId).plotId||performancePlot(roomId)||'';}

  // P1-20: 기존엔 성공/실패 메시지가 화면 정중앙 큰 배너로 떴다. 사용자 요청대로
  // 평소엔 안 보이는 작은 상태등(뱃지)으로 바꾸고, 실패면 빨강/성공이면 초록으로만
  // 잠깐 반짝이게 한다. 뱃지는 드래그로 원하는 위치에 둘 수 있고, 위치는
  // 이 제타 페이지(origin)의 localStorage에 저장돼 다음 방문에도 유지된다.
  // 탭하면 북마클릿을 다시 실행할 필요 없이 바로 설정창이 열린다.
  var BADGE_POS_KEY='zmb_badge_pos_v1';
  function loadBadgePos(){
    try{var raw=localStorage.getItem(BADGE_POS_KEY);if(!raw)return null;var parsed=JSON.parse(raw);
      if(parsed&&typeof parsed.rightPct==='number'&&typeof parsed.bottomPct==='number')return parsed;
    }catch{}
    return null;
  }
  function saveBadgePos(pos){try{localStorage.setItem(BADGE_POS_KEY,JSON.stringify(pos));}catch{}}

  function createBadge(){
    var old=document.getElementById('zmb-badge');if(old)old.remove();
    var el=document.createElement('div');el.id='zmb-badge';
    var pos=loadBadgePos()||{rightPct:4,bottomPct:14};
    el.style.cssText='position:fixed;right:'+pos.rightPct+'vw;bottom:calc('+pos.bottomPct+'vh + env(safe-area-inset-bottom));z-index:2147483647;width:16px;height:16px;border-radius:50%;background:rgba(255,255,255,.28);box-shadow:0 0 0 2px rgba(0,0,0,.25),0 2px 8px rgba(0,0,0,.3);touch-action:none;cursor:pointer;transition:background .25s,box-shadow .25s;';
    var dragging=false,moved=false,startX=0,startY=0,startRight=0,startBottom=0,glowTimer=null;
    function clampPct(value){return Math.max(1,Math.min(92,value));}
    el.addEventListener('pointerdown',function(event){
      dragging=true;moved=false;el.setPointerCapture(event.pointerId);
      var rect=el.getBoundingClientRect();
      startX=event.clientX;startY=event.clientY;
      startRight=window.innerWidth-rect.right;startBottom=window.innerHeight-rect.bottom;
    });
    el.addEventListener('pointermove',function(event){
      if(!dragging)return;
      var dx=event.clientX-startX,dy=event.clientY-startY;
      if(Math.abs(dx)>4||Math.abs(dy)>4)moved=true;
      if(!moved)return;
      var rightPx=Math.max(4,startRight-dx),bottomPx=Math.max(4,startBottom-dy);
      var rightPct=clampPct(rightPx/window.innerWidth*100),bottomPct=clampPct(bottomPx/window.innerHeight*100);
      el.style.right=rightPct+'vw';el.style.bottom='calc('+bottomPct+'vh + env(safe-area-inset-bottom))';
    });
    function endDrag(event){
      if(!dragging)return;dragging=false;
      try{el.releasePointerCapture(event.pointerId);}catch{}
      if(moved){
        var rightVw=parseFloat(el.style.right)||4,bottomVh=parseFloat(el.style.bottom)||14;
        saveBadgePos({rightPct:rightVw,bottomPct:bottomVh});
      }else{
        // 드래그가 아니라 그냥 탭한 경우: 북마클릿을 다시 실행하지 않아도 바로 설정창을 연다.
        openSettings(true);
      }
    }
    el.addEventListener('pointerup',endDrag);
    el.addEventListener('pointercancel',endDrag);
    return {
      el:el,
      flash:function(message,error){
        clearTimeout(glowTimer);
        el.style.background=error?'rgba(214,73,73,.95)':'rgba(74,168,110,.95)';
        el.style.boxShadow='0 0 0 2px rgba(0,0,0,.25),0 0 14px '+(error?'rgba(214,73,73,.85)':'rgba(74,168,110,.85)');
        glowTimer=setTimeout(function(){el.style.background='rgba(255,255,255,.28)';el.style.boxShadow='0 0 0 2px rgba(0,0,0,.25),0 2px 8px rgba(0,0,0,.3)';},error?5000:2200);
      }
    };
  }
  var badge=createBadge();
  function showToast(message,error){badge.flash(message,error);}



  function createVault(){
    var old=document.getElementById(VAULT_ID);if(old)old.remove();
    var frame=document.createElement('iframe');frame.id=VAULT_ID;
    frame.src=BASE+'/vault.html?v='+encodeURIComponent(VERSION)+'#session='+encodeURIComponent(session)+'&parent='+encodeURIComponent(location.origin);
    frame.setAttribute('aria-hidden','true');frame.setAttribute('allow','clipboard-write');
    // 닫혀 있을 때 화면 전체 고정 iframe을 남겨 두면 iOS Safari에서 채팅 스크롤 합성이 느려질 수 있다.
    // 저장소 RPC는 1px 오프스크린 iframe에서도 동작하므로 설정창을 열 때만 전체 화면으로 확장한다.
    frame.style.cssText='position:fixed;left:-10000px;top:-10000px;width:1px;height:1px;border:0;z-index:2147483646;background:transparent;display:block;visibility:hidden;pointer-events:none';
    document.documentElement.appendChild(frame);return frame;
  }
  var vault=createVault();
  function setVaultOpen(open){
    if(!vault)return;
    if(open){
      vault.style.cssText='position:fixed;inset:0;width:100%;height:100%;border:0;z-index:2147483646;background:transparent;display:block;visibility:visible;pointer-events:auto';
      vault.setAttribute('aria-hidden','false');
    }else{
      vault.style.cssText='position:fixed;left:-10000px;top:-10000px;width:1px;height:1px;border:0;z-index:2147483646;background:transparent;display:block;visibility:hidden;pointer-events:none';
      vault.setAttribute('aria-hidden','true');
    }
  }
  var vaultLoadTimer=setTimeout(function(){
    if(!vaultReady)showToast('로컬 저장소 화면을 불러오지 못했습니다. Netlify 배포 주소와 netlify.toml 보안 헤더를 확인하세요.',true);
  },12000);

  function rpc(action,payload,timeout,signal){
    return new Promise(function(resolve,reject){
      var sent=false;var wait=null;var readyTimer=null;var id=null;
      function cleanupAbort(){if(signal&&onAbort)signal.removeEventListener('abort',onAbort);}
      function onAbort(){
        if(wait)clearInterval(wait);if(readyTimer)clearTimeout(readyTimer);
        if(id&&rpcPending[id]){clearTimeout(rpcPending[id].timer);delete rpcPending[id];vault.contentWindow.postMessage({type:'ZMB_RPC_CANCEL',session:session,id:id},BASE);}
        reject(new Error(action+' 작업이 취소되었습니다(새 작업으로 대체됨)'));
      }
      if(signal){if(signal.aborted){onAbort();return;}signal.addEventListener('abort',onAbort,{once:true});}
      function failReady(){if(sent)return;if(wait)clearInterval(wait);cleanupAbort();reject(new Error('로컬 저장소 연결 시간 초과'));}
      function send(){
        if(sent)return;sent=true;if(wait)clearInterval(wait);if(readyTimer)clearTimeout(readyTimer);
        id='rpc_'+(++rpcSeq)+'_'+now();
        var timer=setTimeout(function(){delete rpcPending[id];cleanupAbort();reject(new Error(action+' 처리 시간 초과'));},timeout||70000);
        rpcPending[id]={resolve:function(value){cleanupAbort();resolve(value);},reject:function(error){cleanupAbort();reject(error);},timer:timer};
        vault.contentWindow.postMessage({type:'ZMB_RPC',session:session,id:id,action:action,payload:payload||{}},BASE);
      }
      if(!vaultReady&&action!=='status'){
        wait=setInterval(function(){if(vaultReady)send();},30);
        readyTimer=setTimeout(failReady,timeout||12000);
      }else send();
    });
  }

  function onVaultMessage(event){
    if(event.origin!==BASE||event.source!==vault.contentWindow)return;
    var msg=event.data||{};if(msg.session!==session)return;
    if(msg.type==='ZMB_HOST_STORAGE'){handleHostStorageMessage(msg);return;}
    if(msg.type==='ZMB_RPC_RESULT'){
      var pending=rpcPending[msg.id];if(!pending)return;clearTimeout(pending.timer);delete rpcPending[msg.id];
      if(msg.ok)pending.resolve(msg.result);else pending.reject(new Error(msg.error||'로컬 저장소 오류'));
    }else if(msg.type==='ZMB_EVENT'){
      if(msg.event==='vault-ready'){vaultReady=true;clearTimeout(vaultLoadTimer);bootstrap();}
      else if(msg.event==='vault-error')showToast('로컬 저장소 오류: '+(msg.payload&&msg.payload.error||''),true);
      else if(msg.event==='settings-saved')onSettingsSaved(msg.payload||{});
      else if(msg.event==='settings-closed')setVaultOpen(false);
      else if(msg.event==='room-reset'){var resetRoomId=msg.payload&&msg.payload.roomId||currentRoomId();if(resetRoomId)abortAllRoomJobs(roomRuntime(resetRoomId),'room reset');}
      else if(msg.event==='all-reset')Object.keys(runtime.rooms).forEach(function(roomId){abortAllRoomJobs(runtime.rooms[roomId],'all reset');});
    }
  }
  window.addEventListener('message',onVaultMessage);

  async function openSettings(forceLoad){
    setVaultOpen(true);
    var roomId=currentRoomId();
    if(!roomId){setVaultOpen(false);showToast('제타 채팅방에서 실행하세요.',true);return;}
    var rt=roomRuntime(roomId);
    try{
      var profileState=await ensureActiveProfile(roomId);
      if(forceLoad!==false)await loadRoomSources(roomId,true,profileState.persona).catch(function(){});
      await rpc('openSettings',Object.assign({
        roomId:roomId,plotId:currentPlot(roomId),label:rt.label||'현재 채팅방',
        lorebooks:runtime.catalog||[],connectedLorebookIds:rt.connectedLorebookIds||[],sources:rt.sources||{},authReady:Boolean(authHeaders.authorization)
      },profilePayload(profileState.identity)));
    }catch(error){setVaultOpen(false);throw error;}
  }

  async function bootstrap(){
    if(initialized)return;initialized=true;
    var roomId=currentRoomId();runtime.currentRoomId=roomId;
    if(roomId){
      var pid=performancePlot(roomId);if(pid){roomRuntime(roomId).plotId=pid;runtime.lastPlotId=pid;}
      try{
        var bootstrapProfile=await ensureActiveProfile(roomId);
        scheduleInitialHistoryImport(roomId,bootstrapProfile.identity);
        var status=await rpc('status',Object.assign({roomId:roomId},profilePayload(bootstrapProfile.identity)));
        if(!status.configured||!status.roomConfigured){
          if(authHeaders.authorization)loadRoomSources(roomId,true).catch(function(){});
          await openSettings(false);
        }
        else activateRoom(roomId,false);
      }catch(error){showToast(error.message,true);}
    }else showToast('제타 채팅방에서 북마클릿을 실행하세요.',true);
  }

  async function waitForAuth(maxMs){
    var start=now();while(!authHeaders.authorization&&now()-start<(maxMs||9000))await sleep(100);
    return Boolean(authHeaders.authorization);
  }
  function zetaHeaders(extra){
    var h=Object.assign({},Core.copyAllowedHeaders(authHeaders),extra||{});if(!h.accept)h.accept='application/json';return h;
  }
  async function zetaFetch(method,url,body,attempt,timeoutMs){
    if(!authHeaders.authorization)throw new Error('제타 인증을 아직 잡지 못했습니다. 잠시 기다리거나 제타 메뉴를 한 번 열어 주세요.');
    attempt=Number(attempt)||0;
    var controller=timeoutMs&&typeof AbortController!=='undefined'?new AbortController():null;var timer=controller?setTimeout(function(){controller.abort();},timeoutMs):null;var response;
    try{response=await originalFetch(url,{method:method,headers:zetaHeaders(body!==undefined?{'content-type':'application/json'}:{}),body:body===undefined?undefined:JSON.stringify(body),cache:'no-store',signal:controller?controller.signal:undefined});}finally{if(timer)clearTimeout(timer);}
    var text=await response.text();var data=text?Core.safeJsonParse(text,text):null;
    if(!response.ok){
      if(attempt<2&&[429,502,503,504].indexOf(response.status)!==-1){
        var retryAfter=Number(response.headers.get('retry-after'))||0;
        var delay=Math.min(2500,Math.max(350,retryAfter*1000||350*Math.pow(2,attempt)))+Math.floor(Math.random()*120);
        await sleep(delay);return zetaFetch(method,url,body,attempt+1,timeoutMs);
      }
      var msg=data&&data.message?data.message:String(text||'').slice(0,180);var httpError=new Error('제타 API '+response.status+' · '+msg);httpError.status=response.status;throw httpError;
    }
    return data;
  }

  async function fetchPlot(plotId){
    var urls=['https://api.zeta-ai.io/v1/plots/'+encodeURIComponent(plotId)+'/creator','https://api.zeta-ai.io/v1/plots/'+encodeURIComponent(plotId)];
    var last='';for(var i=0;i<urls.length;i++){try{return await zetaFetch('GET',urls[i]);}catch(e){last=e.message;}}
    throw new Error(last||'캐릭터 프롬프트를 읽지 못했습니다.');
  }
  async function fetchPersona(plotId,roomId){
    try{
      return await zetaFetch('GET','https://api.zeta-ai.io/v1/plots/'+encodeURIComponent(plotId)+'/rooms/'+encodeURIComponent(roomId)+'/user-personas/selected');
    }catch(e){
      // P1-14: 404는 "선택된 유저 페르소나가 없다"는 정상 상태지만, 그 외(네트워크 오류·인증
      // 만료·서버 오류 등)는 조회 자체가 실패한 것이다. 예전엔 둘 다 null로 뭉뚱그려 반환해서
      // 호출부가 진짜로 페르소나가 없는 건지 조회가 실패한 건지 구분할 수 없었다.
      if(e&&e.status===404)return null;
      var failure=new Error(e&&e.message?e.message:'유저 프로필 조회에 실패했습니다.');
      failure.personaFetchFailed=true;
      throw failure;
    }
  }
  async function ensureActiveProfile(roomId,knownPersona){
    var rt=roomRuntime(roomId);var plotId=currentPlot(roomId);
    if(!plotId){plotId=performancePlot(roomId);if(plotId){rt.plotId=plotId;runtime.lastPlotId=plotId;}}
    var persona=null;var fetchFailed=false;
    if(knownPersona!==undefined){
      persona=knownPersona;
    }else if(plotId){
      try{persona=await fetchPersona(plotId,roomId);}
      catch(e){
        // P1-14: 조회 실패는 "페르소나 없음"이 아니므로 즉시 기본 프로필로 덮어쓰지 않는다.
        // 기존에 확인된 프로필이 있으면 그걸 계속 쓰고, fetchFailed로 실패했었다는 사실만 알린다.
        fetchFailed=true;
        maybeWarnPersonaFetchFailed(rt,e);
      }
    }
    if(!persona&&rt.profile)return {identity:rt.profile,persona:null,verified:false,fetchFailed:fetchFailed};
    var identity=Core.extractPersonaIdentity(persona);
    if(!rt.profile||rt.profile.profileKey!==identity.profileKey){
      rt.profile=identity;rt.sources=null;rt.loadedAt=0;rt.configured=false;
    }else rt.profile=identity;
    return {identity:identity,persona:persona,verified:Boolean(persona),fetchFailed:fetchFailed};
  }
  // P1-14: 프로필 조회 실패를 방마다 너무 자주 토스트로 띄우면 스팸이 되므로 1분에 한 번만 알린다.
  function maybeWarnPersonaFetchFailed(rt,error){
    var t=now();if(t-(rt.personaFetchFailedToastAt||0)<60000)return false;
    rt.personaFetchFailedToastAt=t;
    var suffix=rt.profile?(' · 이전 프로필("'+rt.profile.label+'")로 계속 진행합니다.'):' · 기본 프로필로 임시 진행합니다.';
    showToast('유저 프로필 조회 실패'+suffix+' ('+(error&&error.message?error.message:'')+')',true);
    return true;
  }
  async function fetchCatalog(force){
    if(!force&&runtime.catalog&&now()-runtime.catalogAt<5*60*1000)return runtime.catalog;
    var all=[],cursor='',pages=0,seenCursors={},complete=true;
    do{
      if(cursor&&seenCursors[cursor]){complete=false;break;}if(cursor)seenCursors[cursor]=1;
      var url='https://api.zeta-ai.io/v1/lorebooks'+(cursor?'?cursor='+encodeURIComponent(cursor):'');
      var data=await zetaFetch('GET',url);var list=Array.isArray(data&&data.lorebooks)?data.lorebooks:[];var beforeCount=all.length;
      list.forEach(function(lb){if(lb&&lb.id&&!all.some(function(x){return x.id===String(lb.id);})){all.push({id:String(lb.id),title:String(lb.title||'이름 없는 로어북'),itemCount:Number(lb.itemCount)||(Array.isArray(lb.items)?lb.items.length:0),updatedAt:lb.updatedAt||''});}});
      cursor=data&&data.nextCursor?String(data.nextCursor):'';pages++;
      if(cursor&&all.length===beforeCount){complete=false;break;}if(cursor)await sleep(120);
    }while(cursor&&pages<200);
    if(cursor&&pages>=200)complete=false;
    runtime.catalog=all;runtime.catalogAt=now();runtime.catalogComplete=complete;return all;
  }
  function catalogEntryFor(id){
    var list=runtime.catalog||[];
    for(var i=0;i<list.length;i++){if(list[i]&&String(list[i].id)===String(id))return list[i];}
    return null;
  }
  async function fetchLorebook(id,force){
    var key=String(id||''),cached=runtime.lorebookCache[key];
    if(!force&&cached&&now()-cached.at<10*60*1000)return cached.value;
    var base='https://api.zeta-ai.io/v1/lorebooks/'+encodeURIComponent(key),raw=await zetaFetch('GET',base),pages=1,cursor=raw&&raw.nextCursor?String(raw.nextCursor):'',seen={},items=Array.isArray(raw&&raw.items)?raw.items.slice():[],errors=[];
    while(cursor&&pages<200){
      if(seen[cursor]){errors.push('반복 cursor 감지');break;}seen[cursor]=1;
      try{
        var page=await zetaFetch('GET',base+'?cursor='+encodeURIComponent(cursor));var pageItems=Array.isArray(page&&page.items)?page.items:[];
        pageItems.forEach(function(item){var idKey=String(item&&item.id||'')+'|'+String(item&&item.sequence||'')+'|'+String(item&&item.name||'');if(!items.some(function(existing){return String(existing&&existing.id||'')+'|'+String(existing&&existing.sequence||'')+'|'+String(existing&&existing.name||'')===idKey;}))items.push(item);});
        cursor=page&&page.nextCursor?String(page.nextCursor):'';pages++;
      }catch(error){errors.push(error&&error.message?error.message:String(error));break;}
    }
    if(cursor&&pages>=200)errors.push('상세 페이지 200쪽 제한 도달');
    raw=Object.assign({},raw,{items:items});
    var value=Core.annotateLorebookSnapshot(raw,catalogEntryFor(key),{fresh:errors.length===0,fetchedAt:new Date().toISOString(),pagesLoaded:pages,nextCursor:cursor,loadErrors:errors})||raw;
    runtime.lorebookCache[key]={value:value,at:now()};return value;
  }
  async function fetchLorebooks(ids,force){
    var selected=Core.normalizeLorebookSelection(ids,5);
    var settled=await Promise.allSettled(selected.map(function(id){return fetchLorebook(id,force);}));
    var books=[];var errors=[];
    settled.forEach(function(result,index){
      if(result.status==='fulfilled'&&result.value)books.push(result.value);
      else errors.push({id:selected[index],error:result.reason&&result.reason.message?result.reason.message:String(result.reason||'읽기 실패')});
    });
    return {books:books,errors:errors};
  }
  function mergeLorebookSnapshots(ids,fresh,previous){
    var freshMap={};var previousMap={};
    (fresh||[]).forEach(function(book){if(book&&book.id)freshMap[String(book.id)]=book;});
    (previous||[]).forEach(function(book){if(book&&book.id)previousMap[String(book.id)]=book;});
    return Core.normalizeLorebookSelection(ids,5).map(function(id){
      if(freshMap[id])return freshMap[id];
      var stale=previousMap[id];if(!stale)return null;
      // P1-10: 이번 라운드엔 새로 못 받아와 이전 스냅샷을 재사용하는 것이므로, 라벨을
      // fresh-complete로 그대로 두지 않고 stale임을 명시적으로 다시 표기한다(항목 수는 유지).
      return Core.annotateLorebookSnapshot(stale,catalogEntryFor(id),{fresh:false,fetchedAt:stale.fetchedAt||''})||stale;
    }).filter(Boolean);
  }

  function plotLabel(plot){
    if(plot&&plot.name)return String(plot.name);
    if(plot&&Array.isArray(plot.characters)&&plot.characters[0])return String(plot.characters[0].name||'현재 채팅방');
    return '현재 채팅방';
  }
  async function loadRoomSources(roomId,force,knownPersona){
    var rt=roomRuntime(roomId);
    if(rt.loading&&!(force&&!rt.loadingForce))return rt.loading;
    if(!force&&rt.sources&&now()-rt.loadedAt<5*60*1000)return rt.sources;
    var revision=(rt.loadRevision||0)+1;rt.loadRevision=revision;rt.loadingForce=Boolean(force);
    var task=(async function(){
      if(!authHeaders.authorization)await waitForAuth(9000);
      var plotId=currentPlot(roomId);if(!plotId){plotId=performancePlot(roomId);if(plotId){rt.plotId=plotId;runtime.lastPlotId=plotId;}}
      if(!plotId)throw new Error('플롯 ID를 아직 감지하지 못했습니다. 유저 페르소나 메뉴를 한 번 열거나 메시지를 한 번 보내 주세요.');
      var results=await Promise.allSettled([fetchPlot(plotId),knownPersona!==undefined?Promise.resolve(knownPersona):fetchPersona(plotId,roomId),fetchCatalog(force)]);
      var plot=results[0].status==='fulfilled'?results[0].value:null,persona=results[1].status==='fulfilled'?results[1].value:null,catalog=results[2].status==='fulfilled'?results[2].value:(runtime.catalog||[]);
      var profileState=await ensureActiveProfile(roomId,persona),identity=profileState.identity;
      var savedResult=await rpc('getRoom',Object.assign({roomId:roomId},profilePayload(identity))).catch(function(){return null;}),saved=savedResult&&savedResult.room||null;
      var connectedIds=Core.extractLorebookIds(plot),selectedIds=Core.normalizeLorebookSelection(saved&&saved.selectedLorebookIds||[],5);if(!selectedIds.length)selectedIds=connectedIds.slice(0,5);
      var loaded={books:[],errors:[]};if(selectedIds.length)loaded=await fetchLorebooks(selectedIds,force);
      var snapshots=mergeLorebookSnapshots(selectedIds,loaded.books,saved&&saved.lorebookSnapshots||[]);
      var sources={characterPrompt:Core.formatCharacterPrompt(plot)||String(saved&&saved.characterPrompt||''),userPersona:Core.formatPersona(persona)||String(saved&&saved.userPersona||''),lorebookSnapshots:snapshots};
      if(revision!==rt.loadRevision)return rt.sources||sources;
      rt.plotId=plotId;rt.label=plot?plotLabel(plot):String(saved&&saved.label||'현재 채팅방');rt.sources=sources;rt.loadedAt=now();rt.configured=snapshots.length===selectedIds.length;rt.connectedLorebookIds=connectedIds;
      runtime.catalog=catalog;runtime.catalogAt=now();
      await rpc('saveSources',Object.assign({roomId:roomId,plotId:plotId,label:rt.label,characterPrompt:sources.characterPrompt,userPersona:sources.userPersona,lorebookSnapshots:snapshots,selectedLorebookIds:selectedIds,catalogComplete:runtime.catalogComplete},profilePayload(identity)));
      if(revision!==rt.loadRevision)return rt.sources||sources;
      await rpc('updateContext',Object.assign({roomId:roomId,plotId:plotId,label:rt.label,lorebooks:catalog,catalogComplete:runtime.catalogComplete,connectedLorebookIds:connectedIds,sources:sources,authReady:Boolean(authHeaders.authorization)},profilePayload(identity))).catch(function(){});
      if(!runtime.catalogComplete)showToast('로어북 목록을 끝까지 확인하지 못했습니다. 목록을 다시 불러오세요.',true);
      if(loaded.errors.length){
        var reasonText=loaded.errors.map(function(e){return e.id+': '+e.error;}).join(' / ');
        showToast('선택한 로어북 '+loaded.errors.length+'개를 읽지 못했습니다 — '+reasonText,true);
      }
      return sources;
    })();
    rt.loading=task;
    try{return await task;}finally{if(revision===rt.loadRevision){rt.loading=null;rt.loadingForce=false;}}
  }

  async function recoverActiveProposals(roomId,identity){
    var recovered=await rpc('getRecoveryJobs',Object.assign({roomId:roomId},profilePayload(identity))).catch(function(){return {jobs:[]};});
    var jobs=recovered&&Array.isArray(recovered.jobs)?recovered.jobs:[];
    for(var i=0;i<jobs.length;i++){
      var proposal=jobs[i];
      if(!proposal.messageId||!proposal.candidateId){await rpc('discardProposal',Object.assign({roomId:roomId,turnId:proposal.turnId,slot:proposal.slot},profilePayload(identity))).catch(function(){});continue;}
      var url='https://api.zeta-ai.io/v1/rooms/'+encodeURIComponent(roomId)+'/messages/'+encodeURIComponent(proposal.messageId)+'/candidates/'+encodeURIComponent(proposal.candidateId);
      try{
        var current=await zetaFetch('GET',url,undefined,0,10000);var actual=Core.flattenEditedResponse(current)||String(proposal.originalAssistant||'');
        var applied=Core.normalizeSpace(actual)!==Core.normalizeSpace(proposal.originalAssistant||'');
        await rpc('stageTurn',Object.assign({roomId:roomId,turnId:proposal.turnId,jobRevision:proposal.jobRevision||0,applied:applied,finalReply:actual,error:applied?'':'복구 시 제타 원본 유지'},profilePayload(identity)),90000);
      }catch(error){
        if(error&&error.status===404)await rpc('discardProposal',Object.assign({roomId:roomId,turnId:proposal.turnId,slot:proposal.slot},profilePayload(identity))).catch(function(){});
      }
    }
  }

  function primeHistoryFromApi(roomId){
    var rt=roomRuntime(roomId);var t=now();
    if(rt.historyImported)return Promise.resolve((rt.historyApiPairs||[]).length);
    if(rt.historyApiFetchPromise)return rt.historyApiFetchPromise;
    if(t-(rt.historyApiFetchAt||0)<15000)return Promise.resolve((rt.historyApiPairs||[]).length);
    rt.historyApiFetchAt=t;
    rt.historyApiFetchPromise=(async function(){
      if(!authHeaders.authorization)await waitForAuth(9000);
      if(!authHeaders.authorization)return (rt.historyApiPairs||[]).length;
      var base='https://api.zeta-ai.io/v1/rooms/'+encodeURIComponent(roomId)+'/messages';
      var urls=[base+'?limit=30',base];
      for(var i=0;i<urls.length;i++){
        try{
          var payload=await zetaFetch('GET',urls[i],undefined,0,10000);
          captureHistoryPayload(urls[i],payload,true);
          if((rt.historyApiPairs||[]).length>=10)break;
        }catch(error){
          if(error&&error.status!==400&&error.status!==404)break;
        }
      }
      return (rt.historyApiPairs||[]).length;
    })().finally(function(){rt.historyApiFetchPromise=null;});
    return rt.historyApiFetchPromise;
  }

  function captureHistoryPayload(url,payload,suppressSchedule){
    var ids=Core.discoverIdsFromUrl(url);var roomId=ids.roomId||currentRoomId();
    if(!roomId||!/\/v1\/rooms\/[^/]+\/messages(?:[/?#]|$)/i.test(String(url||''))||Core.isStreamEndpoint(url,'POST'))return 0;
    var pairs=Core.extractHistoryPairsFromPayload(payload,10);if(!pairs.length)return 0;
    var rt=roomRuntime(roomId);rt.historyApiPairs=Core.normalizeHistoryPairs((rt.historyApiPairs||[]).concat(pairs),10);
    if(!suppressSchedule&&currentRoomId()===roomId){var identity=rt.profile||Core.extractPersonaIdentity(null);scheduleInitialHistoryImport(roomId,identity);}
    return rt.historyApiPairs.length;
  }

  function capturePersonaPayload(url,payload){
    if(!/user-personas\/selected(?:[/?#]|$)/i.test(String(url||''))||!payload)return false;
    var ids=Core.discoverIdsFromUrl(url);var roomId=ids.roomId||currentRoomId();if(!roomId)return false;
    var rt=roomRuntime(roomId);var identity=Core.extractPersonaIdentity(payload);var changed=!rt.profile||rt.profile.profileKey!==identity.profileKey;
    rt.profile=identity;if(changed){rt.sources=null;rt.loadedAt=0;rt.configured=false;}
    loadRoomSources(roomId,true,payload).catch(function(){});
    return true;
  }

  function collectConfirmedHistory(limit,diag){
    var selector='[data-message-id],[data-message-uuid],[data-testid*="message"],[data-role="user"],[data-role="assistant"],[data-author],[class*="message"],[class*="bubble"],article,[role="listitem"]';
    var nodes=Array.from(document.querySelectorAll(selector));
    var records=[],seen=new Set();var roleHits=0;
    nodes.forEach(function(node,index){
      var root=node.closest('[data-message-id],[data-message-uuid],[data-testid*="message"],[data-role],[data-author],[class*="bubble"],article,[role="listitem"]')||node;
      var text=String(root.innerText||root.textContent||'').trim();if(!text||text.length>50000)return;
      var marker=[root.getAttribute('data-role'),root.getAttribute('data-author'),root.getAttribute('data-testid'),root.getAttribute('aria-label'),root.className].join(' ').toLowerCase();
      var role=/user|사용자|self-end|bubble-user|message-user|from-user/.test(marker)?'user':(/assistant|character|캐릭터|bot|bubble-character|message-character|from-character/.test(marker)?'assistant':'');
      if(!role)return;
      roleHits++;
      var messageId=String(root.getAttribute('data-message-id')||root.getAttribute('data-message-uuid')||'');
      var candidateId=String(root.getAttribute('data-candidate-id')||root.getAttribute('data-candidate-uuid')||'');
      var key=messageId||candidateId||role+'|'+Core.stableFingerprint(text);
      if(seen.has(key))return;seen.add(key);
      records.push({role:role,text:text,messageId:messageId,candidateId:candidateId,order:index});
    });
    var pairs=[],pendingUser=null;
    records.forEach(function(record){
      if(record.role==='user'){pendingUser=record;return;}
      if(record.role==='assistant'&&pendingUser){pairs.push({userText:pendingUser.text,assistantText:record.text,messageId:record.messageId,candidateId:record.candidateId,order:record.order});pendingUser=null;}
    });
    var roomId=currentRoomId();var apiPairs=roomId?(roomRuntime(roomId).historyApiPairs||[]):[];
    // P1-17: 30초 뒤에도 못 찾았을 때 "왜" 못 찾았는지(화면에서 후보조차 0개였는지, 역할 인식만
    // 실패했는지, 아니면 짝짓기만 실패했는지) 구분할 수 있도록 진단 정보를 함께 남긴다.
    if(diag){diag.domCandidates=nodes.length;diag.roleMatched=roleHits;diag.pairedFromDom=pairs.length;diag.apiPairs=apiPairs.length;}
    return Core.normalizeHistoryPairs(apiPairs.concat(pairs),limit||10);
  }

  async function importInitialHistory(roomId,identity,finalAttempt){
    var rt=roomRuntime(roomId);if(rt.historyImported)return {imported:0,total:(rt.historyImportPairs||[]).length,done:true};
    if(rt.historyImportRunning)return {imported:0,total:(rt.historyImportPairs||[]).length,busy:true};
    var diag={};var found=collectConfirmedHistory(10,diag);
    rt.historyImportPairs=Core.normalizeHistoryPairs((rt.historyImportPairs||[]).concat(found),10);
    var pairs=rt.historyImportPairs;
    if(!pairs.length){if(finalAttempt)return {imported:0,total:0,final:true,diag:diag};return {imported:0,total:0,diag:diag};}
    rt.historyImportRunning=true;
    try{
      var result=await rpc('importBaselineTurns',Object.assign({roomId:roomId,pairs:pairs},profilePayload(identity)),30000);
      if(pairs.length>=10||finalAttempt===true)rt.historyImported=true;
      return Object.assign({imported:0,total:pairs.length,done:rt.historyImported,diag:diag},result||{});
    }finally{rt.historyImportRunning=false;}
  }

  function clearHistoryImportWatch(rt){
    (rt.historyImportTimers||[]).forEach(function(timer){clearTimeout(timer);});rt.historyImportTimers=[];
    if(rt.historyObserver){try{rt.historyObserver.disconnect();}catch{}rt.historyObserver=null;}
  }

  function scheduleInitialHistoryImport(roomId,identity){
    var rt=roomRuntime(roomId);if(rt.historyImported)return;
    clearHistoryImportWatch(rt);rt.historyImportStartedAt=now();
    primeHistoryFromApi(roomId).then(function(){if(currentRoomId()===roomId)importInitialHistory(roomId,identity,false).catch(function(){});}).catch(function(){});
    var finished=false;
    async function attempt(finalAttempt){
      if(finished||rt.historyImported||currentRoomId()!==roomId)return;
      var result=await importInitialHistory(roomId,identity,finalAttempt===true).catch(function(){return null;});
      var total=result?Number(result.total)||0:0;
      if(total>=10||(finalAttempt===true&&total>0)){
        finished=true;clearHistoryImportWatch(rt);
        showToast('기존 대화 '+total+'턴 가져옴'+(result&&Number(result.imported)<total?' · 중복 제외 '+Number(result.imported)+'턴 신규 저장':''),false);
      }else if(finalAttempt===true&&total===0){
        clearHistoryImportWatch(rt);
        // P1-18: 대화가 아직 없을 때(첫 메시지 전)도 뜨던 빨간 경고 토스트가 사용자 경험을 거슬리게
        // 해서 화면 알림은 없애고, 콘솔에만 진단 정보를 조용히 남긴다. 5초 뒤 자동 재시도는 유지.
        var diag=result&&result.diag||{};
        if(typeof console!=='undefined'&&console.debug)console.debug('[ZMB] 기존 대화를 아직 찾지 못함','화면 후보',diag.domCandidates||0,'역할 인식',diag.roleMatched||0,'짝지어짐',diag.pairedFromDom||0,'인증',Boolean(authHeaders.authorization));
        rt.historyImportTimers.push(setTimeout(function(){scheduleInitialHistoryImport(roomId,identity);},5000));
      }
    }
    [0,400,1000,2200,5000,9000,15000,22000].forEach(function(delay){rt.historyImportTimers.push(setTimeout(function(){attempt(false);},delay));});
    if(typeof MutationObserver!=='undefined'&&document.body){
      var mutationTimer=null;
      rt.historyObserver=new MutationObserver(function(){if(mutationTimer)clearTimeout(mutationTimer);mutationTimer=setTimeout(function(){attempt(false);},120);});
      rt.historyObserver.observe(document.body,{childList:true,subtree:true,characterData:true});
    }
    rt.historyImportTimers.push(setTimeout(function(){attempt(true);},30000));
  }

  function clearProfileRefresh(rt){(rt.profileRefreshTimers||[]).forEach(function(timer){clearTimeout(timer);});rt.profileRefreshTimers=[];}
  function scheduleProfileRefresh(roomId){
    var rt=roomRuntime(roomId);clearProfileRefresh(rt);
    async function attempt(){
      if(rt.profileRefreshRunning||currentRoomId()!==roomId)return;
      rt.profileRefreshRunning=true;
      try{
        var before=rt.profile&&rt.profile.profileKey||'';
        var state=await ensureActiveProfile(roomId);
        if(state&&state.persona){await loadRoomSources(roomId,true,state.persona).catch(function(){});if(!before||before!==state.identity.profileKey)showToast('유저 프로필을 확인해 적용했습니다: '+state.identity.label,false);}
      }catch{}finally{rt.profileRefreshRunning=false;}
    }
    [0,500,1500,3500,7000,12000,20000].forEach(function(delay){rt.profileRefreshTimers.push(setTimeout(attempt,delay));});
  }

  async function activateRoom(roomId,openIfMissing){
    runtime.currentRoomId=roomId;var rt=roomRuntime(roomId);
    try{
      var profileState=await ensureActiveProfile(roomId);
      var status=await rpc('status',Object.assign({roomId:roomId},profilePayload(profileState.identity)));
      scheduleInitialHistoryImport(roomId,profileState.identity);
      scheduleProfileRefresh(roomId);
      if(!status.configured||!status.roomConfigured){if(openIfMissing!==false)await openSettings(false);return;}
      await loadRoomSources(roomId,false,profileState.persona);
      await recoverActiveProposals(roomId,profileState.identity);
      rt.configured=true;
    }catch(error){if(openIfMissing!==false)showToast(error.message,true);}
  }

  async function onSettingsSaved(payload){
    var roomId=payload.roomId||currentRoomId();var rt=roomRuntime(roomId);rt.configured=true;
    try{
      var ids=Core.normalizeLorebookSelection(payload.selectedLorebookIds,5);
      if(ids.length){
        var loaded=await fetchLorebooks(ids,true);
        var snapshots=mergeLorebookSnapshots(ids,loaded.books,rt.sources&&rt.sources.lorebookSnapshots||[]);
        rt.sources=rt.sources||{};rt.sources.lorebookSnapshots=snapshots;rt.loadedAt=now();
        var identity=rt.profile||Core.extractPersonaIdentity(null);
        await rpc('saveSources',Object.assign({roomId:roomId,plotId:currentPlot(roomId),label:rt.label||'',lorebookSnapshots:snapshots,selectedLorebookIds:ids},profilePayload(identity)));
        if(loaded.errors.length)showToast('설정은 저장됐지만 로어북 '+loaded.errors.length+'개 원문 읽기에 실패했습니다.',true);
      }else{
        // P1-08: 로어북을 전부 해제했을 때도 런타임 캐시(rt.sources.lorebookSnapshots)에 이전 선택이
        // 남아있으면 다음 processTurn까지 옛 로어북 원문이 계속 쓰인다. 즉시 비우고 빈 선택을 저장한다.
        rt.sources=rt.sources||{};rt.sources.lorebookSnapshots=[];rt.loadedAt=now();
        var identityCleared=rt.profile||Core.extractPersonaIdentity(null);
        await rpc('saveSources',Object.assign({roomId:roomId,plotId:currentPlot(roomId),label:rt.label||'',lorebookSnapshots:[],selectedLorebookIds:[]},profilePayload(identityCleared)));
      }
    }catch(error){showToast('설정은 저장됐지만 로어북 원문 읽기 실패: '+error.message,true);}
    var savedIdentity=rt.profile||Core.extractPersonaIdentity(null);scheduleInitialHistoryImport(roomId,savedIdentity);scheduleProfileRefresh(roomId);
  }

  function parseRequestBody(body){
    if(typeof body==='string')return Core.safeJsonParse(body,null);
    return null;
  }
  function findDeepString(value,keyPattern,depth){
    if(!value||typeof value!=='object'||(depth||0)>5)return '';
    var found='';
    Object.keys(value).some(function(key){
      var item=value[key];
      if(keyPattern.test(String(key))&&(typeof item==='string'||typeof item==='number')){found=String(item);return true;}
      if(item&&typeof item==='object'){found=findDeepString(item,keyPattern,(depth||0)+1);if(found)return true;}
      return false;
    });
    return found;
  }
  function streamRequestInfo(parsed){
    var body=parsed&&typeof parsed==='object'?parsed:{};
    var text=typeof body.text==='string'?body.text:(typeof body.content==='string'?body.content:'');
    var mode=[body.type,body.mode,body.action,body.reason].map(function(v){return String(v||'');}).join(' ');
    var reroll=body.reroll===true||body.retry===true||body.regenerate===true||/(reroll|retry|regenerate|re-roll)/i.test(mode);
    var explicitNewTurn=body.newMessage===true||body.newTurn===true||/(new[-_ ]?(?:message|turn)|send[-_ ]?message|user[-_ ]?message|create[-_ ]?message)/i.test(mode);
    var selectedCandidateId=findDeepString(body,/(?:^|_)(?:selected|active|parent|previous)?_?candidate_?id$/i,0);
    return {text:text,isNewUserTurn:Boolean(String(text||'').trim())&&!reroll,explicitNewTurn:explicitNewTurn,selectedCandidateId:selectedCandidateId};
  }
  function visiblePendingCandidateId(pending){
    var bundle=pending&&typeof pending==='object'?pending:null;if(!bundle||!Array.isArray(bundle.candidates))return '';
    var nodes=document.querySelectorAll('article,[role="article"],[role="listitem"],[data-message-id],[class*="message"],[class*="bubble"],p,section');
    var bestId='';var bestScore=Infinity;
    bundle.candidates.forEach(function(candidate){
      var target=Core.normalizeSpace(candidate&&candidate.finalAssistant||'');if(!target)return;
      var marker=target.slice(0,Math.min(100,target.length));
      for(var i=Math.max(0,nodes.length-320);i<nodes.length;i++){
        var el=nodes[i];if(!el||!el.isConnected||el.id===VAULT_ID||(el.closest&&el.closest('#'+VAULT_ID)))continue;
        if(el.isContentEditable||/^(SCRIPT|STYLE|TEXTAREA|INPUT|BUTTON)$/.test(el.tagName))continue;
        var text=Core.normalizeSpace(el.textContent||'');if(!text)continue;
        var exact=text===target;var contains=!exact&&marker.length>30&&text.indexOf(marker)!==-1;
        if(!exact&&!contains)continue;
        var score=Math.abs(text.length-target.length)+(el.childElementCount||0)*20+(contains?150:0);
        if(score<bestScore){bestScore=score;bestId=String(candidate.candidateId||'');}
      }
    });
    return bestId;
  }
  function scheduleUserTurnStart(meta,info){
    if(!info||!info.isNewUserTurn)return;
    var roomId=Core.discoverIdsFromUrl(meta.url).roomId||currentRoomId();if(!roomId)return;
    var rt=roomRuntime(roomId);
    // 다음 유저 메시지는 직전 답변을 기억으로 확정하는 경계다. 여기서 직전 답변 처리 작업을
    // 취소하면 화면에는 답변이 있었는데 pending 후보가 생기지 않아 기억이 한 턴 빠질 수 있다.
    // 따라서 이미 등록된 답변 작업을 순서대로 기다린 뒤 확정한다. 삭제·수정·새 리롤은
    // 각자의 경로에서 message job을 직접 취소하므로 느린 옛 후보만 계속 붙잡는 일은 없다.
    var waitFor=rt.aiQueue||Promise.resolve();
    rt.aiQueue=waitFor.catch(function(){return null;}).then(async function(){
      var profileState=await ensureActiveProfile(roomId);var identity=profileState.identity;
      var pendingResult=await rpc('getPendingTurn',Object.assign({roomId:roomId},profilePayload(identity))).catch(function(){return null;});
      var pending=pendingResult&&pendingResult.pendingTurn||null;if(!pending)return;
      var sameUserText=Boolean(Core.normalizeSpace(info.text||''))&&Core.normalizeSpace(info.text||'')===Core.normalizeSpace(pending.userText||'');
      // 일부 리롤 요청은 reroll 플래그 없이 직전 유저 문장을 다시 보낸다. 이 경우 다음 턴으로 오인해 확정하지 않는다.
      if(sameUserText&&!info.explicitNewTurn)return;
      var selected=String(info.selectedCandidateId||'');
      if(!selected||!pending.candidates.some(function(item){return String(item.candidateId||'')===selected;}))selected=visiblePendingCandidateId(pending);
      if(!selected)selected=String(pending.selectedCandidateId||'');
      var finalized=await rpc('finalizePendingTurn',Object.assign({roomId:roomId,selectedCandidateId:selected},profilePayload(identity)),90000);
      if(finalized&&finalized.summaryError)showToast('답변은 확정됐지만 장기기억 요약 실패: '+finalized.summaryError,true);
      else if(finalized&&finalized.memoryStored&&!finalized.summaryAdded)showToast('이전 답변을 기억에 확정했습니다.',false);
    }).catch(function(error){showToast('이전 답변 확정 실패: '+error.message,true);});
  }
  function scheduleCompletedReply(meta,userText,responseText,settleDelayMs){
    var roomId=Core.discoverIdsFromUrl(meta.url).roomId||currentRoomId();
    if(!roomId)return;
    var rt=roomRuntime(roomId);
    // P0-01: 새 답변이 도착했으므로 아직 끝나지 않은 이전 AI 작업은 선점 취소하고 이 작업을 새로 올린다.
    // P1-15: startAiJob 호출과 aiQueue 등록은 반드시 "응답이 실제로 도착한 시점"에 동기적으로 해야
    // 한다. 예전엔 XHR 경로에서 이 호출 자체를 setTimeout(60)으로 미뤘는데, 그 60ms 사이에 사용자가
    // 다음 턴을 시작하면 scheduleUserTurnStart(직전 답변 확정)가 먼저 큐에 들어가 버려 "직전 답변
    // 확정이 현재 답변 처리보다 먼저 큐에 들어간다"는 순서가 실제 발생 순서와 어긋날 수 있었다.
    // DOM이 안정될 시간을 벌기 위한 지연 자체는 필요하므로 없애지 않고, 큐 등록 뒤 작업 본문
    // 안에서 기다리도록 옮겨서 큐 순서만큼은 실제 이벤트 발생 순서를 따르게 한다.
    var preEnvelope=Core.extractReplyEnvelope(responseText);
    var job=startAiJob(rt,{messageId:preEnvelope.messageId,candidateId:preEnvelope.candidateId});
    rt.aiQueue=(rt.aiQueue||Promise.resolve()).then(async function(){
      if(settleDelayMs)await sleep(settleDelayMs);
      if(job.isStale())return null;
      return handleCompletedReply(meta,userText,responseText,job,preEnvelope);
    }).catch(function(error){if(!job.isStale())showToast('자동 처리 대기열 오류: '+error.message,true);}).finally(function(){finishAiJob(rt,job);});
  }

  async function saveFinalReply(roomId,envelope,revised){
    if(!envelope.messageId||!envelope.candidateId)throw new Error('답변 ID를 찾지 못했습니다.');
    var rt=roomRuntime(roomId);rt.editSequence=rt.editSequence||{};
    var sequenceKey=envelope.messageId+'|'+envelope.candidateId;
    var sequence=(rt.editSequence[sequenceKey]||0)+1;rt.editSequence[sequenceKey]=sequence;var editKeys=Object.keys(rt.editSequence);if(editKeys.length>120)editKeys.slice(0,editKeys.length-80).forEach(function(key){delete rt.editSequence[key];});
    var url='https://api.zeta-ai.io/v1/rooms/'+encodeURIComponent(roomId)+'/messages/'+encodeURIComponent(envelope.messageId)+'/candidates/'+encodeURIComponent(envelope.candidateId);
    try{
      var edited=await zetaFetch('PUT',url,{requestId:envelope.requestId||Core.uuid(),text:revised},0,20000);
      if(rt.editSequence[sequenceKey]!==sequence)throw new Error('더 최신 수정 요청이 있어 오래된 결과를 폐기했습니다.');
      var returnedText=Core.flattenEditedResponse(edited);
      if(returnedText)return returnedText;
      var confirmed=await zetaFetch('GET',url,undefined,0,10000);
      var confirmedText=Core.flattenEditedResponse(confirmed);
      if(!confirmedText)throw new Error('제타 서버의 최종 저장 내용을 확인하지 못했습니다.');
      return confirmedText;
    }catch(error){
      if(rt.editSequence[sequenceKey]!==sequence)throw error;
      try{
        var verified=await zetaFetch('GET',url,undefined,0,10000);
        var actual=Core.flattenEditedResponse(verified);
        if(Core.normalizeSpace(actual)===Core.normalizeSpace(revised))return actual||revised;
      }catch{}
      throw error;
    }
  }

  async function handleCompletedReply(meta,userText,responseText,job,preEnvelope){
    var roomId=Core.discoverIdsFromUrl(meta.url).roomId||currentRoomId();if(!roomId)return;
    var envelope=preEnvelope&&preEnvelope.text?preEnvelope:Core.extractReplyEnvelope(responseText);if(!envelope.text)return;
    var key=[roomId,envelope.messageId,envelope.candidateId,envelope.requestId,envelope.text.slice(0,80)].join('|');
    var rt=roomRuntime(roomId);rt.replyState=rt.replyState||{};
    var prevEntry=rt.replyState[key];
    // P0-02: boolean 대신 상태 전이로 관리한다.
    //  - processing/staged 상태면 이미 진행 중이거나 끝난 것이므로 다시 시작하지 않는다.
    //  - failed-final(복구 불가능한 오류)이면 재시도하지 않는다.
    //  - failed-retryable(시간 초과 등 일시적 오류)이거나 처음 보는 건이면 진행한다.
    if(prevEntry&&(prevEntry.state==='processing'||prevEntry.state==='staged'||prevEntry.state==='failed-final'))return;
    var attempts=(prevEntry&&prevEntry.attempts||0)+1;
    rt.replyState[key]={state:'processing',updatedAt:now(),attempts:attempts};
    var signal=job&&job.signal;
    var profileState=await ensureActiveProfile(roomId);var identity=profileState.identity;
    var status;
    try{status=await rpc('status',{roomId:roomId,profileKey:identity.profileKey,profileLabel:identity.label,personaId:identity.personaId,profileIdentitySource:identity.source},undefined,signal);}
    catch(error){rt.replyState[key]={state:'failed-retryable',updatedAt:now(),attempts:attempts,error:error&&error.message};return;}
    if(!status.configured||!status.roomConfigured)await openSettings(false);
    try{
      var sources={};var sourceLoadError='';
      try{sources=await loadRoomSources(roomId,false,profileState.persona);}catch(sourceError){sourceLoadError=sourceError&&sourceError.message?sourceError.message:String(sourceError);}
      if(job&&job.isStale()){rt.replyState[key]={state:'failed-retryable',updatedAt:now(),attempts:attempts,error:'취소됨(새 턴 시작)'};return;}
      var result=await rpc('processTurn',{
        roomId:roomId,plotId:currentPlot(roomId),turnId:Core.uuid(),userText:userText,originalReply:envelope.text,
        requestId:envelope.requestId,messageId:envelope.messageId,candidateId:envelope.candidateId,jobRevision:job&&job.revision||0,sources:sources,sourceLoadError:sourceLoadError,
        profileKey:identity.profileKey,profileLabel:identity.label,personaId:identity.personaId,profileIdentitySource:identity.source
      },90000,signal);
      var saved=true;var finalReply=envelope.text;var editError='';var optimistic=false;
      if(result&&result.revisedReply&&result.revisedReply.trim()!==envelope.text.trim()){
        var revised=result.revisedReply.trim();
        if(status.fastOutput!==false)optimistic=patchVisibleReply(envelope.text,revised,envelope.messageId,envelope.candidateId);
        try{finalReply=await saveFinalReply(roomId,envelope,revised);if(!optimistic)patchVisibleReply(envelope.text,finalReply,envelope.messageId,envelope.candidateId);else patchVisibleReply(revised,finalReply,envelope.messageId,envelope.candidateId);}
        catch(error){saved=false;editError=error.message;finalReply=envelope.text;if(optimistic)patchVisibleReply(revised,envelope.text,envelope.messageId,envelope.candidateId);showToast('수정본 저장을 확인하지 못해 원본을 유지했습니다: '+error.message,true);}
      }else if(result&&result.error){saved=false;editError=result.error;showToast('자동 검수 실패로 제타 원본을 유지했습니다: '+result.error,true);}
      if(result&&result.warning)showToast('2차 검증 경고: '+result.warning+' · 안전한 이전 결과를 유지했습니다.',true);
      if(result&&result.turnId){
        var staged=await rpc('stageTurn',{
          roomId:roomId,turnId:result.turnId,jobRevision:job&&job.revision||0,applied:saved,finalReply:finalReply,error:editError,
          profileKey:identity.profileKey,profileLabel:identity.label,personaId:identity.personaId,profileIdentitySource:identity.source
        },90000,signal);
        if(!staged||(!staged.pendingStored&&!staged.noMemoryStored))throw new Error('답변 기억의 선택 대기 저장이 확인되지 않았습니다.');
        if(staged.pendingStored&&!status.silent)showToast('현재 답변은 선택 대기 중 · 다음 메시지를 보내면 기억에 확정됩니다.',false);
      }
      rt.replyState[key]={state:'staged',updatedAt:now(),attempts:attempts};
    }catch(error){
      // 시간 초과/취소/일시적 RPC 오류는 재시도 가능으로 남겨 다음 기회에 다시 시도할 수 있게 한다.
      var retryable=/시간 초과|취소되었습니다|연결 시간 초과/.test(error&&error.message||'');
      rt.replyState[key]={state:retryable?'failed-retryable':'failed-final',updatedAt:now(),attempts:attempts,error:error&&error.message};
      if(!(job&&job.isStale()))showToast('자동 고능화 실패: '+error.message,true);
    }
    var stateKeys=Object.keys(rt.replyState);
    if(stateKeys.length>200)stateKeys.slice(0,stateKeys.length-150).forEach(function(oldKey){delete rt.replyState[oldKey];});
  }

  function patchVisibleReply(original,revised,messageId,candidateId){
    var targetNorm=Core.normalizeSpace(original);var revisedNorm=Core.normalizeSpace(revised);
    if(!targetNorm||!revisedNorm)return false;

    function escapeAttr(value){
      if(window.CSS&&typeof window.CSS.escape==='function')return window.CSS.escape(String(value||''));
      return String(value||'').replace(/["\\]/g,'\\$&');
    }
    function inspect(nodes,startAt){
      var best=null;var bestScore=Infinity;
      for(var i=Math.max(0,startAt||0);i<nodes.length;i++){
        var el=nodes[i];if(!el||!el.isConnected)continue;
        if(el.id===VAULT_ID||(el.closest&&el.closest('#'+VAULT_ID)))continue;
        if(el.isContentEditable||/^(SCRIPT|STYLE|TEXTAREA|INPUT|BUTTON)$/.test(el.tagName))continue;
        // 여러 메시지를 감싼 상위 컨테이너는 절대 통째로 바꾸지 않는다.
        if(el.childElementCount!==0)continue;
        var text=Core.normalizeSpace(el.textContent||'');
        if(!text||text===revisedNorm||text!==targetNorm)continue;
        var score=(el.childElementCount||0)*18+Math.abs((el.textContent||'').length-original.length);
        if(score<bestScore){best=el;bestScore=score;}
      }
      return best;
    }
    function descendants(root){
      if(!root)return [];
      var out=[root],nested=root.querySelectorAll?root.querySelectorAll('p,div,span,section,article,[class*="text"],[class*="content"]'):[];
      for(var i=Math.max(0,nested.length-100);i<nested.length;i++)out.push(nested[i]);
      return out;
    }
    function find(){
      var targeted=[];var selectors=[];
      if(messageId){
        var mid=escapeAttr(messageId);
        selectors.push('[data-message-id="'+mid+'"]','[data-message-uuid="'+mid+'"]');
      }
      if(candidateId){
        var cid=escapeAttr(candidateId);
        selectors.push('[data-candidate-id="'+cid+'"]','[data-candidate-uuid="'+cid+'"]');
      }
      selectors.forEach(function(selector){
        var roots=[];try{roots=document.querySelectorAll(selector);}catch{roots=[];}
        for(var i=0;i<roots.length;i++)targeted=targeted.concat(descendants(roots[i]));
      });
      var found=inspect(targeted,0);if(found)return found;
      var semantic=document.querySelectorAll('article,[role="article"],[role="listitem"],[data-message-id],[class*="message"],[class*="bubble"],p');
      found=inspect(semantic,Math.max(0,semantic.length-160));if(found)return found;
      var fallback=document.querySelectorAll('div,span,p,section,article');
      return inspect(fallback,Math.max(0,fallback.length-220));
    }
    function scrollParent(el){
      for(var node=el&&el.parentElement;node&&node!==document.body;node=node.parentElement){
        var style;try{style=getComputedStyle(node);}catch{style=null;}
        if(style&&/(auto|scroll)/.test(style.overflowY||'')&&node.scrollHeight>node.clientHeight+8)return node;
      }
      return document.scrollingElement||document.documentElement;
    }
    function apply(){
      var el=find();if(!el)return false;
      var scroller=scrollParent(el);var top=scroller&&scroller.scrollTop||0;
      var nearBottom=!scroller||scroller.scrollHeight-scroller.clientHeight-top<90;
      if(Core.normalizeSpace(el.textContent||'')===revisedNorm)return true;
      el.textContent=revised;
      if(scroller&&!nearBottom){
        requestAnimationFrame(function(){scroller.scrollTop=top;});
        setTimeout(function(){scroller.scrollTop=top;},80);
      }
      return true;
    }

    var patched=apply();
    // React가 직후 한 번 원문을 복원하는 경우만 한 차례 다시 확인한다.
    setTimeout(apply,240);
    return patched;
  }

  function deletedMessageDescriptor(url){
    var match=String(url||'').match(/\/rooms\/([^/?#]+)\/messages\/([^/?#]+)(?:\/candidates\/([^/?#]+))?/i);
    return match?{roomId:decodeURIComponent(match[1]),messageId:decodeURIComponent(match[2]),candidateId:match[3]?decodeURIComponent(match[3]):''}:null;
  }
  function scheduleConfirmedDelete(url){
    var deleted=deletedMessageDescriptor(url);if(!deleted)return;
    var rt=roomRuntime(deleted.roomId);
    abortMessageJobs(rt,deleted.messageId,deleted.candidateId,'deleted');
    rt.eventQueue=(rt.eventQueue||Promise.resolve()).then(async function(){
      var profileState=await ensureActiveProfile(deleted.roomId);
      var result=await rpc('invalidateDeletedMessage',Object.assign(deleted,profilePayload(profileState.identity)));
      // P1-12: archiveRaw를 꺼둔 상태라 원문이 이미 정리(요약 후 삭제)된 오래된 턴이면
      // 개별 삭제 추적이 불가능하다는 것을 core.js/vault.js가 archived:true로 알려준다.
      if(result&&result.result&&result.result.archived)showToast('이 답변은 이미 요약되어 정리된 오래된 기억이라 개별 삭제 추적은 되지 않습니다.',false);
    }).catch(function(error){showToast('삭제 동기화 실패: '+error.message,true);});
  }
  function editedReplyDescriptor(url,body,responseText){
    var target=deletedMessageDescriptor(url);if(!target||!target.candidateId)return null;
    var parsed=parseRequestBody(body);var text=parsed&&typeof parsed.text==='string'?parsed.text:'';
    if(!text&&responseText){var response=Core.safeJsonParse(responseText,null);text=Core.flattenEditedResponse(response);}
    return text?Object.assign(target,{text:text,editedAt:new Date().toISOString()}):null;
  }
  function scheduleConfirmedEdit(url,body,responseText){
    var edited=editedReplyDescriptor(url,body,responseText);if(!edited)return;
    var rt=roomRuntime(edited.roomId);
    abortMessageJobs(rt,edited.messageId,edited.candidateId,'edited');
    rt.eventQueue=(rt.eventQueue||Promise.resolve()).then(async function(){
      var profileState=await ensureActiveProfile(edited.roomId);
      var result=await rpc('syncEditedReply',Object.assign(edited,profilePayload(profileState.identity)));
      if(result&&result.updated)showToast('수정된 답변 기준으로 기억을 다시 맞췄습니다.',false);
      // P1-12: 위와 동일하게, 이미 정리된 오래된 답변을 수정한 경우 추적이 안 됨을 안내한다.
      else if(result&&result.result&&result.result.archived)showToast('이 답변은 이미 요약되어 정리된 오래된 기억이라 수정 내용이 장기기억에 반영되지 않습니다.',false);
    }).catch(function(error){showToast('수정 동기화 실패: '+error.message,true);});
  }

  function safeXhrResponseText(request){
    if(!request)return '';
    try{
      if(request.responseType===''||request.responseType==='text')return String(request.responseText||'');
      if(typeof request.response==='string')return request.response;
      if(request.response&&typeof request.response==='object')return JSON.stringify(request.response);
    }catch{}
    return '';
  }
  async function requestBodyValue(input,init){
    if(init&&init.body!==undefined)return init.body;
    if(typeof Request!=='undefined'&&input instanceof Request){
      try{return await input.clone().text();}catch{return '';}
    }
    return input&&input.body!==undefined?input.body:'';
  }

  function installXhr(){
    var proto=XMLHttpRequest.prototype;originalXhr.open=proto.open;originalXhr.send=proto.send;originalXhr.setRequestHeader=proto.setRequestHeader;
    var key=typeof Symbol==='function'?Symbol('zmbFinalMeta'):'__zmbFinalMeta';
    proto.open=function(method,url){this[key]={method:String(method||'GET').toUpperCase(),url:String(url||''),headers:{}};updateIdsFromUrl(url);return originalXhr.open.apply(this,arguments);};
    proto.setRequestHeader=function(name,value){var m=this[key]||(this[key]={method:'GET',url:'',headers:{}});m.headers[String(name).toLowerCase()]=String(value);if(Core.isZetaApi(m.url))captureHeaders(m.headers);return originalXhr.setRequestHeader.apply(this,arguments);};
    proto.send=function(body){
      var m=this[key]||{method:'GET',url:'',headers:{}};updateIdsFromUrl(m.url);if(Core.isZetaApi(m.url))captureHeaders(m.headers);
      if(Core.isStreamEndpoint(m.url,m.method)){
        var parsed=parseRequestBody(body);var info=streamRequestInfo(parsed);var userText=info.text||'';
        scheduleUserTurnStart(m,info);
        // P1-15: 지연 없이 loadend 시점에 바로 scheduleCompletedReply를 호출해 큐 등록 순서를
        // 실제 응답 도착 순서와 맞춘다. DOM 안정화를 위한 60ms 지연은 함수 내부(큐에 들어간 뒤)로 옮김.
        this.addEventListener('loadend',function(event){var request=event.currentTarget;scheduleCompletedReply(m,userText,safeXhrResponseText(request),60);},{once:true});
      }
      if(m.method==='DELETE')this.addEventListener('loadend',function(event){var request=event.currentTarget;if(request&&request.status>=200&&request.status<300)scheduleConfirmedDelete(m.url);},{once:true});
      if((m.method==='PUT'||m.method==='PATCH')&&deletedMessageDescriptor(m.url))this.addEventListener('loadend',function(event){var request=event.currentTarget;if(request&&request.status>=200&&request.status<300)scheduleConfirmedEdit(m.url,body,safeXhrResponseText(request));},{once:true});
      if(m.method==='GET'&&(/user-personas\/selected(?:[/?#]|$)/i.test(m.url)||/\/v1\/rooms\/[^/]+\/messages(?:[/?#]|$)/i.test(m.url))){
        this.addEventListener('loadend',function(event){
          var request=event.currentTarget;if(!request||request.status<200||request.status>=300)return;
          var raw=safeXhrResponseText(request);var payload=Core.safeJsonParse(raw,null);if(!payload)return;
          capturePersonaPayload(m.url,payload);captureHistoryPayload(m.url,payload);
        },{once:true});
      }
      return originalXhr.send.apply(this,arguments);
    };
  }
  function installFetch(){
    window.fetch=async function(input,init){
      var url=typeof input==='string'?input:(input instanceof URL?input.href:(input&&input.url)||'');
      var method=String(init&&init.method||(input&&input.method)||'GET').toUpperCase();
      var h=Object.assign({},headersObject(input&&input.headers),headersObject(init&&init.headers));updateIdsFromUrl(url);if(Core.isZetaApi(url))captureHeaders(h);
      var bodyPromise=requestBodyValue(input,init);
      var responsePromise=originalFetch(input,init);
      var bodyValue=await bodyPromise;
      var streamInfo=null;
      if(Core.isStreamEndpoint(url,method)){try{streamInfo=streamRequestInfo(parseRequestBody(bodyValue));}catch{streamInfo={text:'',isNewUserTurn:false,explicitNewTurn:false,selectedCandidateId:''};}scheduleUserTurnStart({url:url,method:method,headers:h},streamInfo);}
      var response=await responsePromise;
      if(method==='GET'&&response.ok&&(/user-personas\/selected(?:[/?#]|$)/i.test(url)||/\/v1\/rooms\/[^/]+\/messages(?:[/?#]|$)/i.test(url))){
        response.clone().json().then(function(payload){capturePersonaPayload(url,payload);captureHistoryPayload(url,payload);}).catch(function(){});
      }
      if(method==='DELETE'&&response.ok)scheduleConfirmedDelete(url);
      if((method==='PUT'||method==='PATCH')&&response.ok&&deletedMessageDescriptor(url))scheduleConfirmedEdit(url,bodyValue,'');
      if(Core.isStreamEndpoint(url,method)){
        var userText=streamInfo&&streamInfo.text||'';
        response.clone().text().then(function(text){scheduleCompletedReply({url:url,method:method,headers:h},userText,text);}).catch(function(){});
      }
      return response;
    };
  }
  function restore(){
    if(!runtime.active)return;
    if(originalXhr.open){XMLHttpRequest.prototype.open=originalXhr.open;XMLHttpRequest.prototype.send=originalXhr.send;XMLHttpRequest.prototype.setRequestHeader=originalXhr.setRequestHeader;}
    window.fetch=originalFetch;if(routeTimer)clearInterval(routeTimer);if(vaultLoadTimer)clearTimeout(vaultLoadTimer);if(toastTimer)clearTimeout(toastTimer);
    window.removeEventListener('message',onVaultMessage);
    Object.keys(runtime.rooms).forEach(function(roomId){var rt=runtime.rooms[roomId];abortAllRoomJobs(rt,'bridge stopped');if(rt.reloadTimer)clearTimeout(rt.reloadTimer);clearHistoryImportWatch(rt);clearProfileRefresh(rt);});
    Object.keys(rpcPending).forEach(function(id){var pending=rpcPending[id];if(pending&&pending.timer)clearTimeout(pending.timer);if(pending&&pending.reject)pending.reject(new Error('브리지가 중지되었습니다.'));delete rpcPending[id];});
    if(vault&&vault.isConnected)vault.remove();
    var toast=document.getElementById('zmb-final-toast');if(toast)toast.remove();
    runtime.active=false;vaultReady=false;delete window[INSTANCE];
  }
  function watchRoute(){
    var last=location.pathname;routeTimer=setInterval(function(){
      if(location.pathname===last)return;last=location.pathname;var roomId=currentRoomId();runtime.currentRoomId=roomId;
      if(roomId){var pid=performancePlot(roomId);if(pid){roomRuntime(roomId).plotId=pid;runtime.lastPlotId=pid;}activateRoom(roomId,true);} 
    },500);
  }

  installXhr();installFetch();watchRoute();
  window[INSTANCE]={version:VERSION,openSettings:function(){openSettings(true);},stop:restore,status:function(){return {base:BASE,authReady:Boolean(authHeaders.authorization),runtime:runtime};}};
})();
