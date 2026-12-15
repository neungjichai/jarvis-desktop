// 일정 창 (UI-007) — 목록은 main이 받아 둔 일정을 그대로 보여주고, 추가·수정·삭제는 main에 요청한다.
(() => {
  const api = window.jarvisCalendar;
  const $ = (id) => document.getElementById(id);
  const WEEK = '일월화수목금토';
  const pad = (n) => String(n).padStart(2, '0');
  const dateStr = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const timeStr = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const fromStr = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };

  let editing = null; // 수정 중인 일정. null이면 추가
  let opened = null; // 수정 창을 열었을 때의 입력칸 내용. 사용자가 무엇을 바꿨는지 비교한다
  let newId = ''; // 추가 창을 열 때마다 하나. 저장을 다시 눌러도 같은 ID라 중복 등록되지 않는다
  let busy = false;
  let readOnly = false; // iCal 주소로 연결: 보기만
  let lastDrawn = '';
  let gap = 60; // 시작과 끝의 간격(분). 시작을 옮기면 끝도 같이 옮긴다

  // ---------- 알림 ----------
  let toastTimer = null;
  function toast(text, isError = false) {
    const el = $('toast');
    el.textContent = text;
    el.classList.toggle('error', isError);
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), isError ? 4000 : 1600);
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text; // HTML로 그리지 않는다
    return node;
  }

  function button(text, onClick, className = '') {
    const b = el('button', `btn ${className}`.trim(), text);
    b.type = 'button';
    b.addEventListener('click', onClick);
    return b;
  }

  // ---------- 목록 ----------
  function dayTitle(s) {
    const today = new Date();
    const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
    const d = fromStr(s);
    const name = { [dateStr(today)]: '오늘 · ', [dateStr(tomorrow)]: '내일 · ' }[s] || '';
    return `${name}${d.getMonth() + 1}월 ${d.getDate()}일 (${WEEK[d.getDay()]})`;
  }

  const shortDate = (s) => `${Number(s.slice(5, 7))}/${Number(s.slice(8))}`;

  function timeText(e) {
    const many = e.startDate !== e.endDate;
    if (e.allDay) return many ? `${shortDate(e.startDate)}~${shortDate(e.endDate)}\n하루 종일` : '하루 종일';
    return many
      ? `${shortDate(e.startDate)} ${e.startTime}\n~${shortDate(e.endDate)} ${e.endTime}`
      : `${e.startTime}~${e.endTime}`;
  }

  function eventRow(e) {
    const row = el('div', 'event');
    const time = el('div', 'event-time');
    timeText(e).split('\n').forEach((line) => time.append(el('div', '', line)));
    const body = el('div', 'event-body');
    body.append(el('div', 'event-title', e.title || '(제목 없음)'));
    if (e.location) body.append(el('div', 'event-place', e.location));
    const actions = el('div', 'event-actions');
    if (e.hasMeeting) actions.append(button('회의 참석', () => api.join(e.id), 'primary'));
    if (e.editable) {
      actions.append(button('수정', () => openEditor(e)), button('삭제', () => removeEvent(e), 'danger'));
    }
    if (e.hasLink) actions.append(button('구글에서 열기', () => api.openInGoogle(e.id)));
    for (const b of actions.children) b.dataset.key = `${e.id}|${b.textContent}`;
    body.append(actions);
    row.append(time, body);
    return row;
  }

  async function render() {
    const data = await api.load();
    if (!data) return;
    const { status, events } = data;
    $('disconnected').classList.toggle('hidden', status.connected);
    if (!status.connected) {
      $('disconnected-text').textContent = status.needsReauth
        ? '구글 캘린더 연결이 만료됐어요. 다시 연결해 주세요.'
        : '구글 캘린더를 연결하면 일정이 여기에 나와요.';
    }
    readOnly = status.readOnly;
    $('add').disabled = !status.connected;
    $('add').textContent = readOnly ? '구글에서 추가' : '+ 일정 추가';
    $('refresh').disabled = !status.connected || busy;
    const synced = status.lastSyncAt ? ` · ${timeStr(new Date(status.lastSyncAt))}에 동기화` : '';
    $('sub').textContent = `${status.calendarName || '구글 캘린더'}${readOnly ? ' · 보기 전용' : ''}${synced}`;
    $('notice').textContent = status.error ? `동기화하지 못했어요. ${status.error}` : '';
    $('notice').classList.toggle('hidden', !status.error);

    // 바뀐 것이 없으면 다시 그리지 않는다 (키보드 포커스·스크롤 유지)
    const today = dateStr(new Date());
    const drawn = JSON.stringify([today, status.connected, Boolean(status.lastSyncAt), events]);
    if (drawn === lastDrawn) return;
    lastDrawn = drawn;
    const groups = new Map();
    for (const e of events) {
      const key = e.startDate < today ? today : e.startDate; // 전부터 이어지는 일정은 오늘에
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(e);
    }
    const cards = [...groups].map(([day, list]) => {
      const card = el('section', 'card');
      card.append(el('h2', '', dayTitle(day)), ...list.map(eventRow));
      return card;
    });
    if (status.connected && !cards.length) {
      const card = el('section', 'card empty');
      card.append(el('p', '', status.lastSyncAt ? `앞으로 ${status.syncDays}일 동안 일정이 없어요.` : '일정을 불러오는 중이에요…'));
      cards.push(card);
    }
    const focused = document.activeElement && document.activeElement.dataset.key;
    $('list').replaceChildren(...cards);
    const again = focused && [...document.querySelectorAll('#list button')].find((b) => b.dataset.key === focused);
    if (again) again.focus();
  }

  /** 요청하는 동안 버튼을 막아 두 번 보내지 않게 한다 */
  async function run(fn) {
    if (busy) return null;
    busy = true;
    $('save').disabled = true;
    $('cancel').disabled = true; // 저장하는 중에 닫고 다른 일정을 열면 결과가 엉뚱한 창에 반영된다
    $('refresh').disabled = true;
    try {
      return await fn();
    } catch {
      return { ok: false, error: '요청을 처리하지 못했어요. 잠시 후 다시 시도해 주세요.' };
    } finally {
      busy = false;
      $('save').disabled = false;
      $('cancel').disabled = false;
      render();
    }
  }

  async function removeEvent(e) {
    const what = e.recurring ? '이 날짜의 일정만' : '이 일정을';
    if (!window.confirm(`"${e.title || '(제목 없음)'}"\n${what} 구글 캘린더에서 삭제할까요?`)) return;
    const r = await run(() => api.remove(e.id, e.version));
    if (r) toast(r.ok ? '삭제했어요' : r.error, !r.ok);
  }

  // ---------- 추가·수정 ----------
  const FIELDS = { startDate: 'f-start-date', startTime: 'f-start-time', endDate: 'f-end-date', endTime: 'f-end-time' };

  function readForm() {
    const form = { title: $('f-title').value, location: $('f-location').value, allDay: $('f-allday').checked };
    for (const [key, id] of Object.entries(FIELDS)) form[key] = $(id).value;
    return form;
  }

  /** 입력칸의 날짜+시각 → Date. 비어 있으면 null */
  function readAt(dateId, timeId) {
    if (!$(dateId).value) return null;
    const d = fromStr($(dateId).value);
    if (!$('f-allday').checked) {
      if (!$(timeId).value) return null;
      const [h, m] = $(timeId).value.split(':').map(Number);
      d.setHours(h, m);
    }
    return d;
  }

  function updateGap() {
    const s = readAt('f-start-date', 'f-start-time');
    const e = readAt('f-end-date', 'f-end-time');
    if (s && e && e >= s) gap = Math.round((e - s) / 60_000);
  }

  function showTimes() {
    const allDay = $('f-allday').checked;
    for (const id of ['f-start-time', 'f-end-time']) $(id).classList.toggle('hidden', allDay);
  }

  function openEditor(e) {
    editing = e;
    const next = new Date();
    next.setHours(next.getHours() + 1, 0, 0, 0);
    const end = new Date(next.getTime() + 3_600_000);
    const v = e || {
      title: '', location: '', allDay: false,
      startDate: dateStr(next), startTime: timeStr(next), endDate: dateStr(end), endTime: timeStr(end),
    };
    $('editor-title').textContent = e ? '일정 수정' : '일정 추가';
    $('editor-hint').textContent = '반복 일정이에요. 이 날짜의 일정만 바뀌어요.';
    $('editor-hint').classList.toggle('hidden', !(e && e.recurring));
    $('f-title').value = v.title;
    $('f-location').value = v.location;
    $('f-allday').checked = v.allDay;
    for (const [key, id] of Object.entries(FIELDS)) $(id).value = v[key];
    if (v.allDay) { // 종일을 끄면 바로 쓸 수 있게 시각을 채워 둔다
      $('f-start-time').value = '09:00';
      $('f-end-time').value = '10:00';
    }
    $('form-error').textContent = '';
    showTimes();
    updateGap();
    opened = readForm();
    if (!e) newId = `hj${[...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
    if (!$('editor').open) $('editor').showModal();
    $('f-title').focus();
  }

  /** 다른 곳에서 먼저 바뀐 일정: 새 내용을 채우되 사용자가 고친 칸은 남겨 둔다 */
  async function reopenWithLatest(id, form, before) {
    const { events } = await api.load();
    const latest = events.find((x) => x.id === id);
    if (!latest || !latest.editable) return false;
    openEditor(latest);
    if (form.title !== before.title) $('f-title').value = form.title;
    if (form.location !== before.location) $('f-location').value = form.location;
    const timeKeys = ['allDay', ...Object.keys(FIELDS)];
    if (timeKeys.some((k) => form[k] !== before[k])) {
      $('f-allday').checked = form.allDay;
      for (const [key, inputId] of Object.entries(FIELDS)) $(inputId).value = form[key];
      showTimes();
      updateGap();
    }
    return true;
  }

  $('f-allday').addEventListener('change', () => {
    // 22:00~다음 날 00:00을 종일로 바꾸면 이틀이 아니라 하루로
    const [s, e] = [$('f-start-date').value, $('f-end-date').value];
    if ($('f-allday').checked && s && e > s && $('f-end-time').value === '00:00') {
      const d = fromStr(e);
      d.setDate(d.getDate() - 1);
      $('f-end-date').value = dateStr(d);
      $('f-end-time').value = '23:59';
    }
    showTimes();
    updateGap();
  });
  for (const id of ['f-start-date', 'f-start-time']) {
    $(id).addEventListener('change', () => {
      const s = readAt('f-start-date', 'f-start-time');
      if (!s) return;
      const e = new Date(s.getTime() + gap * 60_000);
      $('f-end-date').value = dateStr(e);
      if (!$('f-allday').checked) $('f-end-time').value = timeStr(e);
    });
  }
  for (const id of ['f-end-date', 'f-end-time']) $(id).addEventListener('change', updateGap);

  $('form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const form = readForm();
    const target = editing;
    const before = opened;
    $('form-error').textContent = '';
    const r = await run(() => (target
      ? api.update(target.id, form, { form: before, version: target.version })
      : api.create({ ...form, id: newId })));
    if (!r) return;
    if (r.ok) {
      $('editor').close();
      toast(target ? '수정했어요' : r.value && !r.value.listed ? '추가했어요. 목록에는 오늘부터 90일 안의 일정만 나와요' : '추가했어요');
    } else if ($('editor').open && target && ['conflict', 'gone'].includes(r.code)) {
      if (await reopenWithLatest(target.id, form, before)) $('form-error').textContent = r.error;
      else { $('editor').close(); toast(r.error, true); }
    } else if ($('editor').open) {
      $('form-error').textContent = r.error;
    } else {
      toast(r.error, true);
    }
  });

  $('cancel').addEventListener('click', () => $('editor').close());
  $('editor').addEventListener('cancel', (e) => { if (busy) e.preventDefault(); }); // Esc
  $('add').addEventListener('click', () => (readOnly ? api.addInGoogle() : openEditor(null)));
  $('open-settings').addEventListener('click', () => api.openSettings());
  $('refresh').addEventListener('click', async () => {
    const r = await run(() => api.refresh());
    if (r && r.ok) toast('새로 불러왔어요'); // 실패는 위쪽 안내에 나온다
  });

  // ---------- 시작 ----------
  api.onChanged(render);
  render();
})();
