import './material-core.js';
// GCP 비공개 버킷 API. 서비스 계정 JSON은 Worker Secret에만 보관한다.
const BUCKET = 'aurora_asset_manager';
const PW_HASH = '8d129f703b9851ce74cbb41cb84db46fcb6098bea25563526bb700d4a03f8812';
const enc = new TextEncoder();
let source, sa;
const oauthByAccount = new WeakMap();
const STORAGE_SCOPE = 'https://www.googleapis.com/auth/devstorage.read_write';
const b64 = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
const encoded = x => b64(enc.encode(JSON.stringify(x)));
const json = (x, status = 200, headers = {}) => new Response(JSON.stringify(x), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers } });
function fail(status, message) { throw Object.assign(new Error(message), { status }); }
function account(env) {
  if (!env.GCP_SERVICE_ACCOUNT_JSON) fail(503, 'GCP 인증 설정이 필요해요');
  if (source !== env.GCP_SERVICE_ACCOUNT_JSON) {
    try { sa = JSON.parse(env.GCP_SERVICE_ACCOUNT_JSON); } catch { fail(503, 'GCP 인증 JSON 형식을 확인해 주세요'); }
    if (sa.type !== 'service_account' || !sa.client_email || !sa.private_key) fail(503, '서비스 계정 JSON이 필요해요');
    source = env.GCP_SERVICE_ACCOUNT_JSON;
  }
  return sa;
}
async function token(env, scope = STORAGE_SCOPE) {
  const a = account(env);
  if (!oauthByAccount.has(a)) oauthByAccount.set(a, new Map());
  const scopes = oauthByAccount.get(a);
  if (!scopes.has(scope)) scopes.set(scope, { expires: 0 });
  const state = scopes.get(scope);
  if (state.accessToken && state.expires > Date.now() + 60000) return state.accessToken;
  const now = Math.floor(Date.now() / 1000);
  const input = encoded({ alg: 'RS256', typ: 'JWT' }) + '.' + encoded({ iss: a.client_email, scope, aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 });
  const pem = a.private_key.replace(/-----[^-]+-----|\s/g, '');
  const key = await crypto.subtle.importKey('pkcs8', Uint8Array.from(atob(pem), c => c.charCodeAt(0)), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const assertion = input + '.' + b64(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(input)));
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }), signal: AbortSignal.timeout(8000) });
  if (!r.ok) fail(502, 'GCP 서비스 계정 인증에 실패했어요 (' + r.status + ')');
  const d = await r.json(); state.accessToken = d.access_token; state.expires = Date.now() + d.expires_in * 1000; return state.accessToken;
}
async function gcs(env, path, opts = {}, upload = false) {
  const headers = new Headers(opts.headers); headers.set('Authorization', 'Bearer ' + await token(env));
  return fetch('https://storage.googleapis.com/' + (upload ? 'upload/' : '') + 'storage/v1/b/' + encodeURIComponent(BUCKET) + path, { ...opts, headers });
}
async function checked(r) {
  if (r.ok) return r;
  if (r.status === 412) fail(409, '다른 기기에서 먼저 저장했어요. 다시 시도해 주세요');
  if (r.status === 404) fail(404, '저장된 파일을 찾을 수 없어요');
  fail(502, 'GCP 저장소 요청에 실패했어요 (' + r.status + ')');
}
async function sessionKey(env) { return crypto.subtle.importKey('raw', enc.encode('aurora-session-v1:' + account(env).private_key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']); }
async function authed(request, env) {
  const value = (request.headers.get('Cookie') || '').match(/(?:^|;\s*)__Host-aurora=([^;]+)/)?.[1];
  if (!value) return false;
  try {
    const [expiry, nonce, signature, extra] = value.split('.');
    if (extra || !signature || !nonce || !/^\d+$/.test(expiry) || Number(expiry) < Date.now()) return false;
    return await crypto.subtle.verify('HMAC', await sessionKey(env), Uint8Array.from(atob(signature.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0)), enc.encode(expiry + '.' + nonce));
  } catch { return false; }
}
const cookie = (value, age) => '__Host-aurora=' + value + '; Path=/; Secure; HttpOnly; SameSite=Strict' + (age === null ? '' : '; Max-Age=' + age);
async function login(request, env) {
  if (!(request.headers.get('Content-Type') || '').startsWith('application/json')) fail(415, 'JSON 요청이 필요해요');
  const { password, remember } = await request.json();
  if (typeof password !== 'string' || password.length > 256) fail(401, '비밀번호가 맞지 않아요');
  const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(password)))].map(n => n.toString(16).padStart(2, '0')).join('');
  if (hash !== PW_HASH) fail(401, '비밀번호가 맞지 않아요');
  const age = 30 * 86400, value = (Date.now() + age * 1000) + '.' + crypto.randomUUID();
  return json({ ok: true }, 200, { 'Set-Cookie': cookie(value + '.' + b64(await crypto.subtle.sign('HMAC', await sessionKey(env), enc.encode(value))), remember ? age : null) });
}
async function data(request, env, kioskWrite = false) {
  if (request.method === 'GET') {
    const meta = await (await checked(await gcs(env, '/o/assets.json'))).json();
    const r = await checked(await gcs(env, '/o/assets.json?alt=media&generation=' + meta.generation));
    return new Response(r.body, { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Generation': meta.generation } });
  }
  if (request.method !== 'PUT') fail(405, '지원하지 않는 요청이에요');
  const generation = request.headers.get('X-Generation');
  if (!generation || !/^\d+$/.test(generation)) fail(428, '저장 버전이 필요해요');
  const body = await request.text();
  if (enc.encode(body).length > 10 * 1024 * 1024) fail(413, '데이터가 너무 커요');
  let doc; try { doc = JSON.parse(body); } catch { fail(400, '데이터 형식을 확인해 주세요'); }
  if (!doc || !Array.isArray(doc.assets) || !Number.isInteger(doc.version)) fail(400, '자산 데이터 형식을 확인해 주세요');
  if (doc.version < 12) fail(409, '앱이 업데이트되었습니다. 새로고침 후 저장해 주세요');
  // 원장 삭제·변조 및 브라우저 검증 우회를 막고, 동일 세대 데이터로 서버에서 재계산합니다.
  let previous={assets:[]};
  if(generation!=='0'){
    const current=await gcs(env,'/o/assets.json?alt=media&generation='+generation);
    if(current.status===404)fail(409,'다른 기기에서 먼저 저장했어요. 다시 시도해 주세요');
    previous=await (await checked(current)).json();
  }
  for(const command of (Array.isArray(doc.materialOps)?doc.materialOps:[]).slice((previous.materialOps||[]).length)){
    if(['confirm','return','amend','cancel'].includes(command?.kind)&&typeof command?.expectedIssue!=='string')fail(400,'반출 확인 화면을 새로고침한 뒤 다시 처리해 주세요');
  }
  for(const command of (Array.isArray(doc.materialOps)?doc.materialOps:[]).slice((previous.materialOps||[]).length)){
    if(command?.kind==='import'){
      let content;try{content=globalThis.MaterialCore.importKey(command.receipts);}catch{fail(400,'엑셀 입고 구조를 확인해 주세요');}
      const hash=[...new Uint8Array(await crypto.subtle.digest('SHA-256',enc.encode(content)))].map(v=>v.toString(16).padStart(2,'0')).join('');
      if(hash!==command.contentHash)fail(400,'엑셀 검토 내용이 변경되었습니다. 파일을 다시 올려 확인해 주세요');
    }
  }
  if (!kioskWrite && JSON.stringify(doc.toolTransactions||{}) !== JSON.stringify(previous.toolTransactions||{})) fail(400,'공도구 거래 원장을 변경할 수 없습니다');
  try{globalThis.MaterialCore.validateTransition(previous,doc);}catch(error){fail(400,error.message);}
  // 현재 세대를 백업한 뒤 조건부 쓰기: 다른 기기의 변경을 덮어쓰지 않는다.
  if (generation !== '0') {
    const dst = encodeURIComponent('backups/assets-' + generation + '.json');
    const r = await gcs(env, '/o/assets.json/copyTo/b/' + encodeURIComponent(BUCKET) + '/o/' + dst + '?sourceGeneration=' + generation + '&ifSourceGenerationMatch=' + generation + '&ifGenerationMatch=0', { method: 'POST' });
    if (r.status === 404) fail(409, '다른 기기에서 먼저 저장했어요. 다시 시도해 주세요');
    if (r.status !== 412) await checked(r);
  }
  const r = await checked(await gcs(env, '/o?uploadType=media&name=assets.json&ifGenerationMatch=' + generation, { method: 'POST', headers: { 'Content-Type': 'application/json; charset=utf-8' }, body }, true));
  const result = await r.json(); return json({ generation: result.generation, md5Hash: result.md5Hash });
}
async function photo(request, env, pathname) {
  let path; try { path = decodeURIComponent(pathname.slice('/api/files/'.length)); } catch { fail(400, '파일 경로 오류'); }
  if (!/^photos\/(?:[^/]+\/)*[^/]+\.(?:jpe?g|png|webp)$/i.test(path) || path.split('/').some(x => x === '.' || x === '..') || /[\x00-\x1f\\]/.test(path)) fail(400, '사진 경로를 확인해 주세요');
  const type = /\.png$/i.test(path) ? 'image/png' : /\.webp$/i.test(path) ? 'image/webp' : 'image/jpeg';
  if (request.method === 'GET') {
    const r = await checked(await gcs(env, '/o/' + encodeURIComponent(path) + '?alt=media'));
    return new Response(r.body, { headers: { 'Content-Type': type, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' } });
  }
  if (request.method !== 'PUT') fail(405, '지원하지 않는 요청이에요');
  const body = await request.arrayBuffer(); if (body.byteLength > 15 * 1024 * 1024) fail(413, '사진이 너무 커요');
  const r = await gcs(env, '/o?uploadType=media&name=' + encodeURIComponent(path) + '&ifGenerationMatch=0', { method: 'POST', body, headers: { 'Content-Type': type } }, true);
  if (r.status === 412) {
    const old = await (await checked(await gcs(env, '/o/' + encodeURIComponent(path) + '?alt=media'))).arrayBuffer();
    if (b64(await crypto.subtle.digest('SHA-256', body)) !== b64(await crypto.subtle.digest('SHA-256', old))) fail(409, '같은 이름의 다른 사진이 있어요');
    return json({ ok: true, existing: true });
  }
  const result = await (await checked(r)).json(); return json({ ok: true, generation: result.generation, md5Hash: result.md5Hash });
}
/* 개인 NFC의 NDEF 텍스트에는 발급된 임의 토큰만 넣는다. */
const toolTokenPattern = /^[a-f0-9]{64}$/;
const toolPhone = value => /^(?:010\d{8}|01[16789]\d{7,8})$/.test(value || '');
const toolDay = at => new Date(at + 9 * 3600000).toISOString().slice(0, 10);
const toolLoan = a => (a.toolHistory || []).find(e => e.kind === 'out' && e.id === a.tool?.eventId && !e.returned && !e.cancelled);
const toolMissingParts = e => (e.kit || []).map(k => ({
  ...k,
  qty: k.qty - (e.returned?.kit?.find(p => p.id === k.id)?.qty || 0)
    - (e.recoveries || []).filter(r => !r.cancelled).reduce((n, r) => n + (r.kit.find(p => p.id === k.id)?.qty || 0), 0)
})).filter(k => k.qty > 0);
const rosterObject = '/o/' + encodeURIComponent('tool-private/workers.json');
async function managedRoster(env) {
  const metadata = await gcs(env, rosterObject);
  if (metadata.status === 404) return { workers: [], generation: '0' };
  const { generation } = await (await checked(metadata)).json();
  const workers = await (await checked(await gcs(env, rosterObject + '?alt=media&generation=' + generation))).json();
  return { workers, generation };
}
function legacyToolRoster(env) {
  try { return JSON.parse(env.TOOL_CARDS_JSON || '{}') || {}; }
  catch { fail(503, '기존 개인 NFC 카드 설정을 확인해 주세요'); }
}
async function hashToolCard(token) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(token)))]
    .map(byte => byte.toString(16).padStart(2, '0')).join('');
}
async function toolPerson(request, env, card) {
  const token = card || request.headers.get('Authorization')?.match(/^Bearer (.+)$/)?.[1];
  if (!toolTokenPattern.test(token || '')) fail(401, '등록된 개인 카드를 대주세요');
  const hash = await hashToolCard(token);
  const { workers } = await managedRoster(env);
  const legacy = legacyToolRoster(env)[hash];
  const managed = workers.find(worker => worker.cardHash === hash);
  const person = managed
    ? { ...managed, role: 'worker' }
    : workers.some(worker => worker.id === legacy?.id && legacy?.role === 'worker') ? null : legacy;
  if (!person?.id || !person.name || !toolPhone(person.phone) || !['admin','worker'].includes(person.role)) fail(401, '등록된 개인 카드를 대주세요');
  return person;
}
function workerProfile({id,name,phone,company,birthDatePrefix,cardHash}) {
  return {id,name,phone,company:company||'',birthDatePrefix:birthDatePrefix||'',active:!!cardHash};
}
async function manageToolWorkers(request, env) {
  // 기존 Aurora 로그인은 공도구와 자산을 관리하는 운영 권한이다.
  if (!await authed(request, env)) fail(401, 'Aurora에 다시 로그인해 주세요');
  const { workers, generation } = await managedRoster(env);
  const legacy = Object.entries(legacyToolRoster(env)).filter(([hash, worker]) =>
    toolTokenPattern.test(hash) && worker?.role === 'worker' && worker.id && toolPhone(worker.phone));
  const merged = new Map(legacy.map(([hash, worker]) => [
    worker.id, { id: worker.id, name: worker.name, phone: worker.phone, cardHash: hash }
  ]));
  for (const worker of workers) merged.set(worker.id, worker);
  const smsReady = Boolean(env.SOLAPI_API_KEY && env.SOLAPI_API_SECRET && toolPhone(env.SOLAPI_FROM) && toolPhone(env.TOOL_ADMIN_PHONE));
  if (request.method === 'GET') {
    return json({ workers: [...merged.values()].map(workerProfile), smsReady });
  }
  if (request.method !== 'POST') fail(405, '지원하지 않는 요청이에요');
  const operation = await request.json();
  const existing = merged.get(operation.id);
  if (operation.id && !existing) fail(404, '작업자를 찾을 수 없습니다');
  if (!['save','issue','confirm','revoke'].includes(operation.action)) fail(400, '작업을 확인해 주세요');
  if (!existing && operation.action !== 'save') fail(400, '작업자를 먼저 등록해 주세요');
  const worker = existing ? { ...existing } : { id: crypto.randomUUID(), cardHash: null };
  let cardUrl;
  if (operation.action === 'save') {
    worker.name = typeof operation.name === 'string' ? operation.name.trim() : '';
    worker.phone = typeof operation.phone === 'string' ? operation.phone.replace(/[\s-]/g,'') : '';
    if (!worker.name || worker.name.length > 80 || !toolPhone(worker.phone)) fail(400, '작업자 이름과 휴대전화 번호를 확인해 주세요');
    if (operation.company !== undefined) {
      if (typeof operation.company !== 'string' || operation.company.trim().length > 100) fail(400, '회사명은 100자까지 입력해 주세요');
      worker.company = operation.company.trim();
    }
    if (operation.birthDatePrefix !== undefined) {
      const value = operation.birthDatePrefix;
      if (typeof value !== 'string' || (value && !/^[0-9]{6}$/.test(value))) fail(400, '생년월일은 YYMMDD 여섯 자리만 입력해 주세요');
      if (value) {
        const date = new Date(Date.UTC(2000+Number(value.slice(0,2)),Number(value.slice(2,4))-1,Number(value.slice(4))));
        if (date.toISOString().slice(2,10).replaceAll('-','') !== value) fail(400, '생년월일을 확인해 주세요');
      }
      worker.birthDatePrefix = value;
    }
    if ([...merged.values()].some(other => other.id !== worker.id && other.phone === worker.phone)) fail(409, '이 휴대전화 번호로 이미 등록된 작업자가 있습니다');
  }
  if (operation.action === 'issue' || (operation.action === 'save' && !existing && operation.issueCard === true)) {
    const token = [...crypto.getRandomValues(new Uint8Array(32))].map(byte => byte.toString(16).padStart(2,'0')).join('');
    worker.pendingCard = { hash: await hashToolCard(token), expires: Date.now() + 30 * 60 * 1000 };
    cardUrl = new URL('/tool-kiosk#card=' + token, request.url).href;
  } else if (operation.action === 'confirm') {
    if (typeof operation.card !== 'string' || !toolTokenPattern.test(operation.card)) fail(400, '카드에서 읽은 주소를 확인해 주세요');
    const hash = await hashToolCard(operation.card);
    if (worker.cardHash === hash) return json({ id:worker.id });
    if (worker.pendingCard?.hash !== hash || worker.pendingCard.expires <= Date.now()) {
      fail(409, '발급 중인 카드와 일치하지 않거나 시간이 지났습니다. 카드를 다시 확인해 주세요');
    }
    worker.cardHash = hash;
    delete worker.pendingCard;
  } else if (operation.action === 'revoke') {
    worker.cardHash = null;
    delete worker.pendingCard;
  }
  const next = [...workers.filter(other => other.id !== worker.id), worker];
  await checked(await gcs(env, '/o?uploadType=media&name=' + encodeURIComponent('tool-private/workers.json') + '&ifGenerationMatch=' + generation,
    { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(next) }, true));
  return json({ id:worker.id, cardUrl, worker:workerProfile(worker) });
}
async function currentToolDoc(env) {
  const meta = await (await checked(await gcs(env, '/o/assets.json'))).json();
  const doc = await (await checked(await gcs(env, '/o/assets.json?alt=media&generation=' + meta.generation))).json();
  return { doc, generation: meta.generation };
}
function kioskTools(doc, person, kind) {
  return doc.assets.filter(a => a.category === '공기구' && !a.out).flatMap(a => {
    const loan = toolLoan(a);
    if (kind === 'return' ? loan?.workerId !== person.id : a.tool?.state !== 'stored' || (a.toolHistory || []).some(e => e.kind === 'out' && !e.cancelled && e.returned && toolMissingParts(e).length)) return [];
    return [{id:a.id, name:[a.item,a.model].filter(Boolean).join(' · '), kit:kind === 'return' ? (loan.kit || []).filter(k => k.qty > 0) : a.toolKit || [], status:a.status, stamp:a.tool?.eventId, loanId:loan?.id}];
  });
}
async function toolReminderGroups(doc) {
  const groups = new Map();
  for (const asset of doc.assets.filter(a => a.category === '공기구' && !a.out)) {
    for (const loan of asset.toolHistory || []) {
      if (loan.kind !== 'out' || loan.cancelled) continue;
      const parts = loan.returned ? toolMissingParts(loan) : [];
      if (loan.returned ? !parts.length : toolLoan(asset)?.id !== loan.id) continue;
      const phone = toolPhone(loan.phone) ? loan.phone : '';
      const key = phone || loan.workerId || loan.id;
      const group = groups.get(key) || {name:loan.borrower, phone, items:[], loans:[]};
      group.items.push(asset.id + (parts.length ? ' · ' + parts.map(p => p.name+' '+p.qty+'개').join(', ') : ''));
      group.loans.push({id:asset.id, name:[asset.item,asset.model].filter(Boolean).join(' · '),
        at:loan.at,due:loan.due,missing:parts.length>0});
      groups.set(key, group);
    }
  }
  return Promise.all([...groups].map(async ([key,group]) => ({...group, id:await hashToolCard(key)})));
}
const manualReminderCooldown = 5 * 60 * 1000;
async function manualReminderStatus(env, key) {
  const r = await gcs(env,'/o/'+encodeURIComponent('tool-sms/'+key+'.json')+'?alt=media');
  if (r.status === 404) return null;
  const status = await (await checked(r)).json();
  return {...status, generation:r.headers.get('x-goog-generation')};
}
async function manualToolReminder(request, env) {
  if (!await authed(request,env)) fail(401,'Aurora에 다시 로그인해 주세요');
  const {doc} = await currentToolDoc(env);
  const groups = await toolReminderGroups(doc);
  const ready = Boolean(env.SOLAPI_API_KEY && env.SOLAPI_API_SECRET && toolPhone(env.SOLAPI_FROM));
  if (request.method === 'GET') {
    return json({groups:await Promise.all(groups.map(async ({id,name,phone,items,loans}) => ({
      id,name,phone,items,loans,enabled:ready && !!phone,
      last:phone ? await manualReminderStatus(env,'manual-'+id) : null
    })))});
  }
  if (request.method !== 'POST') fail(405,'지원하지 않는 요청이에요');
  const {id} = await request.json();
  const group = groups.find(g => g.id === id);
  if (!group) fail(404,'현재 미반납 내역이 없습니다');
  if (!group.phone) fail(400,'반출 기록에 연락처가 없습니다');
  if (!ready) fail(503,'문자 발송 설정을 확인해 주세요');
  const key = 'manual-'+id;
  const last = await manualReminderStatus(env,key);
  if (last && Date.now()-Date.parse(last.at) < manualReminderCooldown) return json({last});
  if (last && !last.generation) fail(503,'이전 발송 상태를 확인할 수 없습니다. 잠시 뒤 다시 시도해 주세요');
  if (last && Number.isFinite(Date.parse(last.at))) {
    const {generation,...previous}=last;
    const when=Date.parse(last.at);
    const archive='tool-sms/'+toolDay(when)+'-manual-'+id+'-'+when+'.json';
    const saved=await gcs(env,'/o?uploadType=media&name='+encodeURIComponent(archive)+'&ifGenerationMatch=0',
      {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...previous,kind:'수동 독촉',recipient:'작업자'})},true);
    if(saved.status!==412)await checked(saved);
  }
  const text = '[Aurora] '+group.name+' 미반납 '+group.items.join(', ').slice(0,230)+' · 공구실에 반납해 주세요.';
  await sendToolSms(env,key,group.phone,text,last?.generation || '0',
    {kind:'수동 독촉',name:group.name,items:group.items,recipient:'작업자'});
  return json({last:await manualReminderStatus(env,key)});
}
async function kioskRoute(request, env, ctx, path) {
  if (path === '/api/tools/manual-reminder') return manualToolReminder(request,env);
  if (path === '/api/tools/workers') return manageToolWorkers(request, env);
  if (path === '/api/tools/card' && request.method === 'POST') {
    const { card } = await request.json();
    if (!toolTokenPattern.test(card || '')) fail(401, '등록된 개인 카드를 대주세요');
    const person = await toolPerson(request, env, card);
    if (person.role !== 'admin') return json({ name:person.name, role:person.role });
    const value='tool-admin.'+(Date.now()+15*60000)+'.'+crypto.randomUUID();
    const signature=b64(await crypto.subtle.sign('HMAC',await sessionKey(env),enc.encode(value)));
    return json({name:person.name,role:person.role},200,{'Set-Cookie':'__Host-aurora-tools='+value+'.'+signature+'; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=900'});
  }
  if (request.method==='GET' && ['/api/tools/admin','/api/tools/admin-sms'].includes(path)) {
    if (!await authed(request,env)) fail(401,'Aurora에 다시 로그인해 주세요');
    if(path.endsWith('/admin'))return json({ok:true});
    const {doc}=await currentToolDoc(env);
    const recent=Object.values(doc.toolTransactions||{}).sort((a,b)=>b.at.localeCompare(a.at)).slice(0,15);
    const transactions=await Promise.all(recent.map(async e=>{
      const logs=await toolSmsLogs(env,e.id);
      return {at:e.at,name:e.name,kind:e.kind,partial:e.partial,items:e.records,
        message:logs.find(log=>log.message)?.message,sms:logs.map(log=>log.state),sentAt:logs.map(log=>log.at)};
    }));
    const dates=[toolDay(Date.now()),toolDay(Date.now()-86400000)];
    const reminders=await Promise.all([...dates,'manual'].map(async date=>{
      const r=await (await checked(await gcs(env,'/o?maxResults=40&prefix='+encodeURIComponent('tool-sms/'+date+'-')))).json();
      return Promise.all((r.items||[]).map(async item=>{
        const detail=await (await checked(await gcs(env,'/o/'+encodeURIComponent(item.name)+'?alt=media'))).json();
        return {at:detail.at,recipient:detail.recipient || (date==='manual'||item.name.endsWith('-worker.json')?'작업자':'관리자'),
          state:detail.state,message:detail.message,name:detail.name,items:detail.items,
          kind:detail.kind || (date==='manual'?'수동 독촉':item.name.includes(date+'-16-')?'자동 독촉 (16:00)':'자동 독촉 (09:00)')};
      }));
    }));
    const uniqueReminders=[...new Map(reminders.flat().map(record=>[
      JSON.stringify([record.at,record.kind,record.recipient,record.name,record.message]),record
    ])).values()];
    return json({transactions,reminders:uniqueReminders,
      smsReady:Boolean(env.SOLAPI_API_KEY&&env.SOLAPI_API_SECRET&&toolPhone(env.SOLAPI_FROM)&&toolPhone(env.TOOL_ADMIN_PHONE))});
  }
  const person = await toolPerson(request, env);
  if (person.role !== 'worker') fail(403, '작업자 카드가 필요합니다');
  const { doc, generation } = await currentToolDoc(env);
  if (path === '/api/tools/sms' && request.method === 'GET') {
    const id=new URL(request.url).searchParams.get('id');
    if (!/^[a-f0-9-]{36}$/.test(id||'') || doc.toolTransactions?.[id]?.workerId!==person.id) fail(404,'거래를 찾을 수 없습니다');
    return json({sms:await toolSmsStates(env,id)});
  }
  if (path === '/api/tools/list' && request.method === 'GET') return json({
    out:kioskTools(doc,person,'out'),
    return:kioskTools(doc,person,'return'),
    missing:doc.assets.filter(a=>a.category==='공기구'&&!a.out).flatMap(a=>(a.toolHistory||[])
      .filter(e=>e.kind==='out'&&!e.cancelled&&e.returned&&e.workerId===person.id)
      .flatMap(e=>toolMissingParts(e).map(p=>({id:a.id,name:p.name,qty:p.qty}))))
  });
  if (path !== '/api/tools/commit' || request.method !== 'POST') fail(404, '요청을 찾을 수 없어요');
  const form = await request.formData();
  let transaction;
  try { transaction = JSON.parse(form.get('transaction')); } catch { fail(400, '거래 정보를 확인해 주세요'); }
  const { id, kind, items } = transaction || {};
  if (!/^[a-f0-9-]{36}$/.test(id || '') || !['out','return'].includes(kind) || !Array.isArray(items) || !items.length || items.length > 50 || new Set(items.map(x=>x?.id)).size !== items.length) fail(400, '스캔 목록을 확인해 주세요');
  doc.toolTransactions ||= {};
  const prior = doc.toolTransactions[id];
  if (prior) {
    if (prior.workerId !== person.id || prior.kind !== kind) fail(409, '이미 처리된 거래입니다');
    return json({partial:prior.partial, sms:await toolSmsStates(env,id)});
  }
  const image = form.get('photo');
  if (!image?.arrayBuffer || image.size > 5*1024*1024) fail(400, '촬영한 사진을 확인해 주세요');
  const bytes = new Uint8Array(await image.arrayBuffer());
  if (bytes.length < 5 || bytes[0] !== 255 || bytes[1] !== 216 || bytes[2] !== 255 || bytes.at(-2) !== 255 || bytes.at(-1) !== 217) fail(400, '촬영한 JPEG 사진이 필요합니다');
  const available = new Map(kioskTools(doc,person,kind).map(a=>[a.id,a]));
  const now = new Date().toISOString(), today = toolDay(Date.now());
  const photoPath = 'photos/tool-evidence/' + id + '.jpg';
  const records = [];
  let partial = false;
  for (const item of items) {
    const entry = available.get(item?.id);
    if (!entry || entry.stamp !== item.stamp) fail(409, '공도구 상태가 바뀌었습니다. 목록을 다시 확인해 주세요');
    if (!Array.isArray(item.counts) || item.counts.length !== entry.kit.length) fail(400, '부속품 수량을 확인해 주세요');
    const kit = entry.kit.map((k,i)=>{
      const qty = item.counts[i];
      if (!Number.isInteger(qty) || qty < 0 || qty > k.qty || (kind === 'out' && qty !== k.qty)) fail(400, k.name+' 수량을 확인해 주세요');
      return {...k,qty};
    });
    const a = doc.assets.find(a=>a.id===entry.id);
    const e = {id:id+'-'+a.id,kind,at:now,operator:'공도구 키오스크',place:a.location||'공구실',before:structuredClone(a.tool),beforeStatus:a.status,photoPath};
    if (kind === 'out') {
      Object.assign(e,{borrower:person.name,workerId:person.id,phone:person.phone,actualDate:today,due:today,kit});
      a.tool = {...a.tool,state:'out',eventId:e.id,at:now,borrower:person.name,due:today,actualDate:today,place:e.place,note:''};
    } else {
      if (!['상','중','하'].includes(item.status)) fail(400, '반납 상태를 선택해 주세요');
      e.partial = kit.some((k,i)=>k.qty<entry.kit[i].qty);
      if (e.partial && item.partial !== true) fail(400, '부분 반납 여부를 확인해 주세요');
      partial ||= e.partial;
      const loan = toolLoan(a);
      e.loanId = loan.id;
      loan.returned = {at:now,person:person.name,operator:e.operator,place:e.place,status:item.status,kit,photoPath};
      a.status=item.status;
      a.tool = {...a.tool,state:'stored',eventId:e.id,at:now,borrower:'',due:'',actualDate:'',place:e.place,note:''};
    }
    a.toolHistory ||= [];
    a.toolHistory.unshift(e);
    a.updatedAt = now;
    records.push(entry.name);
  }
  const pic = await gcs(env, '/o?uploadType=media&name='+encodeURIComponent(photoPath)+'&ifGenerationMatch=0',{method:'POST',headers:{'Content-Type':'image/jpeg'},body:bytes},true);
  if (pic.status === 412) {
    const old = await (await checked(await gcs(env,'/o/'+encodeURIComponent(photoPath)+'?alt=media'))).arrayBuffer();
    if (b64(await crypto.subtle.digest('SHA-256',old)) !== b64(await crypto.subtle.digest('SHA-256',bytes))) fail(409,'이 거래에 이미 다른 사진이 저장됐습니다');
  } else await checked(pic);
  const entry={id,workerId:person.id, name:person.name, phone:person.phone,kind,at:now,partial,records};
  doc.toolTransactions[id]=entry;
  await data(new Request(request.url,{method:'PUT',headers:{'X-Generation':generation},body:JSON.stringify(doc)}),env,true);
  if(ctx)ctx.waitUntil(sendToolTransaction(env,entry));
  const smsReady=env.SOLAPI_API_KEY&&env.SOLAPI_API_SECRET&&toolPhone(env.SOLAPI_FROM);
  return json({partial,sms:[smsReady?'발송 요청':'발송 설정 필요',smsReady&&toolPhone(env.TOOL_ADMIN_PHONE)?'발송 요청':'발송 설정 필요']});
}
async function toolSmsStates(env,id) {
  return (await toolSmsLogs(env,id)).map(log=>log.state);
}
async function toolSmsLogs(env,id) {
  return Promise.all(['worker','admin'].map(async role=>{
    const r=await gcs(env,'/o/'+encodeURIComponent('tool-sms/'+id+'-'+role+'.json')+'?alt=media');
    return r.ok ? await r.json() : {state:'발송 대기'};
  }));
}
async function sendToolSms(env,key,to,message,previousGeneration='0',metadata={}) {
  if (!env.SOLAPI_API_KEY || !env.SOLAPI_API_SECRET || !toolPhone(env.SOLAPI_FROM) || !toolPhone(to)) return;
  const name=encodeURIComponent('tool-sms/'+key+'.json');
  const write=(state,generation)=>gcs(env,'/o?uploadType=media&name='+name+'&ifGenerationMatch='+generation,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...metadata,state,message,at:new Date().toISOString()})},true);
  const claim=await write('발송 중',previousGeneration);
  if (claim.status===412) return;
  const {generation}=await (await checked(claim)).json();
  const date=new Date().toISOString(),salt=crypto.randomUUID();
  const k=await crypto.subtle.importKey('raw',enc.encode(env.SOLAPI_API_SECRET),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  const signature=[...new Uint8Array(await crypto.subtle.sign('HMAC',k,enc.encode(date+salt)))].map(n=>n.toString(16).padStart(2,'0')).join('');
  let state='발송 결과 확인 필요';
  try {
    const result=await fetch('https://api.solapi.com/messages/v4/send',{method:'POST',headers:{Authorization:'HMAC-SHA256 apiKey='+env.SOLAPI_API_KEY+', date='+date+', salt='+salt+', signature='+signature,'Content-Type':'application/json'},body:JSON.stringify({message:{to,from:env.SOLAPI_FROM,text:message}}),signal:AbortSignal.timeout(8000)});
    const receipt=await result.json().catch(()=>null);
    if(!result.ok || (receipt?.statusCode && String(receipt.statusCode)!=='2000')) state='발송 실패';
    else if(String(receipt?.statusCode)==='2000' || receipt?.messageId) state='발송 접수';
  } catch {
    // A timeout can occur after the provider has accepted the message.
  } finally { await checked(await write(state,generation)); }
}
function toolTransactionMessage(t) {
  const time=new Intl.DateTimeFormat('ko-KR',{timeZone:'Asia/Seoul',dateStyle:'short',timeStyle:'short'}).format(new Date(t.at));
  const what=t.kind==='out'?'반출 완료':t.partial?'부분 반납 접수':'반납 완료';
  return '[Aurora 공구] '+t.name+'님 · '+what+'\n처리 시각 '+time+'\n공구 '+t.records.join(', ').slice(0,230)+' ('+t.records.length+'개)'+(t.kind==='out'?'\n반납 예정 당일 16:00':t.partial?'\n누락 부속품은 공구실에 추가 반납해 주세요.':'');
}
async function sendToolTransaction(env,t) {
  const text=toolTransactionMessage(t);
  await Promise.allSettled([sendToolSms(env,t.id+'-worker',t.phone,text),sendToolSms(env,t.id+'-admin',env.TOOL_ADMIN_PHONE,text)]);
}
async function scheduledTools(env,at) {
  if (!env.SOLAPI_API_KEY || !env.SOLAPI_API_SECRET) return;
  const {doc}=await currentToolDoc(env);
  const hour=new Date(at+9*3600000).getUTCHours();
  if ((hour===16 || hour===9) && new Date(at).getUTCMinutes()===0) {
    const today=toolDay(at), groups=new Map();
    for(const a of doc.assets.filter(a=>a.category==='공기구'&&!a.out)) for(const e of a.toolHistory||[]) {
      if(e.kind!=='out'||e.cancelled||!e.workerId||!e.due||e.due>today||(hour===9&&e.due===today))continue;
      const parts=e.returned?toolMissingParts(e):[];
      if(e.returned&&!parts.length)continue;
      const group=groups.get(e.workerId)||{phone:e.phone,name:e.borrower,items:[]};
      group.items.push(a.id+(parts.length?' '+parts.map(p=>p.name+' '+p.qty+'개').join(', '):''));
      groups.set(e.workerId,group);
    }
    for(const [worker,group] of groups) {
      const text='[Aurora] '+group.name+' 미반납 '+group.items.join(', ').slice(0,230)+' · 공구실에 반납해 주세요.';
      const key=today+'-'+hour+'-'+worker;
      const metadata={kind:'자동 독촉 ('+String(hour).padStart(2,'0')+':00)',name:group.name,items:group.items};
      await Promise.allSettled([sendToolSms(env,key+'-worker',group.phone,text,'0',{...metadata,recipient:'작업자'}),
        sendToolSms(env,key+'-admin',env.TOOL_ADMIN_PHONE,text,'0',{...metadata,recipient:'관리자'})]);
    }
  }
  for(const t of Object.values(doc.toolTransactions||{}).filter(t=>Date.parse(t.at)>at-86400000)) {
    if ((await toolSmsStates(env,t.id)).includes('발송 대기')) await sendToolTransaction(env,t);
  }
}

export default {
  scheduled(event, env, ctx) { ctx.waitUntil(scheduledTools(env,event.scheduledTime)); },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/' && (request.method === 'GET' || request.method === 'HEAD')
      && url.searchParams.get('toolAdmin') === '1' && !url.searchParams.has('tools') && !url.searchParams.has('id')) {
      return new Response(null, { status:302, headers:{ Location:'https://smart-tool-rental-web.sskim4912.workers.dev/', 'Cache-Control':'no-store' } });
    }
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    try {
      if (!['GET', 'HEAD'].includes(request.method) && request.headers.get('Origin') !== url.origin) fail(403, '이 사이트에서 다시 요청해 주세요');
      if (url.pathname === '/api/login' && request.method === 'POST') return await login(request, env);
      if (url.pathname === '/api/logout' && request.method === 'POST') return json({ ok: true }, 200, { 'Set-Cookie': cookie('', 0) });
      if (url.pathname.startsWith('/api/tools/')) return await kioskRoute(request,env,ctx,url.pathname);
      if (!await authed(request, env)) fail(401, '다시 로그인해 주세요');
      if (url.pathname === '/api/session' && request.method === 'GET') return json({ ok: true });
      if (url.pathname === '/api/status' && request.method === 'GET') {
        await checked(await gcs(env, '/o?maxResults=1&fields=kind'));
        return json({ ok: true, bucket: BUCKET, project: 'api-for-anythingllm-1' });
      }
      if (url.pathname === '/api/data') return await data(request, env);
      if (url.pathname.startsWith('/api/files/')) return await photo(request, env, url.pathname);
      fail(404, '요청을 찾을 수 없어요');
    } catch (e) { return json({ error: e.status ? e.message : '서버 요청에 실패했어요' }, e.status || 500); }
  }
};
