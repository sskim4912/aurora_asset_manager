const byId = id => document.getElementById(id);
const form = byId('worker-form');
const phoneField = form.elements.phone;
const companyField = form.elements.company;
const birthField = form.elements.birthDatePrefix;
function setNfcStage(phase, text) {
  byId('nfc-stage').dataset.phase = phase;
  byId('nfc-stage-text').textContent = text;
}
const saveButton = byId('save-worker');
const digits = value => value.replace(/\D/g, '');
function formatPhone(value) {
  const number = digits(value);
  if (number.length <= 3) return number;
  const end = number.length > 10 ? 7 : 6;
  return [number.slice(0,3),number.slice(3,end),number.slice(end)].filter(Boolean).join('-');
}
function formatBirthDate(value) {
  return (digits(value).slice(0,6).match(/.{1,2}/g) || []).join('-');
}
const directory = byId('workers');
const editor = byId('edit-worker');
const registration = byId('register');
const editStatus = byId('edit-status');
let workerFilter = 'all';
let workerPage = 1;
const workerSort = {key:'',direction:1};
const workersPerPage = 10;
const issued = byId('issued');
const statusLine = byId('status');
const write = byId('write');
let workers = [];
let editing = '';
let busy = false;
let issuingId = '';
let nfcOperation;
const cardStatus = byId('card-status');
const canUseNfc = window.isSecureContext && 'NDEFReader' in window;

async function request(operation) {
  const options = operation
    ? {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(operation)}
    : {cache:'no-store'};
  const response = await fetch('/api/tools/workers', options);
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.error || '작업자 정보를 불러올 수 없습니다.');
    error.status = response.status;
    throw error;
  }
  return data;
}
function action(label, listener) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'secondary';
  button.textContent = label;
  button.onclick = listener;
  return button;
}
function showWorkers() {
  const query = byId('filter').value.trim().toLowerCase();
  directory.replaceChildren();
  const filtered = workers.filter(worker => {
    const matchesQuery = worker.name.toLowerCase().includes(query)
      || (worker.company || '').toLowerCase().includes(query)
      || (digits(query) && worker.phone.includes(digits(query)));
    return matchesQuery && (workerFilter === 'all' || worker.active === (workerFilter === 'active'));
  });
  const pageCount = Math.max(1, Math.ceil(filtered.length / workersPerPage));
  workerPage = Math.min(workerPage,pageCount);
  const start = (workerPage - 1) * workersPerPage;
  byId('worker-pages').hidden = pageCount === 1;
  byId('workers-prev').disabled = workerPage === 1;
  byId('workers-next').disabled = workerPage === pageCount;
  byId('workers-page-label').textContent = workerPage + ' / ' + pageCount;
  const sorted = ToolListSort.sort(filtered,workerSort,(worker,key)=>key==='active'?Number(worker.active):worker[key]);
  for (const worker of sorted.slice(start,start + workersPerPage)) {
    const row = document.createElement('tr');
    row.dataset.workerId = worker.id;
    row.insertCell().textContent = worker.name;
    row.insertCell().textContent = worker.company || '미등록';
    row.insertCell().textContent = formatPhone(worker.phone);
    const badge = document.createElement('span');
    badge.className = 'tool-badge' + (worker.active ? ' ready' : '');
    badge.textContent = worker.active ? '카드 발급됨' : '활성 카드 없음';
    row.insertCell().append(badge);
    const actions = document.createElement('div');
    actions.className = 'tool-actions';
    row.insertCell().append(actions);
    actions.append(action('수정', () => {
      if (busy) return;
      editing = worker.id;
      saveButton.textContent = '변경사항 저장';
      byId('form-heading').textContent = worker.name + ' 정보 수정';
      byId('edit-card-status').textContent = worker.active ? 'NFC 카드 발급됨' : 'NFC 카드 미발급';
      byId('edit-card-status').hidden = false;
      byId('new-worker').hidden = true;
      byId('cancel-edit').hidden = false;
      statusLine.textContent = '';
      editStatus.textContent = '';
      editStatus.hidden = false;
      registrationWasExpanded = !form.hidden;
      editor.append(registration);
      setFormExpanded(true);
      formToggle.hidden = true;
      if (!editor.open) editor.showModal();
      form.elements.name.value = worker.name;
      phoneField.value = formatPhone(worker.phone);
      companyField.value = worker.company || '';
      birthField.value = formatBirthDate(worker.birthDatePrefix || '');
      form.elements.name.focus();
    }));
    actions.append(action(worker.active ? '재발급' : '카드 발급', () => {
      if (issuingId) {
        cardStatus.textContent = '진행 중인 카드 발급을 완료하거나 닫아 주세요.';
        issued.scrollIntoView({block:'nearest'});
        return;
      }
      if (worker.active && !confirm('새 카드 확인을 마치면 기존 카드가 정지됩니다. 재발급할까요?')) return;
      void save({action:'issue', id:worker.id});
    }));
    if (worker.active) actions.append(action('카드 정지', () => {
      if (confirm('이 카드로 로그인할 수 없게 됩니다. 정지할까요?')) void save({action:'revoke', id:worker.id});
    }));
    directory.append(row);
  }
  if (!directory.children.length) {
    const cell = directory.insertRow().insertCell();
    cell.colSpan = 5;
    cell.textContent = '표시할 작업자가 없습니다.';
  }
}
async function loadWorkers() {
  const result = await request();
  workers = result.workers;
  showWorkers();
  byId('register').hidden = false;
  byId('directory').hidden = false;
  byId('sms').hidden = false;
  byId('sms').classList.toggle('ready',result.smsReady);
  byId('sms').textContent = result.smsReady ? '문자 발송 설정이 등록되어 있습니다.' : '문자 발송에 필요한 솔라피 설정 또는 관리자 번호가 비어 있습니다.';
}
const formToggle = byId('toggle-worker-form');
let registrationWasExpanded = true;
function setFormExpanded(expanded) {
  form.hidden = !expanded;
  formToggle.setAttribute('aria-expanded',String(expanded));
  formToggle.textContent = expanded ? '접기' : '펼치기';
}
formToggle.onclick = () => setFormExpanded(form.hidden);
function resetForm() {
  if (editor.open) {
    editor.close();
    setFormExpanded(registrationWasExpanded);
  }
  byId('registration-home').after(registration);
  formToggle.hidden = false;
  editStatus.hidden = true;
  editStatus.textContent = '';
  form.reset();
  saveButton.textContent = '저장하고 NFC 등록';
  editing = '';
  byId('edit-card-status').hidden = true;
  byId('new-worker').hidden = false;
  byId('cancel-edit').hidden = true;
  byId('form-heading').textContent = '작업자 등록';
}
async function save(operation) {
  if (busy || (nfcOperation && operation.action !== 'confirm')) return;
  busy = true;
  saveButton.disabled = true;
  (editing ? editStatus : statusLine).textContent = '저장 중…';
  try {
    const result = await request(operation);
    if (result.worker) {
      const index = workers.findIndex(worker => worker.id === result.id);
      if (index < 0) workers.push(result.worker);
      else workers[index] = result.worker;
      if (operation.action === 'save') {
        byId('filter').value = '';
        setWorkerFilter('all');
      }
      showWorkers();
    } else if (operation.action === 'confirm') {
      await loadWorkers();
    }
    if (result.cardUrl) {
      issuingId = result.id;
      const worker = workers.find(worker => worker.id === issuingId);
      byId('card-worker').textContent = [worker.name,worker.company,formatPhone(worker.phone)].filter(Boolean).join(' · ');
      byId('preview-worker').textContent = worker.name;
      byId('issue-state').textContent = worker.active ? '새 카드 확인 대기 · 기존 카드 사용 중' : '미발급 · 카드 확인 대기';
      cardStatus.textContent = '';
      setNfcStage('prepare','빈 NFC 카드 한 장을 준비해 주세요');
      byId('card-url').type = 'password';
      byId('read-url').value = '';
      byId('card-url').value = result.cardUrl;
      issued.hidden = false;
      registration.hidden = byId('directory').hidden = true;
      byId('card-url').focus();
    }
    if (operation.action === 'save') {
      resetForm();
      if (operation.id) focusWorker(operation.id);
    }
    if (operation.action === 'confirm') {
      closeIssue();
      statusLine.textContent = '카드 발급을 완료했습니다. 작업자 화면에서 사용할 수 있습니다.';
    } else if (result.cardUrl) {
      statusLine.textContent = '';
    } else {
      statusLine.textContent = operation.action === 'save'
        ? operation.id ? '작업자 정보를 수정했습니다.' : '작업자를 저장했습니다. 목록에서 카드 발급을 누르세요.'
        : '카드 상태를 저장했습니다.';
    }
  } catch (error) {
    if (operation.action === 'save' && error.status === 409) {
      try {
        await loadWorkers();
        if (showDuplicate(operation.phone,operation.id)) return;
      } catch {
        // Show the original save error if refreshing the directory also fails.
      }
    }
    if (operation.action === 'confirm' && issuingId) setNfcStage('prepare','발급 확인을 다시 시도해 주세요');
    (operation.action === 'confirm' && issuingId ? cardStatus : editing ? editStatus : statusLine).textContent = error.message;
  } finally {
    busy = false;
    saveButton.disabled = false;
  }
}
function focusWorker(id) {
  const row = [...directory.children].find(item => item.dataset.workerId === id);
  row?.querySelector('button')?.focus();
}
byId('cancel-edit').onclick = () => {
  if (busy) return;
  const id = editing;
  resetForm();
  statusLine.textContent = '';
  focusWorker(id);
};
function showDuplicate(phone, id) {
  const worker = workers.find(worker => worker.id !== id && worker.phone === phone);
  if (!worker) return false;
  if (id) {
    editStatus.textContent = '이 번호는 ' + worker.name + ' 작업자에게 등록되어 있습니다.';
    phoneField.focus();
    return true;
  }
  byId('filter').value = formatPhone(phone);
  setWorkerFilter('all');
  showWorkers();
  statusLine.textContent = '이미 등록된 전화번호입니다. 아래 작업자 목록에서 카드를 관리하세요.';
  byId('directory').scrollIntoView({block:'nearest'});
  return true;
}
form.onsubmit = event => {
  event.preventDefault();
  if (busy) return;
  const phone = digits(phoneField.value);
  const name = form.elements.name.value.trim();
  if (!name || !/^(?:010[0-9]{8}|01[16789][0-9]{7,8})$/.test(phone)) {
    (editing ? editStatus : statusLine).textContent = '작업자 이름과 휴대전화 번호를 확인해 주세요.';
    return;
  }
  if (showDuplicate(phone, editing)) return;
  if (!editing && issuingId) {
    cardStatus.textContent = '진행 중인 카드 발급을 완료하거나 닫아 주세요.';
    issued.scrollIntoView({block:'nearest'});
    return;
  }
  void save({action:'save', id:editing, name, phone, company:companyField.value.trim(),
    birthDatePrefix:digits(birthField.value), issueCard:!editing});
};
phoneField.oninput = () => { phoneField.value = formatPhone(phoneField.value); };
birthField.oninput = () => { birthField.value = formatBirthDate(birthField.value); };
byId('new-worker').onclick = () => {
  if (busy) return;
  resetForm();
  byId('filter').value = '';
  setWorkerFilter('all');
  showWorkers();
  statusLine.textContent = '';
  form.elements.name.focus();
};
editor.oncancel = event => {
  event.preventDefault();
  byId('cancel-edit').click();
};
function setWorkerFilter(filter) {
  workerFilter = filter;
  workerPage = 1;
  for (const button of byId('worker-filters').querySelectorAll('button')) {
    button.setAttribute('aria-pressed',String(button.dataset.filter === filter));
  }
}
for (const button of byId('worker-filters').querySelectorAll('button')) {
  button.onclick = () => {
    setWorkerFilter(button.dataset.filter);
    showWorkers();
  };
}
byId('filter').oninput = () => {
  workerPage = 1;
  showWorkers();
};
ToolListSort.bind(byId('worker-sort-head'),workerSort,()=>{
  workerPage=1;
  showWorkers();
});
byId('workers-prev').onclick = () => { workerPage--; showWorkers(); };
byId('workers-next').onclick = () => { workerPage++; showWorkers(); };
byId('copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText(byId('card-url').value);
    setNfcStage('prepare','NFC Tools에서 쓰기를 누른 뒤 빈 카드를 대주세요');
    cardStatus.textContent = '주소를 복사했습니다. 쓰기 후 NFC Tools에서 다시 읽어 확인해 주세요.';
  } catch {
    byId('card-url').type = 'text';
    byId('card-url').select();
    cardStatus.textContent = '선택된 주소를 직접 복사해 주세요.';
  }
};
function closeIssue() {
  nfcOperation?.abort();
  issuingId = '';
  byId('card-url').value = '';
  byId('read-url').value = '';
  issued.hidden = true;
  registration.hidden = byId('directory').hidden = false;
}
byId('hide').onclick = () => {
  if (!busy && confirm('발급 화면을 닫으면 다시 발급을 시작해야 합니다. 닫을까요?')) closeIssue();
};

function confirmRead(value) {
  if (value.trim() !== byId('card-url').value) {
    setNfcStage('prepare','기록한 카드를 다시 읽어 주세요');
    cardStatus.textContent = '이 작업자에게 발급 중인 주소와 다릅니다. 방금 기록한 카드를 다시 읽어 주세요.';
    return;
  }
  const card = new URLSearchParams(new URL(value.trim()).hash.slice(1)).get('card');
  setNfcStage('reading','카드 주소 확인 중…');
  void save({action:'confirm', id:issuingId, card});
}
byId('read-form').onsubmit = event => {
  event.preventDefault();
  if (!nfcOperation) confirmRead(byId('read-url').value);
};

const read = byId('read');
function selectGuide(android) {
  byId('guide-android').setAttribute('aria-pressed',String(android));
  byId('guide-iphone').setAttribute('aria-pressed',String(!android));
  write.hidden = read.hidden = !android || !canUseNfc;
  byId('read-form').hidden = android;
  byId('copy').hidden = android;
  byId('write-help').textContent = android
    ? canUseNfc ? '쓰기 버튼을 누르고 휴대폰 뒷면에 빈 NFC 카드를 대세요.'
      : '웹 쓰기는 NFC를 지원하는 Android 기기의 Chrome에서 사용할 수 있습니다.'
    : '주소 복사 후 NFC Tools에서 쓰기 → 기록 추가하기 → 사용자 정의 URL → 쓰기를 누르고 빈 카드를 대세요.';
  byId('read-help').textContent = android
    ? '카드를 잠시 떼었다가 다시 읽기 버튼을 누르고 같은 카드를 대세요.'
    : 'NFC Tools의 읽기에서 카드 URL을 복사해 아래에 붙여넣으세요.';
}
byId('guide-android').onclick = () => selectGuide(true);
byId('guide-iphone').onclick = () => selectGuide(false);
selectGuide(canUseNfc);
async function useNfc(mode) {
  if (busy || nfcOperation || !issuingId) return;
  const controller = new AbortController();
  const {signal} = controller;
  nfcOperation = controller;
  write.disabled = read.disabled = true;
  const timeout = setTimeout(() => controller.abort(), 25000);
  try {
    const reader = new NDEFReader();
    if (mode === 'write') {
      setNfcStage('writing','쓰기 대기 · 빈 카드를 휴대폰에 대주세요');
      cardStatus.textContent = '쓰기 준비 완료. 빈 NFC 카드를 휴대폰에 대주세요.';
      await reader.write({records:[{recordType:'url', data:byId('card-url').value}]}, {overwrite:false, signal});
      setNfcStage('written','쓰기 완료 · 카드를 떼고 다시 읽기를 눌러 주세요');
      cardStatus.textContent = '기록했습니다. 카드를 떼었다가 다시 읽어 주세요.';
    } else {
      setNfcStage('reading','다시 읽기 대기 · 같은 카드를 대주세요');
      cardStatus.textContent = '읽기 준비 완료. 방금 기록한 카드를 대주세요.';
      const value = await new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), {once:true});
        reader.onreadingerror = () => reject(new Error('카드 읽기 오류'));
        reader.onreading = event => {
          const record = event.message.records.find(item => item.recordType === 'url');
          resolve(record?.data ? new TextDecoder().decode(record.data) : '');
        };
        reader.scan({signal}).catch(reject);
      });
      if (!signal.aborted) confirmRead(value);
    }
  } catch (error) {
    if (!issuingId) return;
    setNfcStage('prepare','카드 확인 필요 · 다시 시도해 주세요');
    cardStatus.textContent = error.name === 'NotAllowedError'
      ? 'Chrome의 NFC 권한과 기기의 NFC 설정을 확인해 주세요.'
      : signal.aborted ? '카드 인식 시간이 지났습니다. 다시 시도해 주세요.'
      : mode === 'write' ? '기록할 수 없습니다. 잠겨 있거나 이미 기록된 카드라면 쓰기 가능한 빈 NDEF 카드로 다시 시도해 주세요.'
      : '카드에 기록된 주소를 읽을 수 없습니다. 다시 시도해 주세요.';
  } finally {
    clearTimeout(timeout);
    controller.abort();
    nfcOperation = undefined;
    write.disabled = read.disabled = false;
  }
}
write.onclick = () => void useNfc('write');
read.onclick = () => void useNfc('read');
loadWorkers().catch(error => { statusLine.textContent = error.message; });
