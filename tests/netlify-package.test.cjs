const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');
const coreCode = read('site/assets/core.js');
const bridge = read('site/assets/bridge.js');
const vault = read('site/assets/vault.js');
const vaultHtml = read('site/vault.html');
const indexHtml = read('site/index.html');
const netlify = read('netlify.toml');
const sandbox = { module: { exports: {} }, exports: {}, globalThis: {}, console };
vm.runInNewContext(coreCode, sandbox);
const Core = sandbox.module.exports;

test('Netlify publish, Functions, redirects and security headers are wired', () => {
  assert.match(netlify, /publish\s*=\s*"site"/);
  assert.match(netlify, /functions\s*=\s*"netlify\/functions"/);
  assert.match(netlify, /from\s*=\s*"\/api\/llm"[\s\S]*?to\s*=\s*"\/\.netlify\/functions\/llm"/);
  assert.match(netlify, /from\s*=\s*"\/api\/health"[\s\S]*?to\s*=\s*"\/\.netlify\/functions\/health"/);
  assert.match(netlify, /frame-ancestors https:\/\/zeta-ai\.io https:\/\/www\.zeta-ai\.io/);
});

test('health function reports the expected Netlify build', async () => {
  const { handler } = require(path.join(root, 'netlify/functions/health.js'));
  const response = await handler({ httpMethod: 'GET' });
  assert.equal(response.statusCode, 200);
  const body = JSON.parse(response.body);
  assert.equal(body.ok, true);
  assert.equal(body.version, '1.7.3');
  assert.equal(body.platform, 'netlify');
  assert.equal(body.serverPersistence, false);
});

test('LLM function rejects foreign origins without calling an external API', async () => {
  const { handler } = require(path.join(root, 'netlify/functions/llm.js'));
  const denied = await handler({ httpMethod: 'POST', headers: { origin: 'https://example.invalid', host: 'mysite.netlify.app' }, body: '{}' });
  assert.equal(denied.statusCode, 403);
  const wrongMethod = await handler({ httpMethod: 'GET', headers: { origin: 'https://mysite.netlify.app', host: 'mysite.netlify.app' }, body: '' });
  assert.equal(wrongMethod.statusCode, 405);
});



test('Gemini usage metadata is normalized including cached tokens', async () => {
  const modulePath = path.join(root, 'netlify/functions/llm.js');
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({
      candidates: [{ content: { parts: [{ text: '{"revisedReply":"ok"}' }] } }],
      usageMetadata: {
        promptTokenCount: 1200,
        candidatesTokenCount: 80,
        totalTokenCount: 1280,
        cachedContentTokenCount: 900,
      },
    }),
  });
  delete require.cache[require.resolve(modulePath)];
  try {
    const { handler } = require(modulePath);
    const response = await handler({
      httpMethod: 'POST',
      headers: { origin: 'https://mysite.netlify.app', host: 'mysite.netlify.app' },
      body: JSON.stringify({ provider:'gemini', apiKey:'test-key', model:'gemini-2.5-flash', system:'stable prefix', user:'task' }),
    });
    assert.equal(response.statusCode, 200);
    const body = JSON.parse(response.body);
    assert.equal(body.usage.inputTokens, 1200);
    assert.equal(body.usage.outputTokens, 80);
    assert.equal(body.usage.cachedTokens, 900);
  } finally {
    global.fetch = originalFetch;
    delete require.cache[require.resolve(modulePath)];
  }
});

test('five selected lorebooks retain all ordered items', () => {
  const books = Array.from({ length: 5 }, (_, book) => ({
    id: `b${book}`,
    title: `Book ${book}`,
    items: Array.from({ length: 12 }, (_, item) => ({ id: `${book}-${item}`, sequence: item, name: `Item ${item}`, content: `Rule ${book}-${item}` })),
  }));
  const text = Core.formatAllLorebookItems(books);
  assert.equal((text.match(/\[로어북:/g) || []).length, 5);
  assert.equal((text.match(/### Item/g) || []).length, 60);
});

test('current reply format snapshot distinguishes no person, mixed tense, and every quote style', () => {
  const none = Core.inspectReplyFormat('캐릭터: 뭐 해요.');
  assert.equal(none.person, 'none');
  assert.equal(none.quoteStyle, 'none');
  assert.equal(none.speakerLabel, 'nameColon');
  const mixed = Core.inspectReplyFormat('그는 웃었다. 지금 문을 연다.');
  assert.equal(mixed.tense, 'mixed');
  assert.equal(Core.inspectReplyFormat('캐릭터: "뭐 해요."').quoteStyle, 'straightDouble');
  assert.equal(Core.inspectReplyFormat('캐릭터: “뭐 해요.”').quoteStyle, 'curlyDouble');
  assert.equal(Core.inspectReplyFormat("캐릭터: '뭐 해요.'").quoteStyle, 'straightSingle');
  assert.equal(Core.inspectReplyFormat('캐릭터: ‘뭐 해요.’').quoteStyle, 'curlySingle');
});

test('format repair removes invented quotes and restores the original status box verbatim', () => {
  assert.equal(Core.repairReplyFormat('캐릭터: 뭐 해요.', '캐릭터: “왜 그래요.”'), '캐릭터: 왜 그래요.');
  const original = '*그는 고개를 들었다.* 괜찮아요.\n\n```InfoBox\n🔥 기분: 차분\n💭 속마음: 기다린다\n```';
  const revised = '*그는 고개를 들었다.* 괜찮아요.';
  const repaired = Core.repairReplyFormat(original, revised);
  assert.match(repaired, /```InfoBox\n🔥 기분: 차분\n💭 속마음: 기다린다\n```$/);
});

test('candidate format snapshots remain independent until one candidate is committed', () => {
  const room = { turns: [], unsummarized: [], summaries: [], pendingTurn: null };
  Core.stagePendingTurn(room, { turnId:'t1', messageId:'m', candidateId:'a', userText:'U', originalAssistant:'나는 웃는다.', finalAssistant:'나는 웃는다.', formatSnapshot:Core.inspectReplyFormat('나는 웃는다.') });
  Core.stagePendingTurn(room, { turnId:'t2', messageId:'m', candidateId:'b', userText:'U', originalAssistant:'그는 웃었다.', finalAssistant:'그는 웃었다.', formatSnapshot:Core.inspectReplyFormat('그는 웃었다.') });
  assert.equal(room.pendingTurn.candidates[0].formatSnapshot.person, 'first');
  assert.equal(room.pendingTurn.candidates[1].formatSnapshot.person, 'third');
});

test('the revision prompt keeps current original as format authority and only sends keyword-triggered lore', () => {
  assert.match(vault, /formatKeywordLorebookContext/);
  assert.match(vault, /이번 제타 원본 답변의 실제 형식이 최우선/);
  assert.doesNotMatch(vault, /명시된 출력 형식과 이 방에서 관찰된 형식을 우선한다/);
  assert.doesNotMatch(vault, /\[선택한 로어북 전체 원문\]/);
});

test('durable records are delegated to a Zeta-origin host store with one-time legacy migration', () => {
  assert.match(bridge, /zeta_memory_bridge_zeta_v1/);
  assert.match(bridge, /ZMB_HOST_STORAGE/);
  assert.match(vault, /hostStorageRpc/);
  assert.match(vault, /ensureHostMigration/);
  assert.match(vault, /bulkPut/);
});

test('initial memory imports at most ten confirmed user-assistant pairs without revision AI', () => {
  const input = Array.from({length:12},(_,i)=>({userText:`u${i}`,assistantText:`a${i}`,messageId:`m${i}`,candidateId:`c${i}`}));
  const pairs = Core.normalizeHistoryPairs(input,10);
  assert.equal(pairs.length,10);
  assert.equal(pairs[0].userText,'u2');
  assert.equal(pairs[9].assistantText,'a11');
  assert.match(bridge, /collectConfirmedHistory\(10,diag\)/);
  assert.match(vault, /importBaselineTurns/);
});

test('reroll and delete cancellation reaches the active Netlify proxy fetch', () => {
  assert.match(bridge, /ZMB_RPC_CANCEL/);
  assert.match(vault, /rpcControllers/);
  assert.match(vault, /signal:options&&options\.signal/);
  assert.match(vault, /processTurn\(msg\.payload\|\|\{},controller&&controller\.signal\)/);
});

test('format comparison locks paragraph, line, and blank-line layout', () => {
  assert.equal(Core.compareOutputShell('캐릭터: 첫 줄.\n\n둘째 문단.', '캐릭터: 수정 첫 줄.\n\n수정 둘째 문단.').ok, true);
  assert.equal(Core.compareOutputShell('캐릭터: 첫 줄.\n\n둘째 문단.', '캐릭터: 수정 첫 줄. 둘째 문단.').ok, false);
  assert.equal(Core.compareOutputShell('캐릭터: 뭐 해요.', '그는 뭐 하냐고 물었다.').ok, false);
});

test('legacy migration is resumable and never force-overwrites a newer room', () => {
  assert.match(vault, /migrationMarker/);
  assert.match(vault, /missingEntries/);
  assert.doesNotMatch(vault, /atomicSaveRoomBundle\(merged,\{force:true\}\)/);
});

test('fast DOM patch only touches a plain text leaf and history fallback keys stay unique', () => {
  assert.match(bridge, /childElementCount!==0/);
  assert.doesNotMatch(bridge, /getAttribute\('data-testid'\)\|\|\('dom:'/);
});

test('rerolls replace the pending choice and do not enter confirmed memory', () => {
  const room = { turns: [], unsummarized: [], summaries: [], pendingTurn: null };
  Core.stagePendingTurn(room, { turnId: 'turn-a', messageId: 'message', candidateId: 'first', userText: 'U', originalAssistant: 'A', finalAssistant: 'A' });
  Core.stagePendingTurn(room, { turnId: 'turn-b', messageId: 'message', candidateId: 'reroll', userText: 'U', originalAssistant: 'B', finalAssistant: 'B2' });
  assert.equal(room.turns.length, 0);
  assert.equal(room.pendingTurn.candidates.length, 2);
  assert.equal(room.pendingTurn.selectedCandidateId, 'reroll');
  assert.equal(room.pendingTurn.candidates[1].originalAssistant, 'B');
  assert.equal(room.pendingTurn.candidates[1].finalAssistant, 'B2');
});

test('a reroll without repeated user text keeps the original pending user message', () => {
  const room = { turns: [], unsummarized: [], summaries: [], pendingTurn: null };
  Core.stagePendingTurn(room, { turnId: 'turn-a', messageId: 'message', candidateId: 'first', userText: 'ORIGINAL USER', originalAssistant: 'A', finalAssistant: 'A' });
  Core.stagePendingTurn(room, { turnId: 'turn-b', messageId: 'message', candidateId: 'reroll', userText: '', originalAssistant: 'B', finalAssistant: 'B' });
  assert.equal(room.pendingTurn.userText, 'ORIGINAL USER');
});

test('the pending reply is committed only when the next user turn begins', () => {
  const room = { turns: [], unsummarized: [], summaries: [], pendingTurn: null };
  Core.stagePendingTurn(room, { turnId: 'turn-a', messageId: 'message', candidateId: 'chosen', userText: 'U', originalAssistant: 'ORIGINAL', finalAssistant: 'CURRENT' });
  Core.stagePendingTurn(room, { turnId: 'turn-b', messageId: 'message', candidateId: 'other', userText: 'U', originalAssistant: 'OTHER', finalAssistant: 'OTHER CURRENT' });
  const result = Core.commitPendingTurn(room, '2026-07-11T00:00:00.000Z', 'chosen');
  assert.equal(result.changed, true);
  assert.equal(room.pendingTurn, null);
  assert.equal(room.turns.length, 1);
  assert.equal(room.turns[0].variants.length, 1);
  assert.equal(Core.canonicalTurn(room.turns[0]).originalAssistant, 'ORIGINAL');
  assert.equal(Core.canonicalTurn(room.turns[0]).finalAssistant, 'CURRENT');
  assert.deepEqual(Array.from(room.unsummarized), ['turn-a']);
});

test('editing a chosen reply updates it and removes dependent later memory', () => {
  const room = {
    turns: [
      Core.normalizeTurnRecord({id:'1',messageId:'a',userText:'U1',variants:[{candidateId:'ca',originalAssistant:'OA',finalAssistant:'FA'}],activeCandidateId:'ca'}),
      Core.normalizeTurnRecord({id:'2',messageId:'b',userText:'U2',variants:[{candidateId:'cb',originalAssistant:'OB',finalAssistant:'FB'}],activeCandidateId:'cb'})
    ],
    unsummarized:['1','2'],
    summaries:[{turnIds:['1','2'],stale:false}],
    pendingTurn:null
  };
  const result = Core.syncEditedReply(room,{messageId:'a',candidateId:'ca',text:'USER EDIT'});
  assert.equal(result.changed,true);
  assert.equal(room.turns.length,1);
  assert.equal(Core.canonicalTurn(room.turns[0]).originalAssistant,'OA');
  assert.equal(Core.canonicalTurn(room.turns[0]).finalAssistant,'USER EDIT');
  assert.deepEqual(Array.from(room.unsummarized),['1']);
  assert.equal(room.summaries[0].stale,true);
});

test('editing an older confirmed reply also discards the dependent pending reply', () => {
  const room = {
    turns: [Core.normalizeTurnRecord({id:'1',messageId:'a',userText:'U1',variants:[{candidateId:'ca',originalAssistant:'OA',finalAssistant:'FA'}],activeCandidateId:'ca'})],
    unsummarized:['1'], summaries:[], pendingTurn:null
  };
  Core.stagePendingTurn(room,{turnId:'2',messageId:'b',candidateId:'cb',userText:'U2',originalAssistant:'OB',finalAssistant:'FB'});
  const result=Core.syncEditedReply(room,{messageId:'a',candidateId:'ca',text:'EDITED'});
  assert.equal(result.changed,true);
  assert.equal(room.pendingTurn,null);
});

test('deleting a confirmed reply also discards the dependent pending reply', () => {
  const room = {
    turns: [Core.normalizeTurnRecord({id:'1',messageId:'a',userText:'U1',variants:[{candidateId:'ca',originalAssistant:'OA',finalAssistant:'FA'}],activeCandidateId:'ca'})],
    unsummarized:['1'], summaries:[], pendingTurn:null
  };
  Core.stagePendingTurn(room,{turnId:'2',messageId:'b',candidateId:'cb',userText:'U2',originalAssistant:'OB',finalAssistant:'FB'});
  const result=Core.invalidateDeletedMessage(room,{messageId:'a'});
  assert.equal(result.changed,true);
  assert.equal(room.pendingTurn,null);
});

test('confirmed deletion invalidates dependent later turns', () => {
  const room = {
    turns: [{ id: '1', messageId: 'a', variants: [] }, { id: '2', messageId: 'b', variants: [] }, { id: '3', messageId: 'c', variants: [] }],
    unsummarized: ['1', '2', '3'],
    summaries: [],
  };
  const result = Core.invalidateDeletedMessage(room, { messageId: 'b' });
  assert.equal(result.changed, true);
  assert.deepEqual(Array.from(room.turns, (turn) => turn.id), ['1']);
});

test('output shell rejects invented or moved status blocks and viewpoint drift', () => {
  assert.equal(Core.compareOutputShell('상태창 없는 답변이다.', '상태창 없는 수정 답변이다.').ok, true);
  assert.equal(Core.compareOutputShell('상태창 없는 답변이다.', '상태창:\n기분: 차분').ok, false);
  assert.equal(Core.compareOutputShell('답변\n\n상태창:\n기분: 차분', '수정 답변').ok, false);
  assert.equal(Core.compareOutputShell('그는 문을 열었다.', '나는 문을 연다.').ok, false);
  assert.equal(Core.compareOutputShell('*그는 웃었다.* 괜찮아.', '괜찮아. *그는 웃었다.*').ok, false);
  assert.equal(Core.compareOutputShell('상태창:\n기분: 차분\n\n*그는 웃었다.*', '*그는 웃었다.*\n\n상태창:\n기분: 차분').ok, false);
});

test('thirty-turn raw memory is fixed to the current room', () => {
  assert.match(vault, /rawLimit:\s*30/);
  assert.match(vault, /summaryBatch:\s*30/);
  assert.match(vault, /storedTurns\.slice\(-recentLimit\)/);
  assert.match(vault, /var recentLimit=opts\.auditMode\?12:30/);
});

test('character prompt is first, zero lorebooks are valid and format rules are explicit', () => {
  const charAt = vault.indexOf("'[캐릭터 프롬프트 원문 전체]");
  const memoryAt = vault.indexOf('buildBoundedLongMemory');
  const currentAt = vault.indexOf("'[이번 유저 메시지]\\n'");
  assert.ok(charAt > 0 && memoryAt > 0 && currentAt > 0);
  // P0-03: 완전성 판정이 Core.summarizeLorebookCompleteness()로 대체되었으므로,
  // 문자열 리터럴 대신 실제 동작(0개 선택 시 complete:true)을 검증한다.
  const zeroSelection = Core.summarizeLorebookCompleteness([], []);
  assert.equal(zeroSelection.complete, true);
  assert.equal(zeroSelection.missing.length, 0);
  assert.match(vault, /Core\.summarizeLorebookCompleteness/);
  assert.doesNotMatch(vault, /로어북을 1개 이상 선택하세요/);
  assert.match(vault, /캐릭터 프롬프트를 읽지 못했습니다/);
  assert.match(vault, /현재 원본 판독이 불가능할 때만 참고할 직전 형식/);
  assert.match(vault, /상태창을 전역으로 금지하거나 강제하지 않는다/);
  assert.match(vault, /유저의 대사·행동·감정 탈취/);
});

test('profile switches, API presets, recovery, origin checks and fast rollback are wired', () => {
  assert.match(vault, /apiPresets/);
  assert.match(vault, /apiPresetId/);
  assert.match(vault, /memoryEnabled/);
  assert.match(vault, /fastOutput/);
  assert.match(vault, /__zmbRecord/);
  assert.match(vault, /BACKUP_PREFIX/);
  assert.match(vault, /checksum/);
  assert.match(vault, /redactSecrets/);
  assert.match(vault, /event\.origin!==allowedParent/);
  assert.match(bridge, /ensureActiveProfile\(roomId/);
  assert.match(bridge, /event\.origin!==BASE/);
  assert.match(bridge, /if\(!optimistic\)patchVisibleReply\(envelope\.text,finalReply,envelope\.messageId,envelope\.candidateId\);else patchVisibleReply\(revised,finalReply,envelope\.messageId,envelope\.candidateId\)/);
  assert.match(bridge, /if\(optimistic\)patchVisibleReply\(revised,envelope\.text,envelope\.messageId,envelope\.candidateId\)/);
  assert.match(vaultHtml, /id="apiPreset"/);
});



test('bridge stages replies, finalizes the previous choice on the next user message, and syncs edits', () => {
  assert.match(bridge, /stageTurn/);
  assert.match(bridge, /finalizePendingTurn/);
  assert.match(bridge, /scheduleUserTurnStart/);
  assert.match(bridge, /sameUserText/);
  assert.match(bridge, /syncEditedReply/);
  assert.doesNotMatch(bridge, /rpc\('confirmTurn'/);
});

test('memory UI shows pending status and side-by-side original/current comparison', () => {
  assert.match(vaultHtml, /id="pendingState"/);
  assert.match(vault, /제타 최초 원본/);
  assert.match(vault, /현재 확정본/);
  assert.match(vault, /다음 메시지를 보낼 때 기억으로 확정/);
  assert.match(vault, /pendingTurn/);
});

test('Korean front page explains deployment, operation and troubleshooting', () => {
  for (const phrase of ['30초 요약', 'Netlify에 배포하는 방법', '아이폰 Safari에 북마클릿 설치하기', '정확히 어떤 원리로 작동하나요?', '장기기억·리롤·수정·삭제', '다음 메시지를 보낼 때 확정', '각 휴대폰 브라우저', '원본과 현재본 비교', '오류가 나면 여기부터 보세요', '같은 채팅방', '여러 프로필 조각', '32,000', '2차 검증', '마지막 실제 삽입 내역']) {
    assert.match(indexHtml, new RegExp(phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
  assert.match(indexHtml, /중계 함수 정상/);
  assert.match(indexHtml, /GitHub 가져오기/);
});

test('package has no old-platform instructions, embedded API secrets or named personal data', () => {
  const files = fs.readdirSync(root, { recursive: true })
    .filter((name) => !name.startsWith('.git') && !name.startsWith('tests' + path.sep) && fs.statSync(path.join(root, name)).isFile());
  const all = files.map((name) => read(name)).join('\n');
  const privateNames = [
    String.fromCodePoint(0xae40, 0xb3c4, 0xacbd),
    String.fromCodePoint(0xc624, 0xb2e4, 0xc740),
  ];
  assert.doesNotMatch(all, /AIza[0-9A-Za-z_-]{20,}/);
  assert.doesNotMatch(all, /sk-[A-Za-z0-9_-]{20,}/);
  const oldPlatform = String.fromCodePoint(0x56, 0x65, 0x72, 0x63, 0x65, 0x6c);
  assert.equal(all.includes(oldPlatform), false);
  for (const name of privateNames) assert.equal(all.includes(name), false);
});

test('same room keeps one canonical memory key across profile switches', () => {
  assert.equal(Core.roomKey('room-123'), 'room:room-123');
  const a = Core.stableTurnKey({ roomId:'room-123', profileKey:'id:a', messageId:'m1', candidateId:'c1' });
  const b = Core.stableTurnKey({ roomId:'room-123', profileKey:'id:b', messageId:'m1', candidateId:'c1' });
  assert.equal(a, b);
  assert.doesNotMatch(vault, /Core\.profileRoomKey\(room\.roomId, room\.profileKey\)/);
  assert.match(vault, /Core\.roomKey\(room\.roomId\)/);
});

test('legacy profile-scoped room records merge without losing turns', () => {
  const merged = Core.mergeRoomRecords([
    { roomId:'r', profileKey:'id:a', updatedAt:'2026-07-10T00:00:00.000Z', turns:[{id:'1',messageId:'m1',userText:'u1',variants:[{candidateId:'c1',originalAssistant:'a1',finalAssistant:'a1'}],activeCandidateId:'c1'}], unsummarized:['1'], summaries:[], failures:[], processed:{} },
    { roomId:'r', profileKey:'id:b', updatedAt:'2026-07-11T00:00:00.000Z', turns:[{id:'2',messageId:'m2',userText:'u2',variants:[{candidateId:'c2',originalAssistant:'a2',finalAssistant:'a2'}],activeCandidateId:'c2'}], unsummarized:['2'], summaries:[], failures:[], processed:{x:{status:'staged'}} },
  ], 'r');
  assert.deepEqual(Array.from(merged.turns, (turn) => turn.messageId), ['m1','m2']);
  assert.deepEqual(Array.from(merged.unsummarized), ['1','2']);
  assert.equal(merged.processed.x.status, 'staged');
});

test('persona fragments are bundled active-first and can be disabled', () => {
  const room = { personaFragments:[], selectedPersonaKeys:[] };
  Core.upsertPersonaFragment(room,{profileKey:'id:a',label:'조각 A',personaId:'a',text:'첫 번째 설정',active:true});
  Core.upsertPersonaFragment(room,{profileKey:'id:b',label:'조각 B',personaId:'b',text:'두 번째 설정',active:true});
  Core.upsertPersonaFragment(room,{profileKey:'id:c',label:'별도 인물',personaId:'c',text:'포함하면 안 됨',active:false});
  const bundle = Core.formatPersonaBundle(room.personaFragments, room.selectedPersonaKeys, 'id:b');
  assert.equal(bundle.count, 2);
  assert.ok(bundle.text.indexOf('조각 B') < bundle.text.indexOf('조각 A'));
  assert.doesNotMatch(bundle.text, /포함하면 안 됨/);
  assert.match(vaultHtml, /id="personaFragmentList"/);
  assert.match(vaultHtml, /여러 프로필 조각/);
});

test('relevant lorebook items move first without dropping any selected item', () => {
  const books = [{id:'b',title:'Book',items:[
    {id:'1',sequence:1,name:'평범',keywords:['일상'],content:'평범한 내용'},
    {id:'2',sequence:2,name:'핵심',keywords:['우산'],content:'비가 오면 검은 우산을 쓴다'},
    {id:'3',sequence:3,name:'후속',keywords:['약속'],content:'다음 날 약속'},
  ]}];
  const ranked = Core.formatRankedLorebookItems(books,'비가 와서 우산을 찾는다');
  assert.equal(ranked.totalItems,3);
  assert.equal((ranked.text.match(/^### /gm)||[]).length,3);
  assert.ok(ranked.text.indexOf('### 핵심') < ranked.text.indexOf('### 평범'));
  assert.equal(ranked.allIncluded,true);
});

test('prompt uses a stable cache-friendly prefix, explicit hierarchy and second-pass audit', () => {
  assert.match(vault, /\[규칙 충돌 우선순위\]/);
  assert.match(vault, /formatAllLorebookItems/);
  assert.match(vault, /secondPass/);
  assert.match(vault, /검증 대상 수정본/);
  assert.match(vault, /lastPromptMeta/);
  assert.match(vaultHtml, /id="secondPass"/);
  assert.match(vaultHtml, /id="contextManifest"/);
});

test('large five-lorebook contexts are allowed by browser and Netlify limits', () => {
  assert.match(vault, /maxContextChars:\s*300000/);
  assert.match(vault, /maxContextTokens:\s*350000/);
  assert.match(vaultHtml, /id="maxContextChars"[^>]*max="450000"[^>]*value="300000"/);
  assert.match(vaultHtml, /id="maxContextTokens"[^>]*max="500000"[^>]*value="350000"/);
  const llm = read('netlify/functions/llm.js');
  assert.match(llm, /MAX_INPUT_CHARS\s*=\s*450000/);
  assert.match(llm, /raw\.length\s*>\s*2_000_000/);
  assert.match(llm, /cachedTokens/);
});

test('an explicitly unchecked persona fragment stays unchecked when seen again', () => {
  const room = { personaFragments:[], selectedPersonaKeys:[] };
  Core.upsertPersonaFragment(room,{profileKey:'id:other',label:'별도 인물',text:'다른 인물 설정',active:true});
  room.selectedPersonaKeys = [];
  Core.upsertPersonaFragment(room,{profileKey:'id:other',label:'별도 인물',text:'다른 인물 설정 수정',active:true});
  assert.deepEqual(Array.from(room.selectedPersonaKeys), []);
  assert.equal(Core.formatPersonaBundle(room.personaFragments, room.selectedPersonaKeys, 'id:other').count, 0);
});

test('full-size five-lorebook payload keeps all 250 entries', () => {
  const books = Array.from({length:5},(_,book)=>({
    id:`book-${book}`,
    title:`Book ${book}`,
    items:Array.from({length:50},(_,item)=>({id:`${book}-${item}`,sequence:item,name:`Item ${book}-${item}`,keywords:item===49?['특수단서']:[],content:'가'.repeat(500)})),
  }));
  const ranked = Core.formatRankedLorebookItems(books,'특수단서');
  assert.equal(ranked.totalItems,250);
  assert.equal((ranked.text.match(/^### /gm)||[]).length,250);
  assert.equal(ranked.allIncluded,true);
  assert.ok(ranked.totalChars > 125000);
});

test('prompt budgeting counts system and user together while keeping required memory', () => {
  assert.match(vault, /Core\.formatKeywordLorebookContext/);
  assert.match(vault, /system\.length\+user\.length/);
  assert.match(vault, /Core\.estimateTokens\(system\+'\\n'\+user\)/);
  assert.match(vault, /contextWindowTokens/);
  assert.match(vault, /buildBoundedLongMemory/);
  assert.doesNotMatch(vault, /promptMeta:promptMeta,\s*promptMeta:promptMeta/);
});

test('canonical room migration also merges any leftover profile records', () => {
  assert.match(vault, /mergeCandidates/);
  assert.match(vault, /stored\s*!==\s*undefined/);
  assert.match(vault, /Core\.mergeRoomRecords\(mergeCandidates,\s*roomId\)/);
});

test('source or API preflight failures keep the original reply eligible for pending memory', () => {
  assert.match(vault, /var preflightError/);
  assert.match(vault, /skipped-preflight-failed/);
  assert.doesNotMatch(vault, /if \(!Core\.mergeUniqueTextSources\(\[room\.characterPrompt,room\.manualCharacter\]\)\) throw/);
  assert.match(bridge, /sourceLoadError/);
  assert.doesNotMatch(bridge, /if\(!status\.configured\|\|!status\.roomConfigured\)\{await openSettings\(false\);return;\}/);
});

test('P1-14: persona fetch failure is distinguished from "no persona selected" (404)', () => {
  // fetchPersona must only treat a real 404 as "no persona"; any other failure (network,
  // auth, 5xx, ...) must be re-thrown with a marker instead of being silently swallowed as null.
  assert.match(bridge, /if\(e&&e\.status===404\)return null;/);
  assert.match(bridge, /failure\.personaFetchFailed=true;/);
  assert.doesNotMatch(bridge, /async function fetchPersona\(plotId,roomId\)\{\s*try\{return await zetaFetch/);
  // zetaFetch must attach the HTTP status code to thrown errors so callers can branch on it.
  assert.match(bridge, /httpError\.status=response\.status;throw httpError;/);
  // ensureActiveProfile must not silently fall back to a fresh default identity on a fetch
  // failure without at least recording that the fetch failed.
  assert.match(bridge, /var persona=null;var fetchFailed=false;/);
  assert.match(bridge, /fetchFailed:fetchFailed/);
  assert.match(bridge, /function maybeWarnPersonaFetchFailed/);
});

test('P1-15: completed-reply queuing is not delayed relative to the next user turn start', () => {
  // The XHR path must call scheduleCompletedReply synchronously at loadend (no wrapping
  // setTimeout), so the AI-queue job for it is created at the true response-arrival time —
  // otherwise a fast next turn's scheduleUserTurnStart could jump the queue ahead of it.
  assert.doesNotMatch(bridge, /addEventListener\('loadend',function\(event\)\{var request=event\.currentTarget;setTimeout\(function\(\)\{scheduleCompletedReply/);
  assert.match(bridge, /scheduleCompletedReply\(m,userText,safeXhrResponseText\(request\),60\)/);
  // The settle delay must now live inside the already-queued job body, after startAiJob/enqueue.
  assert.match(bridge, /function scheduleCompletedReply\(meta,userText,responseText,settleDelayMs\)/);
  assert.match(bridge, /if\(settleDelayMs\)await sleep\(settleDelayMs\);/);
});

test('v1.7.3 version is consistent across runtime and package files', async () => {
  const pkg = JSON.parse(read('package.json'));
  const run = read('site/run.js');
  const healthCode = read('netlify/functions/health.js');
  assert.equal(pkg.version, '1.7.3');
  for (const source of [coreCode, bridge, vault, run, healthCode]) assert.match(source, /1\.7\.3/);
  assert.doesNotMatch([coreCode, bridge, vault, run, healthCode].join('\n'), /1\.4\.0/);
});

test('compact lorebook context keeps local coverage while limiting prompt source size', () => {
  assert.equal(typeof Core.buildCompactLorebookContext, 'function');
  const books = Array.from({length:5},(_,book)=>({
    id:`book-${book}`,
    title:`Book ${book}`,
    items:Array.from({length:50},(_,item)=>({
      id:`${book}-${item}`,
      sequence:item,
      name:`Item ${book}-${item}`,
      keywords:item===0?['항상']:(item===49?['특수단서']:[]),
      content:`설정 ${book}-${item} `+'가'.repeat(480),
    })),
  }));
  const full = Core.formatAllLorebookItems(books);
  const compact = Core.buildCompactLorebookContext(books, '특수단서가 등장했다', {relevantLimit:16,relevantMaxChars:28000,indexMaxChars:32000});
  assert.equal(compact.totalItems, 250);
  assert.equal(compact.allStored, true);
  assert.match(compact.alwaysText, /Item 0-0/);
  assert.match(compact.relevantText, /Item 0-49/);
  assert.match(compact.indexText, /Item 4-49/, 'compressed index must retain the final lorebook item instead of silently dropping the tail');
  assert.equal(compact.indexedItems, 250);
  assert.ok(compact.promptChars < full.length * 0.65, `${compact.promptChars} should be materially smaller than ${full.length}`);
});

test('prompt stores full lore locally but sends only explicit keyword matches', () => {
  assert.match(vault, /Core\.formatAllLorebookItems/);
  assert.match(vault, /Core\.formatKeywordLorebookContext/);
  assert.match(vault, /lorebookMode:'keyword'/);
  assert.doesNotMatch(vault, /선택한 로어북 전체 압축 인덱스/);
});

test('model-aware context budget reserves output and protocol tokens', () => {
  assert.equal(typeof Core.resolveContextWindowTokens, 'function');
  assert.equal(Core.resolveContextWindowTokens({provider:'compatible',model:'unknown',contextWindowTokens:64000}), 64000);
  assert.equal(Core.resolveContextWindowTokens({provider:'compatible',model:'unknown'}), 128000);
  assert.match(vault, /contextWindowTokens/);
  assert.match(vault, /protocolReserve/);
  assert.match(vault, /maxOutputTokens/);
});

test('stageTurn failures are not swallowed or marked staged', () => {
  assert.doesNotMatch(bridge, /rpc\('stageTurn'[\s\S]{0,500}?\.catch\(function\(\)\{return null;\}\)/);
  assert.match(bridge, /if\(!staged\|\|\(!staged\.pendingStored&&!staged\.noMemoryStored\)\)throw new Error/);
  assert.match(bridge, /state:'failed-retryable'/);
});

test('delete and edit abort matching AI jobs before memory synchronization', () => {
  assert.match(bridge, /function abortMessageJobs/);
  assert.match(bridge, /scheduleConfirmedDelete[\s\S]*?abortMessageJobs\(rt,deleted\.messageId,deleted\.candidateId/);
  assert.match(bridge, /scheduleConfirmedEdit[\s\S]*?abortMessageJobs\(rt,edited\.messageId,edited\.candidateId/);
  assert.match(bridge, /jobRevision/);
  assert.match(vault, /supersededJobRevisions/);
});

test('room persistence uses one atomic Zeta-origin compare-and-set record', () => {
  assert.match(vault, /async function atomicSaveRoomBundle/);
  assert.match(vault, /hostStorageRpc\('cas'/);
  assert.match(bridge, /if\(action==='cas'\)/);
  assert.match(bridge, /transaction\(HOST_STORE,write\?'readwrite':'readonly'\)/);
  assert.match(vault, /navigator\.locks\.request/);
});

test('summary success deduplicates placeholders and always clears summarized IDs', () => {
  assert.match(vault, /sameTurnIdSet/);
  assert.match(vault, /room\.unsummarized = room\.unsummarized\.filter/);
  assert.match(vault, /queueSummaryJob/);
  assert.doesNotMatch(vault, /var summaryResult = await summarizeConfirmedMemory\(global, room\)/);
});

test('room reset clears proposals, archived turn index, and queued jobs', () => {
  assert.match(vault, /room\.activeProposals=\{\}/);
  assert.match(vault, /room\.turnIndex=\[\]/);
  assert.match(vault, /clearRoomSummaryJob/);
  assert.match(bridge, /abortAllRoomJobs/);
});

test('LLM proxy preserves temperature zero and reports real upstream attempts', async () => {
  const modulePath = path.join(root, 'netlify/functions/llm.js');
  const originalFetch = global.fetch;
  let requestBody;
  global.fetch = async (_url, options) => {
    requestBody = JSON.parse(options.body);
    return {
      ok:true,
      status:200,
      text:async()=>JSON.stringify({choices:[{message:{content:'{"revisedReply":"ok"}'}}],usage:{prompt_tokens:10,completion_tokens:2,total_tokens:12}}),
    };
  };
  delete require.cache[require.resolve(modulePath)];
  try {
    const { handler } = require(modulePath);
    const response = await handler({
      httpMethod:'POST',
      headers:{origin:'https://mysite.netlify.app',host:'mysite.netlify.app'},
      body:JSON.stringify({provider:'compatible',apiKey:'x',model:'m',baseUrl:'https://example.com/v1',temperature:0,system:'s',user:'u'}),
    });
    assert.equal(response.statusCode,200);
    const body=JSON.parse(response.body);
    assert.equal(requestBody.temperature,0);
    assert.equal(body.upstreamAttempts,1);
    assert.ok(body.timeoutMs>=30000&&body.timeoutMs<=90000);
  } finally {
    global.fetch=originalFetch;
    delete require.cache[require.resolve(modulePath)];
  }
});

test('400 fallback only retries an explicitly unsupported parameter', async () => {
  const modulePath = path.join(root, 'netlify/functions/llm.js');
  const originalFetch = global.fetch;
  let calls=0;
  global.fetch = async () => {
    calls += 1;
    return {ok:false,status:400,text:async()=>JSON.stringify({error:{message:'context length exceeded'}})};
  };
  delete require.cache[require.resolve(modulePath)];
  try {
    const { handler } = require(modulePath);
    const response=await handler({httpMethod:'POST',headers:{origin:'https://mysite.netlify.app',host:'mysite.netlify.app'},body:JSON.stringify({provider:'openai',apiKey:'x',model:'gpt-test',system:'s',user:'u'})});
    assert.notEqual(response.statusCode,200);
    assert.equal(calls,1);
  } finally {
    global.fetch=originalFetch;
    delete require.cache[require.resolve(modulePath)];
  }
});

test('fast next user turn waits for reply staging instead of aborting it', () => {
  const body = bridge.match(/function scheduleUserTurnStart\(meta,info\)\{([\s\S]*?)\n  \}\n  function scheduleCompletedReply/);
  assert.ok(body, 'scheduleUserTurnStart body not found');
  assert.doesNotMatch(body[1], /startAiJob\(rt/);
  assert.match(body[1], /var waitFor=rt\.aiQueue\|\|Promise\.resolve\(\)/);
  assert.match(body[1], /rt\.aiQueue=waitFor\.catch/);
});

test('fetch and XHR interception safely handles Request bodies and non-text responses', () => {
  assert.match(bridge, /async function requestBodyValue\(input,init\)/);
  assert.match(bridge, /var responsePromise=originalFetch\(input,init\)/);
  assert.match(bridge, /var bodyValue=await bodyPromise/);
  assert.match(bridge, /function safeXhrResponseText\(request\)/);
  assert.doesNotMatch(bridge, /request&&request\.responseText\|\|''/);
});

test('event-side room writes retry revision conflicts', () => {
  assert.match(vault, /async function syncEditedReply\(input\)[\s\S]*?return withRoomRetry/);
  assert.match(vault, /async function invalidateDeletedMessage\(payload\)[\s\S]*?return withRoomRetry/);
  assert.match(vault, /async function saveSources\(payload\)[\s\S]*?return withRoomRetry/);
});

test('migration uses a prefix cursor instead of scanning the whole database', () => {
  assert.match(vault, /async function dbPrefixEntries\(prefix\)/);
  assert.match(vault, /entries=await dbPrefixEntries\(legacyPrefix\)/);
  assert.doesNotMatch(vault, /var entries=await dbEntries\(\),legacyPrefix/);
});

test('backup import validates size, schema and bounded record counts', () => {
  assert.match(vault, /MAX_IMPORT_BYTES/);
  assert.match(vault, /validateImportPayload/);
  assert.match(vault, /file\.size\|\|0\)>MAX_IMPORT_BYTES/);
  assert.match(vault, /지원하지 않는 백업 schema/);
});

test('proxy rejects missing origins and prevents redirect following', async () => {
  const modulePath = path.join(root, 'netlify/functions/llm.js');
  delete require.cache[require.resolve(modulePath)];
  const { handler } = require(modulePath);
  const denied = await handler({ httpMethod:'POST', headers:{host:'mysite.netlify.app'}, body:'{}' });
  assert.equal(denied.statusCode, 403);
  const code = read('netlify/functions/llm.js');
  assert.match(code, /redirect:\s*'error'/);
});

test('pending reroll candidates are bounded', () => {
  const room={turns:[],unsummarized:[],summaries:[],pendingTurn:null};
  for(let i=0;i<40;i++) Core.stagePendingTurn(room,{turnId:`t${i}`,messageId:'m',candidateId:`c${i}`,userText:'u',originalAssistant:'a',finalAssistant:'a'});
  assert.ok(room.pendingTurn.candidates.length<=20);
  assert.equal(room.pendingTurn.selectedCandidateId,'c39');
});

test('stop fully removes runtime listeners, iframe and instance marker', () => {
  assert.match(bridge, /window\.removeEventListener\('message',onVaultMessage\)/);
  assert.match(bridge, /if\(vault&&vault\.isConnected\)vault\.remove\(\)/);
  assert.match(bridge, /delete window\[INSTANCE\]/);
  assert.match(bridge, /Object\.keys\(rpcPending\)/);
});

test('deleting a shared API preset clears references in every canonical room', () => {
  assert.match(vault, /async function clearApiPresetReferences\(presetId\)/);
  assert.match(vault, /await clearApiPresetReferences\(id\)/);
  assert.doesNotMatch(vault, /var room=await getRoom\(currentContext\.roomId\|\|'unknown'/);
});

test('legacy migration removes primary and backup records and expires quarantine', () => {
  assert.match(vault, /async function dbDeleteWithBackup\(key\)/);
  assert.match(vault, /await dbDeleteWithBackup\(legacyKeys\[i\]\)/);
  assert.match(vault, /async function cleanupLegacyRecords\(\)/);
});

test('reply comparisons render full text lazily and failures are visible', () => {
  assert.match(vault, /details\.addEventListener\('toggle'/);
  assert.match(vaultHtml, /id="failureList"/);
  assert.match(vault, /var failureList=\$\('failureList'\)/);
});

test('storage persistence and quota state are shown in the data panel', () => {
  assert.match(vaultHtml, /id="storageState"/);
  assert.match(vault, /async function updateStorageState\(\)/);
  assert.match(vault, /hostStorageRpc\('estimate'/);
  assert.match(bridge, /navigator\.storage&&navigator\.storage\.estimate/);
});

test('revision validation blocks both severe truncation and runaway expansion', () => {
  assert.match(vault, /before\.length >= 600/);
  assert.match(vault, /after\.length > Math\.max\(12000, before\.length \* 6/);
});

test('fast-output DOM patching is exact, identifier-aware and bounded', () => {
  assert.match(bridge, /function patchVisibleReply\(original,revised,messageId,candidateId\)/);
  assert.match(bridge, /data-message-id/);
  assert.match(bridge, /childElementCount!==0/);
  assert.doesNotMatch(bridge, /var partial=/);
  assert.doesNotMatch(bridge, /fallback\.length-700/);
  assert.doesNotMatch(bridge, /setTimeout\(apply,850\)/);
  assert.match(bridge, /patchVisibleReply\(envelope\.text,revised,envelope\.messageId,envelope\.candidateId\)/);
});

test('shared preset cleanup preserves room identity and clears references before deleting the preset', () => {
  const cleanup = vault.match(/async function clearApiPresetReferences\(presetId\)\{([\s\S]*?)\n  \}/);
  assert.ok(cleanup, 'clearApiPresetReferences body not found');
  assert.match(cleanup[1], /var stored=entries\[keys\[i\]\]\|\|\{\}/);
  assert.match(cleanup[1], /profileFromPayload\(stored\)/);
  const handler = vault.match(/\$\('deleteApiPreset'\)\.onclick=async function\(\)\{([\s\S]*?)\n  \};/);
  assert.ok(handler, 'deleteApiPreset handler not found');
  assert.ok(handler[1].indexOf('await clearApiPresetReferences(id)') < handler[1].indexOf('await dbSetClean(GLOBAL_KEY'), 'room references must be cleared before the global preset is removed');
});

test('room reset and settings save retry revision conflicts instead of overwriting newer room state', () => {
  const reset = vault.match(/\$\('resetRoom'\)\.onclick=async function\(\)\{([\s\S]*?)\n  \};/);
  assert.ok(reset, 'resetRoom handler not found');
  assert.match(reset[1], /withRoomRetry\(currentContext\.roomId/);
  assert.doesNotMatch(reset[1], /var room=await getRoom/);
  const save = vault.match(/async function saveUi\(closeAfter\)\{([\s\S]*?)\n  \}/);
  assert.ok(save, 'saveUi body not found');
  assert.match(save[1], /withRoomRetry\(currentContext\.roomId \|\| 'unknown'/);
  assert.doesNotMatch(save[1], /await saveGlobal\(global\); await saveRoom\(room\)/);
});

test('clean global writes update primary and backup through Zeta-origin CAS', () => {
  const body = vault.match(/async function dbSetClean\(key,value,options\)\{([\s\S]*?)\n  \}/);
  assert.ok(body, 'dbSetClean body not found');
  assert.match(body[1], /hostStorageRpc\('cas'/);
  assert.match(body[1], /clearBackup:opts\.clearBackup===true/);
  assert.doesNotMatch(body[1], /await rawDbSet\(key,record\)/);
});

test('opening settings is read-only and never rewrites the room record', () => {
  const body = vault.match(/async function openSettings\(context\)\{([\s\S]*?)\n  \}/);
  assert.ok(body, 'openSettings body not found');
  assert.doesNotMatch(body[1], /saveRoom\(/);
  assert.doesNotMatch(body[1], /beforeOpenHash/);
});

test('smart mode audits early turns, periodic samples and explicit risk signals', () => {
  const body = vault.match(/function smartNeedsCall\(global, room, input\)\{([\s\S]*?)\n  \}/);
  assert.ok(body, 'smartNeedsCall body not found');
  assert.match(body[1], /turnCount < 3/);
  assert.match(body[1], /turnCount % 5 === 0/);
  assert.match(body[1], /room\.formatProfile/);
  assert.match(body[1], /input\.userText/);
  assert.match(vaultHtml, /초기·주기 표본/);
});

test('quality defaults are deterministic and legacy defaults migrate to conditional audit', () => {
  assert.match(vault, /schema:\s*8/);
  assert.match(vault, /temperature:\s*0\s*,/);
  assert.match(vault, /secondPass:\s*'conditional'\s*,/);
  assert.match(vault, /sourceSchema < 6 && legacyTemperature === 0\.25 \? 0/);
  assert.match(vault, /sourceSchema < 7 && legacySecondPass === true \? 'conditional'/);
  assert.match(vault, /temperature:0,maxOutputTokens:5000/);
  assert.match(vault, /secondPass:room\s*\?\s*policyForRoom\(room,global\)\.secondPass\s*:\s*'conditional'/);
  assert.match(vaultHtml, /<option value="conditional">/);
  assert.match(read('netlify/functions/llm.js'), /finiteNumber\(body\.temperature, 0\)/);
});

test('prompt construction uses keyword lore and tightens only its local budgets on context limits', () => {
  assert.match(vault, /function buildPromptVariant\(global, room, input, options\)/);
  assert.match(vault, /Core\.formatKeywordLorebookContext/);
  assert.match(vault, /function isContextBudgetError/);
  assert.match(vault, /for\(var level=startLevel;level<4;level\+\+\)/);
  assert.match(vault, /lorebookMode:'keyword'/);
  assert.doesNotMatch(vault, /loreMode:'full'/);
});

test('provider context-limit failures retry the first pass once with tighter keyword budgets', () => {
  assert.match(vault, /function isContextLimitError/);
  assert.match(vault, /startLevel:2/);
  assert.match(vault, /Math\.floor\(built\.maxContextTokens\*0\.70\)/);
  assert.match(vault, /if\(isContextLimitError\(firstFailure\)\)/);
  assert.match(vault, /proxyError\.status=response\.status/);
  assert.match(vault, /proxyError\.code='UPSTREAM_CONTEXT_LIMIT'/);
});

test('conditional second pass uses a separate compact risk budget and only context-retries tighter', () => {
  assert.match(vault, /function runSecondPass\(global, room, input, api, built, revised, signal\)/);
  assert.match(vault, /second-pass-rate-budget/);
  assert.match(vault, /second-pass-upstream-context-limit/);
  assert.match(vault, /function secondPassNeeded/);
  assert.match(vault, /skipped-conditional/);
});

test('provider context-limit detection covers common token-count wording', () => {
  assert.match(vault, /input token count/);
  assert.match(vault, /maximum number of tokens/);
  assert.match(vault, /exceeds?.*tokens?/);
});

test('v1.7.3 rate-safe prompt budgeting avoids duplicate full-lorebook input', () => {
  assert.equal(typeof Core.resolveReplyInputBudget, 'function');
  const split=Core.splitReplyInputBudget(32000); assert.equal(split.total,32000); assert.equal(split.firstPass,22400); assert.equal(split.secondPass,9600);
  assert.equal(Core.resolveReplyInputBudget({replyInputTokenBudget:0}), 32000);
  assert.equal(Core.resolveReplyInputBudget({replyInputTokenBudget:24000}), 24000);
  assert.match(vault, /replyInputTokenBudget:\s*32000/);
  assert.match(vault, /tokenBudgetOverride:firstPassBudget/);
  assert.match(vault, /compactAuditBuild\(global,room,input,revised,fallbackReason,budgets\.secondPass\)/);
  assert.doesNotMatch(vault, /\[선택한 로어북 전체 원문\]/);
});

test('rate-limit failures are classified and never immediately retried as context failures', () => {
  assert.match(vault, /rateError\.code='UPSTREAM_RATE_LIMIT'/);
  assert.match(vault, /function isRateLimitError/);
  assert.match(vault, /if\(isRateLimitError\(firstFailure\)\)throw firstFailure/);
  assert.doesNotMatch(vault, /isContextLimitError\(firstFailure\)\|\|isRateLimitError/);
});

test('initial ten-turn import starts immediately, retries late DOM loading, and runs after first settings save', () => {
  assert.match(bridge, /function scheduleInitialHistoryImport\(roomId,identity\)/);
  assert.match(bridge, /\[0,400,1000,2200,5000,9000,15000,22000\]/);
  assert.match(bridge, /new MutationObserver/);
  assert.match(bridge, /기존 대화 .*턴 가져옴/);
  const saved = bridge.match(/async function onSettingsSaved\(payload\)\{([\s\S]*?)\n  \}/);
  assert.ok(saved, 'onSettingsSaved not found');
  assert.match(saved[1], /scheduleInitialHistoryImport\(roomId/);
});

test('room schema has one personaFragments field and API preset exposes per-reply input budget', () => {
  const createRoomBody = vault.match(/function createRoom\(roomId, profile\)\{([\s\S]*?)\n  \}/);
  assert.ok(createRoomBody);
  assert.equal((createRoomBody[1].match(/personaFragments:/g)||[]).length,1);
  assert.match(vaultHtml, /id="replyInputTokenBudget"/);
  assert.match(vault, /replyInputTokenBudget:Math\.max/);
});


test('all AI work shares one queue per API preset so summaries cannot overlap reply revision calls', () => {
  assert.match(vault, /var apiCallQueues\s*=\s*\{\}/);
  assert.match(vault, /function apiQueueKey\(api\)/);
  assert.match(vault, /async function callProxyNow\(api, system, user, options\)/);
  assert.match(vault, /function callProxy\(api, system, user, options\)\{[\s\S]*apiCallQueues\[key\]/);
});

test('v1.7.3 lorebook selection uses explicit keywords only and never content similarity', () => {
  const books=[{id:'b',title:'Book',items:[
    {id:'1',name:'Hospital',keywords:['병원','응급실'],content:'캐릭터이 밀라노에 있다.'},
    {id:'2',name:'Milan',keywords:['밀라노'],content:'병원 장면과 관계없는 내용'},
    {id:'3',name:'No keyword',keywords:[],content:'병원 응급실 밀라노가 모두 들어간다.'}
  ]}];
  const selected=Core.selectKeywordLorebookItems(books,'지금 응급실에 도착했다.');
  assert.deepEqual(Array.from(selected, item=>item.id),['1']);
  assert.equal(Core.formatKeywordLorebookContext(books,'관련 단어 없음').text,'');
});

test('v1.7.3 long memory is always represented within a fixed budget', () => {
  const summaries=Array.from({length:20},(_,i)=>({id:`s${i}`,summary:`기억 ${i} `+'내용'.repeat(80),createdAt:`2026-01-${String(i+1).padStart(2,'0')}`}));
  const block=Core.buildBoundedLongMemory(summaries,{maxChars:6000});
  assert.ok(block.text.startsWith('[핵심 장기기억]'));
  assert.ok(block.text.length<=6000);
  assert.equal(block.total,20);
  assert.ok(block.included>0);
  assert.match(block.text,/기억 19/);
  assert.match(block.text,/기억 0/);
});

test('v1.7.3 defaults keep thirty raw turns and use conditional second pass', () => {
  assert.match(vault,/rawLimit:\s*30/);
  assert.match(vault,/secondPass:\s*'conditional'/);
  assert.doesNotMatch(vault,/secondPass:\s*true,\n\s*mode/);
});

test('v1.7.3 prompt always includes character, bounded long memory, thirty raw turns and keyword lore only', () => {
  assert.match(vault,/buildBoundedLongMemory/);
  assert.match(vault,/formatKeywordLorebookContext/);
  assert.doesNotMatch(vault,/\[선택한 로어북 전체 원문\]/);
  assert.match(vault,/캐릭터 프롬프트 원문 전체/);
  assert.match(vault,/최근 확정 원문 30턴/);
  assert.match(vault,/문맥 불일치/);
  assert.match(vault,/문장 자체가 비문|비문·문장 파손/);
  assert.match(vault,/성격·말투·호칭/);
});

test('v1.7.3 conditional audit catches language, continuity and character risks', () => {
  assert.match(vault,/문맥|앞뒤|연속성|모순/);
  assert.match(vault,/비문|문장|잘림|반복/);
  assert.match(vault,/성격|말투|호칭|캐붕/);
  assert.match(vault,/skipped-conditional/);
});

test('v1.7.3 history import keeps accumulating until ten pairs or the watch deadline', () => {
  assert.match(bridge,/historyImportPairs/);
  assert.match(bridge,/pairs\.length\s*>=\s*10/);
  assert.doesNotMatch(bridge,/rt\.historyImported=true;\s*return result/);
});

test('v1.7.3 persona and source loading retry after startup without a first user message', () => {
  assert.match(bridge,/scheduleProfileRefresh/);
  assert.match(bridge,/profileRefreshTimers/);
  assert.match(bridge,/loadRoomSources\(roomId,true/);
});

test('v1.7.3 fast output is enabled by default but remains a real user-controlled switch', () => {
  assert.match(vault,/fastOutput:true/);
  assert.match(bridge,/if\(status\.fastOutput!==false\)optimistic=patchVisibleReply/);
  assert.match(bridge,/if\(!optimistic\)patchVisibleReply/);
});

test('v1.7.3 history API payloads are parsed as a fallback when DOM messages are virtualized', () => {
  const payload={data:{messages:[
    {id:'u1',role:'user',text:'유저 1'},
    {id:'a1',role:'assistant',content:'답변 1',candidateId:'c1'},
    {id:'u2',author:'user',content:{text:'유저 2'}},
    {id:'a2',author:'character',message:{text:'답변 2'},candidate_id:'c2'}
  ]}};
  const pairs=Core.extractHistoryPairsFromPayload(payload,10);
  assert.equal(pairs.length,2);
  assert.equal(pairs[0].userText,'유저 1');
  assert.equal(pairs[1].assistantText,'답변 2');
  assert.match(bridge,/captureHistoryPayload/);
});

test('v1.7.3 selected persona API responses refresh the active profile immediately', () => {
  assert.match(bridge,/capturePersonaPayload/);
  assert.match(bridge,/user-personas\/selected/);
  assert.match(bridge,/response\.clone\(\)\.json\(\)/);
});

test('v1.7.3 proactively requests recent room history instead of depending only on rendered DOM', () => {
  assert.match(bridge,/function primeHistoryFromApi\(roomId\)/);
  assert.match(bridge,/base\+'\?limit=30'/);
  assert.match(bridge,/primeHistoryFromApi\(roomId\)/);
});

test('v1.7.3 recent raw memory is fixed at thirty turns in policy and UI', () => {
  assert.match(vault,/function policyForRoom\(room,global\)\{[\s\S]*?policy\.rawLimit=30/);
  assert.match(vault,/room\.policy=\{rawLimit:30,/);
  assert.match(vaultHtml,/id="rawLimit"[^>]*(?:readonly|disabled)/);
});

test('v1.7.3 conditional audit detects repeated punctuation with a real backreference', () => {
  assert.match(vault,/\(\[!\?\.,。！？~ㅋㅎ\]\)\\1\{4,\}/);
});

test('v1.7.3 bounded long memory preserves oldest and newest summaries without slicing a block in half', () => {
  const summaries=Array.from({length:300},(_,i)=>({summary:`기억 ${i} `+'사건'.repeat(80),createdAt:String(i)}));
  const block=Core.buildBoundedLongMemory(summaries,{maxChars:3000});
  assert.ok(block.text.length<=3000);
  assert.match(block.text,/기억 0/);
  assert.match(block.text,/기억 299/);
  assert.ok(block.included<block.total);
  assert.doesNotMatch(block.text,/\[장기기억 \d+\/300\]\n?$/);
});
