const content = document.getElementById('content');
const statusLine = document.getElementById('status');
const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[char]);
let card, person, tools, kind, stream, photo, transaction, cameraRun = 0, reader;
const picks = new Map();
let waitingForCard = false;
const say = message => {
  if (!window.speechSynthesis) return;
  speechSynthesis.cancel();
  const line = new SpeechSynthesisUtterance(message);
  line.lang = 'ko-KR';
  speechSynthesis.speak(line);
};
function stopCamera() {
  cameraRun++;
  stream?.getTracks().forEach(track=>track.stop());
  stream=null;
}
function notice(message) { statusLine.textContent = message; }
async function api(path, options = {}) {
  const headers = new Headers(options.headers);
  if (card && !headers.has('Authorization')) headers.set('Authorization','Bearer '+card);
  const response = await fetch('/api/tools/'+path,{...options,headers,cache:'no-store'});
  const data = await response.json().catch(()=>({}));
  if (!response.ok) throw Error(data.error || '서버 연결을 확인해 주세요');
  return data;
}
const validCardToken = value => /^[a-f0-9]{64}$/.test(value);
function cardFromUrl(value) {
  try {
    const url = new URL(value);
    if (url.origin !== location.origin || !['/tool-kiosk.html', '/tool-kiosk'].includes(url.pathname)) return '';
    const token = new URLSearchParams(url.hash.slice(1)).get('card') || '';
    return validCardToken(token) ? token : '';
  } catch {
    return '';
  }
}
function showStep(step, mode='') {
  [...document.querySelectorAll('#tool-steps li')].forEach((item,index)=>{
    if(index+1===step)item.setAttribute('aria-current','step');
    else item.removeAttribute('aria-current');
    item.classList.toggle('complete',index+1<step);
  });
  const label=document.getElementById('tool-mode');
  label.hidden=!mode;
  label.textContent=mode;
}
async function openRecoveryForm() {
  if(new URLSearchParams(location.search).get('recover')!=='1')return;
  const mount=content.querySelector('#card-recovery');
  try {
    await api('admin');
    if(!mount.isConnected)return;
    mount.innerHTML='<h3>관리자용 카드 주소 확인</h3><form><label>발급받은 개인 카드 주소<input type="password" inputmode="url" autocomplete="off" placeholder="발급받은 카드 주소 붙여넣기" required></label><button>작업자 확인</button></form>';
    mount.querySelector('form').onsubmit=event=>{
      event.preventDefault();
      const field=mount.querySelector('input');
      const token=cardFromUrl(field.value.trim());
      if(!token)return notice('발급받은 개인 카드 주소 전체를 붙여넣으세요.');
      field.value='';
      reader?.abort();
      void authenticateCard(token);
    };
  } catch(error) {
    if(mount.isConnected)notice('카드 주소 확인은 Aurora 관리자 로그인이 필요합니다.');
  }
}
async function authenticateCard(token) {
  waitingForCard = false;
  content.innerHTML = '<h1>개인 카드를 확인하는 중입니다</h1>';
  notice('');
  try {
    person = await api('card', {
      method: 'POST',
      headers: {'Content-Type':'application/json'},
      body: JSON.stringify({card:token})
    });
    if (person.role === 'admin') {
      location.replace('/?toolAdmin=1&tools=inventory');
      return;
    }
    card = token;
    tools = await api('list');
    workMenu();
  } catch (error) {
    home();
    notice(error.message);
  }
}
function home() {
  waitingForCard = true;
  showStep(1);
  pickedSort.key=returnSort.key='';
  reader?.abort(); stopCamera(); card=person=tools=kind=photo=transaction=null; picks.clear(); notice('');
  const android=!!window.NDEFReader;
  const iphone=/iPhone/i.test(navigator.userAgent);
  content.innerHTML='<h2>개인 NFC 카드 확인</h2><p>카드 확인 후 대여 또는 반납을 선택하세요.</p>'+
    '<div class="tool-stage tool-stage-tag" data-phase="prepare"><span class="tool-tag-art" aria-hidden="true"><span class="tool-tag-symbol">NFC</span><span class="tool-tag-card"></span></span><strong id="tag-state" role="status">'+
    (android?'NFC 읽기 시작을 눌러 주세요':iphone?'휴대폰 상단에 카드를 대주세요':'NFC를 지원하는 휴대폰을 사용해 주세요')+'</strong></div>'+
    (android?'<button id="read">NFC 읽기 시작</button>':iphone?'<p>화면을 켜고 개인 카드를 댄 뒤 Aurora 알림을 누르세요.</p>':'<p>아이폰 또는 NFC를 지원하는 Android Chrome에서 개인 카드를 확인할 수 있습니다.</p>')+
    '<div id="card-recovery"></div>';
  void openRecoveryForm();
  const read = document.getElementById('read');
  if (!read) return;
  read.onclick = async () => {
    reader?.abort();
    reader = new AbortController();
    const controller = reader;
    const nfc = new NDEFReader();
    read.disabled = true;
    document.getElementById('tag-state').textContent='NFC 연결 중…';
    try {
      await nfc.scan({signal:controller.signal});
      if (controller.signal.aborted) return;
      content.querySelector('.tool-stage-tag').dataset.phase='reading';
      document.getElementById('tag-state').textContent='인식 대기 · 휴대폰 뒷면에 카드를 대주세요';
      say('개인 카드를 대주세요');
      notice('카드를 가까이 대주세요.');
      nfc.onreadingerror=()=>notice('카드를 읽지 못했습니다. 다시 대주세요.');
      nfc.onreading = ({message}) => {
        if (controller.signal.aborted) return;
        for (const record of message.records) {
          if (!record.data || !['url','text'].includes(record.recordType)) continue;
          const value = new TextDecoder(record.encoding || 'utf-8').decode(record.data).trim();
          const token = record.recordType === 'url' ? cardFromUrl(value) : validCardToken(value) ? value : '';
          if (!token) continue;
          controller.abort();
          void authenticateCard(token);
          return;
        }
        notice('등록된 개인 NFC 카드를 대주세요.');
      };
    } catch (error) {
      if (controller.signal.aborted) return;
      home();
      notice('NFC 연결을 확인해 주세요. '+error.message);
    }
  };
}
function workMenu() {
  showStep(2);
  notice('');
  content.innerHTML='<h2>'+esc(person.name)+'님, 업무를 선택하세요</h2><div class="tool-actions"><button id="out">대여하기</button><button id="return">반납하기</button><button class="secondary" id="exit">처음으로</button></div>';
  document.getElementById('exit').onclick=home;
  for(const action of ['out','return']) document.getElementById(action).onclick=()=>{
    kind=action; picks.clear(); transaction=null; photo=null; scanner();
  };
}
function toolIdFromQR(raw) {
  let value = String(raw || '').trim();
  try {
    const url = new URL(value);
    value = ['http:', 'https:'].includes(url.protocol) ? url.searchParams.get('id') || '' : '';
  } catch {
    // 구형 라벨에는 관리번호만 기록되어 있다.
  }
  return /^[A-Z0-9][A-Z0-9_-]{1,30}$/i.test(value) ? value.toUpperCase() : '';
}
function addQR(raw) {
  const id = toolIdFromQR(raw);
  if (!id) return notice('Aurora 공도구 QR을 찍어주세요.');
  if (picks.has(id)) return notice('이미 추가됨 · '+id);
  if (picks.size >= 50) return notice('한 번에 50개까지 처리할 수 있습니다.');
  const entry=tools[kind].find(item=>item.id===id);
  if (!entry) return notice('처리할 수 없는 공도구입니다. '+id);
  picks.set(id,entry);
  renderPicks(id);
  notice('추가했습니다 · '+entry.name);
  if(entry.kit.length) say('구성품이 있는 공도구입니다. 수량을 확인해 주세요.');
}
const pickedSort = {key:'',direction:1};
const returnSort = {key:'',direction:1};
function scanSortHeaders(id) {
  return `<div id="${id}" class="tool-actions tool-sort-bar" role="group" aria-label="공구 목록 정렬">
    <button type="button" class="tool-sort-button" data-sort-key="id">관리번호</button>
    <button type="button" class="tool-sort-button" data-sort-key="name">공구명</button>
    <button type="button" class="tool-sort-button" data-sort-key="status">상태</button>
  </div>`;
}
function sortedPicks() {
  return ToolListSort.sort([...picks.values()],pickedSort,(item,key)=>item[key]);
}
function renderPicks(latest) {
  const list=document.getElementById('picked');
  list.innerHTML=sortedPicks().map(item=>`<li class="${item.id===latest?'latest':''}">
    <span>${esc(item.id+' · '+item.name)}${item.status?` <small class="tool-badge">${esc(item.status)}</small>`:''}</span><button type="button" class="secondary" data-remove-pick="${esc(item.id)}" aria-label="${esc(item.name+' 빼기')}">빼기</button></li>`).join('')
    || '<li>아직 스캔한 공구가 없습니다.</li>';
  document.getElementById('count').textContent=picks.size;
  document.getElementById('check').disabled=!picks.size;
}
function renderOwnReturns() {
  const rows=tools.return.map(item=>({...item,status:'미반납'}))
    .concat(tools.missing.map(item=>({...item,status:'구성품 미반납'})));
  document.getElementById('own-return-list').innerHTML=ToolListSort.sort(rows,returnSort,(item,key)=>item[key])
    .map(item=>`<li>${esc(item.id+' · '+item.name)} <span class="tool-badge">${item.status}</span>${item.qty?` <small>${Number(item.qty)}개 · 관리자에게 추가 반납</small>`:''}</li>`)
    .join('') || '<li>내 미반납 공구가 없습니다.</li>';
}
async function camera(facing) {
  stopCamera();
  const run=cameraRun;
  const media=await navigator.mediaDevices.getUserMedia({video:{facingMode:{ideal:facing},width:{ideal:1280}},audio:false});
  if(run!==cameraRun){media.getTracks().forEach(t=>t.stop());return null;}
  stream=media;
  const video=content.querySelector('video');
  video.srcObject=stream;
  await video.play();
  return run===cameraRun ? video : null;
}
function canvasFrame(video) {
  const canvas=document.createElement('canvas');
  canvas.width=Math.min(video.videoWidth,1280);
  canvas.height=Math.round(video.videoHeight*canvas.width/video.videoWidth);
  canvas.getContext('2d',{willReadFrequently:true}).drawImage(video,0,0,canvas.width,canvas.height);
  return canvas;
}
async function scanner() {
  notice('');
  const action=kind==='out'?'대여':'반납';
  showStep(3,action+' 진행 중');
  content.innerHTML='<h2>'+action+'할 공구 QR을 찍으세요</h2>'+
    '<div class="tool-scan-stage"><header><span>'+esc(person.name)+'님 · '+action+' QR 스캔</span><strong>스캔 <b id="count">'+picks.size+'</b>개</strong></header>'+
    '<div class="tool-viewfinder"><video playsinline muted></video><div class="tool-scan-frame" aria-hidden="true"><span></span></div>'+
    '<p id="scanner-state" role="status">카메라 연결 중 · 권한을 허용해 주세요</p></div></div>'+
    '<button class="secondary" id="retry-scan" hidden>카메라 다시 연결</button>'+
    (kind==='return'?'<details><summary>내 미반납 '+(tools.return.length+tools.missing.length)+'건</summary>'+scanSortHeaders('return-sort')+'<ul id="own-return-list"></ul></details>':'')+
    scanSortHeaders('picked-sort')+
    '<ul id="picked" class="tool-picked"></ul><footer><button id="check" '+(!picks.size?'disabled':'')+'>구성품 확인</button><button class="secondary" id="back">업무 선택</button></footer>';
  const scannerState=document.getElementById('scanner-state');
  const retry=document.getElementById('retry-scan');
  retry.onclick=scanner;
  ToolListSort.bind(document.getElementById('picked-sort'),pickedSort,()=>renderPicks());
  renderPicks();
  if (kind==='return') {
    ToolListSort.bind(document.getElementById('return-sort'),returnSort,renderOwnReturns);
    renderOwnReturns();
  }
  document.getElementById('picked').onclick=event=>{
    const button=event.target.closest('[data-remove-pick]');
    if(!button)return;
    picks.delete(button.dataset.removePick);
    renderPicks();
    notice('스캔 목록에서 공구를 뺐습니다.');
  };
  document.getElementById('check').onclick=check;
  document.getElementById('back').onclick=()=>{stopCamera();workMenu();};
  say('공도구 QR을 찍어주세요');
  const attempt=cameraRun+1;
  try {
    const video=await camera('environment');
    if(!video)return;
    const run=cameraRun;
    const detector=window.BarcodeDetector ? new BarcodeDetector({formats:['qr_code']}) : null;
    if(!detector && !window.jsQR) await new Promise((resolve,reject)=>{
      const script=document.createElement('script');script.src='https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.js';
      script.onload=resolve;script.onerror=()=>reject(Error('QR 인식 모듈에 연결하지 못했습니다'));document.head.appendChild(script);
    });
    if(run!==cameraRun)return;
    scannerState.closest('.tool-viewfinder').dataset.ready='true';
    scannerState.textContent='인식 대기 · 공구 QR을 사각형 안에 맞춰주세요';
    let recent='';
    const loop=async()=>{
      if(run!==cameraRun)return;
      let result;
      try {
        if(detector) result=(await detector.detect(video))[0]?.rawValue;
        else if(video.videoWidth){const c=canvasFrame(video);result=window.jsQR(c.getContext('2d').getImageData(0,0,c.width,c.height).data,c.width,c.height)?.data;}
      } catch {}
      if(run!==cameraRun)return;
      if(result && result!==recent)addQR(result);
      recent=result;
      setTimeout(loop,200);
    };
    loop();
  } catch(error) {
    if(attempt!==cameraRun)return;
    stopCamera();
    scannerState.textContent='카메라 또는 QR 인식에 연결하지 못했습니다';
    retry.hidden=false;
    notice(error.message);
  }
}
function check() {
  showStep(3,(kind==='out'?'대여':'반납')+' · 구성품 확인');
  stopCamera();notice('');
  content.innerHTML='<h2>본체와 구성품을 확인하세요</h2><form id="verify">'+sortedPicks().map(a=>
    '<fieldset><legend>'+esc(a.name)+'</legend><label><input type="checkbox" required> 본체 확인</label>'+
    (kind==='return'?'<label>상태 <select class="condition" required><option value="">선택</option><option>상</option><option>중</option><option>하</option></select></label>':'')+
    a.kit.map(k=>'<label>'+esc(k.name)+' · 기준 '+Number(k.qty)+'개 <input class="qty" type="number" placeholder="수량" min="'+(kind==='out'?Number(k.qty):0)+'" max="'+Number(k.qty)+'" required inputmode="numeric">개</label>').join('')+
    '<p class="shortage" role="status"></p><label class="partial" hidden><input type="checkbox"> 누락분을 남기고 부분 반납</label></fieldset>').join('')+
    '<footer><button>촬영으로</button><button type="button" class="secondary" id="back">스캔으로</button></footer></form>';
  const form=document.getElementById('verify');
  const fields=[...form.querySelectorAll('fieldset')];
  const entries=sortedPicks();
  fields.forEach((field,i)=>field.oninput=event=>{
    if(kind!=='return'||!event.target.matches('.qty'))return;
    const shortages=[...field.querySelectorAll('.qty')].flatMap((input,j)=>input.value!==''&&input.validity.valid&&input.valueAsNumber<entries[i].kit[j].qty?[entries[i].kit[j].name+' '+(entries[i].kit[j].qty-input.valueAsNumber)+'개']:[]);
    const partial=field.querySelector('.partial');
    partial.hidden=!shortages.length;
    partial.firstElementChild.checked=false;
    partial.firstElementChild.required=!!shortages.length;
    const message=shortages.length?'미반납 · '+shortages.join(', '):'';
    field.querySelector('.shortage').textContent=message;
    if(message)say(message);
  });
  document.getElementById('back').onclick=scanner;
  form.onsubmit=event=>{
    event.preventDefault();
    transaction={id:crypto.randomUUID(),kind,items:entries.map((a,i)=>({id:a.id,stamp:a.stamp,counts:[...fields[i].querySelectorAll('.qty')].map(input=>input.valueAsNumber),status:fields[i].querySelector('.condition')?.value,partial:fields[i].querySelector('.partial input').checked}))};
    capture();
  };
}
async function capture() {
  showStep(4,(kind==='out'?'대여':'반납')+' · 촬영');
  notice('');
  content.innerHTML='<h2>작업자와 공도구가 함께 나오도록 촬영해 주세요</h2><div class="tool-viewfinder"><video playsinline muted></video><div class="tool-scan-frame portrait" aria-hidden="true"></div><p id="photo-state" role="status">전면 카메라 연결 중</p></div><footer><button id="take" disabled>촬영 시작</button><button class="secondary" id="back">확인으로</button></footer>';
  document.getElementById('back').onclick=check;
  try{
    const video=await camera('user');
    if(!video)return;
    const run=cameraRun;
    const take=document.getElementById('take');
    const photoState=document.getElementById('photo-state');
    photoState.textContent='촬영 준비 · 작업자와 공구를 화면 안에 맞춰주세요';
    take.disabled=false;
    take.onclick=async()=>{
      take.disabled=true;
      say('한 걸음 물러나 주세요. 하나, 둘, 셋.');
      for(let n=3;n>0;n--){photoState.textContent=n+'초 뒤 촬영합니다';await new Promise(resolve=>setTimeout(resolve,1000));if(run!==cameraRun)return;}
      if(!video.videoWidth){take.disabled=false;return notice('카메라 화면이 준비되면 다시 촬영해 주세요.');}
      photo=await new Promise(resolve=>canvasFrame(video).toBlob(resolve,'image/jpeg',0.85));
      if(run!==cameraRun)return;
      stopCamera();
      if(!photo)return capture();
      confirmPhoto();
    };
  }catch(error){
    const state=document.getElementById('photo-state');
    if(!state)return;
    state.textContent='전면 카메라 연결 실패 · 권한을 확인해 주세요';
    notice(error.message);
  }
}
function confirmPhoto(){
  notice('');
  const preview=URL.createObjectURL(photo);
  content.innerHTML='<h2>사진과 처리 내용을 확인하세요</h2><img id="preview" alt="촬영한 증빙 사진"><p>'+picks.size+'개 · '+esc([...picks.values()].map(a=>a.name).join(', '))+'</p><footer><button id="submit">'+(kind==='out'?'반출 확정':transaction.items.some(a=>a.partial)?'부분 반납 확정':'반납 확정')+'</button><button class="secondary" id="retake">다시 찍기</button></footer>';
  const img=document.getElementById('preview');
  img.onload=img.onerror=()=>URL.revokeObjectURL(preview);img.src=preview;
  const retake=document.getElementById('retake');
  const submit=document.getElementById('submit');
  retake.onclick=()=>{transaction.id=crypto.randomUUID();capture();};
  submit.onclick=async()=>{
    submit.disabled=retake.disabled=true;
    notice('사진과 거래 기록을 저장하는 중…');
    const form=new FormData();
    form.set('transaction',JSON.stringify(transaction));form.set('photo',photo,'evidence.jpg');
    try{
      const result=await api('commit',{method:'POST',body:form});
      showStep(4,'처리 완료');
      const title=kind==='out'?'반출 완료':result.partial?'부분 반납 접수':'반납 완료';
      content.innerHTML='<h2>'+title+'</h2><p id="sms-result" role="status"></p><button id="exit">처음으로</button>';
      const smsResult=document.getElementById('sms-result');
      void observeSms(smsResult,transaction.id,card,result.sms);
      document.getElementById('exit').onclick=home;
      notice(''); say(title);
      card=person=tools=kind=photo=transaction=null;picks.clear();
    }catch(error){submit.disabled=false;notice(error.message+' · 같은 거래를 다시 시도할 수 있습니다.');}
  };
}
async function observeSms(target,id,token,states) {
  const pending = value => ['발송 요청','발송 대기','발송 중'].includes(value);
  const show = () => { target.textContent='문자 · 작업자 '+states[0]+' / 관리자 '+states[1]; };
  show();
  for (let attempt=0;attempt<5 && states.some(pending);attempt++) {
    await new Promise(resolve=>setTimeout(resolve,1800));
    if(!target.isConnected)return;
    try {
      const latest=await api('sms?id='+encodeURIComponent(id),{headers:{Authorization:'Bearer '+token}});
      if(!target.isConnected)return;
      states=states.map((state,i)=>pending(state)&&latest.sms?.[i]?latest.sms[i]:state);
      show();
    } catch { return; }
  }
}
addEventListener('pagehide',()=>{reader?.abort();stopCamera();});
function readCardLink() {
  const params = new URLSearchParams(location.hash.slice(1));
  if (!params.has('card')) return;
  const token = cardFromUrl(location.href);
  history.replaceState(history.state, '', location.pathname + location.search);
  if (!waitingForCard) {
    notice('현재 작업을 마치고 처음 화면에서 다시 카드를 대주세요.');
    return;
  }
  if (!token) {
    notice('카드 주소에 올바른 인증값이 없습니다. 관리자에게 카드 주소를 확인해 달라고 요청하세요.');
    return;
  }
  reader?.abort();
  void authenticateCard(token);
}
addEventListener('hashchange', readCardLink);
home();
readCardLink();
