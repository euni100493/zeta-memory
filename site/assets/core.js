(function(root, factory){
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.ZetaMemoryBridgeCore = api;
})(typeof window !== 'undefined' ? window : globalThis, function(){
  'use strict';
  var VERSION='1.7.3';

  function safeJsonParse(value, fallback){
    try { return JSON.parse(value); } catch { return fallback; }
  }

  function uuid(){
    if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
    return 'zmb_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 14);
  }

  function normalizeSpace(value){
    return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  }

  function stableFingerprint(value){
    var text = String(value == null ? '' : value);
    var hash = 2166136261;
    for (var i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(36);
  }

  function unwrapPersonaSource(persona){
    if (!persona || typeof persona !== 'object') return {};
    return persona.userPersona || persona.selectedPersona || persona.persona || (persona.data && typeof persona.data === 'object' ? (persona.data.userPersona || persona.data.selectedPersona || persona.data.persona || persona.data) : persona);
  }

  function unwrapPlotSource(plot){
    if (!plot || typeof plot !== 'object') return {};
    return plot.plot || (plot.data && typeof plot.data === 'object' ? (plot.data.plot || plot.data) : plot);
  }

  function estimateTokens(value){
    var text = String(value == null ? '' : value);
    var korean = (text.match(/[가-힣ㄱ-ㅎㅏ-ㅣ]/g) || []).length;
    var nonKorean = text.replace(/[가-힣ㄱ-ㅎㅏ-ㅣ]/g, '').length;
    return Math.max(1, korean + Math.ceil(nonKorean / 4));
  }

  function extractPersonaIdentity(persona){
    var source = unwrapPersonaSource(persona);
    var id = source.id || source.userPersonaId || source.user_persona_id || source.personaId || source.persona_id || source.uuid || '';
    var label = String(source.name || source.label || '기본 프로필').trim() || '기본 프로필';
    var description = normalizeSpace(source.description || source.prompt || '');
    var profileKey = id ? 'id:' + String(id) : 'fp:' + stableFingerprint(normalizeSpace(label) + '\n' + description);
    return {
      profileKey:profileKey,
      personaId:String(id || ''),
      label:label,
      source:id ? 'id' : 'fingerprint'
    };
  }

  function roomKey(roomId){
    return 'room:' + String(roomId || '');
  }

  function profileRoomKey(roomId, profileKey){
    return roomKey(roomId) + ':profile:' + encodeURIComponent(String(profileKey || 'fp:default'));
  }

  function mergeUniqueTextSources(values){
    var output = [];
    (Array.isArray(values) ? values : []).forEach(function(value){
      var text = String(value || '').trim();
      var normalized = normalizeSpace(text).toLowerCase();
      if (!normalized) return;
      var contained = output.some(function(existing){
        return normalizeSpace(existing).toLowerCase().indexOf(normalized) !== -1;
      });
      if (contained) return;
      output = output.filter(function(existing){
        return normalized.indexOf(normalizeSpace(existing).toLowerCase()) === -1;
      });
      output.push(text);
    });
    return output.join('\n\n');
  }

  function meaningfulKeyword(value){
    return /[0-9A-Za-z가-힣]/.test(String(value || '').trim());
  }


  function normalizeKeyword(value){
    var text=String(value==null?'':value);
    try{text=text.normalize('NFKC');}catch{}
    return normalizeSpace(text).toLowerCase();
  }

  function keywordMatchesContext(keyword, context){
    var needle=normalizeKeyword(keyword);
    var haystack=normalizeKeyword(context);
    if(!needle||!haystack||!meaningfulKeyword(needle))return false;
    if(/[가-힣ㄱ-ㅎㅏ-ㅣ]/.test(needle))return haystack.indexOf(needle)!==-1;
    var escaped=needle.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
    try{return new RegExp('(^|[^0-9a-z])'+escaped+'(?=$|[^0-9a-z])','i').test(haystack);}
    catch{return haystack.indexOf(needle)!==-1;}
  }

  function selectKeywordLorebookItems(lorebooks, context, options){
    var opts=options||{};
    var maxItems=Math.max(1,Number(opts.maxItems)||32);
    var items=combineLorebookItems(lorebooks);
    return items.map(function(item,index){
      var matched=(Array.isArray(item.keywords)?item.keywords:[]).filter(function(keyword){return keywordMatchesContext(keyword,context);});
      return {item:item,index:index,matchedKeywords:matched};
    }).filter(function(entry){return entry.matchedKeywords.length>0;}).sort(function(a,b){
      if(a.matchedKeywords.length!==b.matchedKeywords.length)return b.matchedKeywords.length-a.matchedKeywords.length;
      return a.index-b.index;
    }).slice(0,maxItems).map(function(entry){
      return Object.assign({},entry.item,{matchedKeywords:entry.matchedKeywords});
    });
  }

  function formatKeywordLorebookContext(lorebooks, context, options){
    var opts=options||{};
    var maxChars=Math.max(2000,Number(opts.maxChars)||24000);
    var selected=selectKeywordLorebookItems(lorebooks,context,{maxItems:Math.max(1,Number(opts.maxItems)||32)});
    var blocks=[];var used=0;
    selected.forEach(function(item){
      var block=lorebookItemBlock(item);
      if(used+block.length+2>maxChars){
        if(!blocks.length)blocks.push(fitText(block,maxChars));
        return;
      }
      blocks.push(block);used+=block.length+2;
    });
    return {text:blocks.join('\n\n'),matchedItems:blocks.length,totalMatches:selected.length,keywords:selected.reduce(function(out,item){
      (item.matchedKeywords||[]).forEach(function(keyword){if(out.indexOf(keyword)===-1)out.push(keyword);});return out;
    },[])};
  }

  function buildBoundedLongMemory(summaries, options){
    var opts=options||{};
    var maxChars=Math.max(1200,Number(opts.maxChars)||12000);
    var active=(Array.isArray(summaries)?summaries:[]).filter(function(item){return item&&item.stale!==true&&String(item.summary||item.text||'').trim();});
    if(!active.length)return {text:'',total:0,included:0,truncated:false};
    var header='[핵심 장기기억]';
    var separator='\n\n';
    var total=active.length;
    var maxEntries=Math.max(2,Math.min(total,Math.floor((maxChars-header.length-separator.length)/72)));
    var indices=[];
    if(total<=maxEntries){
      for(var allIndex=0;allIndex<total;allIndex++)indices.push(allIndex);
    }else{
      for(var sampleIndex=0;sampleIndex<maxEntries;sampleIndex++){
        var picked=Math.round(sampleIndex*(total-1)/(maxEntries-1));
        if(indices.indexOf(picked)===-1)indices.push(picked);
      }
      if(indices[0]!==0)indices.unshift(0);
      if(indices[indices.length-1]!==total-1)indices.push(total-1);
      indices=indices.slice(0,maxEntries-1).concat(total-1).filter(function(value,index,list){return index===0||value!==list[index-1];});
    }
    var labels=indices.map(function(index){return '[장기기억 '+(index+1)+'/'+total+']\n';});
    var fixedCost=header.length+separator.length+labels.reduce(function(sum,label){return sum+label.length;},0)+separator.length*Math.max(0,indices.length-1);
    var bodyBudget=Math.max(indices.length*8,maxChars-fixedCost);
    var each=Math.max(8,Math.floor(bodyBudget/Math.max(1,indices.length)));
    function clipExact(text,limit){
      var value=String(text||'').trim();
      if(value.length<=limit)return value;
      if(limit<=5)return value.slice(0,limit);
      var left=Math.floor((limit-1)/2),right=Math.max(0,limit-left-1);
      return value.slice(0,left)+'…'+value.slice(value.length-right);
    }
    var bodyTruncated=false;
    var blocks=indices.map(function(index,position){
      var body=String(active[index].summary||active[index].text||'').trim();
      if(body.length>each)bodyTruncated=true;
      return labels[position]+clipExact(body,each);
    });
    var text=header+separator+blocks.join(separator);
    while(text.length>maxChars&&each>8){
      each-=1;bodyTruncated=true;
      blocks=indices.map(function(index,position){return labels[position]+clipExact(String(active[index].summary||active[index].text||'').trim(),each);});
      text=header+separator+blocks.join(separator);
    }
    return {text:text,total:total,included:indices.length,truncated:bodyTruncated||indices.length<total};
  }

  function stableTurnKey(input){
    var source = input && typeof input === 'object' ? input : {};
    var scope = String(source.roomId || '');
    var messageId = String(source.messageId || '');
    var candidateId = String(source.candidateId || '');
    if (messageId) return scope + '|m:' + messageId + '|c:' + candidateId;
    var content = [normalizeSpace(source.userText || ''), normalizeSpace(source.originalReply || source.finalAssistant || '')].join('|');
    return scope + '|fp:' + stableFingerprint(content);
  }

  function normalizeHistoryPairs(values,limit){
    var max=Math.max(1,Math.min(30,Number(limit)||10));
    var seen={};
    var pairs=(Array.isArray(values)?values:[]).map(function(value,index){
      var source=value&&typeof value==='object'?value:{};
      return {userText:String(source.userText||'').trim(),assistantText:String(source.assistantText||source.finalAssistant||'').trim(),messageId:String(source.messageId||''),candidateId:String(source.candidateId||''),order:Number.isFinite(Number(source.order))?Number(source.order):index};
    }).filter(function(pair){
      if(!pair.userText||!pair.assistantText)return false;
      var key=pair.messageId&&pair.candidateId?pair.messageId+'|'+pair.candidateId:stableFingerprint(pair.userText+'\n'+pair.assistantText);
      if(seen[key])return false;seen[key]=1;return true;
    }).sort(function(a,b){return a.order-b.order;});
    return pairs.slice(-max);
  }

  function extractHistoryPairsFromPayload(payload, limit){
    var messages=[];var seenObjects=typeof WeakSet!=='undefined'?new WeakSet():null;var order=0;
    function roleOf(value){
      if(!value||typeof value!=='object')return '';
      var author=value.author;
      var raw=[value.role,value.type,value.sender,value.authorRole,value.author_type,typeof author==='string'?author:'',author&&author.role,author&&author.type,author&&author.name].filter(Boolean).join(' ').toLowerCase();
      if(/(^|\W)(user|human|사용자)(\W|$)/.test(raw))return 'user';
      if(/assistant|character|bot|ai|캐릭터/.test(raw))return 'assistant';
      return '';
    }
    function textOf(value,depth){
      if(value==null||depth>4)return '';
      if(typeof value==='string')return value.trim();
      if(Array.isArray(value))return value.map(function(item){return textOf(item,depth+1);}).filter(Boolean).join('\n').trim();
      if(typeof value!=='object')return '';
      var direct=['text','body','messageText','message_text','responseText','response_text'];
      for(var i=0;i<direct.length;i++){var candidate=value[direct[i]];if(typeof candidate==='string'&&candidate.trim())return candidate.trim();}
      if(typeof value.content==='string'&&value.content.trim())return value.content.trim();
      var nested=['content','message','parts','segments'];
      for(var j=0;j<nested.length;j++){var found=textOf(value[nested[j]],depth+1);if(found)return found;}
      return '';
    }
    function walk(value,depth){
      if(value==null||depth>8)return;
      if(Array.isArray(value)){value.forEach(function(item){walk(item,depth+1);});return;}
      if(typeof value!=='object')return;
      if(seenObjects){if(seenObjects.has(value))return;seenObjects.add(value);}
      var role=roleOf(value);var text=role?textOf(value,0):'';
      if(role&&text){
        messages.push({role:role,text:text,messageId:String(value.messageId||value.message_id||value.id||value.uuid||''),candidateId:String(value.candidateId||value.candidate_id||value.candidate&&value.candidate.id||''),order:Number.isFinite(Number(value.sequence))?Number(value.sequence):(Number.isFinite(Number(value.order))?Number(value.order):order++)});
      }
      Object.keys(value).forEach(function(key){var child=value[key];if(child&&typeof child==='object')walk(child,depth+1);});
    }
    walk(payload,0);
    messages.sort(function(a,b){return a.order-b.order;});
    var pairs=[],pendingUser=null;
    messages.forEach(function(message){if(message.role==='user'){pendingUser=message;return;}if(message.role==='assistant'&&pendingUser){pairs.push({userText:pendingUser.text,assistantText:message.text,messageId:message.messageId,candidateId:message.candidateId,order:message.order});pendingUser=null;}});
    return normalizeHistoryPairs(pairs,limit||10);
  }

  function normalizeTurnRecord(value){
    var source = value && typeof value === 'object' ? value : {};
    var id = String(source.id || source.turnId || uuid());
    var messageId = String(source.messageId || '');
    var variants = Array.isArray(source.variants) ? source.variants.map(function(item, index){
      var variant = item && typeof item === 'object' ? Object.assign({}, item) : {};
      variant.candidateId = String(variant.candidateId || ('variant:' + index));
      variant.originalAssistant = String(variant.originalAssistant || '');
      variant.finalAssistant = String(variant.finalAssistant || variant.originalAssistant || '');
      variant.createdAt = variant.createdAt || source.createdAt || '';
      return variant;
    }) : [];
    if (!variants.length && (source.originalAssistant !== undefined || source.finalAssistant !== undefined)) {
      variants.push({
        candidateId:String(source.candidateId || ('legacy:' + id)),
        originalAssistant:String(source.originalAssistant || ''),
        proposedAssistant:String(source.proposedAssistant || ''),
        finalAssistant:String(source.finalAssistant || source.originalAssistant || ''),
        changed:source.changed === true,
        issues:Array.isArray(source.issues) ? source.issues.slice() : [],
        improvementStatus:String(source.improvementStatus || ''),
        improvementError:String(source.improvementError || ''),
        editApplied:source.editApplied === true,
        editStatus:String(source.editStatus || ''),
        editError:String(source.editError || ''),
        requestId:String(source.requestId || ''),
        createdAt:source.createdAt || ''
      });
    }
    var activeCandidateId = String(source.activeCandidateId || source.candidateId || (variants.length ? variants[variants.length - 1].candidateId : ''));
    return {
      id:id,
      messageId:messageId,
      userText:String(source.userText || ''),
      variants:variants,
      activeCandidateId:activeCandidateId,
      createdAt:source.createdAt || '',
      updatedAt:source.updatedAt || source.confirmedAt || source.createdAt || ''
    };
  }

  function canonicalTurn(turn){
    if (!turn || !Array.isArray(turn.variants) || !turn.variants.length) return null;
    var active = String(turn.activeCandidateId || '');
    return turn.variants.find(function(variant){ return String(variant.candidateId || '') === active; }) || turn.variants[turn.variants.length - 1];
  }

  function upsertTurnVariant(turns, value){
    var list = Array.isArray(turns) ? turns : [];
    var variant = value && typeof value === 'object' ? Object.assign({}, value) : {};
    var messageId = String(variant.messageId || '');
    var turn = null;
    var turnIndex = -1;
    for (var i = 0; i < list.length; i++) {
      var normalized = normalizeTurnRecord(list[i]);
      if (normalized !== list[i]) list[i] = normalized;
      if ((messageId && normalized.messageId === messageId) || (!messageId && String(normalized.id || '') === String(variant.turnId || ''))) {
        turn = normalized;
        turnIndex = i;
        break;
      }
    }
    var isNewTurn = !turn;
    if (!turn) {
      turn = normalizeTurnRecord({id:variant.turnId || uuid(),messageId:messageId,userText:variant.userText || '',variants:[],createdAt:variant.createdAt || ''});
      list.push(turn);
      turnIndex = list.length - 1;
    }
    var candidateId = String(variant.candidateId || ('fp:' + stableFingerprint(String(variant.originalAssistant || variant.finalAssistant || ''))));
    var existing = turn.variants.find(function(item){ return String(item.candidateId || '') === candidateId; });
    var isNewVariant = !existing;
    var stored = existing || {candidateId:candidateId};
    Object.keys(variant).forEach(function(key){
      if (key !== 'turnId' && key !== 'messageId' && key !== 'userText') stored[key] = variant[key];
    });
    stored.candidateId = candidateId;
    stored.originalAssistant = String(stored.originalAssistant || '');
    stored.finalAssistant = String(stored.finalAssistant || stored.originalAssistant || '');
    if (!existing) turn.variants.push(stored);
    if (variant.userText !== undefined) turn.userText = String(variant.userText || '');
    if (messageId) turn.messageId = messageId;
    turn.activeCandidateId = candidateId;
    turn.updatedAt = variant.confirmedAt || variant.createdAt || turn.updatedAt || '';
    list[turnIndex] = turn;
    return {turn:turn,variant:stored,isNewTurn:isNewTurn,isNewVariant:isNewVariant};
  }

  function normalizePendingCandidate(value){
    var source = value && typeof value === 'object' ? value : {};
    return {
      dedupeKey:String(source.dedupeKey || ''),
      turnId:String(source.turnId || source.id || uuid()),
      messageId:String(source.messageId || ''),
      candidateId:String(source.candidateId || ('pending:' + stableFingerprint(String(source.originalAssistant || source.finalAssistant || '')))),
      originalAssistant:String(source.originalAssistant || ''),
      proposedAssistant:String(source.proposedAssistant || source.finalAssistant || source.originalAssistant || ''),
      finalAssistant:String(source.finalAssistant || source.proposedAssistant || source.originalAssistant || ''),
      changed:source.changed === true || normalizeSpace(source.finalAssistant || source.proposedAssistant || '') !== normalizeSpace(source.originalAssistant || ''),
      issues:Array.isArray(source.issues) ? source.issues.map(String).slice(0,20) : [],
      improvementStatus:String(source.improvementStatus || ''),
      improvementError:String(source.improvementError || ''),
      editApplied:source.editApplied === true,
      editStatus:String(source.editStatus || ''),
      editError:String(source.editError || ''),
      requestId:String(source.requestId || ''),
      createdAt:String(source.createdAt || ''),
      stagedAt:String(source.stagedAt || source.confirmedAt || '')
      ,formatSnapshot:source.formatSnapshot && typeof source.formatSnapshot === 'object' ? JSON.parse(JSON.stringify(source.formatSnapshot)) : null
    };
  }

  function normalizePendingTurn(value){
    var source = value && typeof value === 'object' ? value : {};
    var candidates = Array.isArray(source.candidates) ? source.candidates.map(normalizePendingCandidate) : [];
    if (!candidates.length && (source.candidateId || source.originalAssistant || source.finalAssistant)) candidates.push(normalizePendingCandidate(source));
    var selectedCandidateId = String(source.selectedCandidateId || (candidates.length ? candidates[candidates.length - 1].candidateId : ''));
    if (selectedCandidateId && !candidates.some(function(item){return item.candidateId===selectedCandidateId;})) selectedCandidateId = candidates.length ? candidates[candidates.length-1].candidateId : '';
    return {
      userText:String(source.userText || ''),
      candidates:candidates,
      selectedCandidateId:selectedCandidateId,
      createdAt:String(source.createdAt || (candidates[0] && candidates[0].createdAt) || ''),
      updatedAt:String(source.updatedAt || (candidates[candidates.length-1] && candidates[candidates.length-1].stagedAt) || '')
    };
  }

  function stagePendingTurn(room, value){
    if (!room || typeof room !== 'object') return {changed:false,pending:null,replaced:false};
    var candidate = normalizePendingCandidate(value);
    var bundle = room.pendingTurn ? normalizePendingTurn(room.pendingTurn) : normalizePendingTurn({userText:value && value.userText || '',candidates:[]});
    var existingIndex = bundle.candidates.findIndex(function(item){return item.candidateId===candidate.candidateId;});
    if (existingIndex >= 0) bundle.candidates[existingIndex] = candidate;
    else bundle.candidates.push(candidate);
    // 연속 리롤이 아주 많아져도 저장·DOM·후보 탐색 비용이 무한히 커지지 않게 최신 20개만 보관한다.
    if (bundle.candidates.length > 20) bundle.candidates = bundle.candidates.slice(-20);
    var incomingUserText = String(value && value.userText !== undefined ? value.userText : '').trim();
    if (incomingUserText || !bundle.userText) bundle.userText = incomingUserText || String(bundle.userText || '');
    bundle.selectedCandidateId = candidate.candidateId;
    bundle.createdAt = bundle.createdAt || candidate.createdAt;
    bundle.updatedAt = candidate.stagedAt || candidate.createdAt || bundle.updatedAt;
    room.pendingTurn = bundle;
    return {changed:true,pending:bundle,replaced:existingIndex>=0,candidate:candidate};
  }

  function removeDependentMemory(room, index, keepTarget){
    var turns = Array.isArray(room.turns) ? room.turns : [];
    var cut = keepTarget ? index + 1 : index;
    var removed = turns.slice(cut).map(function(turn){return String(turn && turn.id || '');}).filter(Boolean);
    room.turns = turns.slice(0, cut);
    var removedSet = {};
    removed.forEach(function(id){removedSet[id]=1;});
    room.unsummarized = (Array.isArray(room.unsummarized) ? room.unsummarized : []).filter(function(id){return !removedSet[String(id)];});
    (Array.isArray(room.summaries) ? room.summaries : []).forEach(function(summary){
      if (!summary || !Array.isArray(summary.turnIds)) return;
      if (summary.turnIds.some(function(id){return removedSet[String(id)];})) summary.stale = true;
    });
    return removed;
  }

  function commitPendingTurn(room, confirmedAt, selectedCandidateId){
    if (!room || !room.pendingTurn) return {changed:false,turn:null,removedTurnIds:[]};
    var bundle = normalizePendingTurn(room.pendingTurn);
    if (!bundle.candidates.length) { room.pendingTurn=null; return {changed:false,turn:null,removedTurnIds:[]}; }
    var chosenId = String(selectedCandidateId || bundle.selectedCandidateId || '');
    var pending = bundle.candidates.find(function(item){return item.candidateId===chosenId;}) || bundle.candidates[bundle.candidates.length-1];
    var timestamp = String(confirmedAt || pending.stagedAt || pending.createdAt || '');
    var variant = {
      candidateId:pending.candidateId,
      originalAssistant:pending.originalAssistant,
      proposedAssistant:pending.proposedAssistant,
      finalAssistant:pending.finalAssistant,
      changed:pending.changed,
      issues:pending.issues,
      improvementStatus:pending.improvementStatus,
      improvementError:pending.improvementError,
      editApplied:pending.editApplied,
      editStatus:pending.editStatus,
      editError:pending.editError,
      requestId:pending.requestId,
      createdAt:pending.createdAt,
      confirmedAt:timestamp
    };
    var turn = normalizeTurnRecord({
      id:pending.turnId,
      messageId:pending.messageId,
      userText:bundle.userText,
      variants:[variant],
      activeCandidateId:pending.candidateId,
      createdAt:pending.createdAt || timestamp,
      updatedAt:timestamp
    });
    var turns = Array.isArray(room.turns) ? room.turns : (room.turns=[]);
    var index = turns.findIndex(function(item){
      return String(item && item.id || '') === pending.turnId || (pending.messageId && String(item && item.messageId || '') === pending.messageId);
    });
    var removed = [];
    if (index >= 0) {
      turns[index] = turn;
      removed = removeDependentMemory(room,index,true);
    } else turns.push(turn);
    room.pendingTurn = null;
    var unsummarized = Array.isArray(room.unsummarized) ? room.unsummarized : (room.unsummarized=[]);
    if (unsummarized.indexOf(turn.id) === -1) unsummarized.push(turn.id);
    markSummariesStale(room.summaries,turn.id);
    return {changed:true,turn:turn,removedTurnIds:removed,chosen:pending};
  }

  function syncEditedReply(room, descriptor){
    var target = descriptor && typeof descriptor === 'object' ? descriptor : {};
    var messageId = String(target.messageId || '');
    var candidateId = String(target.candidateId || '');
    var text = String(target.text || target.finalAssistant || '').trim();
    if (!room || !text) return {changed:false,removedTurnIds:[],pending:false};
    if (room.pendingTurn) {
      var bundle = normalizePendingTurn(room.pendingTurn);
      var indexPending = bundle.candidates.findIndex(function(item){
        return (!messageId || item.messageId===messageId) && (!candidateId || item.candidateId===candidateId);
      });
      if (indexPending >= 0) {
        var pending = bundle.candidates[indexPending];
        pending.finalAssistant = text;
        pending.proposedAssistant = text;
        pending.changed = normalizeSpace(text) !== normalizeSpace(pending.originalAssistant);
        pending.editApplied = true;
        pending.editStatus = 'user-edited';
        pending.editError = '';
        bundle.candidates[indexPending] = pending;
        bundle.selectedCandidateId = pending.candidateId;
        room.pendingTurn = bundle;
        return {changed:true,removedTurnIds:[],pending:true,candidate:pending};
      }
    }
    var turns = Array.isArray(room.turns) ? room.turns : [];
    var index = turns.findIndex(function(turn){return String(turn && turn.messageId || '') === messageId;});
    if (index < 0) {
      // P1-12: archiveRaw가 꺼져 원문이 잘려나간 오래된 턴인지 turnIndex로 구분해준다.
      var archivedHit = (Array.isArray(room.turnIndex) ? room.turnIndex : []).find(function(entry){return entry && entry.messageId === messageId && entry.archived;});
      return {changed:false,removedTurnIds:[],pending:false,archived:!!archivedHit};
    }
    var turn = normalizeTurnRecord(turns[index]);
    var active = canonicalTurn(turn);
    if (!active || (candidateId && String(active.candidateId || '') !== candidateId)) return {changed:false,removedTurnIds:[],pending:false};
    active.finalAssistant = text;
    active.proposedAssistant = text;
    active.changed = normalizeSpace(text) !== normalizeSpace(active.originalAssistant);
    active.editApplied = true;
    active.editStatus = 'user-edited';
    active.editError = '';
    turn.variants = [active];
    turn.activeCandidateId = String(active.candidateId || '');
    turn.updatedAt = String(target.editedAt || turn.updatedAt || '');
    turns[index] = turn;
    var removed = removeDependentMemory(room,index,true);
    // 현재 선택 대기 답변도 수정 전 확정본을 바탕으로 생성됐으므로 함께 버린다.
    room.pendingTurn = null;
    room.unsummarized = (Array.isArray(room.unsummarized) ? room.unsummarized : []).filter(function(id){return String(id)!==String(turn.id);});
    room.unsummarized.push(turn.id);
    markSummariesStale(room.summaries,turn.id);
    return {changed:true,removedTurnIds:removed,pending:false,turn:turn};
  }

  function invalidateDeletedMessage(room, descriptor){
    var target = descriptor && typeof descriptor === 'object' ? descriptor : {};
    var messageId = String(target.messageId || '');
    var candidateId = String(target.candidateId || '');
    if (room && room.pendingTurn) {
      var bundle = normalizePendingTurn(room.pendingTurn);
      if (!candidateId) {
        var messageMatches = !messageId || bundle.candidates.some(function(item){return item.messageId===messageId;});
        if (messageMatches) {
          room.pendingTurn = null;
          return {changed:true,removedTurnIds:[],removedCandidateId:'',pendingRemoved:true};
        }
      } else {
        var before = bundle.candidates.length;
        bundle.candidates = bundle.candidates.filter(function(item){
          return !((!messageId || item.messageId===messageId) && item.candidateId===candidateId);
        });
        if (bundle.candidates.length !== before) {
          if (!bundle.candidates.length) room.pendingTurn = null;
          else {
            if (!bundle.candidates.some(function(item){return item.candidateId===bundle.selectedCandidateId;})) bundle.selectedCandidateId=bundle.candidates[bundle.candidates.length-1].candidateId;
            room.pendingTurn=bundle;
          }
          return {changed:true,removedTurnIds:[],removedCandidateId:candidateId,pendingRemoved:true};
        }
      }
    }
    var turns = Array.isArray(room && room.turns) ? room.turns : [];
    var index = turns.findIndex(function(turn){return String(turn && turn.messageId || '') === messageId;});
    if (index < 0) {
      // P1-12: archiveRaw가 꺼져 원문이 잘려나간 오래된 턴인지 turnIndex로 구분해준다.
      var archivedHit = (Array.isArray(room && room.turnIndex) ? room.turnIndex : []).find(function(entry){return entry && entry.messageId === messageId && entry.archived;});
      return {changed:false,removedTurnIds:[],removedCandidateId:'',archived:!!archivedHit};
    }
    var turn = normalizeTurnRecord(turns[index]);
    turns[index] = turn;
    if (candidateId) {
      var variantIndex = turn.variants.findIndex(function(variant){return String(variant.candidateId || '') === candidateId;});
      if (variantIndex < 0) return {changed:false,removedTurnIds:[],removedCandidateId:''};
      var wasActive = String(turn.activeCandidateId || '') === candidateId;
      turn.variants.splice(variantIndex, 1);
      if (turn.variants.length) {
        if (wasActive) {
          turn.activeCandidateId = String(turn.variants[turn.variants.length - 1].candidateId || '');
          markSummariesStale(room.summaries, turn.id);
          var dependentIds=turns.slice(index+1).map(function(item){return String(item&&item.id||'');}).filter(Boolean);
          var dependentSet={};dependentIds.forEach(function(id){dependentSet[id]=1;});
          room.turns=turns.slice(0,index+1);
          room.pendingTurn=null;
          room.unsummarized=(Array.isArray(room.unsummarized)?room.unsummarized:[]).filter(function(id){return !dependentSet[String(id)];});
          (Array.isArray(room.summaries)?room.summaries:[]).forEach(function(summary){if(summary&&Array.isArray(summary.turnIds)&&summary.turnIds.some(function(id){return dependentSet[String(id)];}))summary.stale=true;});
          return {changed:true,removedTurnIds:dependentIds,removedCandidateId:candidateId,activeChanged:true};
        }
        return {changed:true,removedTurnIds:[],removedCandidateId:candidateId,activeChanged:wasActive};
      }
    }
    var removed = turns.slice(index).map(function(item){return String(item && item.id || '');}).filter(Boolean);
    room.turns = turns.slice(0, index);
    room.pendingTurn = null;
    var removedSet = {};
    removed.forEach(function(id){removedSet[id] = 1;});
    room.unsummarized = (Array.isArray(room.unsummarized) ? room.unsummarized : []).filter(function(id){return !removedSet[String(id)];});
    (Array.isArray(room.summaries) ? room.summaries : []).forEach(function(summary){
      if (!summary || !Array.isArray(summary.turnIds)) return;
      if (summary.turnIds.some(function(id){return removedSet[String(id)];})) summary.stale = true;
    });
    return {changed:true,removedTurnIds:removed,removedCandidateId:candidateId};
  }


  // P1-11: 삭제·수정으로 제거된 turnId/candidateId에 연결된 processed 항목을 정리해
  // 같은 messageId/candidateId가 재사용될 때 이미 삭제한 결과가 되살아나지 않게 한다.
  function purgeProcessedForRemoval(processed, removedTurnIds, removedCandidateId){
    var map = processed && typeof processed === 'object' ? processed : {};
    var removedSet = {};
    (Array.isArray(removedTurnIds) ? removedTurnIds : []).forEach(function(id){ if (id) removedSet[String(id)] = 1; });
    var candidate = String(removedCandidateId || '');
    Object.keys(map).forEach(function(key){
      var entry = map[key];
      if (!entry) return;
      var turnId = String(entry.turnId || '');
      var entryCandidate = String(entry.candidateId || '');
      if ((turnId && removedSet[turnId]) || (candidate && entryCandidate === candidate)) delete map[key];
    });
    return map;
  }

  function cloneJson(value, fallback){
    try { return JSON.parse(JSON.stringify(value)); } catch { return fallback; }
  }

  function normalizePersonaFragments(values){
    var out = [];
    var byKey = {};
    (Array.isArray(values) ? values : []).forEach(function(value, index){
      var source = value && typeof value === 'object' ? value : {};
      var text = String(source.text || source.userPersona || source.content || '').trim();
      var label = String(source.label || source.profileLabel || source.name || '프로필 조각 ' + (index + 1)).trim();
      var key = String(source.profileKey || source.key || source.personaId || ('fp:' + stableFingerprint(label + '\n' + text)));
      if (!text && !label) return;
      var fragment = {
        profileKey:key,
        personaId:String(source.personaId || ''),
        label:label || '이름 없는 프로필',
        text:text,
        enabled:source.enabled !== false && source.active !== false,
        source:String(source.source || source.profileIdentitySource || ''),
        lastSeenAt:String(source.lastSeenAt || source.updatedAt || source.createdAt || '')
      };
      if (byKey[key] !== undefined) {
        var at = byKey[key];
        out[at] = Object.assign({}, out[at], fragment, {enabled:out[at].enabled !== false && fragment.enabled !== false});
      } else {
        byKey[key] = out.length;
        out.push(fragment);
      }
    });
    return out;
  }

  function upsertPersonaFragment(room, descriptor){
    if (!room || typeof room !== 'object') return null;
    var source = descriptor && typeof descriptor === 'object' ? descriptor : {};
    var fragments = normalizePersonaFragments(room.personaFragments || []);
    var key = String(source.profileKey || source.key || source.personaId || ('fp:' + stableFingerprint(String(source.label || '') + '\n' + String(source.text || ''))));
    var existing = fragments.find(function(item){return item.profileKey === key;});
    var isNew = !existing;
    var enabled = source.enabled !== undefined ? source.enabled !== false : (source.active === false ? false : (existing ? existing.enabled !== false : true));
    var fragment = {
      profileKey:key,
      personaId:String(source.personaId || existing && existing.personaId || ''),
      label:String(source.label || existing && existing.label || '이름 없는 프로필'),
      text:String(source.text !== undefined ? source.text : existing && existing.text || '').trim(),
      enabled:enabled,
      source:String(source.source || existing && existing.source || ''),
      lastSeenAt:String(source.lastSeenAt || new Date().toISOString())
    };
    if (existing) Object.assign(existing, fragment);
    else fragments.push(fragment);
    room.personaFragments = fragments;
    var selected = Array.isArray(room.selectedPersonaKeys) ? room.selectedPersonaKeys.map(String) : fragments.filter(function(item){return item.enabled !== false;}).map(function(item){return item.profileKey;});
    if (isNew && fragment.enabled && selected.indexOf(key) === -1) selected.push(key);
    if (source.enabled === false) selected = selected.filter(function(item){return item !== key;});
    room.selectedPersonaKeys = selected.filter(function(item,index,list){return item && list.indexOf(item)===index;});
    room.activeProfileKey = key;
    room.profileKey = key;
    room.profileLabel = fragment.label;
    room.personaId = fragment.personaId;
    return fragment;
  }

  function formatPersonaBundle(fragments, selectedKeys, activeKey){
    var list = normalizePersonaFragments(fragments);
    var selected = Array.isArray(selectedKeys) ? selectedKeys.map(String) : list.filter(function(item){return item.enabled !== false;}).map(function(item){return item.profileKey;});
    var selectedMap = {};
    selected.forEach(function(key){selectedMap[key]=1;});
    var included = list.filter(function(item){return selectedMap[item.profileKey] && item.text;});
    included.sort(function(a,b){
      if (a.profileKey === activeKey && b.profileKey !== activeKey) return -1;
      if (b.profileKey === activeKey && a.profileKey !== activeKey) return 1;
      return 0;
    });
    var blocks = included.map(function(item){
      var label = item.profileKey === activeKey ? '현재 유저 프로필 조각' : '함께 적용할 유저 프로필 조각';
      return '[' + label + ': ' + item.label + ']\n' + item.text;
    });
    return {
      text:blocks.join('\n\n'),
      count:included.length,
      totalChars:blocks.join('\n\n').length,
      keys:included.map(function(item){return item.profileKey;}),
      labels:included.map(function(item){return item.label;})
    };
  }

  function mergeRoomRecords(records, roomId){
    var list = (Array.isArray(records) ? records : []).filter(function(item){return item && typeof item === 'object';}).slice();
    list.sort(function(a,b){return String(a.updatedAt || a.createdAt || '').localeCompare(String(b.updatedAt || b.createdAt || ''));});
    var newest = list.length ? cloneJson(list[list.length - 1], {}) : {};
    var merged = Object.assign({}, newest);
    merged.roomId = String(roomId || newest.roomId || '');
    merged.turns = [];
    var turnMap = {};
    list.forEach(function(record, recordIndex){
      (Array.isArray(record.turns) ? record.turns : []).forEach(function(rawTurn, turnIndex){
        var turn = normalizeTurnRecord(rawTurn);
        var key = turn.messageId ? 'm:' + turn.messageId : 'id:' + turn.id;
        var stamp = String(turn.createdAt || turn.updatedAt || record.updatedAt || record.createdAt || '');
        var wrapped = {turn:turn,stamp:stamp,order:recordIndex * 100000 + turnIndex};
        if (!turnMap[key] || turnMap[key].stamp <= stamp) turnMap[key] = wrapped;
      });
    });
    merged.turns = Object.keys(turnMap).map(function(key){return turnMap[key];}).sort(function(a,b){
      var cmp = a.stamp.localeCompare(b.stamp);
      return cmp || a.order - b.order;
    }).map(function(entry){return entry.turn;});
    var known = {};
    merged.turns.forEach(function(turn){known[String(turn.id || '')]=1;});
    var unsummarized = [];
    list.forEach(function(record){
      (Array.isArray(record.unsummarized) ? record.unsummarized : []).forEach(function(item){
        var id = typeof item === 'object' && item ? String(item.id || '') : String(item || '');
        if (id && known[id] && unsummarized.indexOf(id) === -1) unsummarized.push(id);
      });
    });
    merged.unsummarized = unsummarized;
    var summaryMap = {};
    list.forEach(function(record){
      (Array.isArray(record.summaries) ? record.summaries : []).forEach(function(summary){
        if (!summary || typeof summary !== 'object') return;
        var key = String(summary.id || stableFingerprint(String(summary.summary || '') + '|' + (summary.turnIds || []).join(',')));
        summaryMap[key] = cloneJson(summary, summary);
      });
    });
    merged.summaries = Object.keys(summaryMap).map(function(key){return summaryMap[key];});
    merged.failures = [];
    list.forEach(function(record){merged.failures = merged.failures.concat(Array.isArray(record.failures) ? record.failures : []);});
    merged.failures = merged.failures.slice(-50);
    merged.processed = {};
    list.forEach(function(record){Object.assign(merged.processed, record.processed && typeof record.processed === 'object' ? record.processed : {});});
    var pending = null;
    var pendingStamp = '';
    list.forEach(function(record){
      if (!record.pendingTurn) return;
      var candidate = normalizePendingTurn(record.pendingTurn);
      var stamp = String(candidate.updatedAt || candidate.createdAt || record.updatedAt || '');
      if (!pending || stamp >= pendingStamp) { pending = candidate; pendingStamp = stamp; }
    });
    merged.pendingTurn = pending;
    var fragments = [];
    var selected = [];
    list.forEach(function(record){
      var recordFragments = Array.isArray(record.personaFragments) ? record.personaFragments.slice() : [];
      if (record.userPersona || record.profileKey) {
        recordFragments.push({
          profileKey:String(record.profileKey || ''),
          personaId:String(record.personaId || ''),
          label:String(record.profileLabel || '이전 프로필'),
          text:String(record.userPersona || ''),
          enabled:true,
          source:String(record.profileIdentitySource || ''),
          lastSeenAt:String(record.updatedAt || record.createdAt || '')
        });
      }
      fragments = normalizePersonaFragments(fragments.concat(recordFragments));
      (Array.isArray(record.selectedPersonaKeys) ? record.selectedPersonaKeys : []).forEach(function(key){
        key=String(key||''); if(key && selected.indexOf(key)===-1) selected.push(key);
      });
    });
    merged.personaFragments = fragments;
    if (!selected.length) selected = fragments.filter(function(item){return item.enabled !== false;}).map(function(item){return item.profileKey;});
    merged.selectedPersonaKeys = selected;
    return merged;
  }

  function emptyOutputFormat(){
    return {
      schema:1,
      samples:0,
      votes:{
        statusPresent:{yes:0,no:0},
        statusPosition:{above:0,below:0},
        person:{first:0,second:0,third:0,unknown:0},
        tense:{past:0,present:0,unknown:0},
        actionWrapper:{yes:0,no:0}
      },
      statusTemplates:{},
      lastObservedAt:''
    };
  }

  function cloneOutputFormat(value){
    var source = value && typeof value === 'object' ? value : emptyOutputFormat();
    var output = emptyOutputFormat();
    output.samples = Number(source.samples) || 0;
    Object.keys(output.votes).forEach(function(group){
      Object.keys(output.votes[group]).forEach(function(key){
        output.votes[group][key] = Number(source.votes && source.votes[group] && source.votes[group][key]) || 0;
      });
    });
    output.statusTemplates = Object.assign({}, source.statusTemplates || {});
    output.lastObservedAt = String(source.lastObservedAt || '');
    return output;
  }

  function addVote(profile, group, key){
    if (!profile.votes[group][key] && profile.votes[group][key] !== 0) profile.votes[group][key] = 0;
    profile.votes[group][key] += 1;
  }

  function dominantVote(group){
    var best = '';
    var score = -1;
    Object.keys(group || {}).forEach(function(key){
      var value = Number(group[key]) || 0;
      if (value > score) { best = key; score = value; }
    });
    return score > 0 ? best : '';
  }

  function extractStatusBlock(text){
    var source = String(text || '');
    var fenced = /```([^\n`]*)\n([\s\S]*?)```/g;
    var match;
    while ((match = fenced.exec(source))) {
      var language = String(match[1] || '').trim();
      var body = String(match[2] || '');
      if (/infobox|상태|status/i.test(language + '\n' + body) || /(?:^|\n)[^\n]{0,12}(?:기분|컨디션|착장|포즈|속마음|소지품)\s*[:*]/.test(body)) {
        return {present:true,start:match.index,end:fenced.lastIndex,opening:'```' + language,body:body,title:language || '코드펜스 상태창',raw:match[0]};
      }
    }
    var heading = /(?:^|\n)(상태창(?:\([^\n)]*\))?\s*:?)\s*\n?/i.exec(source);
    if (heading) {
      var bodyStart=heading.index+heading[0].length;
      var separator=source.indexOf('\n\n',bodyStart);
      var end=heading.index===0&&separator!==-1?separator:source.length;
      return {present:true,start:heading.index,end:end,opening:heading[1],body:source.slice(bodyStart,end),title:heading[1],raw:source.slice(heading.index,end)};
    }
    return {present:false,start:-1,end:-1,opening:'',body:'',title:'',raw:''};
  }

  function quoteStyle(text){
    var source=String(text||''),styles=[];
    if(/[“”]/.test(source))styles.push('curlyDouble');
    if(/(^|[^A-Za-z])["].*["]/.test(source))styles.push('straightDouble');
    if(/[‘’]/.test(source))styles.push('curlySingle');
    if(/(^|[^A-Za-z])['].*[']/.test(source))styles.push('straightSingle');
    return styles.length>1?'mixed':(styles[0]||'none');
  }

  function inspectReplyFormat(text){
    var source=String(text||''),status=extractStatusBlock(source);
    var before=status.present?source.slice(0,status.start):source;
    var after=status.present?source.slice(status.end):'';
    var narrative=status.present?before+after:source;
    var lines=source.split(/\r?\n/),blank=[];
    lines.forEach(function(line,index){if(!line.trim())blank.push(index);});
    var prefixes=speakerPrefixes(narrative);
    var person=detectPerson(narrationSample(narrative));
    var tense=detectTense(narrationSample(narrative));
    return {
      person:person,
      tense:tense,
      quoteStyle:quoteStyle(narrative),
      speakerLabel:prefixes.length?'nameColon':'none',
      speakerPrefixes:prefixes,
      narrationMarker:/\*[^*\n]+\*/.test(narrative)?'asterisk':'none',
      dialogueNarrationLayout:actionDialogueOrder(narrative),
      paragraphCount:source.trim()?source.trim().split(/\n\s*\n/).length:0,
      lineCount:lines.length,
      blankLinePattern:blank,
      approximateLength:source.length,
      statusBoxPresent:status.present,
      statusBoxPosition:status.present?(before.trim().length?'below':'above'):'none',
      statusBoxFence:status.present&&/^`+/.test(status.raw)?(status.raw.match(/^`+/)||[''])[0]:'',
      statusBoxTitle:status.title,
      statusBoxFields:status.present?statusLabels(status.body):[],
      statusBoxRawTemplate:status.raw
    };
  }

  function repairReplyFormat(original,revised){
    var source=String(original||''),result=String(revised||''),before=inspectReplyFormat(source),after=inspectReplyFormat(result);
    if(before.quoteStyle==='none'&&after.quoteStyle!=='none')result=result.replace(/[“”"‘’']/g,'');
    var originalStatus=extractStatusBlock(source),revisedStatus=extractStatusBlock(result);
    if(!originalStatus.present&&revisedStatus.present){
      result=(result.slice(0,revisedStatus.start)+result.slice(revisedStatus.end)).replace(/^\s+|\s+$/g,'');
    }else if(originalStatus.present){
      if(revisedStatus.present)result=result.slice(0,revisedStatus.start)+originalStatus.raw+result.slice(revisedStatus.end);
      else if(before.statusBoxPosition==='above')result=originalStatus.raw+'\n\n'+result.replace(/^\s+/, '');
      else result=result.replace(/\s+$/,'')+'\n\n'+originalStatus.raw;
    }
    return result;
  }

  function inspectOutputShell(text){
    var source = String(text || '');
    var status = extractStatusBlock(source);
    var before = status.present ? source.slice(0, status.start).trim() : source.trim();
    var after = status.present ? source.slice(status.end).trim() : '';
    var narrative=status.present ? before + '\n' + after : source;
    return {
      statusPresent:status.present,
      statusPosition:status.present ? (before.length >= after.length ? 'below' : 'above') : 'none',
      statusOpening:normalizeSpace(status.opening).toLowerCase(),
      statusLabels:status.present ? statusLabels(status.body) : [],
      actionWrapper:/\*[^*\n]+\*/.test(narrative),
      person:detectPerson(narrationSample(narrative)),
      tense:detectTense(narrationSample(narrative)),
      speakerPrefixes:speakerPrefixes(narrative),
      dialogueQuotes:quoteStyle(narrative),
      actionDialogueOrder:actionDialogueOrder(narrative)
    };
  }

  function compareOutputShell(original, revised){
    var before = inspectOutputShell(original);
    var after = inspectOutputShell(revised);
    var beforeExact=inspectReplyFormat(original),afterExact=inspectReplyFormat(revised);
    if (before.statusPresent !== after.statusPresent) return {ok:false,reason:'status-presence',original:before,revised:after};
    if (before.statusPresent && before.statusPosition !== after.statusPosition) return {ok:false,reason:'status-position',original:before,revised:after};
    if (before.statusPresent && before.statusOpening && before.statusOpening !== after.statusOpening) return {ok:false,reason:'status-opening',original:before,revised:after};
    if (before.statusPresent && before.statusLabels.length && before.statusLabels.join('|') !== after.statusLabels.join('|')) return {ok:false,reason:'status-fields',original:before,revised:after};
    if (before.actionWrapper !== after.actionWrapper) return {ok:false,reason:'action-wrapper',original:before,revised:after};
    if (before.person !== after.person) return {ok:false,reason:'narrative-person',original:before,revised:after};
    if (before.tense !== after.tense) return {ok:false,reason:'narrative-tense',original:before,revised:after};
    if (before.speakerPrefixes.join('|') !== after.speakerPrefixes.join('|')) return {ok:false,reason:'speaker-prefix',original:before,revised:after};
    if (before.dialogueQuotes !== after.dialogueQuotes) return {ok:false,reason:'dialogue-quotes',original:before,revised:after};
    if (before.actionDialogueOrder !== after.actionDialogueOrder) return {ok:false,reason:'action-dialogue-order',original:before,revised:after};
    // P1-19: 기존엔 문단 수·줄 수·빈 줄 위치가 원본과 '완전히 동일'해야만 통과였다.
    // 실제로는 오탈자·잘린 문장 하나만 고쳐도 줄바꿈 위치가 미세하게 밀리는 경우가 흔해서,
    // 정상적인 교정본까지 거의 다 거부되고 원본이 그대로 남는 문제가 있었다.
    // 전체 구조(문단 수)는 ±1 오차까지 허용하고, 줄 수·빈 줄 위치 완전일치 검사는
    // 지나치게 세밀해서 제거한다. 인칭·시제·따옴표·상태창·화자 표기 등 핵심 형식은 그대로 잠근다.
    if(beforeExact.paragraphCount!==afterExact.paragraphCount)return {ok:false,reason:'paragraph-count',original:beforeExact,revised:afterExact};
    return {ok:true,reason:'',original:before,revised:after};
  }

  function statusLabels(body){
    var labels = [];
    String(body || '').split(/\r?\n/).forEach(function(line){
      var clean = String(line || '').trim();
      if (!clean) return;
      var starred = clean.match(/\*([^*]{1,24})\*/);
      var colon = clean.replace(/^[^0-9A-Za-z가-힣*]+/, '').match(/^([^:]{1,24})\s*:/);
      var label = starred ? starred[1] : (colon ? colon[1].replace(/\*/g, '').trim() : '');
      if (label && labels.indexOf(label) === -1) labels.push(label);
    });
    return labels.slice(0, 20);
  }

  function countMatches(text, regex){
    var matches = String(text || '').match(regex);
    return matches ? matches.length : 0;
  }

  function speakerPrefixes(text){
    var found=[];
    String(text||'').split(/\r?\n/).forEach(function(line){
      var match=String(line||'').trim().match(/^([가-힣A-Za-z_][가-힣A-Za-z0-9_ ]{0,23})\s*:\s*/);
      if(match&&found.indexOf(match[1].trim())===-1)found.push(match[1].trim());
    });
    return found.slice(0,10);
  }

  function actionDialogueOrder(text){
    var source=String(text||'').trim();
    var action=source.indexOf('*');
    if(action===-1)return 'no-action';
    var withoutLeading=source.replace(/^\*[^*]+\*\s*/,'');
    if(withoutLeading!==source)return 'action-first';
    return 'dialogue-first';
  }

  function narrationSample(text){
    var source=String(text||'');var actions=[];var regex=/\*([^*\n]+)\*/g;var match;
    while((match=regex.exec(source)))actions.push(match[1]);
    if(actions.length)return actions.join(' ');
    return source.replace(/^[가-힣A-Za-z_][가-힣A-Za-z0-9_ ]{0,23}\s*:\s*/gm,'');
  }

  function detectPerson(text){
    var first = countMatches(text, /(?:^|[\s*])(나는|내가|나를|나의|내\s)/g);
    var second = countMatches(text, /(?:^|[\s*])(너는|네가|너를|당신은|당신이)/g);
    var third = countMatches(text, /(?:^|[\s*])(그는|그가|그를|그녀는|그녀가|그녀를|\{\{char\}\})/gi);
    var max = Math.max(first, second, third);
    if (!max) return 'none';
    var winners=[first===max?'first':'',second===max?'second':'',third===max?'third':''].filter(Boolean);
    return winners.length===1?winners[0]:'mixed';
  }

  function detectTense(text){
    var past = countMatches(text, /(했다|였다|었다|았다|됐다|말했다|웃었다|들었다|섰다|갔다|왔다)(?:[.*\s]|$)/g);
    var present = countMatches(text, /(한다|된다|있다|없다|연다|웃는다|간다|온다|선다)(?:[.*\s]|$)/g);
    if (!past && !present) return 'none';
    if(past&&present)return 'mixed';
    return past?'past':'present';
  }

  function observeOutputFormat(value, text){
    var profile = cloneOutputFormat(value);
    var source = String(text || '');
    if (!source.trim()) return profile;
    var status = extractStatusBlock(source);
    var narrative = status.present ? (source.slice(0, status.start) + source.slice(status.end)) : source;
    addVote(profile, 'statusPresent', status.present ? 'yes' : 'no');
    if (status.present) {
      var beforeStatus = source.slice(0, status.start).trim();
      var afterStatus = source.slice(status.end).trim();
      var position = beforeStatus.length >= afterStatus.length ? 'below' : 'above';
      addVote(profile, 'statusPosition', position);
      var labels = statusLabels(status.body);
      var template = {opening:status.opening,title:status.title,labels:labels,position:position};
      var templateKey = [template.opening, template.title, labels.join('|'), position].join('::');
      var existing = profile.statusTemplates[templateKey] || {count:0,template:template};
      existing.count += 1;
      profile.statusTemplates[templateKey] = existing;
    }
    addVote(profile, 'person', detectPerson(narrationSample(narrative)));
    addVote(profile, 'tense', detectTense(narrationSample(narrative)));
    addVote(profile, 'actionWrapper', /\*[^*\n]+\*/.test(narrative) ? 'yes' : 'no');
    profile.samples += 1;
    profile.lastObservedAt = new Date().toISOString();
    return profile;
  }

  function bestStatusTemplate(profile){
    var best = null;
    Object.keys(profile && profile.statusTemplates || {}).forEach(function(key){
      var entry = profile.statusTemplates[key];
      if (!best || Number(entry.count) > Number(best.count)) best = entry;
    });
    return best && best.template ? best.template : null;
  }

  function describeOutputFormat(value){
    var profile = cloneOutputFormat(value);
    if (!profile.samples) return '관찰된 고정 형식이 없다. 이번 제타 원본 답변의 외형을 유지한다.';
    var lines = [];
    var status = dominantVote(profile.votes.statusPresent);
    if (status === 'yes') {
      var position = dominantVote(profile.votes.statusPosition) === 'above' ? '답변 위' : '답변 아래';
      var template = bestStatusTemplate(profile);
      lines.push('상태창을 유지하며 위치는 ' + position + '로 고정한다.');
      if (template && template.opening) lines.push('상태창 시작 형식은 ' + template.opening + ' 형식을 따른다.');
      if (template && template.labels && template.labels.length) lines.push('상태창 필드 순서는 ' + template.labels.join(' → ') + ' 순서를 따른다.');
    } else {
      lines.push('이 프로필의 답변에는 상태창을 추가하지 않는다.');
    }
    var person = dominantVote(profile.votes.person);
    if (person === 'first') lines.push('지문은 1인칭 시점을 유지한다.');
    else if (person === 'second') lines.push('지문은 2인칭 시점을 유지한다.');
    else if (person === 'third') lines.push('지문은 3인칭 시점을 유지한다.');
    var tense = dominantVote(profile.votes.tense);
    if (tense === 'past') lines.push('서술은 과거 시점을 유지한다.');
    else if (tense === 'present') lines.push('서술은 현재 시점을 유지한다.');
    if (dominantVote(profile.votes.actionWrapper) === 'yes') lines.push('지문을 감싸는 별표 형식을 유지한다.');
    else lines.push('지문에 없던 별표 형식을 새로 강제하지 않는다.');
    return lines.join('\n');
  }

  function extractExplicitFormatRules(values){
    var lines = [];
    var matcher = /(상태창|인포박스|infobox|시점|인칭|지문|출력|형식|대사|과거|현재|존대|반존대|말투|호칭)/i;
    (Array.isArray(values) ? values : []).forEach(function(value){
      String(value || '').split(/\r?\n/).forEach(function(line){
        var text = String(line || '').trim();
        if (text && matcher.test(text) && lines.indexOf(text) === -1) lines.push(text);
      });
    });
    return lines.slice(0, 80).join('\n');
  }

  function normalizeBaseUrl(value){
    try { return new URL(String(value || '')).origin; } catch { return ''; }
  }

  function parseRoomId(pathname){
    // P1-16: 예전엔 '/ko/rooms/ID'만 인식해서, locale 접두사가 다르거나(en, ja...) 없는 경로에서는
    // roomId를 아예 못 찾아 방 전체 기능이 조용히 꺼졌다. locale 접두사 유무·종류에 상관없이
    // '.../rooms/ID' 형태면 인식하도록 완화한다.
    var match = String(pathname || '').match(/\/rooms\/([^/?#]+)/i);
    return match ? decodeURIComponent(match[1]) : '';
  }

  function discoverPlotId(entries, roomId){
    var list = Array.isArray(entries) ? entries : [];
    var patterns = [
      /\/v1\/plots\/([^/]+)\/rooms\/([^/]+)\/user-personas\/selected/i,
      /\/v1\/plots\/([^/]+)\/rooms\/([^/]+)/i,
      /\/v1\/plots\/([^/?#]+)\/(?:creator|status)/i,
      /\/v1\/plots\/([^/?#]+)(?:\?|$)/i
    ];
    for (var i = list.length - 1; i >= 0; i--) {
      var url = String(list[i] && (list[i].name || list[i].url) || '');
      for (var p = 0; p < patterns.length; p++) {
        var m = url.match(patterns[p]);
        if (!m) continue;
        if (m[2] && roomId && decodeURIComponent(m[2]) !== roomId) continue;
        return decodeURIComponent(m[1]);
      }
    }
    return '';
  }

  function discoverIdsFromUrl(url){
    var out = {};
    var s = String(url || '');
    var m = s.match(/\/v1\/plots\/([^/]+)\/rooms\/([^/]+)/i);
    if (m) { out.plotId = decodeURIComponent(m[1]); out.roomId = decodeURIComponent(m[2]); }
    m = s.match(/\/v1\/plots\/([^/?#]+)(?:\/creator|\/status|\?|$)/i);
    if (m && !out.plotId) out.plotId = decodeURIComponent(m[1]);
    m = s.match(/\/v1\/rooms\/([^/]+)\/messages\/stream/i);
    if (m) out.roomId = decodeURIComponent(m[1]);
    m = s.match(/\/v1\/rooms\/([^/]+)\/messages\/([^/]+)\/candidates\/([^/?#]+)/i);
    if (m) {
      out.roomId = decodeURIComponent(m[1]);
      out.messageId = decodeURIComponent(m[2]);
      out.candidateId = decodeURIComponent(m[3]);
    }
    return out;
  }

  function isZetaApi(url){
    try { return new URL(String(url || ''), location.href).hostname === 'api.zeta-ai.io'; }
    catch { return false; }
  }

  function isStreamEndpoint(url, method){
    try {
      var target = new URL(String(url || ''), location.href);
      return target.hostname === 'api.zeta-ai.io' &&
        String(method || '').toUpperCase() === 'POST' &&
        /^\/v1\/rooms\/[^/]+\/messages\/stream\/?$/i.test(target.pathname);
    } catch { return false; }
  }

  function copyAllowedHeaders(headers){
    var out = {};
    var allowed = [
      'authorization', 'accept', 'content-type', 'x-client-native-version',
      'x-client-type', 'x-client-version', 'x-device-type', 'x-user-language'
    ];
    Object.keys(headers || {}).forEach(function(name){
      var lower = String(name).toLowerCase();
      if (allowed.indexOf(lower) !== -1) out[lower] = String(headers[name]);
    });
    return out;
  }

  function parseSse(text){
    var source = String(text || '');
    var events = [];
    if (!source.trim()) return events;
    var blocks = source.split(/\r?\n\r?\n/);
    blocks.forEach(function(block){
      var dataLines = [];
      block.split(/\r?\n/).forEach(function(line){
        if (/^data:/i.test(line)) dataLines.push(line.replace(/^data:\s?/i, ''));
        else if (line.trim().charAt(0) === '{' || line.trim().charAt(0) === '[') dataLines.push(line.trim());
      });
      if (!dataLines.length) return;
      var joined = dataLines.join('\n').trim();
      if (!joined || joined === '[DONE]') return;
      var parsed = safeJsonParse(joined, null);
      if (parsed != null) events.push(parsed);
    });
    if (!events.length) {
      source.split(/\r?\n/).forEach(function(line){
        var trimmed = line.trim().replace(/^data:\s?/i, '');
        if (!trimmed || trimmed === '[DONE]') return;
        var parsed = safeJsonParse(trimmed, null);
        if (parsed != null) events.push(parsed);
      });
    }
    if (!events.length) {
      var whole = safeJsonParse(source, null);
      if (whole != null) events.push(whole);
    }
    return events;
  }

  function walk(value, path, visit){
    path = path || '';
    if (value == null) return;
    visit(value, path);
    if (Array.isArray(value)) {
      value.forEach(function(item, i){ walk(item, path + '[' + i + ']', visit); });
    } else if (typeof value === 'object') {
      Object.keys(value).forEach(function(key){ walk(value[key], path ? path + '.' + key : key, visit); });
    }
  }

  function pickLongest(values){
    return values.filter(function(v){ return typeof v === 'string' && v.trim(); })
      .sort(function(a,b){ return b.length - a.length; })[0] || '';
  }

  function extractReplyEnvelope(responseText){
    var events = parseSse(responseText);
    var trueDeltas = [];
    var cumulative = [];
    var finals = [];
    var ids = {requestId:'', messageId:'', candidateId:''};
    var uuidish = [];
    var completeText = '';

    events.forEach(function(event){
      if (event && typeof event === 'object' && String(event.event || '').toUpperCase() === 'CHAT_COMPLETE' && event.replyMessage) {
        var reply = event.replyMessage;
        if (reply.id) ids.messageId = String(reply.id);
        if (reply.candidateId) ids.candidateId = String(reply.candidateId);
        if (event.requestId) ids.requestId = String(event.requestId);
        if (Array.isArray(reply.contents)) {
          completeText = reply.contents.map(function(c){ return String(c && c.text || ''); }).filter(Boolean).join('\n').trim();
        }
      }
      walk(event, '', function(value, path){
        var lower = path.toLowerCase();
        var key = lower.split('.').pop().replace(/\[\d+\]$/,'');
        if (typeof value === 'string') {
          var str = value;
          if (/(^|\.)(requestid|request_id)$/.test(lower)) ids.requestId = ids.requestId || str;
          if (/(^|\.)(messageid|message_id)$/.test(lower)) ids.messageId = ids.messageId || str;
          if (/(^|\.)(candidateid|candidate_id)$/.test(lower)) ids.candidateId = ids.candidateId || str;
          if (/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(str)) uuidish.push({path:lower,value:str});
          if (/(^|\.)(delta|token)$/.test(lower) && !/(id|type|model|reason|status)/.test(lower)) {
            if (str.length < 200000) trueDeltas.push(str);
          } else if (/chunkmessage.*(?:content|text)/.test(lower)) {
            if (str.length < 200000) cumulative.push(str);
          } else if (/(content|text|answer|response|result|completion)/.test(lower) &&
              !/(id|type|model|reason|status|url|name|request)/.test(lower)) {
            if (str.length < 200000) finals.push(str);
          }
          if (key === 'id') {
            if (/replymessage/.test(lower) && !ids.messageId) ids.messageId = str;
            else if (/candidate/.test(lower) && !ids.candidateId) ids.candidateId = str;
            else if (/message/.test(lower) && !ids.messageId) ids.messageId = str;
          }
        }
      });
    });

    if (!ids.requestId) {
      var rq = uuidish.find(function(x){ return /request/.test(x.path); });
      if (rq) ids.requestId = rq.value;
    }
    if (!ids.messageId) {
      var mi = uuidish.find(function(x){ return /message/.test(x.path) && !/request/.test(x.path); });
      if (mi) ids.messageId = mi.value;
    }
    if (!ids.candidateId) {
      var ci = uuidish.find(function(x){ return /candidate/.test(x.path); });
      if (ci) ids.candidateId = ci.value;
    }

    var text = completeText;
    if (!text && trueDeltas.length) {
      var joined = trueDeltas.join('');
      if (joined.trim().length > 2) text = joined.trim();
    }
    if (!text && cumulative.length) text = pickLongest(cumulative).trim();
    if (!text) text = pickLongest(finals).trim();

    return {
      text: text,
      requestId: ids.requestId,
      messageId: ids.messageId,
      candidateId: ids.candidateId,
      events: events
    };
  }

  function tokenize(text){
    var normalized = String(text || '').toLowerCase();
    var matches = normalized.match(/[가-힣]{2,}|[a-z0-9_]{2,}/g) || [];
    var stop = {
      '그리고':1,'그러나':1,'그런데':1,'하지만':1,'그래서':1,'저는':1,'나는':1,'너는':1,
      '그가':1,'그녀가':1,'했다':1,'있다':1,'없다':1,'하는':1,'하게':1,'the':1,'and':1,'that':1,
      'this':1,'with':1,'from':1,'have':1,'what':1,'when':1,'where':1
    };
    var seen = {};
    return matches.filter(function(t){
      if (stop[t] || seen[t]) return false;
      seen[t] = 1;
      return true;
    }).slice(0, 120);
  }

  function scoreText(queryTokens, text){
    var hay = String(text || '').toLowerCase();
    var score = 0;
    queryTokens.forEach(function(t){
      if (hay.indexOf(t) !== -1) score += Math.min(6, 1 + Math.floor(t.length / 3));
    });
    return score;
  }

  function normalizeLorebookSelection(value, max){
    var cap = Math.max(1, Math.min(5, Number(max) || 5));
    var input = Array.isArray(value) ? value : (value ? [value] : []);
    var seen = {};
    var out = [];
    input.forEach(function(id){
      var key = String(id == null ? '' : id).trim();
      if (!key || seen[key] || out.length >= cap) return;
      seen[key] = 1;
      out.push(key);
    });
    return out;
  }

  function extractLorebookIds(plot){
    if (!plot || typeof plot !== 'object') return [];
    var ids = [];
    if (Array.isArray(plot.lorebookIds)) ids = ids.concat(plot.lorebookIds);
    if (Array.isArray(plot.lorebooks)) {
      ids = ids.concat(plot.lorebooks.map(function(book){
        return book && typeof book === 'object' ? book.id : book;
      }));
    }
    return normalizeLorebookSelection(ids, 5);
  }

  // P0-03 / P1-09 / P1-10: 로어북 스냅샷에 완전성 메타데이터를 부여한다.
  // "선택 ID가 스냅샷에 존재한다"만으로는 실제 항목 수·최신 여부를 보증하지 못하므로
  // 목록이 알려 준 예상 개수(expectedItemCount)와 실제 로드한 고유 항목 수(actualItemCount)를
  // 함께 저장하고, 상태를 fresh-complete / stale-complete / partial / missing 중 하나로 표시한다.
  function annotateLorebookSnapshot(book, catalogEntry, options){
    var opts = options || {};
    if (!book || typeof book !== 'object') return null;
    var items = Array.isArray(book.items) ? book.items : [];
    var actualItemCount = items.length;
    var expectedItemCount = catalogEntry && Number.isFinite(Number(catalogEntry.itemCount)) ? Number(catalogEntry.itemCount) : actualItemCount;
    var catalogUpdatedAt = catalogEntry && catalogEntry.updatedAt ? String(catalogEntry.updatedAt) : '';
    var sourceUpdatedAt = String(book.updatedAt || catalogUpdatedAt || '');
    var isFresh = opts.fresh !== false;
    var complete = actualItemCount > 0 && actualItemCount >= expectedItemCount;
    var stale = !isFresh;
    var loadErrors = Array.isArray(opts.loadErrors) ? opts.loadErrors.slice() : [];
    var status = !actualItemCount ? 'missing' : (!complete ? 'partial' : (stale ? 'stale-complete' : 'fresh-complete'));
    return Object.assign({}, book, {
      expectedItemCount:expectedItemCount,
      actualItemCount:actualItemCount,
      pagesLoaded:Number(opts.pagesLoaded) || 1,
      nextCursor:String(opts.nextCursor || ''),
      complete:complete,
      sourceUpdatedAt:sourceUpdatedAt,
      fetchedAt:String(opts.fetchedAt || new Date().toISOString()),
      contentHash:stableFingerprint(JSON.stringify(items)),
      loadErrors:loadErrors,
      loadStatus:status
    });
  }

  // 방 전체 로어북 로딩 상태를 하나로 요약한다. lorebookLoadState()가 기존에 하던
  // "ID만 있으면 통과"를 대체하여 실제 개수·완전성·최신 여부를 함께 검사한다.
  function summarizeLorebookCompleteness(selectedIds, snapshots){
    var selected = normalizeLorebookSelection(selectedIds, 5);
    var byId = {};
    (Array.isArray(snapshots) ? snapshots : []).forEach(function(book){ if (book && book.id) byId[String(book.id)] = book; });
    var missing = [];
    var partial = [];
    var stale = [];
    var expectedTotal = 0;
    var actualTotal = 0;
    selected.forEach(function(id){
      var book = byId[id];
      if (!book) { missing.push(id); return; }
      var expected = Number.isFinite(Number(book.expectedItemCount)) ? Number(book.expectedItemCount) : (Array.isArray(book.items) ? book.items.length : 0);
      var actual = Number.isFinite(Number(book.actualItemCount)) ? Number(book.actualItemCount) : (Array.isArray(book.items) ? book.items.length : 0);
      expectedTotal += expected;
      actualTotal += actual;
      if (book.loadStatus === 'partial' || (!book.complete && actual < expected)) partial.push(id);
      else if (book.loadStatus === 'stale-complete') stale.push(id);
    });
    var complete = missing.length === 0 && partial.length === 0;
    return {
      selected:selected,
      loadedCount:selected.length - missing.length,
      missing:missing,
      partial:partial,
      stale:stale,
      expectedItemTotal:expectedTotal,
      actualItemTotal:actualTotal,
      complete:complete,
      hasStale:stale.length > 0
    };
  }

  function combineLorebookItems(lorebooks){
    var out = [];
    var seen = {};
    (Array.isArray(lorebooks) ? lorebooks : []).forEach(function(book, bookIndex){
      if (!book || typeof book !== 'object') return;
      var bookId = String(book.id || 'book-' + bookIndex);
      var bookTitle = String(book.title || book.name || '이름 없는 로어북');
      var items = Array.isArray(book.items) ? book.items : [];
      items.forEach(function(item, itemIndex){
        if (!item || typeof item !== 'object') return;
        var content = String(item.content || '');
        var name = String(item.name || '');
        var itemId = String(item.id || 'item-' + itemIndex);
        var dedupe = normalizeSpace([bookId, itemId, name, content].join('|')).toLowerCase();
        if (seen[dedupe]) return;
        seen[dedupe] = 1;
        out.push({
          id:itemId,
          name:name,
          keywords:Array.isArray(item.keywords) ? item.keywords.map(String) : [],
          content:content,
          sequence:item.sequence,
          lorebookId:bookId,
          lorebookTitle:bookTitle,
          lorebookIndex:bookIndex
        });
      });
    });
    return out;
  }

  function formatAllLorebookItems(lorebooks){
    return (Array.isArray(lorebooks) ? lorebooks.slice(0, 5) : []).map(function(book){
      if (!book || typeof book !== 'object') return '';
      var title = String(book.title || book.name || '이름 없는 로어북');
      var items = (Array.isArray(book.items) ? book.items : []).map(function(item, index){
        return {item:item || {},index:index};
      }).sort(function(a, b){
        var as = Number(a.item.sequence);
        var bs = Number(b.item.sequence);
        var aValid = Number.isFinite(as);
        var bValid = Number.isFinite(bs);
        if (aValid && bValid && as !== bs) return as - bs;
        if (aValid !== bValid) return aValid ? -1 : 1;
        return a.index - b.index;
      });
      var blocks = items.map(function(entry){
        var item = entry.item;
        var keywords = (Array.isArray(item.keywords) ? item.keywords : []).filter(meaningfulKeyword).map(String);
        var lines = ['### ' + String(item.name || '로어북 항목')];
        if (keywords.length) lines.push('키워드: ' + keywords.join(', '));
        lines.push(String(item.content || ''));
        return lines.join('\n');
      });
      return ['[로어북: ' + title + ']', blocks.join('\n\n')].filter(Boolean).join('\n');
    }).filter(Boolean).join('\n\n');
  }


  // 로어북 전체 원문은 로컬 저장소에 보존한다. 현재 v1.7.3 API 문맥은 명시 키워드 발동 항목만 사용한다.
  // 아래 함수는 이전 저장 자료와 진단 화면 호환을 위해 남겨 둔 순위 인덱스 생성기다.
  function formatRankedLorebookIndex(lorebooks, query){
    var books = Array.isArray(lorebooks) ? lorebooks.slice(0, 5) : [];
    var queryTokens = tokenize(query);
    var flattened = [];
    books.forEach(function(book, bookIndex){
      if (!book || typeof book !== 'object') return;
      var title = String(book.title || book.name || '이름 없는 로어북');
      var items = (Array.isArray(book.items) ? book.items : []).map(function(item, itemIndex){
        item = item && typeof item === 'object' ? item : {};
        var sequence = Number(item.sequence);
        var originalOrder = bookIndex * 100000 + (Number.isFinite(sequence) ? sequence : itemIndex);
        var haystack = [item.name, (item.keywords || []).join(' '), item.content].join('\n');
        return {bookTitle:title,name:String(item.name || '로어북 항목'),originalOrder:originalOrder,score:scoreText(queryTokens, haystack)};
      });
      flattened = flattened.concat(items);
    });
    var relevantCount = flattened.filter(function(entry){return entry.score > 0;}).length;
    flattened.sort(function(a,b){
      if (a.score !== b.score) return b.score - a.score;
      return a.originalOrder - b.originalOrder;
    });
    var top = flattened.filter(function(entry){return entry.score > 0;}).slice(0, 40);
    var lines = top.map(function(entry){ return '- [' + entry.bookTitle + '] ' + entry.name; });
    return {
      indexText:lines.join('\n'),
      bookCount:books.length,
      totalItems:flattened.length,
      relevantItems:relevantCount,
      allIncluded:flattened.length === combineLorebookItems(books).length
    };
  }

  function formatRankedLorebookItems(lorebooks, query){
    var books = Array.isArray(lorebooks) ? lorebooks.slice(0, 5) : [];
    var queryTokens = tokenize(query);
    var flattened = [];
    books.forEach(function(book, bookIndex){
      if (!book || typeof book !== 'object') return;
      var title = String(book.title || book.name || '이름 없는 로어북');
      var items = (Array.isArray(book.items) ? book.items : []).map(function(item, itemIndex){
        item = item && typeof item === 'object' ? item : {};
        var sequence = Number(item.sequence);
        var originalOrder = bookIndex * 100000 + (Number.isFinite(sequence) ? sequence : itemIndex);
        var haystack = [item.name, (item.keywords || []).join(' '), item.content].join('\n');
        return {
          bookId:String(book.id || 'book-' + bookIndex),
          bookTitle:title,
          item:item,
          originalOrder:originalOrder,
          score:scoreText(queryTokens, haystack)
        };
      });
      flattened = flattened.concat(items);
    });
    var relevantCount = flattened.filter(function(entry){return entry.score > 0;}).length;
    flattened.sort(function(a,b){
      var ar = a.score > 0 ? 1 : 0;
      var br = b.score > 0 ? 1 : 0;
      if (ar !== br) return br - ar;
      if (a.score !== b.score) return b.score - a.score;
      return a.originalOrder - b.originalOrder;
    });
    var blocks = flattened.map(function(entry){
      var item = entry.item;
      var keywords = (Array.isArray(item.keywords) ? item.keywords : []).filter(meaningfulKeyword).map(String);
      var lines = [
        '[로어북: ' + entry.bookTitle + ']',
        '### ' + String(item.name || '로어북 항목')
      ];
      if (keywords.length) lines.push('키워드: ' + keywords.join(', '));
      lines.push(String(item.content || ''));
      return lines.join('\n');
    });
    var priorityBlocks = flattened.filter(function(entry){return entry.score > 0;}).slice(0, 40).map(function(entry){
      var item = entry.item;
      var keywords = (Array.isArray(item.keywords) ? item.keywords : []).filter(meaningfulKeyword).map(String);
      var lines = ['[로어북: ' + entry.bookTitle + ']','### ' + String(item.name || '로어북 항목')];
      if (keywords.length) lines.push('키워드: ' + keywords.join(', '));
      lines.push(String(item.content || ''));
      return lines.join('\n');
    });
    return {
      text:blocks.join('\n\n'),
      priorityText:priorityBlocks.join('\n\n'),
      bookCount:books.length,
      totalItems:flattened.length,
      relevantItems:relevantCount,
      totalChars:blocks.join('\n\n').length,
      allIncluded:flattened.length === combineLorebookItems(books).length
    };
  }

  function allocatePromptContext(options){
    var opts = options || {};
    var maxChars = Math.max(200, Number(opts.maxChars) || 12000);
    var separator = String(opts.separator || '\n\n====================\n\n');
    function clean(list){
      return (Array.isArray(list) ? list : []).map(function(value){ return String(value || '').trim(); }).filter(Boolean);
    }
    var head = clean(opts.head);
    var tail = clean(opts.tail);
    var recent = clean(opts.recent);
    var summaries = clean(opts.summaries);
    var essentialParts = head.concat(tail);
    var requiredChars = essentialParts.join(separator).length;
    if (requiredChars > maxChars) {
      var error = new Error('필수 프롬프트 원문이 최대 문맥을 초과했습니다. 필요 ' + requiredChars + '자 / 현재 ' + maxChars + '자');
      error.code = 'CONTEXT_REQUIRED_TOO_LARGE';
      error.requiredChars = requiredChars;
      error.maxChars = maxChars;
      throw error;
    }
    var used = requiredChars;
    var selectedRecent = [];
    for (var r = recent.length - 1; r >= 0; r--) {
      var recentCost = separator.length + recent[r].length;
      if (used + recentCost > maxChars) continue;
      selectedRecent.unshift(recent[r]);
      used += recentCost;
    }
    var selectedSummaries = [];
    for (var s = summaries.length - 1; s >= 0; s--) {
      var summaryCost = separator.length + summaries[s].length;
      if (used + summaryCost > maxChars) continue;
      selectedSummaries.unshift(summaries[s]);
      used += summaryCost;
    }
    var parts = head.concat(selectedSummaries, selectedRecent, tail);
    return {
      text:parts.join(separator),
      usedChars:parts.join(separator).length,
      requiredChars:requiredChars,
      recentIncluded:selectedRecent.length,
      recentTotal:recent.length,
      summariesIncluded:selectedSummaries.length,
      summariesTotal:summaries.length
    };
  }

  function markSummariesStale(summaries, turnId){
    var count = 0;
    (Array.isArray(summaries) ? summaries : []).forEach(function(summary){
      if (!summary || !Array.isArray(summary.turnIds)) return;
      if (summary.turnIds.map(String).indexOf(String(turnId || '')) === -1) return;
      if (summary.stale !== true) count += 1;
      summary.stale = true;
    });
    return count;
  }

  // P1-12: archiveRaw:false로 원문을 잘라낼 때도 삭제·수정 추적에 필요한 최소 인덱스는 보존한다.
  // (messageId/candidateId → turnId/summaryId/hash) 매핑만 남기면 이후 삭제·수정 요청이 와도
  // "해당 turn을 찾지 못해 무시" 대신 최소한 존재 여부와 소속 요약을 확인할 수 있다.
  function buildTurnIndex(turns, summaries){
    var summaryByTurn = {};
    (Array.isArray(summaries) ? summaries : []).forEach(function(summary){
      if (!summary || !Array.isArray(summary.turnIds)) return;
      summary.turnIds.forEach(function(id){ summaryByTurn[String(id)] = String(summary.id || ''); });
    });
    return (Array.isArray(turns) ? turns : []).map(function(turn){
      var active = canonicalTurn(turn);
      return {
        turnId:String(turn && turn.id || ''),
        messageId:String(turn && turn.messageId || ''),
        candidateId:String(active && active.candidateId || ''),
        summaryId:summaryByTurn[String(turn && turn.id || '')] || '',
        contentHash:stableFingerprint(String(active && active.finalAssistant || '')),
        archived:false
      };
    });
  }

  var SUMMARY_MAX_RETRY = 4;

  // P1-07: stale 요약 중 실패 횟수가 한도를 넘거나 재시도 대기시간(백오프)이 아직 안 지난 것은
  // 건너뛰어 이후 stale/새 배치가 굶지 않게 한다.
  function nextSummaryBatch(room, batchSize, nowMs){
    var source = room && typeof room === 'object' ? room : {};
    var now = Number(nowMs) || Date.now();
    var staleList = (Array.isArray(source.summaries) ? source.summaries : []).filter(function(summary){
      return summary && summary.stale === true && Array.isArray(summary.turnIds) && summary.turnIds.length;
    });
    var stale = staleList.find(function(summary){
      return (Number(summary.retryCount) || 0) < SUMMARY_MAX_RETRY && summary.blocked !== true && summaryRetryReady(summary, now);
    });
    if (stale) return {kind:'stale',summaryId:String(stale.id || ''),turnIds:stale.turnIds.map(String)};
    var limit = Math.max(1, Number(batchSize) || 30);
    var pending = (Array.isArray(source.unsummarized) ? source.unsummarized : []).map(function(item){
      return typeof item === 'object' && item ? String(item.id || '') : String(item || '');
    }).filter(Boolean);
    if (pending.length < limit) return null;
    return {kind:'new',summaryId:'',turnIds:pending.slice(0, limit)};
  }

  // P1-06: 지수 백오프 계산. attemptCount는 이미 실패한 횟수(0부터 시작).
  function summaryRetryDelayMs(attemptCount){
    var attempt = Math.max(0, Number(attemptCount) || 0);
    return Math.min(30 * 60 * 1000, 5000 * Math.pow(2, attempt));
  }

  function summaryRetryReady(summary, nowMs){
    if (!summary) return true;
    var lastAttemptAt = summary.lastAttemptAt ? Date.parse(summary.lastAttemptAt) : 0;
    if (!lastAttemptAt) return true;
    var delay = summaryRetryDelayMs(Number(summary.retryCount) || 0);
    return (Number(nowMs) || Date.now()) - lastAttemptAt >= delay;
  }

  function selectRelevantLorebookItems(items, query, options){
    var opts = options || {};
    var limit = Math.max(1, Number(opts.limit) || 12);
    var maxChars = Math.max(1000, Number(opts.maxChars) || 14000);
    var tokens = tokenize(query);
    var queryLower = String(query || '').toLowerCase();
    var ranked = (Array.isArray(items) ? items : []).map(function(item, index){
      var keywords = Array.isArray(item && item.keywords) ? item.keywords.map(String) : [];
      var keywordText = keywords.join(' ');
      var name = String(item && item.name || '');
      var content = String(item && item.content || '');
      var directKeyword = keywords.reduce(function(total, k){
        var needle = String(k || '').trim().toLowerCase();
        return total + (meaningfulKeyword(needle) && queryLower.indexOf(needle) !== -1 ? 80 : 0);
      }, 0);
      var directName = name && queryLower.indexOf(name.toLowerCase()) !== -1 ? 30 : 0;
      var score = directKeyword + directName + scoreText(tokens, name) * 3 + scoreText(tokens, keywordText) * 5 + scoreText(tokens, content);
      var always = keywords.some(function(k){ return /^(항상|always|상시|전역|global)$/i.test(String(k).trim()); });
      if (always) score += 1000;
      return {item:item, index:index, score:score, always:always};
    }).sort(function(a,b){
      if (b.score !== a.score) return b.score - a.score;
      return a.index - b.index;
    });

    var selected = [];
    var used = 0;
    ranked.forEach(function(entry){
      if (selected.length >= limit) return;
      if (!entry.always && entry.score <= 0 && selected.length >= Math.min(3, limit)) return;
      var item = entry.item || {};
      var block = '[' + String(item.name || '로어북') + ']\n' + String(item.content || '');
      if (used + block.length > maxChars && selected.length) return;
      used += block.length;
      selected.push({
        id: String(item.id || ''),
        name: String(item.name || ''),
        keywords: Array.isArray(item.keywords) ? item.keywords.map(String) : [],
        content: String(item.content || ''),
        lorebookId: String(item.lorebookId || ''),
        lorebookTitle: String(item.lorebookTitle || ''),
        lorebookIndex: Number(item.lorebookIndex) || 0,
        score: entry.score
      });
    });
    return selected;
  }



  function lorebookItemBlock(item){
    item = item && typeof item === 'object' ? item : {};
    var keywords = (Array.isArray(item.keywords) ? item.keywords : []).filter(meaningfulKeyword).map(String);
    var lines = ['[로어북: ' + String(item.lorebookTitle || '이름 없는 로어북') + ']','### ' + String(item.name || '로어북 항목')];
    if (keywords.length) lines.push('키워드: ' + keywords.join(', '));
    lines.push(String(item.content || ''));
    return lines.join('\n');
  }

  function buildCompactLorebookContext(lorebooks, query, options){
    var opts = options || {};
    var items = combineLorebookItems(lorebooks);
    var alwaysPattern = /^(항상|always|상시|전역|global)$/i;
    var alwaysItems = items.filter(function(item){
      return (item.keywords || []).some(function(keyword){return alwaysPattern.test(String(keyword || '').trim());});
    });
    var alwaysIds = {};
    alwaysItems.forEach(function(item){alwaysIds[String(item.lorebookId)+'|'+String(item.id)]=1;});
    var relevant = selectRelevantLorebookItems(items, query, {
      limit:Math.max(1, Number(opts.relevantLimit) || 16),
      maxChars:Math.max(2000, Number(opts.relevantMaxChars) || 28000)
    }).filter(function(item){return !alwaysIds[String(item.lorebookId)+'|'+String(item.id)];});
    function fitBlocks(source, maxChars){
      var out=[];var used=0;
      (source || []).forEach(function(item){
        var block=lorebookItemBlock(item);
        if(used+block.length>maxChars&&out.length)return;
        if(block.length>maxChars&&!out.length)block=fitText(block,maxChars);
        out.push(block);used+=block.length+2;
      });
      return out.join('\n\n');
    }
    var alwaysText=fitBlocks(alwaysItems,Math.max(2000,Number(opts.alwaysMaxChars)||24000));
    var relevantText=fitBlocks(relevant,Math.max(2000,Number(opts.relevantMaxChars)||28000));
    var indexMaxChars=Math.max(4000,Number(opts.indexMaxChars)||32000);
    var indexBooks=(Array.isArray(lorebooks)?lorebooks.slice(0,5):[]).filter(function(book){return book&&typeof book==='object';}).map(function(book,bookIndex){
      return {
        title:String(book.title||book.name||'이름 없는 로어북'),
        bookIndex:bookIndex,
        items:(Array.isArray(book.items)?book.items:[]).map(function(raw,itemIndex){
          raw=raw&&typeof raw==='object'?raw:{};
          return {
            itemIndex:itemIndex,
            name:String(raw.name||'로어북 항목'),
            keywords:(Array.isArray(raw.keywords)?raw.keywords:[]).filter(meaningfulKeyword).map(String),
            snippet:normalizeSpace(String(raw.content||''))
          };
        })
      };
    });
    var indexedItemTotal=indexBooks.reduce(function(total,book){return total+book.items.length;},0);
    var headerChars=indexBooks.reduce(function(total,book){return total+('[로어북: '+book.title+']').length+1;},0);
    var itemBudget=Math.max(6,Math.floor((indexMaxChars-headerChars-Math.max(0,indexedItemTotal-1))/Math.max(1,indexedItemTotal))-2);
    function baseLabel(item,includeKeywords){
      var label=item.name;
      if(includeKeywords&&item.keywords.length)label+=' · '+item.keywords.join(', ');
      return '- '+fitText(label,itemBudget);
    }
    function renderIndex(includeKeywords,snippetChars){
      var lines=[];
      indexBooks.forEach(function(book){
        lines.push('[로어북: '+book.title+']');
        book.items.forEach(function(item){
          var line=baseLabel(item,includeKeywords);
          if(snippetChars>0&&item.snippet)line+=' · '+fitText(item.snippet,snippetChars);
          lines.push(line);
        });
      });
      return lines.join('\n');
    }
    var indexText=renderIndex(true,0);
    if(indexText.length>indexMaxChars)indexText=renderIndex(false,0);
    if(indexText.length>indexMaxChars){
      itemBudget=Math.max(2,Math.floor((indexMaxChars-headerChars-Math.max(0,indexedItemTotal-1))/Math.max(1,indexedItemTotal))-2);
      indexText=renderIndex(false,0);
    }
    var remainingIndexChars=Math.max(0,indexMaxChars-indexText.length);
    if(indexedItemTotal&&remainingIndexChars>indexedItemTotal*4){
      var snippetChars=Math.max(0,Math.min(110,Math.floor(remainingIndexChars/indexedItemTotal)-3));
      if(snippetChars>0){
        var enrichedIndex=renderIndex(true,snippetChars);
        if(enrichedIndex.length<=indexMaxChars)indexText=enrichedIndex;
        else{
          enrichedIndex=renderIndex(false,snippetChars);
          if(enrichedIndex.length<=indexMaxChars)indexText=enrichedIndex;
        }
      }
    }
    var indexedItems=indexBooks.reduce(function(total,book){return total+book.items.length;},0);
    return {
      alwaysText:alwaysText,
      relevantText:relevantText,
      indexText:indexText,
      totalItems:items.length,
      alwaysItems:alwaysItems.length,
      relevantItems:relevant.length,
      indexedItems:indexedItems,
      indexComplete:indexedItems===items.length,
      promptChars:alwaysText.length+relevantText.length+indexText.length,
      allStored:items.length===combineLorebookItems(lorebooks).length,
      sourceHash:stableFingerprint(JSON.stringify(items.map(function(item){return [item.lorebookId,item.id,item.name,item.keywords,item.content];})))
    };
  }


  function resolveReplyInputBudget(api){
    var source=api&&typeof api==='object'?api:{};
    var explicit=Number(source.replyInputTokenBudget);
    if(Number.isFinite(explicit)&&explicit>0)return Math.max(12000,Math.min(250000,Math.floor(explicit)));
    return 32000;
  }

  function splitReplyInputBudget(total){
    var budget=Math.max(12000,Math.min(250000,Math.floor(Number(total)||32000)));
    var first=Math.max(8000,Math.floor(budget*0.70));
    var second=Math.max(4000,budget-first);
    if(first+second>budget)first=budget-second;
    return {total:budget,firstPass:first,secondPass:second};
  }

  function resolveContextWindowTokens(api){
    var source=api&&typeof api==='object'?api:{};
    var explicit=Number(source.contextWindowTokens);
    if(Number.isFinite(explicit)&&explicit>=16000)return Math.floor(explicit);
    var provider=String(source.provider||'').toLowerCase();
    var model=String(source.model||'').toLowerCase();
    if(provider==='openai'&&/(gpt-5|gpt-4\.1|o3|o4)/.test(model))return 400000;
    if(provider==='gemini'&&/(2\.5|2\.0|1\.5)/.test(model))return 1000000;
    if(provider==='anthropic'&&/(claude|sonnet|opus|haiku)/.test(model))return 200000;
    return 128000;
  }

  function sameTurnIdSet(a,b){
    var left=(Array.isArray(a)?a:[]).map(String).filter(Boolean).sort();
    var right=(Array.isArray(b)?b:[]).map(String).filter(Boolean).sort();
    return left.length===right.length&&left.every(function(id,index){return id===right[index];});
  }

  function selectRelevantSummaries(summaries, query, options){
    var opts = options || {};
    var limit = Math.max(1, Number(opts.limit) || 8);
    var maxChars = Math.max(1000, Number(opts.maxChars) || 10000);
    var list = Array.isArray(summaries) ? summaries : [];
    var tokens = tokenize(query);
    var ranked = list.map(function(item, index){
      var text = String(item && (item.summary || item.text) || '');
      var recency = index >= list.length - 3 ? 20 + index : index / Math.max(1, list.length);
      return {item:item, index:index, score:scoreText(tokens, text) * 4 + recency};
    }).sort(function(a,b){ return b.score - a.score; });
    var out = [];
    var used = 0;
    ranked.forEach(function(entry){
      if (out.length >= limit) return;
      var text = String(entry.item && (entry.item.summary || entry.item.text) || '');
      if (!text) return;
      if (used + text.length > maxChars && out.length) return;
      used += text.length;
      out.push(entry.item);
    });
    return out.sort(function(a,b){
      var aa = String(a && a.createdAt || '');
      var bb = String(b && b.createdAt || '');
      return aa.localeCompare(bb);
    });
  }

  function fitText(value, maxChars){
    var text = String(value || '');
    var max = Math.max(200, Number(maxChars) || 12000);
    if (text.length <= max) return text;
    var half = Math.floor((max - 80) / 2);
    return text.slice(0, half) + '\n\n…[중간 일부 생략: 원문은 휴대폰 저장소에 보존됨]…\n\n' + text.slice(-half);
  }

  function formatCharacterPrompt(plot){
    plot = unwrapPlotSource(plot);
    if (!plot || typeof plot !== 'object') return '';
    var parts = [];
    function add(label,value){var text=String(value||'').trim();if(text&&!parts.some(function(part){return normalizeSpace(part).indexOf(normalizeSpace(text))!==-1;}))parts.push('['+label+']\n'+text);}
    add('플롯 설명',plot.longDescription);
    add('플롯 설명',plot.description);
    add('최상위 시스템 프롬프트',plot.systemPrompt||plot.system_prompt);
    add('캐릭터 프롬프트',plot.characterPrompt||plot.character_prompt);
    add('플롯 프롬프트',plot.prompt);
    if (plot.narrator) parts.push('[나레이터]\n' + String(plot.narrator));
    if (Array.isArray(plot.characters)) {
      plot.characters.forEach(function(ch){
        if (!ch) return;
        var details=[];
        [['설명',ch.description],['프롬프트',ch.prompt],['시스템 프롬프트',ch.systemPrompt||ch.system_prompt],['성격',ch.personality],['말투',ch.speechStyle||ch.speech_style],['상세 설정',ch.longDescription||ch.long_description]].forEach(function(entry){var text=String(entry[1]||'').trim();if(text&&!details.some(function(line){return normalizeSpace(line).indexOf(normalizeSpace(text))!==-1;}))details.push('['+entry[0]+']\n'+text);});
        if(details.length)parts.push('[캐릭터: ' + String(ch.name || '') + ']\n' + details.join('\n'));
      });
    }
    if (Array.isArray(plot.chatProfiles)) {
      plot.chatProfiles.forEach(function(profile){
        if (!profile) return;
        var desc = profile.description || profile.prompt || '';
        if (desc) parts.push('[채팅 프로필: ' + String(profile.name || '') + ']\n' + String(desc));
      });
    }
    return parts.filter(Boolean).join('\n\n').trim();
  }

  function formatPersona(persona){
    persona = unwrapPersonaSource(persona);
    if (!persona || typeof persona !== 'object') return '';
    var details=[];
    [persona.description,persona.prompt,persona.systemPrompt||persona.system_prompt,persona.longDescription||persona.long_description,persona.content,persona.instruction].forEach(function(value){var text=String(value||'').trim();if(text&&!details.some(function(existing){return normalizeSpace(existing)===normalizeSpace(text);} ))details.push(text);});
    return ['[유저 페르소나: ' + String(persona.name || '') + ']', details.join('\n')].filter(Boolean).join('\n').trim();
  }

  function flattenEditedResponse(data){
    if (!data || typeof data !== 'object') return '';
    if (typeof data.text === 'string' && data.text.trim()) return data.text.trim();
    if (Array.isArray(data.contents)) {
      return data.contents.map(function(c){ return String(c && c.text || ''); }).filter(Boolean).join('\n').trim();
    }
    var nestedKeys=['replyMessage','candidate','message','data','result'];
    for(var i=0;i<nestedKeys.length;i++){
      var nested=flattenEditedResponse(data[nestedKeys[i]]);
      if(nested)return nested;
    }
    return '';
  }

  function parseModelJson(text){
    var raw = String(text || '').trim();
    var direct = safeJsonParse(raw, null);
    if (direct && typeof direct === 'object') return direct;
    var fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) {
      var fenced = safeJsonParse(fence[1].trim(), null);
      if (fenced && typeof fenced === 'object') return fenced;
    }
    var start = raw.indexOf('{');
    var end = raw.lastIndexOf('}');
    if (start !== -1 && end > start) {
      var sliced = safeJsonParse(raw.slice(start, end + 1), null);
      if (sliced && typeof sliced === 'object') return sliced;
    }
    return null;
  }

  return {
    VERSION:VERSION,
    safeJsonParse:safeJsonParse,
    uuid:uuid,
    normalizeSpace:normalizeSpace,
    stableFingerprint:stableFingerprint,
    estimateTokens:estimateTokens,
    extractPersonaIdentity:extractPersonaIdentity,
    roomKey:roomKey,
    profileRoomKey:profileRoomKey,
    mergeUniqueTextSources:mergeUniqueTextSources,
    meaningfulKeyword:meaningfulKeyword,
    keywordMatchesContext:keywordMatchesContext,
    selectKeywordLorebookItems:selectKeywordLorebookItems,
    formatKeywordLorebookContext:formatKeywordLorebookContext,
    buildBoundedLongMemory:buildBoundedLongMemory,
    stableTurnKey:stableTurnKey,
    normalizeHistoryPairs:normalizeHistoryPairs,
    extractHistoryPairsFromPayload:extractHistoryPairsFromPayload,
    normalizeTurnRecord:normalizeTurnRecord,
    canonicalTurn:canonicalTurn,
    upsertTurnVariant:upsertTurnVariant,
    normalizePendingCandidate:normalizePendingCandidate,
    normalizePendingTurn:normalizePendingTurn,
    stagePendingTurn:stagePendingTurn,
    commitPendingTurn:commitPendingTurn,
    syncEditedReply:syncEditedReply,
    invalidateDeletedMessage:invalidateDeletedMessage,
    purgeProcessedForRemoval:purgeProcessedForRemoval,
    buildTurnIndex:buildTurnIndex,
    normalizePersonaFragments:normalizePersonaFragments,
    upsertPersonaFragment:upsertPersonaFragment,
    formatPersonaBundle:formatPersonaBundle,
    mergeRoomRecords:mergeRoomRecords,
    observeOutputFormat:observeOutputFormat,
    describeOutputFormat:describeOutputFormat,
    extractExplicitFormatRules:extractExplicitFormatRules,
    compareOutputShell:compareOutputShell,
    inspectReplyFormat:inspectReplyFormat,
    repairReplyFormat:repairReplyFormat,
    normalizeBaseUrl:normalizeBaseUrl,
    parseRoomId:parseRoomId,
    discoverPlotId:discoverPlotId,
    discoverIdsFromUrl:discoverIdsFromUrl,
    isZetaApi:isZetaApi,
    isStreamEndpoint:isStreamEndpoint,
    copyAllowedHeaders:copyAllowedHeaders,
    parseSse:parseSse,
    extractReplyEnvelope:extractReplyEnvelope,
    tokenize:tokenize,
    scoreText:scoreText,
    normalizeLorebookSelection:normalizeLorebookSelection,
    extractLorebookIds:extractLorebookIds,
    annotateLorebookSnapshot:annotateLorebookSnapshot,
    summarizeLorebookCompleteness:summarizeLorebookCompleteness,
    combineLorebookItems:combineLorebookItems,
    formatAllLorebookItems:formatAllLorebookItems,
    formatRankedLorebookItems:formatRankedLorebookItems,
    formatRankedLorebookIndex:formatRankedLorebookIndex,
    allocatePromptContext:allocatePromptContext,
    markSummariesStale:markSummariesStale,
    nextSummaryBatch:nextSummaryBatch,
    summaryRetryDelayMs:summaryRetryDelayMs,
    summaryRetryReady:summaryRetryReady,
    SUMMARY_MAX_RETRY:SUMMARY_MAX_RETRY,
    selectRelevantLorebookItems:selectRelevantLorebookItems,
    buildCompactLorebookContext:buildCompactLorebookContext,
    resolveReplyInputBudget:resolveReplyInputBudget,
    splitReplyInputBudget:splitReplyInputBudget,
    resolveContextWindowTokens:resolveContextWindowTokens,
    sameTurnIdSet:sameTurnIdSet,
    selectRelevantSummaries:selectRelevantSummaries,
    fitText:fitText,
    formatCharacterPrompt:formatCharacterPrompt,
    formatPersona:formatPersona,
    flattenEditedResponse:flattenEditedResponse,
    parseModelJson:parseModelJson
  };
});
