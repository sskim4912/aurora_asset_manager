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
  let generation = 1, smsCount = 0;
  const pending=[];
  let stored = {version:12,assets:[{id:'AURORA-028',category:'공기구',item:'드릴',status:'상',location:'공구실',
    tool:{state:'stored',eventId:'initial'},toolKit:[{id:'bit',name:'드릴 비트',qty:3}]}]};
  const files = new Map();
  const originalFetch = global.fetch;
  global.fetch = async (input, opts={}) => {
    const u = new URL(input), name = u.searchParams.get('name');
    if (u.hostname==='oauth2.googleapis.com') return Response.json({access_token:'fixture',expires_in:3600});
    if(u.hostname==='api.solapi.com'){smsCount++;return Response.json({statusCode:'2000'});}
    assert.equal(u.hostname,'storage.googleapis.com');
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
    return file?new Response(file):new Response('',{status:404});
  };
  const call=(path,token,options={})=>worker.fetch(new Request('https://aurora.test/api/tools/'+path,{
    ...options,headers:{Origin:'https://aurora.test',Authorization:'Bearer '+token}
  }),env,{waitUntil(p){pending.push(p);}});
  const commit=(token,kind,id,stamp,counts,partial=false)=>{
    const body=new FormData();
    body.set('transaction',JSON.stringify({id,kind,items:[{id:'AURORA-028',stamp,counts,status:'상',partial}]}));
    body.set('photo',new Blob([Uint8Array.of(255,216,255,1,255,217)],{type:'image/jpeg'}),'photo.jpg');
    return call('commit',token,{method:'POST',body});
  };
  try {
    assert.equal((await call('list','unknown')).status,401);
    const issue=crypto.randomUUID();
    assert.equal((await commit(card,'out',issue,'initial',[2])).status,400);
    assert.equal((await commit(card,'out',issue,'initial',[3])).status,200);
    assert.equal((await commit(card,'out',issue,'initial',[3])).status,200);
    await Promise.all(pending);
    assert.equal(smsCount,2);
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
    const after=await (await call('list',card)).json();
    assert.deepEqual(after.out,[]);
    assert.deepEqual(after.missing,[{id:'AURORA-028',name:'드릴 비트',qty:1}]);
    assert.match(stored.assets[0].toolHistory[1].returned.photoPath,/^photos\/tool-evidence\//);
  } finally { global.fetch=originalFetch; }
});
