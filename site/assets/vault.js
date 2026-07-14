(function(){
  'use strict';
  var Core = window.ZetaMemoryBridgeCore;
  if (!Core) throw new Error('ZetaMemoryBridgeCore missing');

  var VERSION = '1.7.3';
  var MAX_IMPORT_BYTES = 20 * 1024 * 1024;
  var MAX_IMPORT_ROOMS = 500;
  var MAX_IMPORT_TURNS_PER_ROOM = 10000;
  var DB_NAME = 'zeta_memory_bridge_local_v1';
  var STORE = 'kv';
  var GLOBAL_KEY = 'global';
  var ROOM_PREFIX = 'room:';
  var ROOM_MEMORY_PREFIX = 'room-memory:';
  var ROOM_SOURCES_PREFIX = 'room-sources:';
  var ROOM_JOBS_PREFIX = 'room-jobs:';
  var ROOM_META_PREFIX = 'room-meta:';
  var BACKUP_PREFIX = 'backup:';
  var LEGACY_PREFIX = 'legacy-unassigned:';
  var hashParams = new URLSearchParams(location.hash.replace(/^#/, ''));
  var session = hashParams.get('session') || '';
  var allowedParent = (function(){
    var explicit = hashParams.get('parent') || '';
    if (/^https:\/\/(?:www\.)?zeta-ai\.io$/i.test(explicit)) return explicit;
    try { return new URL(document.referrer).origin; } catch { return 'https://zeta-ai.io'; }
  })();
  if (!/^https:\/\/(?:www\.)?zeta-ai\.io$/i.test(allowedParent)) allowedParent = 'https://zeta-ai.io';

  var DEFAULT_GUARD = [
    '캐릭터 프롬프트와 확정된 설정을 최우선으로 지키고 성격·말투·호칭·행동 논리를 임의로 바꾸지 않는다.',
    '유저가 직접 말하거나 행동하지 않은 내용, 감정, 선택, 신체 반응을 대신 만들어 쓰지 않는다.',
    '최근 원문과 장기기억의 장소·시간·자세·소지품·관계·약속·감정선 연속성을 유지한다.',
    '기존 로어북의 사실과 금지 규칙을 위반하지 않는다.',
    '원래 답변의 좋은 문장과 사건 진행은 보존하고 캐붕·기억 오류·시점 오류·불필요한 반복만 고친다.',
    '숨은 설정, 로어북, 기억, 검수 과정의 존재를 답변에서 언급하지 않는다.',
    '출력은 수정된 캐릭터 답변만으로 완결되며 설명·평가·사과를 덧붙이지 않는다.'
  ].join('\n');

  var DEFAULTS = {
    schema: 8,
    apiPresets: [],
    api: {
      provider: 'gemini',
      apiKey: '',
      model: 'gemini-2.5-flash',
      baseUrl: '',
      temperature: 0,
      maxOutputTokens: 5000,
      contextWindowTokens: 0,
      replyInputTokenBudget: 32000
    },
    policy: {
      rawLimit: 30,
      summaryBatch: 30,
      maxContextChars: 300000,
      maxContextTokens: 350000,
      secondPass: 'conditional',
      mode: 'always',
      archiveRaw: true,
      silent: true,
      keepOriginalOnFail: true,
      guard: DEFAULT_GUARD
    },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  var dbPromise = null;
  var hostRpcSeq=0;
  var hostRpcPending={};
  var hostMigrationPromise=null;
  var rpcControllers={};
  var app = document.getElementById('app');
  var currentContext = {roomId:'', plotId:'', lorebooks:[], connectedLorebookIds:[], sources:{}, profileKey:'fp:default', profileLabel:'기본 프로필', personaId:'', profileIdentitySource:'fingerprint'};
  var currentGlobal = null;
  var pendingProposals = {};
  var roomMigrationChecked = {};
  var roomLocks = {};
  var summaryQueues = {};
  var summaryQueueGeneration = {};
  var apiCallQueues = {};

  function clone(v){ return JSON.parse(JSON.stringify(v)); }
  function iso(){ return new Date().toISOString(); }
  function mergeGlobal(value){
    var src = value && typeof value === 'object' ? value : {};
    var out = clone(DEFAULTS);
    var sourceSchema = Number(src.schema) || 0;
    out.api = Object.assign(out.api, src.api || {});
    var legacyTemperature = Number(out.api.temperature);
    out.api.temperature = sourceSchema < 6 && legacyTemperature === 0.25 ? 0 : (Number.isFinite(legacyTemperature) ? legacyTemperature : 0);
    out.apiPresets = Array.isArray(src.apiPresets) ? src.apiPresets.filter(Boolean).map(function(preset){
      var migrated = Object.assign({}, preset);
      var presetTemperature = Number(migrated.temperature);
      migrated.temperature = sourceSchema < 6 && presetTemperature === 0.25 ? 0 : (Number.isFinite(presetTemperature) ? presetTemperature : 0);
      migrated.replyInputTokenBudget = Core.resolveReplyInputBudget(migrated);
      return migrated;
    }) : [];
    out.api.replyInputTokenBudget = Core.resolveReplyInputBudget(out.api);
    if (!out.apiPresets.length && out.api.apiKey) out.apiPresets.push(Object.assign({id:'migrated-api',name:'이전 API 설정'},out.api));
    out.policy = Object.assign(out.policy, src.policy || {});
    var legacySecondPass = out.policy.secondPass;
    out.policy.secondPass = sourceSchema < 7 && legacySecondPass === true ? 'conditional' : (legacySecondPass === undefined ? 'conditional' : legacySecondPass);
    out.schema = 8;
    out.createdAt = src.createdAt || out.createdAt;
    out.updatedAt = src.updatedAt || out.updatedAt;
    return out;
  }
  function profileFromPayload(payload){
    var source = payload && typeof payload === 'object' ? payload : {};
    return {
      profileKey:String(source.profileKey || currentContext.profileKey || 'fp:default'),
      label:String(source.profileLabel || source.label || currentContext.profileLabel || '기본 프로필'),
      personaId:String(source.personaId || currentContext.personaId || ''),
      source:String(source.profileIdentitySource || currentContext.profileIdentitySource || 'fingerprint')
    };
  }
  function createRoom(roomId, profile){
    var identity = profile || profileFromPayload({});
    return {
      schema:8,
      roomId:String(roomId || ''),
      profileKey:String(identity.profileKey || 'fp:default'),
      profileLabel:String(identity.label || '기본 프로필'),
      personaId:String(identity.personaId || ''),
      profileIdentitySource:String(identity.source || 'fingerprint'),
      activeProfileKey:String(identity.profileKey || 'fp:default'),
      plotId:'',
      label:'',
      selectedLorebookIds:[],
      lorebookSnapshots:[],
      characterPrompt:'',
      userPersona:'',
      personaFragments:[],
      selectedPersonaKeys:[],
      manualCharacter:'',
      manualPersona:'',
      apiPresetId:'',
      memoryEnabled:true,
      fastOutput:true,
      policy:clone(DEFAULTS.policy),
      formatProfile:null,
      lastPromptMeta:null,
      pendingTurn:null,
      turns:[],
      unsummarized:[],
      summaries:[],
      failures:[],
      processed:{},
      activeProposals:{},
      supersededJobRevisions:{},
      turnIndex:[],
      createdAt:iso(),
      updatedAt:iso()
    };
  }
  function normalizeRoom(value, roomId, profile){
    var identity = profile || profileFromPayload({});
    var base = createRoom(roomId, identity);
    var src = value && typeof value === 'object' ? value : {};
    Object.keys(base).forEach(function(k){ if (src[k] !== undefined) base[k] = src[k]; });
    base.roomId = String(roomId || src.roomId || '');
    base.profileKey = String(identity.profileKey || src.profileKey || 'fp:default');
    base.profileLabel = String(identity.label || src.profileLabel || '기본 프로필');
    base.personaId = String(identity.personaId || src.personaId || '');
    base.profileIdentitySource = String(identity.source || src.profileIdentitySource || 'fingerprint');
    base.activeProfileKey = String(identity.profileKey || src.activeProfileKey || src.profileKey || 'fp:default');
    var legacySelection = src.selectedLorebookId ? [src.selectedLorebookId] : [];
    base.selectedLorebookIds = Core.normalizeLorebookSelection(src.selectedLorebookIds || legacySelection, 5);
    var legacySnapshots = src.lorebookSnapshot ? [src.lorebookSnapshot] : [];
    base.lorebookSnapshots = Array.isArray(src.lorebookSnapshots) ? src.lorebookSnapshots.filter(Boolean).slice(0, 5) : legacySnapshots;
    var sourceSchema = Number(src.schema) || 0;
    base.schema = 8;
    base.memoryEnabled = src.memoryEnabled !== false;
    base.fastOutput = sourceSchema < 8 ? true : src.fastOutput !== false;
    base.apiPresetId = String(src.apiPresetId || '');
    base.policy = Object.assign(clone(DEFAULTS.policy), src.policy || {});
    if (sourceSchema < 7) {
      var legacySecondPass = base.policy.secondPass;
      base.policy.secondPass = legacySecondPass === true ? 'conditional' : (legacySecondPass === undefined ? 'conditional' : legacySecondPass);
    }
    base.personaFragments = Core.normalizePersonaFragments(src.personaFragments || []);
    if (!base.personaFragments.length && src.userPersona) {
      base.personaFragments = Core.normalizePersonaFragments([{
        profileKey:String(src.profileKey || identity.profileKey || 'fp:default'),
        personaId:String(src.personaId || identity.personaId || ''),
        label:String(src.profileLabel || identity.label || '기본 프로필'),
        text:String(src.userPersona || ''),
        enabled:true,
        source:String(src.profileIdentitySource || identity.source || ''),
        lastSeenAt:String(src.updatedAt || src.createdAt || '')
      }]);
    }
    base.selectedPersonaKeys = (Array.isArray(src.selectedPersonaKeys) ? src.selectedPersonaKeys : base.personaFragments.map(function(item){return item.profileKey;})).map(String).filter(function(key,index,list){return key && list.indexOf(key)===index;});
    base.formatProfile = src.formatProfile && typeof src.formatProfile === 'object' ? src.formatProfile : null;
    base.lastPromptMeta = src.lastPromptMeta && typeof src.lastPromptMeta === 'object' ? src.lastPromptMeta : null;
    base.pendingTurn = src.pendingTurn && typeof src.pendingTurn === 'object' ? Core.normalizePendingTurn(src.pendingTurn) : null;
    base.turns = (Array.isArray(base.turns) ? base.turns : []).map(Core.normalizeTurnRecord);
    var knownTurnIds = {};
    base.turns.forEach(function(turn){knownTurnIds[String(turn.id || '')]=1;});
    base.unsummarized = (Array.isArray(base.unsummarized) ? base.unsummarized : []).map(function(item){
      return typeof item === 'object' && item ? String(item.id || '') : String(item || '');
    }).filter(function(id,index,list){return id && knownTurnIds[id] && list.indexOf(id)===index;});
    base.summaries = Array.isArray(base.summaries) ? base.summaries : [];
    base.summaries.forEach(function(summary){
      if (!summary || Array.isArray(summary.turnIds)) return;
      var start = base.turns.findIndex(function(turn){return String(turn.id || '')===String(summary.fromTurnId || '');});
      var end = base.turns.findIndex(function(turn){return String(turn.id || '')===String(summary.toTurnId || '');});
      summary.turnIds = start >= 0 && end >= start ? base.turns.slice(start,end+1).map(function(turn){return String(turn.id || '');}) : [];
    });
    base.failures = Array.isArray(base.failures) ? base.failures : [];
    base.processed = base.processed && typeof base.processed === 'object' ? base.processed : {};
    base.activeProposals = base.activeProposals && typeof base.activeProposals === 'object' ? base.activeProposals : {};
    base.supersededJobRevisions = base.supersededJobRevisions && typeof base.supersededJobRevisions === 'object' ? base.supersededJobRevisions : {};
    base.turnIndex = Array.isArray(base.turnIndex) ? base.turnIndex : [];
    return base;
  }

  function openDb(){
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function(resolve, reject){
      var req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = function(){
        var db = req.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
      };
      req.onsuccess = function(){ resolve(req.result); };
      req.onerror = function(){ reject(req.error || new Error('IndexedDB 열기 실패')); };
    });
    return dbPromise;
  }
  function hostStorageRpc(action,payload){
    return new Promise(function(resolve,reject){
      var id='host_'+(++hostRpcSeq)+'_'+Date.now();
      var timer=setTimeout(function(){delete hostRpcPending[id];reject(new Error('제타 방 저장소 응답 시간 초과'));},12000);
      hostRpcPending[id]={resolve:resolve,reject:reject,timer:timer};
      parent.postMessage({type:'ZMB_HOST_STORAGE',session:session,id:id,action:action,payload:payload||{}},allowedParent);
    });
  }
  async function localLegacyEntries(){
    var db=await openDb();
    return new Promise(function(resolve,reject){
      var tx=db.transaction(STORE,'readonly'),out={},cursor=tx.objectStore(STORE).openCursor();
      cursor.onsuccess=function(){var item=cursor.result;if(!item){resolve(out);return;}out[String(item.key)]=item.value;item.continue();};
      cursor.onerror=function(){reject(cursor.error);};
    });
  }
  function ensureHostMigration(){
    if(hostMigrationPromise)return hostMigrationPromise;
    hostMigrationPromise=(async function(){
      var migrationMarker='migration:'+location.origin;
      var existing=await hostStorageRpc('entries',{});
      if(existing&&existing[migrationMarker])return {migrated:false};
      var legacy=await localLegacyEntries();
      var missingEntries={};Object.keys(legacy).forEach(function(key){if(!Object.prototype.hasOwnProperty.call(existing||{},key))missingEntries[key]=legacy[key];});
      missingEntries[migrationMarker]={version:VERSION,migratedAt:iso()};
      await hostStorageRpc('bulkPut',{entries:missingEntries});
      return {migrated:Object.keys(missingEntries).length>1};
    })();
    return hostMigrationPromise;
  }
  async function rawDbGet(key){
    await ensureHostMigration();return hostStorageRpc('get',{key:key});
  }
  async function rawDbSet(key, value){
    await ensureHostMigration();return hostStorageRpc('set',{key:key,value:value});
  }
  function recordChecksum(value){return Core.stableFingerprint(JSON.stringify(value));}
  function unwrapRecord(record){
    if(!record||record.__zmbRecord!==1)return {ok:true,data:record,revision:0,deletedAt:''};
    return {ok:record.checksum===recordChecksum(record.data),data:record.data,revision:Number(record.revision)||0,deletedAt:String(record.deletedAt||'')};
  }
  // P0-05: 저장 전 최신 revision을 다시 읽어 비교(CAS)한다. 다른 탭이 사이에 저장했으면
  // 실패시키고 재시도를 요구해, "마지막 저장이 이긴다"는 덮어쓰기를 막는다.
  async function dbGetWithRevision(key){
    var primary=unwrapRecord(await rawDbGet(key));
    if(primary.ok)return primary;
    var backup=unwrapRecord(await rawDbGet(BACKUP_PREFIX+key));
    if(backup.ok&&backup.data!==undefined)return backup;
    throw new Error('저장 데이터 무결성 확인에 실패했습니다: '+key);
  }
  async function dbGet(key){
    var state=await dbGetWithRevision(key);
    return state.data;
  }
  async function dbSetClean(key,value,options){
    var opts=options||{};
    return withStorageLock('clean:'+key,async function(){
      var previousState=unwrapRecord(await rawDbGet(key)),revision=(previousState.revision||0)+1;
      var record={__zmbRecord:1,revision:revision,checksum:recordChecksum(value),savedAt:iso(),deletedAt:opts.tombstone?iso():'',data:clone(value)};
      await hostStorageRpc('cas',{key:key,value:record,expectedRevision:previousState.revision,force:false,clean:true,clearBackup:opts.clearBackup===true});return record;
    });
  }
  async function dbSet(key,value,options){
    var opts=options||{};
    var previous=await rawDbGet(key);
    var previousState=unwrapRecord(previous);
    if(opts.expectedRevision!==undefined&&previousState.revision!==opts.expectedRevision){
      var conflict=new Error('다른 탭 또는 창에서 먼저 저장되어 최신 상태와 충돌했습니다. 다시 시도하세요.');
      conflict.code='REVISION_CONFLICT';conflict.currentRevision=previousState.revision;throw conflict;
    }
    var revision=(previousState.revision||0)+1;
    var record={__zmbRecord:1,revision:revision,checksum:recordChecksum(value),savedAt:iso(),deletedAt:'',data:clone(value)};
    if(previous!==undefined&&previousState.ok)await rawDbSet(BACKUP_PREFIX+key,previous);
    await rawDbSet(key,record);
    return record;
  }
  async function dbDelete(key){
    await ensureHostMigration();return hostStorageRpc('delete',{key:key});
  }
  async function dbDeleteWithBackup(key){
    await dbDelete(key);await dbDelete(BACKUP_PREFIX+key);
  }
  async function cleanupLegacyRecords(){
    var entries=await dbPrefixEntries(LEGACY_PREFIX),cutoff=Date.now()-30*24*60*60*1000;
    var keys=Object.keys(entries);
    for(var i=0;i<keys.length;i++){
      var value=entries[keys[i]]||{},stamp=Date.parse(value.quarantinedAt||'');
      if(Number.isFinite(stamp)&&stamp<cutoff)await dbDeleteWithBackup(keys[i]);
    }
  }
  async function dbClear(){
    await ensureHostMigration();return hostStorageRpc('clear',{});
  }
  async function dbEntries(){
    await ensureHostMigration();var entries=await hostStorageRpc('entries',{}),out={};Object.keys(entries||{}).forEach(function(key){var sidecar=key.indexOf(ROOM_MEMORY_PREFIX)===0||key.indexOf(ROOM_SOURCES_PREFIX)===0||key.indexOf(ROOM_JOBS_PREFIX)===0||key.indexOf(ROOM_META_PREFIX)===0;if(key.indexOf(BACKUP_PREFIX)!==0&&!sidecar){var state=unwrapRecord(entries[key]);if(state.ok)out[key]=state.data;}});return out;
  }
  async function dbPrefixEntries(prefix){
    await ensureHostMigration();var entries=await hostStorageRpc('prefixEntries',{prefix:String(prefix||'')}),out={};Object.keys(entries||{}).forEach(function(key){if(key.indexOf(BACKUP_PREFIX)!==0){var state=unwrapRecord(entries[key]);if(state.ok)out[key]=state.data;}});return out;
  }
  function roomBundleKeys(roomId){
    var id=String(roomId||'');
    return {master:Core.roomKey(id),memory:ROOM_MEMORY_PREFIX+id,sources:ROOM_SOURCES_PREFIX+id,jobs:ROOM_JOBS_PREFIX+id,meta:ROOM_META_PREFIX+id};
  }
  function splitRoomRecord(room){
    var source=clone(room||{});delete source._rev;delete source._sidecarHashes;
    var memoryFields=['pendingTurn','turns','unsummarized','summaries','failures','processed','turnIndex'];
    var sourceFields=['selectedLorebookIds','lorebookSnapshots','characterPrompt','userPersona','personaFragments','selectedPersonaKeys','manualCharacter','manualPersona'];
    var jobFields=['activeProposals','supersededJobRevisions'];
    var metaFields=['formatProfile','lastPromptMeta'];
    function take(fields){var out={};fields.forEach(function(key){out[key]=source[key];delete source[key];});return out;}
    var memory=take(memoryFields),sources=take(sourceFields),jobs=take(jobFields),meta=take(metaFields);
    source.__roomBundle=1;
    return {master:source,memory:memory,sources:sources,jobs:jobs,meta:meta};
  }
  function mergeRoomRecord(master,memory,sources,jobs,meta){
    var base=Object.assign({},master||{});delete base.__roomBundle;delete base.sidecarHashes;
    return Object.assign(base,memory||{},sources||{},jobs||{},meta||{});
  }
  function withStorageLock(name,run){
    if(typeof navigator!=='undefined'&&navigator.locks&&navigator.locks.request)return navigator.locks.request('zmb:'+name,{mode:'exclusive'},run);
    var previous=roomLocks[name]||Promise.resolve();
    var next=previous.catch(function(){}).then(run);
    roomLocks[name]=next.finally(function(){if(roomLocks[name]===next)delete roomLocks[name];});
    return next;
  }
  async function readRoomBundle(roomId){
    var key=Core.roomKey(roomId),state=unwrapRecord(await rawDbGet(key));
    if(!state.ok){state=unwrapRecord(await rawDbGet(BACKUP_PREFIX+key));}
    if(!state.ok)throw new Error('방 저장 데이터 무결성 확인에 실패했습니다.');
    if(state.data&&state.data.__roomBundle===1){
      var keys=roomBundleKeys(roomId),sidecars={};
      for(var i=0;i<4;i++){var part=['memory','sources','jobs','meta'][i],partState=unwrapRecord(await rawDbGet(keys[part]));sidecars[part]=partState.ok&&partState.data!==undefined?partState.data:{};}
      return {data:mergeRoomRecord(state.data,sidecars.memory,sidecars.sources,sidecars.jobs,sidecars.meta),revision:state.revision};
    }
    return {data:state.data,revision:state.revision};
  }
  function wrappedRecord(value,revision,tombstone){return {__zmbRecord:1,revision:revision,checksum:recordChecksum(value),savedAt:iso(),deletedAt:tombstone?iso():'',data:clone(value)};}
  async function atomicSaveRoomBundle(room,options){
    var opts=options||{},roomId=String(room.roomId||''),key=Core.roomKey(roomId);
    return withStorageLock(key,async function(){
      var current=await rawDbGet(key),state=unwrapRecord(current),expected=opts.force?undefined:room._rev;
      if(expected!==undefined&&state.revision!==expected){var err=new Error('다른 탭 또는 창에서 먼저 저장되어 최신 상태와 충돌했습니다. 다시 시도하세요.');err.code='REVISION_CONFLICT';err.currentRevision=state.revision;throw err;}
      var revision=(state.revision||0)+1,value=clone(room);delete value._rev;delete value._sidecarHashes;
      var record=wrappedRecord(value,revision,opts.tombstone);
      try{await hostStorageRpc('cas',{key:key,value:record,expectedRevision:state.revision,force:opts.force===true,clean:opts.clean===true,clearBackup:opts.clearBackup===true});}
      catch(error){if(/^REVISION_CONFLICT:/.test(String(error&&error.message||''))){var conflict=new Error('다른 탭 또는 창에서 먼저 저장되어 최신 상태와 충돌했습니다. 다시 시도하세요.');conflict.code='REVISION_CONFLICT';throw conflict;}throw error;}
      return {revision:revision};
    });
  }
  async function getGlobal(){ return mergeGlobal(await dbGet(GLOBAL_KEY)); }
  async function saveGlobal(g){g.updatedAt=iso();await dbSetClean(GLOBAL_KEY,g,{tombstone:false,clearBackup:true});return g;}
  async function getRoom(roomId, profile, migrationAttempt){
    var identity=profile||profileFromPayload({}),key=Core.roomKey(roomId),state=await readRoomBundle(roomId),stored=state.data;
    if(stored!==undefined&&roomMigrationChecked[key]){var normalized=normalizeRoom(stored,roomId,identity);normalized._rev=state.revision;return normalized;}
    var legacyPrefix=key+':profile:',entries=await dbPrefixEntries(legacyPrefix),legacyKeys=Object.keys(entries);
    if(legacyKeys.length){
      var mergeCandidates=stored!==undefined?[stored]:[];legacyKeys.forEach(function(entryKey){if(entries[entryKey])mergeCandidates.push(entries[entryKey]);});
      var merged=normalizeRoom(Core.mergeRoomRecords(mergeCandidates,roomId),roomId,identity);merged._rev=state.revision;
      try{await atomicSaveRoomBundle(merged,{force:false});}catch(error){if(error&&error.code==='REVISION_CONFLICT'&&(Number(migrationAttempt)||0)<3){roomMigrationChecked[key]=false;return getRoom(roomId,profile,(Number(migrationAttempt)||0)+1);}throw error;}
      for(var i=0;i<legacyKeys.length;i++){await dbSet(LEGACY_PREFIX+legacyKeys[i],{sourceKey:legacyKeys[i],quarantinedAt:iso(),data:entries[legacyKeys[i]]});await dbDeleteWithBackup(legacyKeys[i]);}
      roomMigrationChecked[key]=true;return merged;
    }
    roomMigrationChecked[key]=true;
    if(stored!==undefined){var existing=normalizeRoom(stored,roomId,identity);existing._rev=state.revision;return existing;}
    var fresh=createRoom(roomId,identity);fresh._rev=0;return fresh;
  }
  async function saveRoom(room,options){
    var opts=options||{};room.updatedAt=iso();var result=await atomicSaveRoomBundle(room,{force:opts.force===true});room._rev=result.revision;return room;
  }
  var SAVE_RETRY_MAX=3;
  async function withRoomRetry(roomId,identity,run){
    var lastConflict=null;
    for(var attempt=0;attempt<=SAVE_RETRY_MAX;attempt++){
      var room=await getRoom(roomId,identity);
      try{return await run(room);}catch(err){if(!err||err.code!=='REVISION_CONFLICT')throw err;lastConflict=err;}
    }
    throw lastConflict;
  }
  async function saveRoomClean(room){
    room.updatedAt=iso();var result=await atomicSaveRoomBundle(room,{force:false,clean:true,tombstone:true,clearBackup:true});room._rev=result.revision;return room;
  }

  function rpcResult(id, ok, result, error){
    parent.postMessage({type:'ZMB_RPC_RESULT', session:session, id:id, ok:ok, result:result, error:error || ''}, allowedParent);
  }
  function notify(event, payload){
    parent.postMessage({type:'ZMB_EVENT', session:session, event:event, payload:payload || {}}, allowedParent);
  }

  function providerDefault(provider){
    if (provider === 'openai') return 'gpt-5-mini';
    if (provider === 'anthropic') return 'claude-sonnet-4-5';
    if (provider === 'compatible') return '';
    return 'gemini-2.5-flash';
  }

  function policyForRoom(room,global){var policy=Object.assign(clone(DEFAULTS.policy),global&&global.policy||{},room&&room.policy||{});policy.rawLimit=30;return policy;}
  function apiForRoom(global,room){
    var presets=Array.isArray(global&&global.apiPresets)?global.apiPresets:[];
    return presets.find(function(item){return String(item.id||'')===String(room&&room.apiPresetId||'');})||null;
  }

  async function callProxyNow(api, system, user, options){
    var response = await fetch('/api/llm', {
      method:'POST',
      headers:{'content-type':'application/json'},
      cache:'no-store',
      signal:options&&options.signal,
      body:JSON.stringify({
        provider:api.provider,
        apiKey:api.apiKey,
        model:api.model,
        baseUrl:api.baseUrl || '',
        temperature:Number.isFinite(Number(api.temperature)) ? Number(api.temperature) : 0,
        maxOutputTokens:Number(api.maxOutputTokens) || 5000,
        system:system,
        user:user,
        jsonMode:options && options.jsonMode !== false
      })
    });
    var text = await response.text();
    var data = Core.safeJsonParse(text, null);
    if (!response.ok || !data || data.ok === false) {
      if (response.status === 404) throw new Error('API 중계 함수가 배포되지 않았습니다(404). Netlify 단순 드롭이 아니라 GitHub 저장소 가져오기 또는 Netlify CLI로 다시 배포하세요.');
      if (response.status === 401 || response.status === 403) throw new Error((data && data.error) || ('API 중계 접근이 차단되었습니다(' + response.status + '). Netlify 접근 설정과 Functions 로그를 확인하세요.'));
      if (response.status === 429 || /429|RESOURCE_EXHAUSTED|rate.?limit/i.test(String(data && data.error || ''))) { var rateError=new Error('API 사용 한도에 걸렸습니다(429). 이번 답변에서는 추가 재호출을 하지 않았습니다. 잠시 뒤 다시 시도하거나 답변당 입력 토큰 예산을 낮추세요.'); rateError.status=429; rateError.code='UPSTREAM_RATE_LIMIT'; throw rateError; }
      var proxyError = new Error((data && data.error) || ('API 중계 오류 ' + response.status));
      proxyError.status=response.status;
      if(response.status===413||/context(?: length| window)?|maximum context|input token count|maximum number of tokens|too many tokens|token limit|(?:exceeds?|exceeded).{0,80}(?:tokens?|context)|문맥.*(?:초과|넘)|입력.*(?:초과|넘)/i.test(proxyError.message))proxyError.code='UPSTREAM_CONTEXT_LIMIT';
      throw proxyError;
    }
    return {text:String(data.text || ''),usage:data.usage && typeof data.usage === 'object' ? data.usage : {},upstreamAttempts:Number(data.upstreamAttempts)||1,timeoutMs:Number(data.timeoutMs)||0};
  }

  function apiQueueKey(api){
    var source=api&&typeof api==='object'?api:{};
    return [String(source.provider||''),String(source.model||''),String(source.baseUrl||''),Core.stableFingerprint(String(source.apiKey||''))].join('|');
  }

  function callProxy(api, system, user, options){
    var opts=options||{},key=apiQueueKey(api),previous=apiCallQueues[key]||Promise.resolve();
    var run=previous.catch(function(){}).then(function(){
      if(opts.signal&&opts.signal.aborted){var aborted=new Error('요청이 취소되었습니다.');aborted.name='AbortError';throw aborted;}
      return callProxyNow(api,system,user,opts);
    });
    var tracked=run.finally(function(){if(apiCallQueues[key]===tracked)delete apiCallQueues[key];});
    apiCallQueues[key]=tracked;
    return tracked;
  }

  function formatTurns(turns){
    return (turns || []).map(function(t, i){
      var active = Core.canonicalTurn(t);
      return [
        '--- TURN ' + (i + 1) + ' ---',
        '[USER]\n' + String(t.userText || ''),
        '[CHARACTER]\n' + String(active && active.finalAssistant || '')
      ].join('\n');
    }).join('\n\n');
  }

  function isContextBudgetError(error){
    var code=String(error&&error.code||'');
    return code==='CONTEXT_REQUIRED_TOO_LARGE'||code==='CONTEXT_TOKEN_BUDGET_EXCEEDED';
  }

  function isRateLimitError(error){
    return String(error&&error.code||'')==='UPSTREAM_RATE_LIMIT'||Number(error&&error.status)===429||/429|RESOURCE_EXHAUSTED|rate.?limit/i.test(String(error&&error.message||error||''));
  }

  function isContextLimitError(error){
    if(isContextBudgetError(error))return true;
    if(String(error&&error.code||'')==='UPSTREAM_CONTEXT_LIMIT')return true;
    return /context(?: length| window)?|maximum context|input token count|maximum number of tokens|too many tokens|token limit|(?:exceeds?|exceeded).{0,80}(?:tokens?|context)|문맥.*(?:초과|넘)|입력.*(?:초과|넘)/i.test(String(error&&error.message||error||''));
  }

  function buildPromptVariant(global, room, input, options){
    var opts=options||{};
    var policy=policyForRoom(room,global);
    var memoryEnabled=room.memoryEnabled!==false;
    var storedTurns=memoryEnabled?(Array.isArray(room.turns)?room.turns:[]):[];
    var recentLimit=opts.auditMode?12:30;
    var recent=storedTurns.slice(-recentLimit);
    var activeSummaries=memoryEnabled?(Array.isArray(room.summaries)?room.summaries.filter(function(summary){return summary&&summary.stale!==true;}):[]):[];
    var previousCanonical=recent.length?Core.canonicalTurn(recent[recent.length-1]):null;
    var recentQueryText=recent.map(function(turn){var active=Core.canonicalTurn(turn);return [turn&&turn.userText||'',active&&active.finalAssistant||''].join('\n');}).join('\n');
    var relevanceQuery=[input.userText,input.originalReply,previousCanonical&&previousCanonical.finalAssistant||'',recentQueryText].join('\n');
    var charPrompt=Core.mergeUniqueTextSources([room.characterPrompt,room.manualCharacter]);
    var personaBundle=Core.formatPersonaBundle(room.personaFragments||[],room.selectedPersonaKeys,room.activeProfileKey||room.profileKey);
    var persona=Core.mergeUniqueTextSources([personaBundle.text,room.manualPersona]);
    var level=Math.max(0,Math.min(3,Number(opts.compactLevel)||0));
    var loreBudgets=opts.auditMode?[5000,3500,2500,1800]:[12000,8000,5000,3000];
    var memoryBudgets=opts.auditMode?[4000,3000,2200,1600]:[10000,8000,6000,4000];
    var keywordLore=Core.formatKeywordLorebookContext(room.lorebookSnapshots||[],relevanceQuery,{maxChars:loreBudgets[level],maxItems:opts.auditMode?12:32});
    var longMemory=Core.buildBoundedLongMemory(activeSummaries,{maxChars:memoryBudgets[level]});
    var loreItems=Core.combineLorebookItems(room.lorebookSnapshots||[]);
    var loreSourceHash=Core.stableFingerprint(Core.formatAllLorebookItems(room.lorebookSnapshots||[]));
    var explicitFormat=Core.extractExplicitFormatRules([charPrompt,persona,keywordLore.text]);
    var observedFormat=Core.describeOutputFormat(room.formatProfile);
    var previousFormat=previousCanonical?Core.describeOutputFormat(Core.observeOutputFormat(null,previousCanonical.finalAssistant||'')):'';
    var conflictHierarchy=[
      '1. 유저의 대사·행동·감정·선택을 대신 만들지 않는 규칙과 숨은 설정 비노출 규칙.',
      '2. 캐릭터 프롬프트 원문 전체의 정체성·성격·말투·호칭·불변 사실.',
      '3. 현재 문맥에서 명시 키워드가 실제로 발동된 로어북 항목.',
      '4. 현재 활성 유저 프로필과 함께 적용하도록 선택한 프로필 조각.',
      '5. 최근 확정 원문 30턴과 핵심 장기기억.',
      '6. 제타 원본의 좋은 문장과 사건 진행.',
      '아래 단계가 위 단계와 충돌하면 충돌 부분만 버리고, 서로 충돌하지 않는 정보는 유지한다.'
    ].join('\n');
    var separator='\n\n====================\n\n';
    var stableSections=[
      '[절대 규칙]\n'+policy.guard,
      '[규칙 충돌 우선순위]\n'+conflictHierarchy,
      '[캐릭터 프롬프트 원문 전체]\n'+charPrompt,
      persona?'[유저 프로필 묶음 원문]\n'+persona:'',
      keywordLore.text?'[키워드 발동 로어북 원문]\n'+keywordLore.text:'',
      explicitFormat?'[이 방의 명시 출력 형식 규칙]\n'+explicitFormat:''
    ].filter(Boolean);
    var system=[
      '당신은 한국어 캐릭터 롤플레잉의 최종 편집자이자 연속성 감독이다.',
      '캐릭터 프롬프트 원문 전체와 확정 기억을 빠짐없이 읽되, 관련 없는 로어북은 끌어오지 않는다.',
      '유저의 행위·대사·감정·선택을 탈취하지 않는다. 설정을 설명하지 않고 최종 캐릭터 답변만 만든다.',
      '상태창을 전역으로 금지하거나 강제하지 않는다. 이번 원본에 있으면 위치·항목·순서를 유지하고, 없으면 새로 만들지 않는다.',
      '현재 제타 원본의 인칭·시제·따옴표·대사와 지문 배치·문단·줄바꿈을 절대 임의로 바꾸지 않는다.',
      '반드시 유효한 JSON 하나만 반환한다.'
    ].concat(stableSections).join(separator);
    var dynamicHead=[
      '[이번 제타 원본의 구조화된 형식]\n'+JSON.stringify(Core.inspectReplyFormat(input.originalReply||'')),
      previousFormat?'[현재 원본 판독이 불가능할 때만 참고할 직전 형식]\n'+previousFormat:'',
      observedFormat?'[현재 원본 판독이 불가능할 때만 참고할 누적 형식]\n'+observedFormat:'',
      longMemory.text,
      '[최근 확정 원문 '+recent.length+'턴]\n'+formatTurns(recent)
    ].filter(Boolean);
    var baseTail=[
      '[이번 유저 메시지]\n'+String(input.userText||''),
      '[제타가 만든 원본 답변]\n'+String(input.originalReply||'')
    ];
    var firstTask=[
      '[이번 답변 형식 잠금]\n이번 제타 원본 답변의 실제 형식이 최우선이다. 인칭·시제·따옴표 모양과 유무·이름 콜론·별표·대사와 지문 배치·문단·빈 줄·상태창 전체 원형을 바꾸지 않는다. 애매하면 새 형식을 만들지 않고 원문을 유지한다.',
      '[1차 교정 임무]\n캐릭터 프롬프트 원문 전체, 유저 프로필, 최근 확정 원문 30턴, 핵심 장기기억, 키워드가 실제 발동된 로어북만 대조한다. 문맥 불일치, 앞뒤 연속성 모순, 사실 오류, 캐릭터 성격·말투·호칭 이탈, 유저의 대사·행동·감정 탈취, 비문·문장 파손·잘림·불필요한 반복을 반드시 고친다. 원본이 이미 자연스럽고 문맥에 맞으면 건드리지 않는다. 더 문학적으로 만들기 위한 전면 재작성·압축·확장·새 사건 추가는 금지한다.',
      '[반환 형식]\nJSON 객체 하나만 반환한다. 형식: {"revisedReply":"수정된 최종 캐릭터 답변","changed":true,"issues":["수정한 문제 코드"]}. 원본이 이미 충분히 좋으면 revisedReply를 원문 그대로 반환한다.'
    ].join(separator);
    var maxContextChars=Math.max(50000,Number(policy.maxContextChars)||300000);
    var requiredHead=dynamicHead;
    var dynamicBudget=maxContextChars-system.length-firstTask.length-separator.length;
    if(dynamicBudget<200){var staticError=new Error('캐릭터·프로필 필수 문맥만으로 최대 글자 수를 초과했습니다.');staticError.code='CONTEXT_REQUIRED_TOO_LARGE';throw staticError;}
    var allocated=Core.allocatePromptContext({maxChars:dynamicBudget,head:requiredHead,summaries:[],recent:[],tail:baseTail});
    var user=allocated.text+separator+firstTask;
    var combinedChars=system.length+user.length;
    if(combinedChars>maxContextChars){var charError=new Error('최종 검수 문맥이 한도를 초과했습니다. 필요 '+combinedChars+'자 / 현재 '+maxContextChars+'자');charError.code='CONTEXT_REQUIRED_TOO_LARGE';throw charError;}
    var estimatedTokens=Core.estimateTokens(system+'\n'+user);
    var selectedApi=apiForRoom(global,room)||{};
    var contextWindowTokens=Core.resolveContextWindowTokens(selectedApi);
    var maxOutputTokens=Math.max(128,Number(selectedApi.maxOutputTokens)||5000);
    var protocolReserve=2000;
    var modelInputBudget=Math.max(10000,contextWindowTokens-maxOutputTokens-protocolReserve);
    var tokenLimit=Math.max(10000,Math.min(Number(policy.maxContextTokens)||128000,modelInputBudget));
    if(Number(opts.tokenBudgetOverride)>0)tokenLimit=Math.max(4000,Math.min(tokenLimit,Math.floor(Number(opts.tokenBudgetOverride))));
    if(estimatedTokens>tokenLimit){var tokenError=new Error('필수 문맥의 예상 토큰이 한도를 초과했습니다. 필요 약 '+estimatedTokens+'토큰 / 실제 입력 예산 '+tokenLimit+'토큰.');tokenError.code='CONTEXT_TOKEN_BUDGET_EXCEEDED';throw tokenError;}
    var selectedPersonaKeys=Array.isArray(room.selectedPersonaKeys)?room.selectedPersonaKeys.map(String):[];
    var missingPersonaKeys=selectedPersonaKeys.filter(function(key){return personaBundle.keys.indexOf(key)===-1;});
    var manifest={
      createdAt:iso(),characterChars:charPrompt.length,personaChars:persona.length,personaFragmentCount:personaBundle.count,personaLabels:personaBundle.labels,missingPersonaKeys:missingPersonaKeys,
      lorebookCount:(room.lorebookSnapshots||[]).length,lorebookItemCount:loreItems.length,relevantLorebookItems:keywordLore.matchedItems,alwaysLorebookItems:0,lorebookStoredChars:Core.formatAllLorebookItems(room.lorebookSnapshots||[]).length,lorebookChars:keywordLore.text.length,lorebookSourceHash:loreSourceHash,lorebookMode:'keyword',lorebookFallbackReason:level?'keyword-budget-'+level:'',allLorebookItemsIncluded:keywordLore.matchedItems===loreItems.length,
      summariesIncluded:longMemory.included,summariesTotal:longMemory.total,longMemoryChars:longMemory.text.length,recentIncluded:recent.length,recentTotal:Math.min(30,storedTurns.length),systemChars:system.length,dynamicChars:user.length,requiredChars:system.length+allocated.requiredChars+firstTask.length,usedChars:combinedChars,estimatedTokens:estimatedTokens,maxContextChars:maxContextChars,maxContextTokens:tokenLimit,replyInputTokenBudget:Core.resolveReplyInputBudget(selectedApi),passTokenBudget:Number(opts.tokenBudgetOverride)||tokenLimit,contextWindowTokens:contextWindowTokens,maxOutputTokens:maxOutputTokens,protocolReserve:protocolReserve,
      allRequiredSourcesIncluded:(!room.selectedLorebookIds||!room.selectedLorebookIds.length||lorebookLoadState(room).complete)&&!lorebookLoadState(room).hasStale&&missingPersonaKeys.length===0,staticPrefixTokens:Core.estimateTokens(system),cacheFriendlyPrefix:true,cachedTokens:0,secondPassStatus:policy.secondPass===false?'disabled':'pending',secondPassError:''
    };
    return {system:system,user:user,baseUser:allocated.text,separator:separator,manifest:manifest,loreItems:loreItems.length,lorebooks:(room.lorebookSnapshots||[]).length,summaries:longMemory.included,recent:recent.length,requiredChars:manifest.requiredChars,usedChars:combinedChars,estimatedTokens:estimatedTokens,maxContextChars:maxContextChars,maxContextTokens:tokenLimit};
  }

  function buildPrompt(global, room, input, options){
    var opts=options||{};
    var selectedApi=apiForRoom(global,room)||{};
    var budgets=Core.splitReplyInputBudget(Core.resolveReplyInputBudget(selectedApi));
    var firstPassBudget=Math.max(8000,Number(opts.tokenBudgetOverride)||budgets.firstPass);
    var startLevel=Math.max(0,Math.min(3,Number(opts.startLevel)||0));
    var lastError=null;
    for(var level=startLevel;level<4;level++){
      try{return buildPromptVariant(global,room,input,{compactLevel:level,tokenBudgetOverride:firstPassBudget,auditMode:false});}
      catch(error){if(!isContextBudgetError(error))throw error;lastError=error;}
    }
    throw lastError;
  }

  function buildAuditPrompt(built, revised){
    return built.baseUser + built.separator + [
      '[검증 대상 수정본]\n' + String(revised || ''),
      '[2차 검증 임무]\n위 수정본을 캐릭터 정체성, 말투·호칭, 로어북 사실과 금지 규칙, 현재 장면 연속성, 유저의 대사·행동·감정 탈취 여부, 상태창과 서술 형식에 대해 다시 대조한다. 문제가 없으면 그대로 승인한다. 문제가 있으면 필요한 부분만 고친다.',
      '[반환 형식]\nJSON 객체 하나만 반환한다. 형식: {"approved":true,"revisedReply":"승인 또는 재수정된 최종 답변","issues":["발견한 문제 코드"]}.'
    ].join(built.separator);
  }

  function checkedAuditPrompt(built,revised){
    var auditPrompt=buildAuditPrompt(built,revised);
    var auditCombinedChars=built.system.length+auditPrompt.length;
    if(auditCombinedChars>built.maxContextChars){
      var charError=new Error('2차 검증 문맥이 최대 글자 수를 초과했습니다. 필요 '+auditCombinedChars+'자 / 현재 '+built.maxContextChars+'자');
      charError.code='CONTEXT_REQUIRED_TOO_LARGE';
      throw charError;
    }
    var auditEstimatedTokens=Core.estimateTokens(built.system+'\n'+auditPrompt);
    if(auditEstimatedTokens>built.maxContextTokens){
      var tokenError=new Error('2차 검증 예상 토큰이 한도를 초과했습니다. 필요 약 '+auditEstimatedTokens+'토큰 / 현재 '+built.maxContextTokens+'토큰');
      tokenError.code='CONTEXT_TOKEN_BUDGET_EXCEEDED';
      throw tokenError;
    }
    return auditPrompt;
  }

  function compactAuditBuild(global,room,input,revised,reason,tokenBudgetOverride){
    var lastError=null;
    for(var level=0;level<4;level++){
      try{
        var candidate=buildPromptVariant(global,room,input,{compactLevel:level,compactReason:reason,tokenBudgetOverride:tokenBudgetOverride,auditMode:true});
        return {built:candidate,prompt:checkedAuditPrompt(candidate,revised)};
      }catch(error){
        if(!isContextBudgetError(error))throw error;
        lastError=error;
      }
    }
    throw lastError;
  }

  async function runSecondPass(global, room, input, api, built, revised, signal){
    var budgets=Core.splitReplyInputBudget(Core.resolveReplyInputBudget(api));
    var fallbackReason='second-pass-rate-budget';
    var apiCalls=0;
    var compact=compactAuditBuild(global,room,input,revised,fallbackReason,budgets.secondPass);
    var auditBuilt=compact.built;
    var auditPrompt=compact.prompt;
    try{
      apiCalls+=1;
      var response=await callProxy(api,auditBuilt.system,auditPrompt,{jsonMode:true,signal:signal});
      return {response:response,built:auditBuilt,apiCalls:apiCalls,fallbackReason:fallbackReason};
    }catch(upstreamError){
      if(isRateLimitError(upstreamError)){
        upstreamError.secondPassMeta={apiCalls:apiCalls,lorebookMode:auditBuilt.manifest.lorebookMode,fallbackReason:fallbackReason};
        throw upstreamError;
      }
      if(isContextLimitError(upstreamError)){
        fallbackReason='second-pass-upstream-context-limit';
        var tighterBudget=Math.max(6000,Math.floor(budgets.secondPass*0.70));
        var tighter=compactAuditBuild(global,room,input,revised,fallbackReason,tighterBudget);
        auditBuilt=tighter.built;auditPrompt=tighter.prompt;apiCalls+=1;
        try{
          var retryResponse=await callProxy(api,auditBuilt.system,auditPrompt,{jsonMode:true,signal:signal});
          return {response:retryResponse,built:auditBuilt,apiCalls:apiCalls,fallbackReason:fallbackReason};
        }catch(retryError){
          retryError.secondPassMeta={apiCalls:apiCalls,lorebookMode:auditBuilt.manifest.lorebookMode,fallbackReason:fallbackReason};
          throw retryError;
        }
      }
      upstreamError.secondPassMeta={apiCalls:apiCalls,lorebookMode:auditBuilt.manifest.lorebookMode,fallbackReason:fallbackReason};
      throw upstreamError;
    }
  }

  function validateRevision(original, revised){
    var before = String(original || '').trim();
    var after = String(revised || '').trim();
    if (!after) throw new Error('API가 빈 수정 답변을 반환했습니다.');
    if (after.length > 40000) throw new Error('API 수정 답변이 비정상적으로 깁니다.');
    if (before.length >= 600 && after.length < Math.max(160, Math.floor(before.length * 0.20))) {
      throw new Error('API 수정 답변이 극단적으로 소실되어 원본을 유지했습니다.');
    }
    if (before.length >= 600 && after.length > Math.max(12000, before.length * 6)) {
      throw new Error('API 수정 답변이 극단적으로 폭주하여 원본을 유지했습니다.');
    }
    after = Core.repairReplyFormat(before, after);
    var shell = Core.compareOutputShell(before, after);
    if (!shell.ok) throw new Error('API 수정본이 이 채팅방의 상태창·지문 외형을 바꿔 원본을 유지했습니다(' + shell.reason + ').');
    return after;
  }

  // P1-02: secondPass:'conditional'일 때 실제로 2차 검증이 필요한지 판단한다.
  // 1차가 답변을 크게 바꿨거나(길이 변화가 크거나), 캐릭터명·호칭·상태창·금지 규칙 관련
  // issue 코드가 감지되면 실행한다. 그 외 일반적인 소폭 수정은 2차 없이 그대로 확정한다.
  function secondPassNeeded(policy, original, revised, issues){
    if(policy.secondPass===true)return true;
    if(policy.secondPass===false)return false;
    var before=String(original||'').trim();
    var after=String(revised||'').trim();
    if(!before||!after)return false;
    var lengthDelta=Math.abs(after.length-before.length)/Math.max(1,before.length);
    if(lengthDelta>0.18)return true;
    var riskyIssue=/(캐붕|성격|말투|호칭|이름|문맥|앞뒤|연속성|모순|비문|문장|잘림|반복|탈취|상태창|시점|인칭|시제|따옴표|금지|character|personality|speech|tone|continuity|contradiction|grammar|sentence|truncat|repeat|status|pov|format|forbidden)/i;
    if((Array.isArray(issues)?issues:[]).some(function(code){return riskyIssue.test(String(code||''));}))return true;
    if(/undefined|null|NaN|\[object Object\]/.test(after))return true;
    if(/([!?.,。！？~ㅋㅎ])\1{4,}/.test(after))return true;
    if(/(.{10,60})(?:\s*\1){2,}/.test(after))return true;
    return false;
  }

  function smartNeedsCall(global, room, input){
    if (policyForRoom(room,global).mode !== 'smart') return true;
    var turnCount = Array.isArray(room.turns) ? room.turns.length : 0;
    var reply = String(input.originalReply || '');
    var userText = String(input.userText || '');
    // 초반 형식 학습과 이후 드리프트 감지를 위해 일정 간격으로 반드시 표본 검수한다.
    if (turnCount < 3 || turnCount % 5 === 0) return true;
    if (!room.formatProfile) return true;
    if (reply.length < 220) return true;
    if (/모르겠|기억나지|설정상|로어북|프롬프트|시스템 메시지/i.test(reply)) return true;
    if (/기억해|잊지|설정|호칭|말투|상태창|시점|캐릭터|관계|약속|이름|삭제|수정/i.test(userText)) return true;
    var names = Core.tokenize(room.characterPrompt).filter(function(token){return token.length >= 2;}).slice(0, 16);
    var lowerReply=reply.toLowerCase();
    var obviousWrong = names.length && !names.some(function(n){ return lowerReply.indexOf(String(n).toLowerCase()) !== -1; });
    if (obviousWrong && reply.length < 700) return true;
    return false;
  }

  function dedupeKey(input){
    return Core.stableTurnKey({
      roomId:input.roomId,
      profileKey:input.profileKey,
      messageId:input.messageId,
      candidateId:input.candidateId,
      userText:input.userText,
      originalReply:input.originalReply
    });
  }

  // P0-03: "선택 ID가 스냅샷에 존재하는지"만 보지 않고 실제 항목 수·완전성·최신 여부를
  // 함께 검사한다. partial/stale 상태를 명확히 구분해 preflight 오류 메시지에 반영한다.
  function lorebookLoadState(room){
    return Core.summarizeLorebookCompleteness(room && room.selectedLorebookIds || [], room && room.lorebookSnapshots || []);
  }

  function pendingKey(room, turnId){
    return Core.roomKey(room.roomId) + '|turn:' + String(turnId || '');
  }

  function messageJobKey(messageId,candidateId){
    return String(messageId||'')+'|'+String(candidateId||'*');
  }
  function jobRevision(input){return Math.max(0,Number(input&&input.jobRevision)||0);}
  function isJobSuperseded(room,input){
    var map=room&&room.supersededJobRevisions||{},revision=jobRevision(input);
    if(!revision)return false;
    var exact=Number(map[messageJobKey(input.messageId,input.candidateId)]||0);
    var messageWide=Number(map[messageJobKey(input.messageId,'*')]||0);
    return Math.max(exact,messageWide)>=revision;
  }
  function supersedeJobsInRoom(room,input){
    room.supersededJobRevisions=room.supersededJobRevisions&&typeof room.supersededJobRevisions==='object'?room.supersededJobRevisions:{};
    var revision=Math.max(jobRevision(input),Number.MAX_SAFE_INTEGER-1);
    room.supersededJobRevisions[messageJobKey(input.messageId,input.candidateId)]=revision;
    if(!input.candidateId)room.supersededJobRevisions[messageJobKey(input.messageId,'*')]=revision;
    var keys=Object.keys(room.supersededJobRevisions);if(keys.length>500)keys.slice(0,keys.length-400).forEach(function(key){delete room.supersededJobRevisions[key];});
  }

  function trimProcessed(room){
    var keys = Object.keys(room.processed || {});
    if (keys.length > 500) keys.slice(0, keys.length - 400).forEach(function(key){delete room.processed[key];});
  }

  function turnsForIds(room, turnIds){
    var index = {};
    (room.turns || []).forEach(function(turn){index[String(turn.id || '')]=turn;});
    return (turnIds || []).map(function(id){return index[String(id || '')];}).filter(Boolean);
  }

  async function summarizeConfirmedMemory(global, room){
    var policy=policyForRoom(room,global);var api=apiForRoom(global,room);
    var batch = Core.nextSummaryBatch(room, policy.summaryBatch);
    if (!batch) return {summaryAdded:false,summaryError:''};
    var turns = turnsForIds(room, batch.turnIds);
    if (!turns.length || turns.length !== batch.turnIds.length) {
      var missingError = '장기기억 대상 확정 턴 일부를 찾지 못했습니다.';
      room.failures.push({turnId:batch.turnIds[0] || '',error:missingError,createdAt:iso()});
      room.failures = room.failures.slice(-50);
      await saveRoom(room);
      return {summaryAdded:false,summaryError:missingError};
    }
    var system = [
      '당신은 한국어 캐릭터 롤플레잉의 장기기억 기록자다.',
      '아래에는 제타에 실제로 확정 저장된 유저와 캐릭터 답변만 있다.',
      '사건, 관계 변화, 약속, 감정선, 장소·시간, 자세·소지품, 미회수 요소를 사실대로 보존한다.',
      '새 사실을 만들거나 원문에 없는 감정과 행동을 추가하지 않는다.',
      '반드시 유효한 JSON 하나만 반환한다.'
    ].join('\n');
    var user = '[확정 원문]\n' + formatTurns(turns) + '\n\n[반환 형식]\n{"memorySummary":"확정 원문만 사용한 장기기억 요약"}';
    try {
      if(!api)throw new Error('이 채팅방에 지정된 API 설정이 없습니다.');
      var response = await callProxy(api, system, user, {jsonMode:true});
      var parsed = Core.parseModelJson(response.text);
      if (!parsed || typeof parsed.memorySummary !== 'string' || !parsed.memorySummary.trim()) throw new Error('API가 memorySummary JSON을 반환하지 않았습니다.');
      var summaryText = parsed.memorySummary.trim();
      var stale = room.summaries.find(function(summary){return String(summary.id || '')===String(batch.summaryId||'') || (summary&&summary.stale===true&&Core.sameTurnIdSet(summary.turnIds||[],batch.turnIds||[]));});
      if (stale) {
        stale.summary=summaryText;stale.stale=false;stale.turnIds=batch.turnIds.slice();stale.turnCount=batch.turnIds.length;stale.fromTurnId=batch.turnIds[0]||'';stale.toTurnId=batch.turnIds[batch.turnIds.length-1]||'';stale.updatedAt=iso();stale.retryCount=0;stale.blocked=false;stale.lastAttemptAt='';
        room.summaries=room.summaries.filter(function(summary){return summary===stale||!Core.sameTurnIdSet(summary&&summary.turnIds||[],batch.turnIds||[]);});
      } else {
        room.summaries.push({id:Core.uuid(),summary:summaryText,fromTurnId:batch.turnIds[0]||'',toTurnId:batch.turnIds[batch.turnIds.length-1]||'',turnIds:batch.turnIds.slice(),turnCount:batch.turnIds.length,stale:false,createdAt:iso()});
      }
      var completed = {};
      batch.turnIds.forEach(function(id){completed[String(id)]=1;});
      room.unsummarized = room.unsummarized.filter(function(id){return !completed[String(id)];});
      if (!policy.archiveRaw) {
        var keep = Math.max(policy.rawLimit, policy.summaryBatch);
        if (room.turns.length > keep) {
          // P1-12: 원문을 잘라내기 전에 turnId/messageId/candidateId/summaryId 매핑을
          // room.turnIndex에 보존해서, archiveRaw가 꺼진 방에서도 나중에 삭제·수정 동기화가
          // "이 메시지는 이미 원문이 잘려나간 오래된 턴"인지 구분할 수 있게 한다.
          var archivedTurns = room.turns.slice(0, room.turns.length - keep);
          var archivedIndex = Core.buildTurnIndex(archivedTurns, room.summaries).map(function(entry){entry.archived = true; return entry;});
          var indexById = {};
          (Array.isArray(room.turnIndex) ? room.turnIndex : []).concat(archivedIndex).forEach(function(entry){ if (entry && entry.turnId) indexById[entry.turnId] = entry; });
          var mergedIndex = Object.keys(indexById).map(function(id){return indexById[id];});
          room.turnIndex = mergedIndex.length > 2000 ? mergedIndex.slice(-2000) : mergedIndex;
        }
        room.turns = room.turns.slice(-keep);
      }
      await saveRoom(room);
      return {summaryAdded:true,summaryError:''};
    } catch (error) {
      var message = error && error.message ? error.message : String(error);
      room.failures.push({turnId:batch.turnIds[0] || '',error:'장기기억 요약 실패: '+message,createdAt:iso()});
      room.failures = room.failures.slice(-50);
      // P1-06/07: 실패 시 retryCount/lastAttemptAt/blocked를 실제로 기록해 core.js의
      // nextSummaryBatch가 무한 재시도·후속 배치 굶주림을 막을 수 있게 한다.
      if (batch.kind === 'stale') {
        var failedStale = room.summaries.find(function(summary){return String(summary.id || '')===batch.summaryId;});
        if (failedStale) {
          failedStale.retryCount = (Number(failedStale.retryCount) || 0) + 1;
          failedStale.lastAttemptAt = iso();
          if (failedStale.retryCount >= Core.SUMMARY_MAX_RETRY) failedStale.blocked = true;
        }
      } else {
        var placeholder=room.summaries.find(function(summary){return summary&&summary.stale===true&&Core.sameTurnIdSet(summary.turnIds||[],batch.turnIds||[]);});
        if(!placeholder){placeholder={id:Core.uuid(),summary:'',fromTurnId:batch.turnIds[0]||'',toTurnId:batch.turnIds[batch.turnIds.length-1]||'',turnIds:batch.turnIds.slice(),turnCount:batch.turnIds.length,stale:true,retryCount:0,blocked:false,createdAt:iso()};room.summaries.push(placeholder);}
        placeholder.retryCount=(Number(placeholder.retryCount)||0)+1;placeholder.lastAttemptAt=iso();if(placeholder.retryCount>=Core.SUMMARY_MAX_RETRY)placeholder.blocked=true;
      }
      await saveRoom(room);
      return {summaryAdded:false,summaryError:message};
    }
  }

  function clearRoomSummaryJob(roomId){
    var key=String(roomId||'');summaryQueueGeneration[key]=(summaryQueueGeneration[key]||0)+1;delete summaryQueues[key];
  }
  function queueSummaryJob(roomId,identity){
    var key=String(roomId||''),generation=summaryQueueGeneration[key]||0;
    var previous=summaryQueues[key]||Promise.resolve();
    var next=previous.catch(function(){}).then(async function(){
      if((summaryQueueGeneration[key]||0)!==generation)return;
      for(var attempt=0;attempt<=SAVE_RETRY_MAX;attempt++){
        try{var global=await getGlobal();var room=await getRoom(key,identity);if((summaryQueueGeneration[key]||0)!==generation)return;await summarizeConfirmedMemory(global,room);return;}
        catch(error){if(!error||error.code!=='REVISION_CONFLICT'||attempt===SAVE_RETRY_MAX){console.warn('[ZMB] background summary failed',error);return;}}
      }
    });
    summaryQueues[key]=next.finally(function(){if(summaryQueues[key]===next)delete summaryQueues[key];});
  }

  async function processTurn(input,signal){
    var global = await getGlobal();
    var identity = profileFromPayload(input);
    // P0-05: 저장 충돌(REVISION_CONFLICT) 시 room을 다시 읽어 아래 로직을 처음부터 재시도한다.
    return withRoomRetry(input.roomId, identity, async function(room){
    var api=apiForRoom(global,room);var policy=policyForRoom(room,global);
    if(isJobSuperseded(room,input)){
      Object.keys(pendingProposals).forEach(function(slot){var proposal=pendingProposals[slot];if(proposal&&String(proposal.messageId||'')===String(input.messageId||'')&&(!input.candidateId||String(proposal.candidateId||'')===String(input.candidateId||'')))delete pendingProposals[slot];});
      return {ok:false,cancelled:true,revisedReply:String(input.originalReply||''),changed:false,summaryAdded:false,error:'삭제·수정 또는 더 최신 리롤로 취소된 작업입니다.',turnId:'',promptMeta:room.lastPromptMeta||null,stats:roomStats(room,global)};
    }
    room.plotId = input.plotId || room.plotId;
    room.profileKey = identity.profileKey;
    room.profileLabel = identity.label;
    room.personaId = identity.personaId;
    room.profileIdentitySource = identity.source;
    room.activeProfileKey = identity.profileKey;
    if (input.sources) {
      room.characterPrompt = String(input.sources.characterPrompt || room.characterPrompt || '');
      room.userPersona = String(input.sources.userPersona || room.userPersona || '');
      if (input.sources.userPersona !== undefined) {
        Core.upsertPersonaFragment(room,{
          profileKey:identity.profileKey,
          personaId:identity.personaId,
          label:identity.label,
          text:String(input.sources.userPersona || ''),
          active:true,
          source:identity.source,
          lastSeenAt:iso()
        });
      }
      if (Array.isArray(input.sources.lorebookSnapshots)) room.lorebookSnapshots = input.sources.lorebookSnapshots.filter(Boolean).slice(0, 5);
    }
    var lorebookState = lorebookLoadState(room);
    var preflightErrors = [];
    if (input.sourceLoadError) preflightErrors.push('제타 설정 수집 실패: ' + String(input.sourceLoadError));
    if (!api || !api.apiKey || !api.model) preflightErrors.push('이 방에서 사용할 API 프리셋을 먼저 연결하세요.');
    if (!Core.mergeUniqueTextSources([room.characterPrompt,room.manualCharacter])) preflightErrors.push('캐릭터 프롬프트를 읽지 못했습니다. 자동 수집을 다시 시도하거나 설정에서 직접 보충하세요.');
    // P1-13: messageId/candidateId가 없으면 검수 결과를 나중에 저장(PUT)할 방법이 없다.
    // saveFinalReply()에서 뒤늦게 실패시켜 AI 호출 비용을 낭비하지 않도록 여기서 먼저 걸러낸다.
    if (!String(input.messageId || '') || !String(input.candidateId || '')) preflightErrors.push('답변 ID(messageId/candidateId)를 찾지 못해 자동 검수 결과를 저장할 수 없습니다. 이번 답변은 검수를 건너뜁니다.');
    if (lorebookState.missing.length) preflightErrors.push('선택한 로어북 원문을 불러오지 못했습니다. 누락 ID: ' + lorebookState.missing.join(', '));
    if (lorebookState.partial.length) preflightErrors.push('선택한 로어북 일부가 부분만 로드되었습니다(목록 예상 ' + lorebookState.expectedItemTotal + '항목 / 실제 ' + lorebookState.actualItemTotal + '항목). 부분 로드 ID: ' + lorebookState.partial.join(', '));
    if (lorebookState.hasStale) preflightErrors.push('선택한 로어북이 이전 캐시 상태라 최신 원문을 확인하지 못했습니다. 다시 불러온 뒤 검수합니다. 오래된 ID: '+lorebookState.stale.join(', '));
    var preflightError = preflightErrors.join(' / ');
    var key = dedupeKey(input);
    if (room.processed[key] && /^(success|applied|staged)$/.test(String(room.processed[key].status || ''))) {
      return {ok:true,duplicate:true,revisedReply:String(room.processed[key].revisedReply || input.originalReply || ''),summaryAdded:false,turnId:String(room.processed[key].turnId || input.turnId || ''),promptMeta:room.lastPromptMeta || null};
    }
    var existingTurn = String(input.messageId || '') ? room.turns.find(function(turn){return String(turn.messageId || '')===String(input.messageId || '');}) : null;
    var turnId = existingTurn ? String(existingTurn.id || '') : String(input.turnId || Core.uuid());
    var slot = pendingKey(room, turnId);
    var existingProposal = pendingProposals[slot] || (room.activeProposals && room.activeProposals[slot]) || null;
    if (existingProposal && existingProposal.dedupeKey === key) {
      pendingProposals[slot]=existingProposal;
      room.activeProposals=room.activeProposals&&typeof room.activeProposals==='object'?room.activeProposals:{};
      if(!room.activeProposals[slot]){room.activeProposals[slot]=existingProposal;await saveRoom(room);}
      return {ok:!existingProposal.callError,duplicate:true,revisedReply:existingProposal.proposedAssistant,summaryAdded:false,error:existingProposal.callError,warning:existingProposal.auditError,turnId:turnId,promptMeta:room.lastPromptMeta||null};
    }
    var shouldCall = !preflightError && smartNeedsCall(global, room, input);
    var revised = String(input.originalReply || '');
    var changed = false;
    var issues = [];
    var built = null;
    var callError = preflightError;
    var auditError = '';
    var firstUsage = {};
    var auditUsage = {};
    var upstreamAttempts = 0;
    var timeoutMs = 0;
    var apiCalls = 0;
    var secondPassStatus = policy.secondPass === false ? 'disabled' : 'pending';
    var secondPassLorebookMode = '';
    var secondPassFallbackReason = '';

    if (shouldCall) {
      try {
        built = buildPrompt(global, room, Object.assign({}, input, {turnId:turnId}));
        apiCalls += 1;
        var firstResponse;
        try{
          firstResponse = await callProxy(api, built.system, built.user, {jsonMode:true,signal:signal});
        }catch(firstFailure){
          if(isRateLimitError(firstFailure))throw firstFailure;
          if(isContextLimitError(firstFailure)){
            built=buildPrompt(global,room,Object.assign({},input,{turnId:turnId}),{startLevel:2,tokenBudgetOverride:Math.max(8000,Math.floor(built.maxContextTokens*0.70))});
            apiCalls += 1;
            firstResponse=await callProxy(api,built.system,built.user,{jsonMode:true,signal:signal});
          }else throw firstFailure;
        }
        firstUsage = firstResponse.usage || {};upstreamAttempts += Number(firstResponse.upstreamAttempts)||1;timeoutMs=Math.max(timeoutMs,Number(firstResponse.timeoutMs)||0);
        var parsed = Core.parseModelJson(firstResponse.text);
        if (!parsed || typeof parsed.revisedReply !== 'string' || !parsed.revisedReply.trim()) {
          throw new Error('API가 revisedReply JSON을 반환하지 않았습니다.');
        }
        revised = validateRevision(input.originalReply, parsed.revisedReply);
        issues = Array.isArray(parsed.issues) ? parsed.issues.map(String).slice(0, 20) : [];
        if (secondPassNeeded(policy, input.originalReply, revised, issues)) {
          try {
            var auditRun = await runSecondPass(global,room,Object.assign({},input,{turnId:turnId}),api,built,revised,signal);
            apiCalls += Number(auditRun.apiCalls)||0;
            secondPassLorebookMode=String(auditRun.built&&auditRun.built.manifest&&auditRun.built.manifest.lorebookMode||'');
            secondPassFallbackReason=String(auditRun.fallbackReason||'');
            var auditResponse = auditRun.response;
            auditUsage = auditResponse.usage || {};upstreamAttempts += Number(auditResponse.upstreamAttempts)||1;timeoutMs=Math.max(timeoutMs,Number(auditResponse.timeoutMs)||0);
            var audited = Core.parseModelJson(auditResponse.text);
            if (!audited || typeof audited !== 'object') throw new Error('2차 검증 JSON을 읽지 못했습니다.');
            if (audited.approved === false && (!audited.revisedReply || !String(audited.revisedReply).trim())) throw new Error('2차 검증이 문제를 발견했지만 수정 답변을 반환하지 않았습니다.');
            if (typeof audited.revisedReply === 'string' && audited.revisedReply.trim()) {
              var auditedReply = validateRevision(input.originalReply, audited.revisedReply);
              secondPassStatus = Core.normalizeSpace(auditedReply) === Core.normalizeSpace(revised) ? 'approved' : 'revised';
              revised = auditedReply;
            } else {
              secondPassStatus = 'approved';
            }
            if (Array.isArray(audited.issues)) issues = issues.concat(audited.issues.map(String)).slice(0, 20);
          } catch (auditFailure) {
            var auditFailureMeta=auditFailure&&auditFailure.secondPassMeta||{};
            apiCalls+=Number(auditFailureMeta.apiCalls)||0;
            secondPassLorebookMode=secondPassLorebookMode||String(auditFailureMeta.lorebookMode||'');
            secondPassFallbackReason=secondPassFallbackReason||String(auditFailureMeta.fallbackReason||'');
            auditError = auditFailure && auditFailure.message ? auditFailure.message : String(auditFailure);
            secondPassStatus = 'failed-kept-first-pass';
          }
        } else if (policy.secondPass !== false) {
          secondPassStatus = 'skipped-conditional';
        }
        changed = Core.normalizeSpace(revised) !== Core.normalizeSpace(input.originalReply);
      } catch (error) {
        if(signal&&signal.aborted)throw error;
        callError = error && error.message ? error.message : String(error);
        secondPassStatus = 'skipped-first-pass-failed';
        if (!policy.keepOriginalOnFail) throw error;
        revised = String(input.originalReply || '');
        changed = false;
      }
    } else {
      secondPassStatus = preflightError ? 'skipped-preflight-failed' : 'skipped-smart';
    }

    // P0-04: AI 결과를 iframe 메모리(pendingProposals)뿐 아니라 room.activeProposals에도
    // 즉시 영속화한다. 이렇게 하면 stageTurn 호출 전에 새로고침·iframe 제거·브라우저 종료가
    // 일어나도 다음 로드 시 room에서 미완료 제안을 복구할 수 있다.
    var promptMeta = built ? Object.assign({},built.manifest) : {
      createdAt:iso(),
      characterChars:0,
      personaChars:0,
      personaFragmentCount:0,
      personaLabels:[],
      missingPersonaKeys:[],
      lorebookCount:(room.lorebookSnapshots||[]).length,
      lorebookItemCount:Core.combineLorebookItems(room.lorebookSnapshots||[]).length,
      relevantLorebookItems:0,
      lorebookChars:0,
      allLorebookItemsIncluded:true,
      summariesIncluded:0,
      summariesTotal:0,
      recentIncluded:0,
      recentTotal:0,
      dynamicChars:String(input.userText||'').length+String(input.originalReply||'').length,
      requiredChars:0,
      usedChars:0,
      estimatedTokens:0,
      maxContextChars:Number(policy.maxContextChars)||300000,
      maxContextTokens:Number(policy.maxContextTokens)||350000,
      allRequiredSourcesIncluded:true,
      staticPrefixTokens:0,
      cacheFriendlyPrefix:true,
      cachedTokens:0,
      secondPassStatus:secondPassStatus,
      secondPassError:auditError
    };
    promptMeta.secondPassStatus = secondPassStatus;
    promptMeta.secondPassError = auditError;
    promptMeta.secondPassLorebookMode=secondPassLorebookMode;
    promptMeta.secondPassFallbackReason=secondPassFallbackReason;
    promptMeta.cachedTokens = Number(firstUsage.cachedTokens || 0) + Number(auditUsage.cachedTokens || 0);
    promptMeta.inputTokens = Number(firstUsage.inputTokens || 0) + Number(auditUsage.inputTokens || 0);
    promptMeta.outputTokens = Number(firstUsage.outputTokens || 0) + Number(auditUsage.outputTokens || 0);
    promptMeta.apiCalls = apiCalls;
    promptMeta.upstreamAttempts = upstreamAttempts;
    promptMeta.timeoutMs = timeoutMs;
    promptMeta.error = callError;
    room.lastPromptMeta = promptMeta;

    var proposalRecord = {
      dedupeKey:key,
      turnId:turnId,
      userText:String(input.userText || ''),
      originalAssistant:String(input.originalReply || ''),
      proposedAssistant:revised,
      messageId:String(input.messageId || ''),
      candidateId:String(input.candidateId || ''),
      requestId:String(input.requestId || ''),
      jobRevision:jobRevision(input),
      formatSnapshot:Core.inspectReplyFormat(String(input.originalReply || '')),
      changed:changed,
      issues:issues,
      improvementStatus:callError ? 'failed' : (auditError ? 'audit-failed' : (shouldCall ? 'success' : 'skipped')),
      improvementError:[callError,auditError].filter(Boolean).join(' / '),
      callError:callError,
      auditError:auditError,
      status:'proposed',
      createdAt:iso()
    };
    pendingProposals[slot] = proposalRecord;
    room.activeProposals = room.activeProposals && typeof room.activeProposals === 'object' ? room.activeProposals : {};
    room.activeProposals[slot] = proposalRecord;
    var activeProposalKeys = Object.keys(room.activeProposals);
    if (activeProposalKeys.length > 60) {
      activeProposalKeys.slice(0, activeProposalKeys.length - 40).forEach(function(oldSlot){ delete room.activeProposals[oldSlot]; });
    }
    await saveRoom(room);

    var pendingKeys = Object.keys(pendingProposals);
    if (pendingKeys.length > 100) pendingKeys.slice(0,pendingKeys.length-80).forEach(function(pending){delete pendingProposals[pending];});

    return {
      ok:!callError,
      revisedReply:revised,
      changed:changed,
      summaryAdded:false,
      error:callError,
      warning:auditError,
      promptMeta:promptMeta,
      turnId:turnId,
      stats:roomStats(room, global)
    };
    });
  }

  async function getRecoveryJobs(input){
    var room=await getRoom(input.roomId,profileFromPayload(input));
    var jobs=Object.keys(room.activeProposals||{}).map(function(slot){return Object.assign({slot:slot},room.activeProposals[slot]||{});}).filter(function(job){return job&&job.turnId;}).slice(-20);
    return {jobs:jobs};
  }
  async function discardProposal(input){
    var identity=profileFromPayload(input);
    return withRoomRetry(input.roomId,identity,async function(room){
      var removed=false;
      Object.keys(room.activeProposals||{}).forEach(function(slot){var proposal=room.activeProposals[slot];if((input.turnId&&String(proposal&&proposal.turnId||'')===String(input.turnId))||(input.slot&&slot===input.slot)){delete room.activeProposals[slot];delete pendingProposals[slot];removed=true;}});
      if(removed)await saveRoom(room);return {removed:removed};
    });
  }

  async function stageTurn(input){
    var global = await getGlobal();
    var identity = profileFromPayload(input);
    // P0-05: 저장 충돌 시 room을 다시 읽어 아래 로직을 처음부터 재시도한다.
    return withRoomRetry(input.roomId, identity, async function(room){
    var turnId = String(input.turnId || '');
    var slot = pendingKey(room, turnId);
    // P0-04: 메모리(pendingProposals)에 없으면 room.activeProposals(IndexedDB)에서 복구를 시도한다.
    // 새로고침·iframe 재생성으로 메모리가 비어도 다음 메시지가 오기 전까지는 제안이 유실되지 않는다.
    var proposal = pendingProposals[slot] || (room.activeProposals && room.activeProposals[slot]) || null;
    if (!proposal) {
      var pending = room.pendingTurn ? Core.normalizePendingTurn(room.pendingTurn) : null;
      var duplicate = Boolean(pending && pending.candidates.some(function(item){return String(item.turnId||'')===turnId;}));
      return {updated:false,duplicate:duplicate,pending:duplicate ? pending : null,stats:roomStats(room,global)};
    }
    if(isJobSuperseded(room,{messageId:proposal.messageId,candidateId:proposal.candidateId,jobRevision:proposal.jobRevision||input.jobRevision})){
      delete pendingProposals[slot];if(room.activeProposals)delete room.activeProposals[slot];await saveRoom(room);
      return {updated:false,cancelled:true,pendingStored:false,noMemoryStored:false,stats:roomStats(room,global)};
    }
    var applied = input.applied === true;
    var finalReply = applied && typeof input.finalReply === 'string' && input.finalReply.trim() ? input.finalReply.trim() : proposal.originalAssistant;
    var editError = String(input.error || '');
    var stagedAt = iso();
    if (proposal.callError) room.failures.push({turnId:turnId,error:proposal.callError,createdAt:stagedAt});
    if (proposal.auditError) room.failures.push({turnId:turnId,error:'2차 검증 실패(1차 수정본 유지): '+proposal.auditError,createdAt:stagedAt});
    if (!applied && editError) room.failures.push({turnId:turnId,error:'제타 수정 저장 실패: '+editError,createdAt:stagedAt});
    room.failures = room.failures.slice(-50);

    if (room.memoryEnabled === false) {
      room.pendingTurn = null;
      room.processed[proposal.dedupeKey] = {status:applied ? 'applied-no-memory' : 'edit-failed-no-memory',turnId:turnId,candidateId:proposal.candidateId,at:stagedAt,editError:editError};
      trimProcessed(room);
      delete pendingProposals[slot];
      if (room.activeProposals) delete room.activeProposals[slot];
      await saveRoom(room);
      return {updated:true,memoryStored:false,pendingStored:false,noMemoryStored:true,summaryAdded:false,summaryError:'',turn:null,stats:roomStats(room,global)};
    }

    var staged = Core.stagePendingTurn(room, {
      dedupeKey:proposal.dedupeKey,
      turnId:turnId,
      messageId:proposal.messageId,
      candidateId:proposal.candidateId,
      userText:proposal.userText,
      originalAssistant:proposal.originalAssistant,
      proposedAssistant:proposal.proposedAssistant,
      finalAssistant:finalReply,
      changed:finalReply !== String(proposal.originalAssistant || '').trim(),
      issues:proposal.issues,
      improvementStatus:proposal.callError ? 'failed' : (!applied && proposal.changed ? 'edit-failed' : proposal.improvementStatus),
      improvementError:proposal.improvementError,
      editApplied:applied,
      editStatus:applied ? 'applied' : 'failed',
      editError:editError,
      requestId:proposal.requestId,
      createdAt:proposal.createdAt,
      stagedAt:stagedAt
    });
    room.processed[proposal.dedupeKey] = {status:'staged',revisedReply:finalReply,turnId:turnId,candidateId:proposal.candidateId,at:stagedAt,editError:editError};
    trimProcessed(room);
    delete pendingProposals[slot];
    if (room.activeProposals) delete room.activeProposals[slot];
    await saveRoom(room);
    return {updated:true,memoryStored:false,pendingStored:true,replacedPending:staged.replaced,pending:staged.pending,summaryAdded:false,summaryError:'',stats:roomStats(room,global)};
    });
  }

  async function importBaselineTurns(input){
    var identity=profileFromPayload(input),pairs=Core.normalizeHistoryPairs(input.pairs||[],10);
    if(!pairs.length)return {imported:0,total:0};
    return withRoomRetry(input.roomId,identity,async function(room){
      var existing={};(room.turns||[]).forEach(function(turn){existing[String(turn.messageId||'')]=1;});
      var imported=0;
      pairs.forEach(function(pair){
        var messageId=String(pair.messageId||('baseline:'+Core.stableFingerprint(pair.userText+'\n'+pair.assistantText)));
        if(existing[messageId])return;
        var turnId='baseline:'+Core.stableFingerprint(String(input.roomId||'')+'|'+messageId);
        room.turns.push(Core.normalizeTurnRecord({id:turnId,messageId:messageId,userText:pair.userText,variants:[{candidateId:String(pair.candidateId||'baseline'),originalAssistant:pair.assistantText,finalAssistant:pair.assistantText,changed:false,createdAt:iso()}],activeCandidateId:String(pair.candidateId||'baseline'),createdAt:iso()}));
        room.unsummarized.push(turnId);existing[messageId]=1;imported++;
      });
      if(imported)await saveRoom(room);
      return {imported:imported,total:pairs.length};
    });
  }

  async function finalizePendingTurn(input){
    var global = await getGlobal();
    var identity = profileFromPayload(input);
    // P0-05: 저장 충돌 시 room을 다시 읽어 아래 로직을 처음부터 재시도한다.
    return withRoomRetry(input.roomId, identity, async function(room){
    if (!room.pendingTurn) return {updated:false,memoryStored:false,summaryAdded:false,summaryError:'',stats:roomStats(room,global)};
    if (room.memoryEnabled === false) {
      room.pendingTurn = null;
      await saveRoom(room);
      return {updated:true,memoryStored:false,summaryAdded:false,summaryError:'',stats:roomStats(room,global)};
    }
    var pending = Core.normalizePendingTurn(room.pendingTurn);
    var committed = Core.commitPendingTurn(room, iso(), String(input.selectedCandidateId || pending.selectedCandidateId || ''));
    if (!committed.changed || !committed.turn) return {updated:false,memoryStored:false,summaryAdded:false,summaryError:'',stats:roomStats(room,global)};
    var active = Core.canonicalTurn(committed.turn);
    var chosen = committed.chosen || null;
    room.formatProfile = Core.observeOutputFormat(room.formatProfile, active && active.finalAssistant || '');
    if (chosen && chosen.dedupeKey) {
      room.processed[chosen.dedupeKey] = {status:'applied',revisedReply:String(active && active.finalAssistant || ''),turnId:committed.turn.id,candidateId:chosen.candidateId,at:iso(),editError:chosen.editError || ''};
      trimProcessed(room);
    }
    if (committed.removedTurnIds && committed.removedTurnIds.length) {
      var removed={};committed.removedTurnIds.forEach(function(id){removed[String(id)]=1;});
      room.summaries=room.summaries.filter(function(summary){return !(summary&&Array.isArray(summary.turnIds)&&summary.turnIds.some(function(id){return removed[String(id)];}));});
    }
    await saveRoom(room);
    queueSummaryJob(input.roomId,identity);
    return {updated:true,memoryStored:true,turn:committed.turn,summaryAdded:false,summaryQueued:true,summaryError:'',stats:roomStats(room,global)};
    });
  }

  async function syncEditedReply(input){
    var global=await getGlobal(),identity=profileFromPayload(input);
    return withRoomRetry(input.roomId,identity,async function(room){
      supersedeJobsInRoom(room,input);
      Object.keys(pendingProposals).forEach(function(slot){var proposal=pendingProposals[slot];if(proposal&&String(proposal.messageId||'')===String(input.messageId||'')&&(!input.candidateId||String(proposal.candidateId||'')===String(input.candidateId||'')))delete pendingProposals[slot];});
      var result=Core.syncEditedReply(room,input);
      if(!result.changed){await saveRoom(room);return {updated:false,result:result,stats:roomStats(room,global)};}
      if(result.removedTurnIds&&result.removedTurnIds.length){
        var removed={};result.removedTurnIds.forEach(function(id){removed[String(id)]=1;});
        room.summaries=room.summaries.filter(function(summary){return !(summary&&Array.isArray(summary.turnIds)&&summary.turnIds.some(function(id){return removed[String(id)];}));});
      }
      if(!result.pending&&result.turn){
        var active=Core.canonicalTurn(result.turn);
        room.formatProfile=Core.observeOutputFormat(room.formatProfile,active&&active.finalAssistant||'');
      }
      room.processed=Core.purgeProcessedForRemoval(room.processed,result.removedTurnIds||[],result.removedCandidateId||'');
      await saveRoomClean(room);
      return {updated:true,result:result,stats:roomStats(room,global)};
    });
  }

  function roomStats(room, global){
    var rawLimit = policyForRoom(room,global).rawLimit;
    return {
      turnCount:room.turns.length,
      recentCount:Math.min(rawLimit, room.turns.length),
      summaryCount:room.summaries.filter(function(summary){return summary && summary.stale !== true;}).length,
      staleSummaryCount:room.summaries.filter(function(summary){return summary && summary.stale === true;}).length,
      failCount:room.failures.length,
      unsummarizedCount:room.unsummarized.length,
      pendingCandidateCount:room.pendingTurn ? Core.normalizePendingTurn(room.pendingTurn).candidates.length : 0
    };
  }

  async function invalidateDeletedMessage(payload){
    var global=await getGlobal(),identity=profileFromPayload(payload);
    return withRoomRetry(payload.roomId,identity,async function(room){
      supersedeJobsInRoom(room,payload);
      Object.keys(pendingProposals).forEach(function(slot){var proposal=pendingProposals[slot];if(proposal&&String(proposal.messageId||'')===String(payload.messageId||'')&&(!payload.candidateId||String(proposal.candidateId||'')===String(payload.candidateId||'')))delete pendingProposals[slot];});
      var result=Core.invalidateDeletedMessage(room,payload);
      if(!result.changed){await saveRoom(room);return {updated:false,result:result,stats:roomStats(room,global)};}
      if(result.removedTurnIds.length){
        var removed={};result.removedTurnIds.forEach(function(id){removed[String(id)]=1;});
        room.summaries=room.summaries.filter(function(summary){return !(summary&&Array.isArray(summary.turnIds)&&summary.turnIds.some(function(id){return removed[String(id)];}));});
        var summarized={};room.summaries.forEach(function(summary){if(summary&&summary.stale!==true)(summary.turnIds||[]).forEach(function(id){summarized[String(id)]=1;});});
        room.unsummarized=room.turns.map(function(turn){return String(turn.id||'');}).filter(function(id){return id&&!summarized[id];});
      }
      room.processed=Core.purgeProcessedForRemoval(room.processed,result.removedTurnIds||[],result.removedCandidateId||'');
      await saveRoomClean(room);
      return {updated:true,result:result,stats:roomStats(room,global)};
    });
  }

  async function saveSources(payload){
    var identity=profileFromPayload(payload),global=await getGlobal();
    return withRoomRetry(payload.roomId,identity,async function(room){
      room.plotId=payload.plotId||room.plotId;room.label=payload.label||room.label;
      room.profileKey=identity.profileKey;room.profileLabel=identity.label;room.personaId=identity.personaId;room.profileIdentitySource=identity.source;room.activeProfileKey=identity.profileKey;
      if(payload.characterPrompt!==undefined)room.characterPrompt=String(payload.characterPrompt||'');
      if(payload.userPersona!==undefined){
        room.userPersona=String(payload.userPersona||'');
        Core.upsertPersonaFragment(room,{profileKey:identity.profileKey,personaId:identity.personaId,label:identity.label,text:room.userPersona,active:true,source:identity.source,lastSeenAt:iso()});
      }
      if(payload.lorebookSnapshots!==undefined)room.lorebookSnapshots=Array.isArray(payload.lorebookSnapshots)?payload.lorebookSnapshots.filter(Boolean).slice(0,5):[];
      if(payload.selectedLorebookIds!==undefined)room.selectedLorebookIds=Core.normalizeLorebookSelection(payload.selectedLorebookIds,5);
      await saveRoom(room);
      return {room:room,stats:roomStats(room,global)};
    });
  }

  async function getStatus(payload){
    payload = payload && typeof payload === 'object' ? payload : {roomId:String(payload || '')};
    var roomId = String(payload.roomId || '');
    var global = await getGlobal();
    var room = roomId ? await getRoom(roomId, profileFromPayload(payload)) : null;
    var lorebookState = room ? lorebookLoadState(room) : {selected:[],loadedCount:0,missing:[],complete:false};
    return {
      version:VERSION,
      configured:Boolean(apiForRoom(global,room)&&apiForRoom(global,room).apiKey&&apiForRoom(global,room).model),
      provider:apiForRoom(global,room)&&apiForRoom(global,room).provider||'',
      model:apiForRoom(global,room)&&apiForRoom(global,room).model||'',
      roomConfigured:lorebookState.complete,
      selectedLorebookIds:lorebookState.selected,
      selectedLorebookCount:lorebookState.selected.length,
      loadedLorebookCount:lorebookState.loadedCount,
      missingLorebookIds:lorebookState.missing,
      stats:room ? roomStats(room, global) : null,
      memoryEnabled:room ? room.memoryEnabled !== false : true,
      fastOutput:room ? room.fastOutput === true : false,
      profileKey:room ? room.profileKey : '',
      profileLabel:room ? room.profileLabel : '',
      silent:room ? policyForRoom(room,global).silent !== false : true,
      mode:room ? policyForRoom(room,global).mode : 'always',
      secondPass:room ? policyForRoom(room,global).secondPass : 'conditional',
      personaFragmentCount:room ? Core.formatPersonaBundle(room.personaFragments||[],room.selectedPersonaKeys||[],room.activeProfileKey||room.profileKey).count : 0,
      lastPromptMeta:room ? room.lastPromptMeta || null : null
    };
  }

  function $(id){ return document.getElementById(id); }
  function setNotice(message, error){
    var el = $('notice');
    el.textContent = message || '';
    el.className = 'notice' + (message ? ' show' : '') + (error ? ' error' : '');
  }
  function switchTab(name){
    document.querySelectorAll('.tab').forEach(function(el){ el.classList.toggle('active', el.dataset.tab === name); });
    document.querySelectorAll('.panel').forEach(function(el){ el.classList.toggle('active', el.dataset.panel === name); });
  }
  function checkedLorebookIdsRaw(){
    return Array.from(document.querySelectorAll('#lorebookList input[type="checkbox"]:checked')).map(function(input){return input.value;});
  }
  function selectedLorebookIdsFromUi(){
    return Core.normalizeLorebookSelection(checkedLorebookIdsRaw(), 5);
  }
  function updateLorebookCount(){
    var selected = selectedLorebookIdsFromUi();
    $('lorebookCount').textContent = selected.length + ' / 5 선택';
    return selected;
  }
  function fillLorebooks(room){
    var wrap = $('lorebookList');
    var list = (currentContext.lorebooks || []).slice();
    (room.lorebookSnapshots || []).forEach(function(book){
      if(!book || !book.id || list.some(function(item){return String(item.id||'')===String(book.id||'');}))return;
      list.push({id:String(book.id),title:String(book.title||book.name||'이름 없는 로어북'),itemCount:Array.isArray(book.items)?book.items.length:0});
    });
    var selected = Core.normalizeLorebookSelection(room.selectedLorebookIds, 5);
    var connected = Core.normalizeLorebookSelection(currentContext.connectedLorebookIds, 5);
    wrap.innerHTML = '';
    if (!list.length) {
      var empty = document.createElement('div');
      empty.className = 'lorebook-empty';
      empty.textContent = '제타 로어북 목록을 불러오는 중입니다.';
      wrap.appendChild(empty);
      updateLorebookCount();
      return;
    }
    list.forEach(function(lb){
      var id = String(lb.id || '');
      var label = document.createElement('label');
      label.className = 'lorebook-option';
      var input = document.createElement('input');
      input.type = 'checkbox';
      input.value = id;
      input.checked = selected.indexOf(id) !== -1;
      var body = document.createElement('span');
      body.className = 'lorebook-option-body';
      var title = document.createElement('strong');
      title.textContent = String(lb.title || '이름 없는 로어북');
      var meta = document.createElement('small');
      meta.textContent = Number(lb.itemCount || (lb.items || []).length || 0) + '개 항목' + (connected.indexOf(id) !== -1 ? ' · 현재 플롯 연결됨' : '');
      body.append(title, meta);
      label.append(input, body);
      input.addEventListener('change', function(){
        var chosen = checkedLorebookIdsRaw();
        if (this.checked && chosen.length > 5) {
          this.checked = false;
          setNotice('로어북은 한 방에서 최대 5개까지 선택할 수 있습니다.', true);
        } else if ($('notice').textContent.indexOf('최대 5개') !== -1) setNotice('', false);
        updateLorebookCount();
      });
      wrap.appendChild(label);
    });
    updateLorebookCount();
  }
  function selectedPersonaKeysFromUi(){
    return Array.from(document.querySelectorAll('#personaFragmentList input[type="checkbox"]:checked')).map(function(input){return input.value;}).filter(function(key,index,list){return key && list.indexOf(key)===index;});
  }
  function updatePersonaFragmentCount(){
    var count=selectedPersonaKeysFromUi().length;
    $('personaFragmentCount').textContent=count+'개 적용';
    return count;
  }
  function fillPersonaFragments(room){
    var wrap=$('personaFragmentList');
    var fragments=Core.normalizePersonaFragments(room.personaFragments||[]);
    var selected=Array.isArray(room.selectedPersonaKeys)?room.selectedPersonaKeys.map(String):fragments.map(function(item){return item.profileKey;});
    wrap.innerHTML='';
    if(!fragments.length){
      var empty=document.createElement('div');empty.className='lorebook-empty';empty.textContent='이 방에서 감지된 유저 프로필이 아직 없습니다.';wrap.appendChild(empty);updatePersonaFragmentCount();return;
    }
    fragments.forEach(function(fragment){
      var label=document.createElement('label');label.className='persona-fragment-option';
      var input=document.createElement('input');input.type='checkbox';input.value=fragment.profileKey;input.checked=selected.indexOf(fragment.profileKey)!==-1;
      var body=document.createElement('span');body.className='persona-fragment-body';
      var title=document.createElement('strong');title.textContent=fragment.label+(fragment.profileKey===room.activeProfileKey?' · 현재 선택됨':'');
      var meta=document.createElement('small');meta.textContent=(fragment.text?fragment.text.length:0)+'자 · '+String(fragment.profileKey||'');
      body.append(title,meta);label.append(input,body);input.addEventListener('change',updatePersonaFragmentCount);wrap.appendChild(label);
    });
    updatePersonaFragmentCount();
  }
  function addContextMetric(wrap,label,value,full,className){
    var el=document.createElement('div');el.className='context-metric'+(full?' full':'');
    var title=document.createElement('strong');title.textContent=label;
    var text=document.createElement('span');text.textContent=String(value==null?'':value);if(className)text.className=className;
    el.append(title,text);wrap.appendChild(el);
  }
  function renderContextManifest(meta){
    var wrap=$('contextManifest');wrap.innerHTML='';
    if(!meta){wrap.className='context-manifest empty';wrap.textContent='아직 API에 보낸 문맥 기록이 없습니다.';return;}
    wrap.className='context-manifest';
    addContextMetric(wrap,'캐릭터 프롬프트',Number(meta.characterChars||0).toLocaleString()+'자');
    addContextMetric(wrap,'유저 프로필 묶음',Number(meta.personaFragmentCount||0)+'개 · '+Number(meta.personaChars||0).toLocaleString()+'자');
    var loreMode=String(meta.lorebookMode||'keyword');
    var loreModeLabel=loreMode==='keyword'?'명시 키워드 발동 원문':(loreMode==='compact'?'자동 축소 전송':'원문 전송');
    if(meta.lorebookFallbackReason)loreModeLabel+=' · '+String(meta.lorebookFallbackReason);
    addContextMetric(wrap,'로어북',Number(meta.lorebookCount||0)+'개 · '+Number(meta.lorebookItemCount||0)+'항목 · 저장 '+Number(meta.lorebookStoredChars||meta.lorebookChars||0).toLocaleString()+'자 · 전송 '+Number(meta.lorebookChars||0).toLocaleString()+'자');
    addContextMetric(wrap,'로어북 전송 방식',loreModeLabel);
    addContextMetric(wrap,'답변당 입력 예산',Number(meta.replyInputTokenBudget||0).toLocaleString('ko-KR')+'토큰 · 이번 단계 '+Number(meta.passTokenBudget||0).toLocaleString('ko-KR')+'토큰');
    if(meta.secondPassLorebookMode){
      var secondLoreMode=String(meta.secondPassLorebookMode||'keyword');
      var secondLoreLabel=secondLoreMode==='keyword'?'명시 키워드 발동 원문':(secondLoreMode==='compact'?'자동 축소 전송':'원문 전송');
      if(meta.secondPassFallbackReason)secondLoreLabel+=' · '+String(meta.secondPassFallbackReason);
      addContextMetric(wrap,'2차 로어북 전송 방식',secondLoreLabel);
    }
    addContextMetric(wrap,'장면 우선 로어',Number(meta.relevantLorebookItems||0)+'항목');
    addContextMetric(wrap,'최근 기억',Number(meta.recentIncluded||0)+'/'+Number(meta.recentTotal||0)+'턴 · 요약 '+Number(meta.summariesIncluded||0)+'/'+Number(meta.summariesTotal||0));
    addContextMetric(wrap,'고정 앞부분',Number(meta.systemChars||0).toLocaleString()+'자 · 약 '+Number(meta.staticPrefixTokens||0).toLocaleString()+'토큰');
    addContextMetric(wrap,'전체 입력 추정',Number(meta.usedChars||0).toLocaleString()+'자 · 약 '+Number(meta.estimatedTokens||0).toLocaleString()+'토큰');
    addContextMetric(wrap,'실제 API 사용',Number(meta.apiCalls||0)+'회 · 입력 '+Number(meta.inputTokens||0).toLocaleString()+' / 출력 '+Number(meta.outputTokens||0).toLocaleString()+'토큰');
    addContextMetric(wrap,'2차 검증',String(meta.secondPassStatus||'기록 없음')+(meta.secondPassError?' · '+meta.secondPassError:''));
    addContextMetric(wrap,'제공사 보고 캐시 적중',Number(meta.cachedTokens||0).toLocaleString()+'토큰');
    addContextMetric(wrap,'필수 자료 상태',meta.allRequiredSourcesIncluded?'정상 · 전체 복사본은 로컬 보존, API에는 키워드 발동 항목만 사용':'확인 필요 · 누락/부분/오래된 자료 또는 프로필 키 '+(meta.missingPersonaKeys||[]).join(', '),true,meta.allRequiredSourcesIncluded?'context-ok':'context-warn');
    addContextMetric(wrap,'실제 적용 프로필',Array.isArray(meta.personaLabels)&&meta.personaLabels.length?meta.personaLabels.join(' + '):'없음',true);
  }

  function createReplyComparison(reply,label){
    var details=document.createElement('details');details.className='reply-compare';
    var summary=document.createElement('summary');summary.textContent=label||'원본과 현재본 비교';details.append(summary);
    var rendered=false;
    details.addEventListener('toggle',function(){
      if(!details.open||rendered)return;rendered=true;
      var grid=document.createElement('div');grid.className='reply-compare-grid';
      var original=document.createElement('section');original.className='reply-version';
      var originalTitle=document.createElement('strong');originalTitle.textContent='제타 최초 원본';
      var originalText=document.createElement('div');originalText.textContent=String(reply&&reply.originalAssistant||'');
      original.append(originalTitle,originalText);
      var current=document.createElement('section');current.className='reply-version';
      var currentTitle=document.createElement('strong');currentTitle.textContent='현재 확정본';
      var currentText=document.createElement('div');currentText.textContent=String(reply&&reply.finalAssistant||'');
      current.append(currentTitle,currentText);grid.append(original,current);details.append(grid);
    });
    return details;
  }

  function renderRoom(room, global){
    $('roomLabel').textContent = currentContext.label || room.label || '현재 채팅방';
    $('roomId').textContent = room.roomId || currentContext.roomId || '';
    $('profileLabel').textContent = room.profileLabel || currentContext.profileLabel || '기본 프로필';
    $('profileIdentity').textContent = (room.profileIdentitySource === 'id' ? '제타 페르소나 ID · ' : '이름·설명 지문 · ') + String(room.profileKey || '');
    $('memoryEnabled').checked = room.memoryEnabled !== false;
    $('fastOutput').checked = room.fastOutput === true;
    updateMemoryState(room.memoryEnabled !== false);
    fillPersonaFragments(room);
    fillLorebooks(room);
    $('manualCharacter').value = room.manualCharacter || '';
    $('manualPersona').value = room.manualPersona || '';
    renderContextManifest(room.lastPromptMeta || null);
    var stats = roomStats(room, global);
    $('turnCount').textContent = stats.turnCount;
    $('recentCount').textContent = stats.recentCount;
    $('summaryCount').textContent = stats.summaryCount;
    $('failCount').textContent = stats.failCount;
    var failureList=$('failureList');failureList.innerHTML='';
    var failures=(room.failures||[]).slice(-20).reverse();
    if(!failures.length){failureList.className='summary-list empty';failureList.textContent='현재 확인할 실패 기록이 없습니다.';}
    else{failureList.className='summary-list';failures.forEach(function(f){var el=document.createElement('div');el.className='summary-item';var meta=document.createElement('span');meta.className='item-meta';meta.textContent=String(f.createdAt||'').replace('T',' ').slice(0,16);var text=document.createElement('div');text.textContent=String(f.error||'알 수 없는 오류');el.append(meta,text);failureList.appendChild(el);});}

    var pendingState=$('pendingState');
    pendingState.innerHTML='';
    var pending=room.pendingTurn?Core.normalizePendingTurn(room.pendingTurn):null;
    if(!pending||!pending.candidates.length){
      pendingState.className='card pending-card empty';
      pendingState.textContent='현재 선택 대기 중인 답변이 없습니다.';
    }else{
      pendingState.className='card pending-card active';
      var selected=pending.candidates.find(function(item){return String(item.candidateId||'')===String(pending.selectedCandidateId||'');})||pending.candidates[pending.candidates.length-1];
      var title=document.createElement('h2');title.textContent='선택 대기 답변';
      var desc=document.createElement('p');desc.className='help';desc.textContent='리롤 후보 '+pending.candidates.length+'개가 임시 보관되어 있습니다. 다음 메시지를 보낼 때 기억으로 확정되는 것은 화면에서 고른 답변 하나뿐이며, 나머지 후보는 버려집니다.';
      var preview=document.createElement('div');preview.className='pending-preview';preview.textContent=String(selected&&selected.finalAssistant||'').slice(0,500);
      pendingState.append(title,desc,preview,createReplyComparison(selected,'원본과 현재본 비교'));
    }

    var summaryList = $('summaryList');
    summaryList.innerHTML = '';
    var visibleSummaries=room.summaries.filter(function(s){return s&&s.stale!==true;});
    if (!visibleSummaries.length) { summaryList.className = 'summary-list empty'; summaryList.textContent = room.summaries.length?'삭제·리롤 반영 후 요약을 다시 만드는 중입니다.':'아직 요약 기억이 없습니다.'; }
    else {
      summaryList.className = 'summary-list';
      visibleSummaries.slice().reverse().forEach(function(s){
        var el = document.createElement('div'); el.className='summary-item';
        var meta = document.createElement('span'); meta.className='item-meta'; meta.textContent=(s.turnCount || 30) + '턴 · ' + String(s.createdAt || '').replace('T',' ').slice(0,16);
        var text = document.createElement('div'); text.textContent=s.summary || '';
        el.append(meta,text); summaryList.appendChild(el);
      });
    }
    var turnList = $('turnList');
    turnList.innerHTML='';
    var recent = room.turns.slice(-policyForRoom(room,global).rawLimit).reverse();
    if (!recent.length) { turnList.className='turn-list empty'; turnList.textContent='아직 저장된 대화가 없습니다.'; }
    else {
      turnList.className='turn-list';
      recent.forEach(function(t){
        var active=Core.canonicalTurn(t);
        var el=document.createElement('div'); el.className='turn-item';
        var meta=document.createElement('span'); meta.className='item-meta'; meta.textContent=String(t.createdAt || '').replace('T',' ').slice(0,16)+(active&&active.changed?' · 원본에서 수정됨':' · 원본 그대로');
        var user=document.createElement('div');user.className='turn-user';user.textContent='유저: '+String(t.userText || '').slice(0,500);
        var current=document.createElement('div');current.className='turn-current';current.textContent='캐릭터: '+String(active&&active.finalAssistant||'').slice(0,1000);
        el.append(meta,user,current,createReplyComparison(active,'원본과 현재본 비교')); turnList.appendChild(el);
      });
    }
  }
  function updateMemoryState(enabled){
    $('memoryState').textContent = enabled ? '켜짐 · 리롤 후보는 임시 보관하고 다음 메시지를 보낼 때 선택한 답변만 확정합니다.' : '꺼짐 · 기존 기억은 보관하며 새 저장과 기억 주입만 멈춥니다.';
  }
  function renderApiPreset(global,room){
    var select=$('apiPreset');select.innerHTML='';
    (global.apiPresets||[]).forEach(function(api){var option=document.createElement('option');option.value=String(api.id||'');option.textContent=String(api.name||'이름 없는 API');select.appendChild(option);});
    var add=document.createElement('option');add.value='__new';add.textContent='+ 새 API 프리셋';select.appendChild(add);
    select.value=(global.apiPresets||[]).some(function(api){return String(api.id||'')===String(room.apiPresetId||'');})?String(room.apiPresetId):'__new';
    fillApiForm(global,select.value);
  }
  function fillApiForm(global,id){
    var api=(global.apiPresets||[]).find(function(item){return String(item.id||'')===String(id||'');})||{name:'',provider:'gemini',apiKey:'',model:providerDefault('gemini'),baseUrl:''};
    $('apiPresetName').value=api.name||'';$('provider').value=api.provider||'gemini';$('apiKey').value=api.apiKey||'';$('model').value=api.model||providerDefault(api.provider);$('contextWindowTokens').value=Number(api.contextWindowTokens)||0;$('replyInputTokenBudget').value=Core.resolveReplyInputBudget(api);$('baseUrl').value=api.baseUrl||'';$('baseUrlWrap').hidden=api.provider!=='compatible';
  }
  function renderGlobal(global,room){
    currentGlobal = global;
    renderApiPreset(global,room);
    var policy=policyForRoom(room,global);
    $('rawLimit').value=policy.rawLimit;$('summaryBatch').value=policy.summaryBatch;$('maxContextChars').value=policy.maxContextChars;$('maxContextTokens').value=policy.maxContextTokens||350000;$('mode').value=policy.mode;$('secondPass').value=policy.secondPass===true?'always':(policy.secondPass===false?'off':'conditional');$('archiveRaw').checked=policy.archiveRaw!==false;$('silent').checked=policy.silent!==false;$('keepOriginalOnFail').checked=policy.keepOriginalOnFail!==false;$('guard').value=policy.guard||DEFAULT_GUARD;
  }
  function formatBytes(bytes){var value=Math.max(0,Number(bytes)||0);if(value<1024)return value+' B';if(value<1024*1024)return (value/1024).toFixed(1)+' KB';return (value/1024/1024).toFixed(1)+' MB';}
  async function updateStorageState(){
    var el=$('storageState');if(!el)return;
    try{
      var state=await hostStorageRpc('estimate',{}),persisted=state.persisted,estimate=state;
      var usage=Number(estimate&&estimate.usage)||0,quota=Number(estimate&&estimate.quota)||0;
      el.textContent='영구 저장: '+(persisted===true?'승인됨':persisted===false?'미승인 · JSON 백업 권장':'확인 불가')+' · 사용 '+formatBytes(usage)+(quota?' / '+formatBytes(quota):'');
    }catch(error){el.textContent='저장 상태 조회 실패: '+String(error&&error.message||error);}
  }
  async function openSettings(context){
    currentContext = Object.assign({roomId:'',plotId:'',lorebooks:[],connectedLorebookIds:[],sources:{},profileKey:'fp:default',profileLabel:'기본 프로필',personaId:'',profileIdentitySource:'fingerprint'}, context || {});
    var global = await getGlobal();
    var room = await getRoom(currentContext.roomId || 'unknown', profileFromPayload(currentContext));
    if (currentContext.plotId) room.plotId=currentContext.plotId;
    if (currentContext.label) room.label=currentContext.label;
    if (currentContext.sources) {
      if (currentContext.sources.characterPrompt) room.characterPrompt=currentContext.sources.characterPrompt;
      if (currentContext.sources.userPersona !== undefined) {
        room.userPersona=String(currentContext.sources.userPersona||'');
        var openIdentity=profileFromPayload(currentContext);
        Core.upsertPersonaFragment(room,{profileKey:openIdentity.profileKey,personaId:openIdentity.personaId,label:openIdentity.label,text:room.userPersona,active:true,source:openIdentity.source,lastSeenAt:iso()});
      }
    }
    renderGlobal(global,room); renderRoom(room, global);updateStorageState();
    app.hidden=false;
    notify('settings-opened',{});
    switchTab('setup');
    setNotice(currentContext.authReady === false ? '제타 인증을 기다리는 중입니다. 페이지에서 메뉴를 한 번 열거나 잠시 기다리면 자동 연결됩니다.' : '', false);
  }
  function closeSettings(){ app.hidden=true; setNotice('',false); notify('settings-closed',{}); }

  async function saveUi(closeAfter){
    var provider=$('provider').value;
    var global=await getGlobal();
    var presetId=$('apiPreset').value;
    if(presetId==='__new'||!presetId)presetId='api-'+Core.uuid();
    var preset=(global.apiPresets||[]).find(function(item){return String(item.id||'')===presetId;});
    if(!preset){preset={id:presetId};global.apiPresets.push(preset);}
    Object.assign(preset,{name:$('apiPresetName').value.trim()||'API 프리셋',provider:provider,apiKey:$('apiKey').value.trim(),model:$('model').value.trim(),baseUrl:$('baseUrl').value.trim(),temperature:0,maxOutputTokens:5000,contextWindowTokens:Math.max(0,Math.min(2000000,Number($('contextWindowTokens').value)||0)),replyInputTokenBudget:Math.max(12000,Math.min(250000,Number($('replyInputTokenBudget').value)||32000))});
    if(!preset.apiKey||!preset.model)throw new Error('API 키와 모델을 입력하세요.');
    await saveGlobal(global);
    var room=await withRoomRetry(currentContext.roomId || 'unknown',profileFromPayload(currentContext),async function(room){
      room.apiPresetId=presetId;
      room.policy={rawLimit:30,summaryBatch:Math.max(10,Math.min(60,Number($('summaryBatch').value)||30)),maxContextChars:Math.max(50000,Math.min(450000,Number($('maxContextChars').value)||300000)),maxContextTokens:Math.max(10000,Math.min(500000,Number($('maxContextTokens').value)||350000)),mode:$('mode').value,secondPass:$('secondPass').value==='always'?true:($('secondPass').value==='off'?false:'conditional'),archiveRaw:$('archiveRaw').checked,silent:$('silent').checked,keepOriginalOnFail:$('keepOriginalOnFail').checked,guard:$('guard').value||DEFAULT_GUARD};
      room.plotId=currentContext.plotId || room.plotId;
      room.label=currentContext.label || room.label;
      room.selectedLorebookIds=selectedLorebookIdsFromUi();
      room.lorebookSnapshots=(room.lorebookSnapshots||[]).filter(function(book){return book&&room.selectedLorebookIds.indexOf(String(book.id||''))!==-1;});
      room.manualCharacter=$('manualCharacter').value;
      room.manualPersona=$('manualPersona').value;
      room.selectedPersonaKeys=selectedPersonaKeysFromUi();
      room.memoryEnabled=$('memoryEnabled').checked;
      room.fastOutput=$('fastOutput').checked;
      await saveRoom(room);return room;
    });
    var persistGranted=null;
    try{persistGranted=await hostStorageRpc('persist',{});}catch{persistGranted=false;}
    currentGlobal=global;updateStorageState();
    notify('settings-saved',{roomId:room.roomId,selectedLorebookIds:room.selectedLorebookIds,profileKey:room.profileKey,profileLabel:room.profileLabel,personaId:room.personaId,profileIdentitySource:room.profileIdentitySource});
    setNotice('저장 완료. 이 페이지에서는 뒤에서 자동 실행됩니다.'+(persistGranted===false?' 브라우저 영구 저장 권한은 승인되지 않았으므로 JSON 백업을 보관하세요.':''),persistGranted===false);
    if (closeAfter) setTimeout(closeSettings,420);
  }

  async function exportData(roomOnly){
    var entries=await dbEntries();
    var payload={schema:4,version:VERSION,exportedAt:iso(),scope:roomOnly?'room':'all',data:{}};
    payload.data[GLOBAL_KEY]=clone(await getGlobal());
    if(roomOnly){
      var identity=profileFromPayload(currentContext),roomKey=Core.roomKey(currentContext.roomId);
      payload.data[roomKey]=clone(await getRoom(currentContext.roomId,identity));delete payload.data[roomKey]._rev;
    }else{
      var roomKeys=Object.keys(entries).filter(function(key){return key.indexOf(ROOM_PREFIX)===0&&key.indexOf(':profile:')===-1;});
      for(var i=0;i<roomKeys.length;i++){
        var roomId=roomKeys[i].slice(ROOM_PREFIX.length),room=await getRoom(roomId,profileFromPayload({}));delete room._rev;payload.data[roomKeys[i]]=clone(room);
      }
    }
    payload.data=redactSecrets(payload.data);
    var blob=new Blob([JSON.stringify(payload,null,2)],{type:'application/json'}),url=URL.createObjectURL(blob),a=document.createElement('a');
    a.href=url;a.download='zeta-memory-'+(roomOnly?currentContext.roomId:'all')+'-'+new Date().toISOString().slice(0,10)+'.json';document.body.appendChild(a);a.click();a.remove();setTimeout(function(){URL.revokeObjectURL(url);},1000);
  }
  function redactSecrets(value){
    if(Array.isArray(value))return value.map(redactSecrets);
    if(!value||typeof value!=='object')return value;
    var out={};Object.keys(value).forEach(function(key){out[key]=/^(apiKey|authorization|token)$/i.test(key)?'':redactSecrets(value[key]);});return out;
  }
  async function clearApiPresetReferences(presetId){
    var entries=await dbPrefixEntries(ROOM_PREFIX),keys=Object.keys(entries).filter(function(key){return key.indexOf(':profile:')===-1;});
    for(var i=0;i<keys.length;i++){
      var roomId=keys[i].slice(ROOM_PREFIX.length);var stored=entries[keys[i]]||{};
      await withRoomRetry(roomId,profileFromPayload(stored),async function(room){if(String(room.apiPresetId||'')!==String(presetId||''))return;room.apiPresetId='';await saveRoom(room);});
    }
  }
  function validateImportPayload(payload){
    if(!payload||!payload.data||typeof payload.data!=='object'||Array.isArray(payload.data))throw new Error('올바른 백업 JSON이 아닙니다.');
    var schema=Number(payload.schema)||0;if(schema<3||schema>4)throw new Error('지원하지 않는 백업 schema입니다: '+String(payload.schema||'없음'));
    var roomKeys=Object.keys(payload.data).filter(function(key){return key.indexOf(ROOM_PREFIX)===0;});
    if(roomKeys.length>MAX_IMPORT_ROOMS)throw new Error('백업의 채팅방 수가 너무 많습니다.');
    roomKeys.forEach(function(key){
      var value=payload.data[key];if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('손상된 채팅방 백업입니다: '+key);
      if(!/^room:[^\s]{1,300}$/.test(key))throw new Error('잘못된 채팅방 ID입니다: '+key.slice(0,80));
      if(Array.isArray(value.turns)&&value.turns.length>MAX_IMPORT_TURNS_PER_ROOM)throw new Error('한 채팅방의 저장 턴 수가 허용 범위를 넘었습니다.');
    });
    return payload;
  }
  async function importData(file){
    if(!file)throw new Error('백업 파일이 없습니다.');
    if(Number(file.size||0)>MAX_IMPORT_BYTES)throw new Error('백업 파일이 20MB를 넘습니다. 방별로 나눠 불러오세요.');
    var text=await file.text(),payload=validateImportPayload(Core.safeJsonParse(text,null));
    var keys=Object.keys(payload.data).filter(function(key){return key===GLOBAL_KEY||key.indexOf(ROOM_PREFIX)===0;});
    if(!keys.length)throw new Error('백업에 사용할 수 있는 데이터가 없습니다.');
    for(var i=0;i<keys.length;i++){
      var key=keys[i],value=payload.data[key];
      if(key===GLOBAL_KEY){
        var current=await getGlobal(),imported=mergeGlobal(value);if(!imported.api.apiKey)imported.api.apiKey=current.api.apiKey||'';
        imported.apiPresets=(imported.apiPresets||[]).map(function(preset){var old=(current.apiPresets||[]).find(function(item){return String(item.id||'')===String(preset.id||'');});if(!preset.apiKey&&old&&old.apiKey)preset.apiKey=old.apiKey;return preset;});
        await dbSetClean(GLOBAL_KEY,imported,{tombstone:false,clearBackup:true});
      }else{
        var roomId=key.slice(ROOM_PREFIX.length),identity=profileFromPayload(value||{}),currentState=await readRoomBundle(roomId),room=normalizeRoom(value,roomId,identity);room._rev=currentState.revision;
        await atomicSaveRoomBundle(room,{force:true,clean:true,clearBackup:true});
      }
    }
    roomMigrationChecked={};setNotice(keys.length+'개 저장 항목을 불러왔습니다.',false);await openSettings(currentContext);notify('data-imported',{});
  }

  document.querySelectorAll('.tab').forEach(function(el){ el.addEventListener('click',function(){switchTab(el.dataset.tab);}); });
  $('close').onclick=closeSettings;
  document.querySelector('[data-close]').onclick=closeSettings;
  $('provider').onchange=function(){
    $('baseUrlWrap').hidden=this.value!=='compatible';
    var previous=$('model').value.trim();
    if (!previous || Object.keys({gemini:1,openai:1,anthropic:1}).some(function(p){return previous===providerDefault(p);})) $('model').value=providerDefault(this.value);
  };
  $('apiPreset').onchange=function(){fillApiForm(currentGlobal||DEFAULTS,this.value);};
  $('newApiPreset').onclick=function(){$('apiPreset').value='__new';fillApiForm(currentGlobal||DEFAULTS,'__new');$('apiPresetName').focus();};
  $('deleteApiPreset').onclick=async function(){
    var id=$('apiPreset').value;if(!id||id==='__new')return;
    if(!confirm('이 API 프리셋을 삭제할까요? 채팅방의 기억과 로어북은 삭제되지 않습니다.'))return;
    await clearApiPresetReferences(id);
    var global=await getGlobal();global.apiPresets=(global.apiPresets||[]).filter(function(api){return String(api.id||'')!==id;});
    // P0-06: API 키 삭제는 primary와 backup을 같은 트랜잭션에서 덮어 이전 키가 남지 않게 한다.
    await dbSetClean(GLOBAL_KEY,global,{tombstone:true,clearBackup:true});
    currentGlobal=global;await openSettings(currentContext);
  };
  $('memoryEnabled').onchange=function(){updateMemoryState(this.checked);};
  $('testApi').onclick=async function(){
    $('apiStatus').textContent='연결 중…'; setNotice('',false);
    try {
      var api={provider:$('provider').value,apiKey:$('apiKey').value.trim(),model:$('model').value.trim(),baseUrl:$('baseUrl').value.trim(),temperature:0,maxOutputTokens:60,contextWindowTokens:Math.max(0,Number($('contextWindowTokens').value)||0)};
      if(!api.apiKey||!api.model) throw new Error('API 키와 모델을 입력하세요.');
      var result=await callProxy(api,'한 단어 JSON만 반환한다.','{"ok":true}와 의미가 같은 JSON을 반환해.',{jsonMode:true});
      $('apiStatus').textContent=result&&result.text?'연결 성공':'응답 없음';
    } catch(error){$('apiStatus').textContent='실패';setNotice(error.message,true);}
  };
  $('selectConnected').onclick=function(){
    var ids=Core.normalizeLorebookSelection(currentContext.connectedLorebookIds,5);
    if(!ids.length){setNotice('현재 플롯에서 연결된 로어북 ID를 찾지 못했습니다. 아래 목록에서 직접 선택하세요.',true);return;}
    document.querySelectorAll('#lorebookList input[type="checkbox"]').forEach(function(input){input.checked=ids.indexOf(input.value)!==-1;});
    updateLorebookCount();
    setNotice('현재 플롯에 연결된 로어북 '+ids.length+'개를 선택했습니다.',false);
  };
  $('saveAndClose').onclick=async function(){try{await saveUi(true);}catch(error){setNotice(error.message,true);}};
  $('exportRoom').onclick=function(){exportData(true).catch(function(e){setNotice(e.message,true);});};
  $('exportAll').onclick=function(){exportData(false).catch(function(e){setNotice(e.message,true);});};
  $('importFile').onchange=function(){var f=this.files&&this.files[0];if(f)importData(f).catch(function(e){setNotice(e.message,true);});this.value='';};
  $('resetRoom').onclick=async function(){
    if(!confirm('현재 방의 원문과 장기기억을 삭제할까요? 로어북 선택과 프롬프트 설정은 유지됩니다.'))return;
    clearRoomSummaryJob(currentContext.roomId);
    Object.keys(pendingProposals).forEach(function(slot){if(slot.indexOf(Core.roomKey(currentContext.roomId)+'|')===0)delete pendingProposals[slot];});
    await withRoomRetry(currentContext.roomId,profileFromPayload(currentContext),async function(room){
      room.pendingTurn=null;room.turns=[];room.unsummarized=[];room.summaries=[];room.failures=[];room.processed={};room.formatProfile=null;room.activeProposals={};room.turnIndex=[];room.supersededJobRevisions={};
      await saveRoomClean(room);return room;
    });
    await openSettings(currentContext); notify('room-reset',{roomId:currentContext.roomId});
  };
  $('resetAll').onclick=async function(){
    if(!confirm('API 설정을 포함한 전체 데이터를 삭제할까요?'))return;
    Object.keys(summaryQueues).forEach(clearRoomSummaryJob);await dbClear(); roomMigrationChecked = {}; pendingProposals={}; await openSettings(currentContext); notify('all-reset',{});
  };

  window.addEventListener('message',async function(event){
    if(event.origin!==allowedParent||event.source!==parent)return;
    var msg=event.data||{};
    if(msg.type==='ZMB_HOST_STORAGE_RESULT'&&msg.session===session){var pending=hostRpcPending[msg.id];if(!pending)return;clearTimeout(pending.timer);delete hostRpcPending[msg.id];if(msg.ok)pending.resolve(msg.result);else pending.reject(new Error(msg.error||'제타 방 저장 실패'));return;}
    if(msg.type==='ZMB_RPC_CANCEL'&&msg.session===session){var active=rpcControllers[msg.id];if(active)active.abort();return;}
    if(msg.type!=='ZMB_RPC'||msg.session!==session)return;
    try{
      var result;
      if(msg.action==='status')result=await getStatus(msg.payload||{});
      else if(msg.action==='openSettings'){await openSettings(msg.payload||{});result={opened:true};}
      else if(msg.action==='closeSettings'){closeSettings();result={closed:true};}
      else if(msg.action==='updateContext'){currentContext=Object.assign(currentContext,msg.payload||{});if(!app.hidden)await openSettings(currentContext);result={updated:true};}
      else if(msg.action==='saveSources')result=await saveSources(msg.payload||{});
      else if(msg.action==='getRoom'){var g=await getGlobal();var r=await getRoom(msg.payload.roomId,profileFromPayload(msg.payload));result={room:r,stats:roomStats(r,g)};}
      else if(msg.action==='getPendingTurn'){var pg=await getGlobal();var pr=await getRoom(msg.payload.roomId,profileFromPayload(msg.payload));result={pendingTurn:pr.pendingTurn?Core.normalizePendingTurn(pr.pendingTurn):null,stats:roomStats(pr,pg)};}
      else if(msg.action==='processTurn'){var controller=typeof AbortController!=='undefined'?new AbortController():null;if(controller)rpcControllers[msg.id]=controller;try{result=await processTurn(msg.payload||{},controller&&controller.signal);}finally{delete rpcControllers[msg.id];}}
      else if(msg.action==='getRecoveryJobs')result=await getRecoveryJobs(msg.payload||{});
      else if(msg.action==='discardProposal')result=await discardProposal(msg.payload||{});
      else if(msg.action==='stageTurn')result=await stageTurn(msg.payload||{});
      else if(msg.action==='finalizePendingTurn')result=await finalizePendingTurn(msg.payload||{});
      else if(msg.action==='importBaselineTurns')result=await importBaselineTurns(msg.payload||{});
      else if(msg.action==='syncEditedReply')result=await syncEditedReply(msg.payload||{});
      else if(msg.action==='invalidateDeletedMessage')result=await invalidateDeletedMessage(msg.payload||{});
      else throw new Error('알 수 없는 vault action: '+msg.action);
      rpcResult(msg.id,true,result,'');
    }catch(error){rpcResult(msg.id,false,null,error&&error.message?error.message:String(error));}
  });

  openDb().then(function(){return ensureHostMigration();}).then(function(){cleanupLegacyRecords().catch(function(){});notify('vault-ready',{version:VERSION,storageOrigin:'zeta'});}).catch(function(error){notify('vault-error',{error:error.message});});
})();
