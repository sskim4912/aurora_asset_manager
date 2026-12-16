const byId = id => document.getElementById(id);
const form = byId('worker-form');
const directory = byId('workers');
const issued = byId('issued');
const statusLine = byId('status');
const write = byId('write');
let workers = [];
let editing = '';
let busy = false;

async function request(operation) {
  const options = operation
    ? {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(operation)}
    : {cache:'no-store'};
  const response = await fetch('/api/tools/workers', options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '작업자 정보를 불러올 수 없습니다.');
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
  for (const worker of workers) {
    if (!worker.name.toLowerCase().includes(query) && !worker.phone.includes(query)) continue;
    const row = document.createElement('li');
    const name = document.createElement('strong');
    name.textContent = worker.name;
    row.append(name, ' · ' + worker.phone + (worker.active ? ' · 카드 발급됨' : ' · 활성 카드 없음'), document.createElement('br'));
    row.append(action('수정', () => {
      editing = worker.id;
      byId('form-heading').textContent = '작업자 수정';
      form.elements.name.value = worker.name;
      form.elements.phone.value = worker.phone;
      form.elements.name.focus();
    }));
    row.append(action(worker.active ? '재발급' : '카드 발급', () => {
      if (worker.active && !confirm('재발급하면 기존 카드는 즉시 정지됩니다. 재발급할까요?')) return;
      void save({action:'issue', id:worker.id});
    }));
    if (worker.active) row.append(action('카드 정지', () => {
      if (confirm('이 카드로 로그인할 수 없게 됩니다. 정지할까요?')) void save({action:'revoke', id:worker.id});
    }));
    directory.append(row);
  }
  if (!directory.children.length) directory.textContent = '표시할 작업자가 없습니다.';
}
async function loadWorkers() {
  const result = await request();
  workers = result.workers;
  showWorkers();
  byId('register').hidden = false;
  byId('directory').hidden = false;
  byId('sms').textContent = result.smsReady ? '문자 발송 설정이 등록되어 있습니다.' : '문자 발송에 필요한 솔라피 설정 또는 관리자 번호가 비어 있습니다.';
}
function resetForm() {
  form.reset();
  editing = '';
  byId('form-heading').textContent = '작업자 등록';
}
async function save(operation) {
  if (busy) return;
  busy = true;
  statusLine.textContent = '저장 중…';
  try {
    const result = await request(operation);
    if (result.cardUrl) {
      byId('card-url').value = result.cardUrl;
      issued.hidden = false;
      byId('card-url').focus();
    }
    if (operation.action === 'save') resetForm();
    statusLine.textContent = operation.action === 'save' ? '작업자를 저장했습니다. 목록에서 카드 발급을 누르세요.' : '카드 상태를 저장했습니다.';
    await loadWorkers();
  } catch (error) {
    statusLine.textContent = error.message;
  } finally {
    busy = false;
  }
}
form.onsubmit = event => {
  event.preventDefault();
  void save({action:'save', id:editing, name:form.elements.name.value, phone:form.elements.phone.value});
};
byId('reset').onclick = resetForm;
byId('filter').oninput = showWorkers;
byId('copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText(byId('card-url').value);
    statusLine.textContent = '카드 주소를 복사했습니다.';
  } catch {
    byId('card-url').select();
    statusLine.textContent = '선택된 주소를 직접 복사해 주세요.';
  }
};
byId('hide').onclick = () => {
  byId('card-url').value = '';
  issued.hidden = true;
};
write.hidden = !window.NDEFReader;
write.onclick = async () => {
  write.disabled = true;
  try {
    statusLine.textContent = '빈 NFC 카드를 대주세요.';
    await new NDEFReader().write({records:[{recordType:'url', data:byId('card-url').value}]}, {overwrite:false});
    statusLine.textContent = '기록했습니다. 키오스크에서 작업자 이름을 확인해 주세요.';
  } catch {
    statusLine.textContent = '카드를 쓰지 못했습니다. 빈 카드인지 확인하고 다시 시도하세요.';
  } finally {
    write.disabled = false;
  }
};
loadWorkers().catch(error => { statusLine.textContent = error.message; });
