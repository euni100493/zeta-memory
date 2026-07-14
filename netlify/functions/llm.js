const MAX_INPUT_CHARS = 450000;

function json(data, status = 200, extra = {}) {
  return {
    statusCode: status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store, max-age=0',
      ...extra,
    },
    body: JSON.stringify(data),
  };
}

function cors(event) {
  const headers = event.headers || {};
  const origin = headers.origin || headers.Origin || '';
  const host = headers.host || headers.Host || '';
  const own = (() => { try { return origin && new URL(origin).host === host; } catch { return false; } })();
  const zeta = /^https:\/\/(?:www\.)?zeta-ai\.io$/i.test(origin);
  const local = /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(origin);
  if (origin && (own || zeta || local)) {
    return {
      'access-control-allow-origin': origin,
      'access-control-allow-methods': 'POST,OPTIONS',
      'access-control-allow-headers': 'content-type',
      'access-control-max-age': '86400',
      vary: 'origin',
    };
  }
  return null;
}

function cleanText(value, max = MAX_INPUT_CHARS) { return String(value ?? '').slice(0, max); }
function finiteNumber(value, fallback) { const number = Number(value); return Number.isFinite(number) ? number : fallback; }
function timeoutForInput(input) {
  const chars = String(input.system || '').length + String(input.user || '').length;
  return Math.max(30000, Math.min(90000, 30000 + Math.ceil(chars / 8000) * 1000));
}

function validateCommon(body) {
  const provider = String(body.provider || '').toLowerCase();
  const apiKey = String(body.apiKey || '').trim();
  const model = String(body.model || '').trim();
  const system = cleanText(body.system);
  const user = cleanText(body.user);
  if (!['openai', 'gemini', 'anthropic', 'compatible'].includes(provider)) throw Object.assign(new Error('지원하지 않는 AI 제공사입니다.'), { status: 400 });
  if (!apiKey) throw Object.assign(new Error('API 키가 없습니다.'), { status: 400 });
  if (!model) throw Object.assign(new Error('모델 이름이 없습니다.'), { status: 400 });
  if (!user) throw Object.assign(new Error('요청 내용이 없습니다.'), { status: 400 });
  if (system.length + user.length > MAX_INPUT_CHARS) throw Object.assign(new Error(`API에 보낼 문맥이 ${MAX_INPUT_CHARS.toLocaleString('ko-KR')}자를 넘었습니다. 설정의 최대 문맥 글자 수나 선택 자료를 줄이세요.`), { status: 413 });
  return {
    provider,
    apiKey,
    model,
    system,
    user,
    baseUrl: String(body.baseUrl || '').trim(),
    temperature: Math.max(0, Math.min(1.5, finiteNumber(body.temperature, 0))),
    maxOutputTokens: Math.max(128, Math.min(16000, finiteNumber(body.maxOutputTokens, 5000))),
    jsonMode: body.jsonMode !== false,
  };
}

function publicHostAllowed(urlString) {
  let url;
  try { url = new URL(urlString); } catch { return false; }
  if (url.protocol !== 'https:' || url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local')) return false;
  if (/^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)) return false;
  if (host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80')) return false;
  return true;
}

async function fetchText(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...options, redirect: 'error', signal: controller.signal });
    const text = await response.text();
    return { response, text };
  } finally { clearTimeout(timer); }
}

function parseJson(text) { try { return JSON.parse(text); } catch { return null; } }
function errorText(text) {
  const parsed = parseJson(text);
  return String(parsed?.error?.message || parsed?.message || text || '');
}
function apiFailure(label, result) {
  const error = new Error(`${label} API ${result.response.status}: ${errorText(result.text).slice(0, 500)}`);
  error.status = result.response.status;
  throw error;
}
function normalizedUsage(inputTokens = 0, outputTokens = 0, totalTokens = 0, cachedTokens = 0) {
  const input = Math.max(0, Number(inputTokens) || 0);
  const output = Math.max(0, Number(outputTokens) || 0);
  const cached = Math.max(0, Number(cachedTokens) || 0);
  return { inputTokens: input, outputTokens: output, totalTokens: Math.max(0, Number(totalTokens) || (input + output)), cachedTokens: cached };
}
function unsupportedOpenAIParameter(text) {
  const message = errorText(text).toLowerCase();
  const explicitlyUnsupported = /(unsupported|unknown|unrecognized|not permitted|not supported|invalid parameter|extra inputs are not permitted)/i.test(message);
  if (!explicitlyUnsupported) return '';
  if (/response_format/.test(message)) return 'response_format';
  if (/max_completion_tokens/.test(message)) return 'max_completion_tokens';
  if (/max_tokens/.test(message)) return 'max_tokens';
  if (/temperature/.test(message)) return 'temperature';
  return '';
}
function unsupportedGeminiParameter(text) {
  const message = errorText(text).toLowerCase();
  return /(unsupported|unknown|unrecognized|invalid)/i.test(message) && /responsemimetype|response_mime_type|response mime type/i.test(message);
}

async function openAICompatible(input, endpoint, compatible = false) {
  const timeoutMs = timeoutForInput(input);
  let upstreamAttempts = 0;
  const baseBody = {
    model: input.model,
    messages: [{ role: 'system', content: input.system }, { role: 'user', content: input.user }],
    ...(compatible ? { max_tokens: input.maxOutputTokens } : { max_completion_tokens: input.maxOutputTokens }),
  };
  if (!/^gpt-5|^o\d/i.test(input.model)) baseBody.temperature = input.temperature;
  if (input.jsonMode) baseBody.response_format = { type: 'json_object' };
  async function send(body) {
    upstreamAttempts += 1;
    return fetchText(endpoint, { method: 'POST', headers: { authorization: `Bearer ${input.apiKey}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }, timeoutMs);
  }
  let result = await send(baseBody);
  if (!result.response.ok && result.response.status === 400) {
    const parameter = unsupportedOpenAIParameter(result.text);
    if (parameter) {
      const fallback = { ...baseBody };
      if (parameter === 'response_format' || parameter === 'temperature') delete fallback[parameter];
      else if (parameter === 'max_completion_tokens') { fallback.max_tokens = fallback.max_completion_tokens; delete fallback.max_completion_tokens; }
      else if (parameter === 'max_tokens') { fallback.max_completion_tokens = fallback.max_tokens; delete fallback.max_tokens; }
      result = await send(fallback);
    }
  }
  if (!result.response.ok) apiFailure(compatible ? '호환' : 'OpenAI', result);
  const data = parseJson(result.text);
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) throw new Error('API 응답에서 choices[0].message.content를 찾지 못했습니다.');
  const usage = data?.usage || {};
  return { text: content.trim(), usage: normalizedUsage(usage.prompt_tokens, usage.completion_tokens, usage.total_tokens, usage.prompt_tokens_details?.cached_tokens), upstreamAttempts, timeoutMs };
}

async function callOpenAI(input) { return openAICompatible(input, 'https://api.openai.com/v1/chat/completions', false); }
async function callCompatible(input) {
  if (!input.baseUrl) throw Object.assign(new Error('호환 API 기본 주소가 없습니다.'), { status: 400 });
  const endpoint = new URL(input.baseUrl);
  endpoint.hash = '';
  endpoint.search = '';
  endpoint.pathname = endpoint.pathname.replace(/\/+$/, '');
  if (!/\/chat\/completions$/i.test(endpoint.pathname)) endpoint.pathname += '/chat/completions';
  if (!publicHostAllowed(endpoint.toString())) throw Object.assign(new Error('호환 API 주소는 공개 HTTPS 주소여야 합니다.'), { status: 400 });
  return openAICompatible(input, endpoint.toString(), true);
}

async function callGemini(input) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(input.model)}:generateContent`;
  const timeoutMs = timeoutForInput(input);
  let upstreamAttempts = 0;
  const body = { systemInstruction: { parts: [{ text: input.system }] }, contents: [{ role: 'user', parts: [{ text: input.user }] }], generationConfig: { temperature: input.temperature, maxOutputTokens: input.maxOutputTokens, ...(input.jsonMode ? { responseMimeType: 'application/json' } : {}) } };
  async function send(payload) {
    upstreamAttempts += 1;
    return fetchText(endpoint, { method: 'POST', headers: { 'x-goog-api-key': input.apiKey, 'content-type': 'application/json' }, body: JSON.stringify(payload) }, timeoutMs);
  }
  let result = await send(body);
  if (!result.response.ok && result.response.status === 400 && body.generationConfig.responseMimeType && unsupportedGeminiParameter(result.text)) {
    const fallback = JSON.parse(JSON.stringify(body));delete fallback.generationConfig.responseMimeType;result = await send(fallback);
  }
  if (!result.response.ok) apiFailure('Gemini', result);
  const data = parseJson(result.text);
  const parts = data?.candidates?.[0]?.content?.parts;
  const content = Array.isArray(parts) ? parts.map((part) => part?.text || '').join('') : '';
  if (!content.trim()) throw new Error('Gemini 응답에서 candidates[0].content.parts를 찾지 못했습니다.');
  const usage = data?.usageMetadata || {};
  return { text: content.trim(), usage: normalizedUsage(usage.promptTokenCount, usage.candidatesTokenCount, usage.totalTokenCount, usage.cachedContentTokenCount), upstreamAttempts, timeoutMs };
}

async function callAnthropic(input) {
  const timeoutMs = timeoutForInput(input);
  const body = { model: input.model, max_tokens: input.maxOutputTokens, temperature: input.temperature, system: input.system, messages: [{ role: 'user', content: input.user }] };
  const result = await fetchText('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'x-api-key': input.apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' }, body: JSON.stringify(body) }, timeoutMs);
  if (!result.response.ok) apiFailure('Claude', result);
  const data = parseJson(result.text);
  const content = Array.isArray(data?.content) ? data.content.filter((item) => item?.type === 'text').map((item) => item.text || '').join('') : '';
  if (!content.trim()) throw new Error('Claude 응답에서 content 텍스트를 찾지 못했습니다.');
  const usage = data?.usage || {};
  return { text: content.trim(), usage: normalizedUsage(usage.input_tokens, usage.output_tokens, (Number(usage.input_tokens) || 0) + (Number(usage.output_tokens) || 0), usage.cache_read_input_tokens), upstreamAttempts: 1, timeoutMs };
}

exports.handler = async function (event) {
  const headers = cors(event);
  if (headers === null) return json({ ok: false, error: '허용되지 않은 Origin입니다.' }, 403);
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers, body: '' };
  if (event.httpMethod !== 'POST') return json({ ok: false, error: 'POST만 지원합니다.' }, 405, headers);
  try {
    const raw = event.body || '';
    if (raw.length > 2_000_000) return json({ ok: false, error: '요청 본문이 너무 큽니다.' }, 413, headers);
    const body = parseJson(raw);
    if (!body) return json({ ok: false, error: 'JSON 요청을 읽지 못했습니다.' }, 400, headers);
    const input = validateCommon(body);
    let result;
    if (input.provider === 'openai') result = await callOpenAI(input);
    else if (input.provider === 'gemini') result = await callGemini(input);
    else if (input.provider === 'anthropic') result = await callAnthropic(input);
    else result = await callCompatible(input);
    return json({ ok: true, text: result.text, usage: result.usage, upstreamAttempts: result.upstreamAttempts, timeoutMs: result.timeoutMs }, 200, headers);
  } catch (error) {
    const message = error?.name === 'AbortError' ? 'AI API 응답 시간이 초과되었습니다.' : (error?.message || String(error));
    const upstreamStatus = Number(error?.status) || 0;
    const status = [400,401,403,413,429].includes(upstreamStatus) ? upstreamStatus : 502;
    return json({ ok: false, error: message }, status, headers);
  }
};
