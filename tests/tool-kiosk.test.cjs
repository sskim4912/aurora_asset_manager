const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createHash } = require('node:crypto');

test('personal card isolation, atomic tool checkout, evidence and partial return', async () => {
  const { default: worker } = await import('../worker.js');
  const key = await crypto.subtle.generateKey({
    name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256'
  }, true, ['sign', 'verify']);
  const privateKey = Buffer.from(await crypto.subtle.exportKey('pkcs8', key.privateKey)).toString('base64');
  const card = 'a'.repeat(64), other = 'b'.repeat(64);
  const env = {
    GCP_SERVICE_ACCOUNT_JSON: JSON.stringify({type:'service_account',client_email:'fixture@example.invalid',private_key:privateKey}),
    TOOL_CARDS_JSON: JSON.stringify(Object.fromEntries([card,other].map((token,i)=>[
      createHash('sha256').update(token).digest('hex'), {id:'worker-'+i,name:'작업자 '+i,phone:'01000001234',role:'worker'}
    ])))
  };
  Object.assign(env,{SOLAPI_API_KEY:'fixture',SOLAPI_API_SECRET:'fixture',SOLAPI_FROM:'01000000000',TOOL_ADMIN_PHONE:'01000001235'});
  let generation = 1, smsCount = 0, providerCode = '2000';
  const submittedTexts=[];
  const pending=[];
  let stored = {version:12,assets:[{id:'AURORA-028',category:'공기구',item:'드릴',status:'상',location:'공구실',
    tool:{state:'stored',eventId:'initial'},toolKit:[{id:'bit',name:'드릴 비트',qty:3}]}]};
  const files = new Map();
  let roster, rosterGeneration = 0;
  const originalFetch = global.fetch;
  global.fetch = async (input, opts={}) => {
    const u = new URL(input), name = u.searchParams.get('name');
    if (u.hostname==='oauth2.googleapis.com') return Response.json({access_token:'fixture',expires_in:3600});
    if(u.hostname==='api.solapi.com'){smsCount++;submittedTexts.push(JSON.parse(opts.body).message.text);return Response.json({statusCode:providerCode});}
    assert.equal(u.hostname,'storage.googleapis.com');
    if(name==='tool-private/workers.json'){
      if(u.searchParams.get('ifGenerationMatch')!==String(rosterGeneration))return new Response('',{status:412});
      roster=JSON.parse(opts.body);
      return Response.json({generation:String(++rosterGeneration)});
    }
    if(u.pathname.endsWith('/tool-private%2Fworkers.json')){
      if(!roster)return new Response('',{status:404});
      return Response.json(u.searchParams.has('alt')?roster:{generation:String(rosterGeneration)});
    }
    if(u.searchParams.has('prefix')){
      const prefix=u.searchParams.get('prefix');
      return Response.json({items:[...files.keys()].filter(key=>key.startsWith(prefix)).map(name=>({name}))});
    }
    if(name?.startsWith('tool-sms/')){
      if(files.has(name)&&u.searchParams.get('ifGenerationMatch')==='0')return new Response('',{status:412});
      files.set(name,opts.body);return Response.json({generation:'1'});
    }
    if (u.pathname.includes('/copyTo/')) return Response.json({});
    if (name==='assets.json' && opts.method==='POST') {
      if (u.searchParams.get('ifGenerationMatch')!==String(generation)) return new Response('',{status:412});
      stored=JSON.parse(opts.body);
      return Response.json({generation:String(++generation)});
    }
    if (u.pathname.endsWith('/assets.json')) return Response.json(u.searchParams.has('alt')?stored:{generation:String(generation)});
    if (name?.startsWith('photos/')) {
      if(files.has(name))return new Response('',{status:412});
      files.set(name,opts.body);return Response.json({});
    }
    const file=files.get(decodeURIComponent(u.pathname.split('/o/').at(-1)));
    return file?new Response(file,{headers:{'x-goog-generation':'1'}}):new Response('',{status:404});
  };
  const call=(path,token,options={})=>worker.fetch(new Request('https://aurora.test/api/tools/'+path,{
    ...options,headers:{Origin:'https://aurora.test',Authorization:'Bearer '+token,...options.headers}
  }),env,{waitUntil(p){pending.push(p);}});
  const commit=(token,kind,id,stamp,counts,partial=false)=>{
    const body=new FormData();
    body.set('transaction',JSON.stringify({id,kind,items:[{id:'AURORA-028',stamp,counts,status:'상',partial}]}));
    body.set('photo',new Blob([Uint8Array.of(255,216,255,1,255,217)],{type:'image/jpeg'}),'photo.jpg');
    return call('commit',token,{method:'POST',body});
  };
  try {
    const legacyEnv={...env,ASSETS:{fetch:()=>new Response('Aurora assets')}};
    const shortcut=await worker.fetch(new Request('https://aurora.test/?toolAdmin=1'),legacyEnv);
    assert.equal(shortcut.status,302);
    assert.equal(shortcut.headers.get('Location'),'https://smart-tool-rental-web.sskim4912.workers.dev/');
    for(const path of ['/','/?toolAdmin=1&tools=inventory','/?toolAdmin=1&tools=unreturned','/tool-kiosk']) {
      const response=await worker.fetch(new Request('https://aurora.test'+path),legacyEnv);
      assert.equal(await response.text(),'Aurora assets');
    }
    assert.equal((await call('list','unknown')).status,401);
    const issue=crypto.randomUUID();
    assert.equal((await commit(card,'out',issue,'initial',[2])).status,400);
    assert.equal((await commit(card,'out',issue,'initial',[3])).status,200);
    assert.equal((await commit(card,'out',issue,'initial',[3])).status,200);
    await Promise.all(pending);
    assert.equal(smsCount,2);
    assert.match(submittedTexts[0],/반출 완료[\s\S]*공구 드릴[\s\S]*당일 16:00/);
    assert.equal([...files.keys()].filter(name=>name.startsWith('photos/')).length,1);
    assert.equal(stored.assets[0].toolHistory.length,1);
    const mine=await (await call('list',card)).json();
    const theirs=await (await call('list',other)).json();
    assert.equal(mine.return.length,1);
    assert.deepEqual(theirs.return,[]);
    const stamp=mine.return[0].stamp, ret=crypto.randomUUID();
    assert.equal((await commit(other,'return',ret,stamp,[2],true)).status,409);
    assert.equal((await commit(card,'return',ret,stamp,[2])).status,400);
    assert.equal((await commit(card,'return',ret,stamp,[2],true)).status,200);
    await Promise.all(pending);
    assert.equal(smsCount,4);
    assert.match(submittedTexts[2],/부분 반납 접수[\s\S]*누락 부속품/);
    const after=await (await call('list',card)).json();
    assert.deepEqual(after.out,[]);
    assert.deepEqual(after.missing,[{id:'AURORA-028',name:'드릴 비트',qty:1}]);
    assert.match(stored.assets[0].toolHistory[1].returned.photoPath,/^photos\/tool-evidence\//);
    assert.equal((await call('workers',card)).status,401);
    const enc = new TextEncoder();
    const session = (Date.now()+60000)+'.fixture';
    const signer = await crypto.subtle.importKey('raw',enc.encode('aurora-session-v1:'+privateKey),{name:'HMAC',hash:'SHA-256'},false,['sign']);
    const signature = Buffer.from(await crypto.subtle.sign('HMAC',signer,enc.encode(session))).toString('base64url');
    const manage = operation => call('workers','',{headers:{Cookie:'__Host-aurora='+session+'.'+signature},
      ...(operation?{method:'POST',body:JSON.stringify(operation)}:{})});
    const saved = await manage({action:'save',name:'신규 작업자',phone:'010-0000-9999'});
    assert.equal(saved.status,200);
    const {id} = await saved.json();
    assert.equal((await manage({action:'save',name:'중복',phone:'01000009999'})).status,409);
    const issueCard = async workerId => {
      const response = await manage({action:'issue',id:workerId});
      assert.equal(response.status,200);
      const {cardUrl} = await response.json();
      const url = new URL(cardUrl);
      assert.equal(url.pathname,'/tool-kiosk');
      return new URLSearchParams(url.hash.slice(1)).get('card');
    };
    const confirmCard = (id, card) => manage({action:'confirm',id,card});
    const combined = await manage({action:'save',name:'즉시 발급',phone:'010-0000-9898',company:'테스트 협력사',birthDatePrefix:'900101',issueCard:true});
    assert.equal(combined.status,200);
    const combinedResult = await combined.json();
    const combinedCard = new URLSearchParams(new URL(combinedResult.cardUrl).hash.slice(1)).get('card');
    assert.equal(combinedResult.worker.name,'즉시 발급');
    assert.equal(combinedResult.worker.company,'테스트 협력사');
    assert.equal(combinedResult.worker.birthDatePrefix,'900101');
    assert.equal((await manage({action:'save',id:combinedResult.id,name:'즉시 발급',phone:'01000009898',birthDatePrefix:'900231'})).status,400);
    assert.equal((await manage({action:'save',id:combinedResult.id,name:'즉시 발급',phone:'01000009898',birthDatePrefix:'9001011111111'})).status,400);
    assert.equal((await call('list',combinedCard)).status,401);
    assert.equal((await confirmCard(combinedResult.id,combinedCard)).status,200);
    assert.equal((await call('list',combinedCard)).status,200);
    const edited = await manage({action:'save',id:combinedResult.id,name:'수정된 작업자',phone:'010-0000-9897'});
    assert.equal(edited.status,200);
    const editedResult = await edited.json();
    assert.equal(editedResult.cardUrl,undefined);
    assert.equal(editedResult.worker.active,true);
    assert.equal(editedResult.worker.company,'테스트 협력사');
    assert.equal(editedResult.worker.birthDatePrefix,'900101');
    const editedLogin = await call('card','',{method:'POST',body:JSON.stringify({card:combinedCard})});
    assert.equal((await editedLogin.json()).name,'수정된 작업자');

    assert.equal((await manage({action:'save',name:'중복 발급',phone:'01000009897',issueCard:true})).status,409);
    const first = await issueCard(id);
    assert.equal((await call('list',first)).status,401);
    assert.equal((await confirmCard(id, 'a'.repeat(64))).status,409);
    assert.equal((await confirmCard(id, first)).status,200);
    assert.equal((await confirmCard(id, first)).status,200);
    assert.equal((await call('list',first)).status,200);
    assert.ok(!JSON.stringify(roster).includes(first));
    const replacement = await issueCard(id);
    assert.equal((await call('list',first)).status,200);
    assert.equal((await call('list',replacement)).status,401);
    assert.equal((await confirmCard(id, replacement)).status,200);
    assert.equal((await call('list',first)).status,401);
    assert.equal((await call('list',replacement)).status,200);
    assert.equal((await manage({action:'revoke',id})).status,200);
    assert.equal((await call('list',replacement)).status,401);
    const legacyReplacement = await issueCard('worker-1');
    assert.equal((await call('list',other)).status,200);
    assert.equal((await confirmCard('worker-1', legacyReplacement)).status,200);
    assert.equal((await call('list',other)).status,401);
    assert.equal((await call('list',legacyReplacement)).status,200);
    assert.equal((await manage({action:'revoke',id:'worker-1'})).status,200);
    assert.equal((await call('list',other)).status,401);
    const expired = await issueCard(id);
    roster.find(worker => worker.id === id).pendingCard.expires = Date.now() - 1;
    assert.equal((await confirmCard(id, expired)).status,409);
    assert.equal((await call('list',expired)).status,401);
    const smsSecret=env.SOLAPI_API_SECRET;
    delete env.SOLAPI_API_SECRET;
    assert.equal((await (await manage()).json()).smsReady,false);
    stored.assets.push(...[31,32,33].map(i=>({id:'AURORA-0'+i,category:'공기구',item:'공구 '+i,status:'상',tool:{state:'stored',eventId:'batch'}})));
    const batchId=crypto.randomUUID();
    const batch = async (kind, id, items) => {
      const body=new FormData();
      body.set('transaction',JSON.stringify({kind,id,items}));
      body.set('photo',new Blob([Uint8Array.of(255,216,255,1,255,217)]),'photo.jpg');
      return call('commit',card,{method:'POST',body});
    };
    const batchItems=[31,32,33].map(i=>({id:'AURORA-0'+i,stamp:'batch',counts:[],status:'상'}));
    const batchResponse=await batch('out',batchId,batchItems);
    assert.equal(batchResponse.status,200);
    assert.deepEqual((await batchResponse.json()).sms,['발송 설정 필요','발송 설정 필요']);
    assert.equal((await batch('out',batchId,batchItems)).status,200);
    const loans=(await (await call('list',card)).json()).return;
    assert.equal(loans.length,3);
    const returns=loans.map(a=>({id:a.id,stamp:a.stamp,counts:[],status:'상'}));
    assert.equal((await batch('return',crypto.randomUUID(),returns.slice(0,1))).status,200);
    assert.equal((await (await call('list',card)).json()).return.length,2);
    const reminder = operation => call('manual-reminder','',{
      headers:{Cookie:'__Host-aurora='+session+'.'+signature},
      ...(operation?{method:'POST',body:JSON.stringify(operation)}:{})
    });
    assert.equal((await call('manual-reminder',card)).status,401);
    const {groups} = await (await reminder()).json();
    const group = groups.find(item=>item.items.includes('AURORA-032'));
    assert.ok(group.items.includes('AURORA-033'));
    assert.ok(!group.items.includes('AURORA-031'));
    assert.equal(group.enabled,false);
    assert.equal((await reminder({id:group.id})).status,503);
    env.SOLAPI_API_SECRET=smsSecret;
    const beforeReminder=smsCount;
    providerCode='2059';
    const requests=await Promise.all([reminder({id:group.id}),reminder({id:group.id})]);
    assert.deepEqual(requests.map(r=>r.status),[200,200]);
    assert.equal(smsCount,beforeReminder+1);
    const retried=await reminder({id:group.id});
    const {last} = await retried.json();
    assert.equal(last.state,'발송 실패');
    assert.match(last.message,/미반납[\s\S]*AURORA-032/);
    const history=await call('admin-sms','',{headers:{Cookie:'__Host-aurora='+session+'.'+signature}});
    assert.equal(history.status,200);
    const smsHistory=await history.json();
    assert.ok(smsHistory.transactions.some(row=>row.kind==='out'&&row.items.includes('드릴')));
    assert.ok(smsHistory.reminders.some(row=>row.kind==='수동 독촉'&&row.items.includes('AURORA-032')&&row.state==='발송 실패'));
    assert.equal(smsCount,beforeReminder+1);
    delete env.SOLAPI_API_SECRET;

    assert.equal((await batch('return',crypto.randomUUID(),returns.slice(1))).status,200);
    assert.equal((await (await call('list',card)).json()).return.length,0);

  } finally { global.fetch=originalFetch; }
});
