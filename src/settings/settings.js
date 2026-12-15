// 설정 창 (UI-006) — 값을 바꾸면 바로 main에 저장 요청을 보내고, main이 캐릭터에 적용한다.
(() => {
  const api = window.jarvisSettings;
  const $ = (id) => document.getElementById(id);

  const BUBBLE_SEC_CHOICES = [5, 8, 15, 30];
  let current = null; // 마지막으로 받은 설정
  let defaults = null;

  // ---------- 알림 ----------
  let toastTimer = null;
  function toast(text, isError = false) {
    const el = $('toast');
    el.textContent = text;
    el.classList.toggle('error', isError);
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), isError ? 3500 : 1400);
  }

  // main/settings.js hotkeyLabel과 같은 규칙
  const KEY_LABELS = {
    Control: 'Ctrl', Super: 'Win', Escape: 'Esc', Capslock: 'CapsLock', Numlock: 'NumLock', Scrolllock: 'ScrollLock',
    numdec: 'Num.', numadd: 'Num+', numsub: 'Num-', nummult: 'Num*', numdiv: 'Num/',
  };
  function hotkeyLabel(acc) {
    return String(acc || '')
      .split('+')
      .map((k) => KEY_LABELS[k] || k.replace(/^num(\d)$/, 'Num$1'))
      .join('+');
  }

  // ---------- 화면에 값 채우기 ----------
  function render(s) {
    current = s;
    $('scale').value = String(s.characterScale);
    $('scale-out').textContent = `${s.characterScale}%`;

    for (const group of document.querySelectorAll('.segmented')) {
      const value = s[group.dataset.key];
      for (const b of group.querySelectorAll('button')) {
        b.setAttribute('role', 'radio');
        b.setAttribute('aria-checked', String(b.dataset.value === value));
      }
    }

    for (const el of document.querySelectorAll('input.toggle[data-key]')) el.checked = Boolean(s[el.dataset.key]);
    $('throw').disabled = !s.dragEnabled;

    const sel = $('bubble-sec');
    const choices = [...new Set([...BUBBLE_SEC_CHOICES, s.bubbleAutoCloseSec])].sort((a, b) => a - b);
    sel.replaceChildren(...choices.map((sec) => {
      const o = document.createElement('option');
      o.value = String(sec);
      o.textContent = `${sec}초${defaults && sec === defaults.bubbleAutoCloseSec ? ' (기본)' : ''}`;
      return o;
    }));
    sel.value = String(s.bubbleAutoCloseSec);

    if (!recording) $('hotkey-view').textContent = hotkeyLabel(s.hotkey);
  }

  async function save(patch, okText = '저장했어요') {
    const r = await api.update(patch);
    if (r && r.settings) render(r.settings);
    if (r && r.ok) toast(okText);
    else toast((r && r.error) || '저장하지 못했어요.', true);
    return r;
  }

  // ---------- 입력 연결 ----------
  $('scale').addEventListener('input', (e) => { $('scale-out').textContent = `${e.target.value}%`; });
  $('scale').addEventListener('change', (e) => save({ characterScale: Number(e.target.value) }));

  for (const group of document.querySelectorAll('.segmented')) {
    group.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-value]');
      if (b && current && current[group.dataset.key] !== b.dataset.value) save({ [group.dataset.key]: b.dataset.value });
    });
    // 방향키로 고르기
    group.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      const buttons = [...group.querySelectorAll('button')];
      const i = buttons.findIndex((b) => b.getAttribute('aria-checked') === 'true');
      const next = buttons[(i + (e.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length];
      next.focus();
      next.click();
    });
  }

  for (const el of document.querySelectorAll('input.toggle[data-key]')) {
    el.addEventListener('change', () => save({ [el.dataset.key]: el.checked }));
  }

  $('bubble-sec').addEventListener('change', (e) => save({ bubbleAutoCloseSec: Number(e.target.value) }));

  $('sound-test').addEventListener('click', beep);
  $('bug-report').addEventListener('click', () => api.openBugReport());

  $('reset').addEventListener('click', async () => {
    if (recording) stopRecording(); // 녹화 중이면 먼저 끝내서 단축키 상태가 꼬이지 않게
    if (!window.confirm('모든 설정을 기본값으로 되돌릴까요?')) return;
    const r = await api.reset();
    if (r && r.settings) render(r.settings);
    if (r && r.ok) {
      toast('기본값으로 되돌렸어요');
      setMsg(HOTKEY_HINT);
    } else {
      // 단축키만 실패하면 나머지는 되돌아가 있다
      toast('일부 항목만 되돌렸어요', true);
      setMsg((r && r.error) || '되돌리지 못했어요.', 'error');
    }
  });

  // ---------- 구글 캘린더 연결 (UI-005) ----------
  const CAL_HINT = '아래에 내 구글 캘린더의 iCal 비공개 주소를 넣으면 바로 연결돼요. 앱에서 일정을 등록·수정까지 하려면 구글 로그인을 쓰세요.';
  let cal = null; // 마지막으로 받은 연결 상태
  let connectingSince = 0;

  const NOT_REVOKED = '이 PC에서는 연결을 해제했지만 구글 쪽 권한은 취소하지 못했어요. 구글 계정 → 보안 → 서드 파티 연결에서 삭제할 수 있어요.';
  function setCalMsg(text, kind = '') {
    $('cal-msg').textContent = text;
    $('cal-msg').className = `hint ${kind}`.trim();
  }

  function renderCalendar(st) {
    if (!st) return;
    const before = cal;
    cal = st;
    $('cal-state').textContent = st.connecting ? '브라우저에서 로그인하는 중…'
      : st.connected ? `연결됨${st.calendarName ? ` · ${st.calendarName}` : ''}${st.readOnly ? ' (보기 전용)' : ''}`
        : '연결 안 됨';
    $('cal-connect').textContent = st.connecting ? '취소' : '로그인';
    $('cal-connect').classList.toggle('hidden', !st.connecting && (!st.configured || st.method === 'google'));
    for (const id of ['cal-open', 'cal-disconnect']) $(id).classList.toggle('hidden', !st.connected);
    renderIcal(st);
    renderKey(st);
    const loginHint = Boolean(before && before.connecting); // 실패 이유는 [로그인] 처리에서 이어서 보여준다
    if (before && !before.connecting && st.connecting) connectingSince = Date.now();
    if (st.connecting) setCalMsg('브라우저에서 로그인을 마치면 자동으로 연결돼요. 창을 닫았다면 [취소] 후 다시 시도해 주세요.');
    else if (st.error) setCalMsg(`동기화하지 못했어요. ${st.error}`, 'error');
    else if (st.needsReauth) setCalMsg('연결이 만료됐어요. 다시 연결해 주세요.', 'error');
    else if (st.readOnly) setCalMsg(`${st.syncMinutes}분마다 자동으로 불러와요. 자비스에게 "내일 일정 알려줘"라고 말해 보세요. 일정 등록·수정은 구글 캘린더에서 해요.`);
    else if (st.connected) setCalMsg(`${st.syncMinutes}분마다 자동으로 동기화해요. 자비스에게 "내일 일정 알려줘", "내일 3시 회의 잡아줘"라고 말해 보세요.`);
    else if (!before || before.connected || before.configured !== st.configured || before.clientId !== st.clientId || loginHint) setCalMsg(CAL_HINT); // 실패·취소 안내는 지우지 않는다
  }

  $('cal-connect').addEventListener('click', async () => {
    if (!cal) return;
    if (cal.connecting) {
      if (Date.now() - connectingSince < 600) return; // [로그인]을 두 번 누른 것은 취소로 보지 않는다
      api.calendarCancelConnect();
      return;
    }
    if (cal.method === 'ical' && !window.confirm('구글 로그인으로 바꿀까요?\n로그인하면 저장된 iCal 주소는 지워요.')) return;
    const r = await api.calendarConnect();
    renderCalendar(await api.calendarStatus());
    if (r && r.ok) toast('구글 캘린더를 연결했어요');
    else setCalMsg((r && r.error) || '연결하지 못했어요.', r && r.code === 'cancelled' ? '' : 'error');
  });
  $('cal-disconnect').addEventListener('click', async () => {
    if (!cal) return;
    const what = cal.method === 'ical' ? 'iCal 주소' : '로그인 정보';
    if (!window.confirm(`구글 캘린더 연결을 해제할까요?\n이 PC에 저장된 ${what}와 일정 기록을 지워요. 구글 캘린더의 일정은 그대로 있어요.`)) return;
    const r = await api.calendarDisconnect();
    renderCalendar(await api.calendarStatus());
    if (r && r.ok && r.value === false) setCalMsg(NOT_REVOKED, 'error');
    else toast(r && r.ok ? '연결을 해제했어요' : (r && r.error) || '연결을 해제하지 못했어요', !(r && r.ok));
  });

  // ----- iCal 비공개 주소 (보기 전용 연결) -----
  function renderIcal(st) {
    const own = st.method === 'ical';
    $('ical-state').textContent = `iCal 비공개 주소 · ${own ? '사용 중' : '없음'}`;
    if ($('ical-form').classList.contains('hidden')) $('ical-edit').textContent = own ? '변경' : '입력';
  }

  function toggleIcalForm(open) {
    $('ical-form').classList.toggle('hidden', !open);
    $('ical-edit').setAttribute('aria-expanded', String(open));
    $('ical-address').value = ''; // 입력한 주소를 화면에 남기지 않는다
    $('ical-msg').textContent = '';
    if (open) {
      $('ical-edit').textContent = '닫기';
      $('ical-address').focus();
    } else if (cal) renderIcal(cal);
  }

  let savingIcal = false;
  $('ical-edit').addEventListener('click', () => toggleIcalForm($('ical-form').classList.contains('hidden')));
  $('ical-open').addEventListener('click', () => api.openGoogleCalendarSettings());
  $('ical-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (savingIcal) return;
    if (cal && cal.method === 'google' && !window.confirm('iCal 주소로 바꾸면 구글 로그인은 해제되고, 앱에서 일정을 등록·수정할 수 없어요. 계속할까요?')) return;
    savingIcal = true;
    for (const id of ['ical-save', 'ical-edit']) $(id).disabled = true;
    $('ical-save').textContent = '확인하는 중…';
    $('ical-msg').textContent = '';
    try {
      const r = await api.calendarConnectIcal($('ical-address').value);
      renderCalendar(await api.calendarStatus());
      if (r && r.ok) {
        toggleIcalForm(false);
        toast('구글 캘린더를 연결했어요');
        if (r.value.revoked === false) setCalMsg(NOT_REVOKED, 'error');
      } else $('ical-msg').textContent = (r && r.error) || '연결하지 못했어요.';
    } finally {
      savingIcal = false;
      for (const id of ['ical-save', 'ical-edit']) $(id).disabled = false;
      $('ical-save').textContent = '저장하고 연결';
    }
  });

  // ----- 구글 로그인용 키 (OAuth 클라이언트 ID·보안 비밀) -----
  function renderKey(st) {
    const own = st.keySource === 'user';
    const id = st.clientId.replace(/\.apps\.googleusercontent\.com$/, '');
    $('key-state').textContent = own ? `구글 로그인 · ${id.length > 16 ? `${id.slice(0, 16)}…` : id}`
      : st.configured ? '구글 로그인 · 앱 기본 키' : '구글 로그인 · 키 없음';
    $('key-remove').classList.toggle('hidden', !own);
    if ($('key-form').classList.contains('hidden')) $('key-edit').textContent = own ? '키 변경' : '키 입력';
  }

  function toggleKeyForm(open) {
    $('key-form').classList.toggle('hidden', !open);
    $('key-edit').setAttribute('aria-expanded', String(open));
    $('key-id').value = '';
    $('key-secret').value = ''; // 입력한 값을 화면에 남기지 않는다
    $('key-msg').textContent = '';
    if (open) {
      $('key-edit').textContent = '닫기';
      $('key-id').focus();
    } else if (cal) renderKey(cal);
  }

  let savingKey = false;
  async function saveKey(input) {
    if (savingKey) return;
    if (cal && cal.method === 'google' && !window.confirm('다른 키로 바꾸면 지금 연결이 해제되고 다시 로그인해야 해요. 계속할까요?')) return;
    savingKey = true;
    $('key-save').disabled = true;
    $('key-load').disabled = true;
    $('key-msg').textContent = '';
    try {
      const r = await api.calendarSaveKey(input);
      renderCalendar(await api.calendarStatus());
      if (r && r.ok) {
        toggleKeyForm(false);
        toast(cal.method === 'google' ? '키를 저장했어요' : '키를 저장했어요. 이제 [로그인]을 눌러 주세요');
        if (r.value.revoked === false) setCalMsg(NOT_REVOKED, 'error');
        else if (!cal.connected) setCalMsg(CAL_HINT); // 이전 키의 오류 안내를 지운다
      } else $('key-msg').textContent = (r && r.error) || '키를 저장하지 못했어요.';
    } finally {
      savingKey = false;
      $('key-save').disabled = false;
      $('key-load').disabled = false;
    }
  }

  $('key-edit').addEventListener('click', () => toggleKeyForm($('key-form').classList.contains('hidden')));
  $('key-form').addEventListener('submit', (e) => {
    e.preventDefault();
    saveKey({ clientId: $('key-id').value, clientSecret: $('key-secret').value });
  });
  $('key-load').addEventListener('click', () => $('key-file').click());
  $('key-file').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const json = file.size <= 20_000 ? await file.text().catch(() => '') : '';
    e.target.value = ''; // 같은 파일을 다시 골라도 동작하게
    saveKey({ json: json || '-' });
  });
  $('key-remove').addEventListener('click', async () => {
    if (!window.confirm('저장된 구글 로그인 키를 지울까요?\n구글 로그인으로 연결되어 있으면 연결도 해제돼요.')) return;
    const r = await api.calendarRemoveKey();
    renderCalendar(await api.calendarStatus());
    if (r && r.ok && r.value.revoked === false) setCalMsg(NOT_REVOKED, 'error');
    toast(r && r.ok ? '키를 지웠어요' : (r && r.error) || '키를 지우지 못했어요.', !(r && r.ok));
  });
  $('key-console').addEventListener('click', () => api.openGoogleConsole());

  $('cal-open').addEventListener('click', () => api.openCalendar());
  api.onCalendarChanged(renderCalendar);
  api.calendarStatus().then(renderCalendar);

  // ---------- 단축키 녹화 ----------
  // [변경]을 누른 뒤 누른 키를 그대로 단축키로 등록한다. (예: F1, Q, Shift+Q, Ctrl+Alt+J, 볼륨 키)
  // 다른 프로그램에 영향을 주는 키는 막지 않고, 등록한 뒤 무엇이 달라지는지 안내만 한다.
  let recording = false;
  let sawKeyWhileRecording = false; // 수식키만 눌렀다 뗐는지 판단용
  const KEY_NAMES = {
    Space: 'Space', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
    Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown', Insert: 'Insert', Delete: 'Delete',
    Backspace: 'Backspace', Tab: 'Tab', Enter: 'Enter', NumpadEnter: 'Enter', Escape: 'Escape',
    Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Semicolon: ';', Quote: "'",
    Comma: ',', Period: '.', Slash: '/', Backquote: '`', Backslash: '\\',
    CapsLock: 'Capslock', NumLock: 'Numlock', ScrollLock: 'Scrolllock', PrintScreen: 'PrintScreen',
    NumpadDecimal: 'numdec', NumpadAdd: 'numadd', NumpadSubtract: 'numsub',
    NumpadMultiply: 'nummult', NumpadDivide: 'numdiv',
    AudioVolumeUp: 'VolumeUp', AudioVolumeDown: 'VolumeDown', AudioVolumeMute: 'VolumeMute',
    MediaPlayPause: 'MediaPlayPause', MediaTrackNext: 'MediaNextTrack',
    MediaTrackPrevious: 'MediaPreviousTrack', MediaStop: 'MediaStop',
  };
  const MODIFIER_CODES = /^(?:Control|Alt|Shift|Meta|OS)(?:Left|Right)?$/;
  const CHAR_KEY = /^(?:[A-Z0-9]|[-=[\];',./`\\]|num[0-9]|numdec|numadd|numsub|nummult|numdiv)$/; // 글자를 입력하는 키
  const EDIT_KEY = /^(?:Up|Down|Left|Right|Home|End|PageUp|PageDown|Insert|Delete|Space|Backspace|Tab|Enter|Escape|Capslock|Numlock|Scrolllock)$/;
  const MEDIA_KEY = /^(?:Volume|Media)/;
  // Ctrl+글자 중 대부분의 프로그램이 쓰는 것
  const COMMON_CTRL = { A: '전체 선택', C: '복사', V: '붙여넣기', X: '잘라내기', Z: '되돌리기', Y: '다시 실행', S: '저장', F: '찾기', P: '인쇄', N: '새로 만들기', O: '열기', W: '창 닫기', T: '새 탭', R: '새로 고침' };

  /** 등록은 하되, 다른 프로그램에서 달라지는 점이 있으면 알려줄 문구. 없으면 null */
  function hotkeyNote(mods, key) {
    const label = hotkeyLabel([...mods, key].join('+'));
    const only = (m) => mods.length === 1 && mods[0] === m;
    if (mods.length === 0 && CHAR_KEY.test(key)) return `모든 프로그램에서 ${label} 키를 칠 수 없게 돼요.`;
    if (only('Shift') && CHAR_KEY.test(key)) return `다른 프로그램에서 ${label} 키로 대문자·기호를 입력할 수 없게 돼요.`;
    if (only('Control') && COMMON_CTRL[key]) return `다른 프로그램의 ${label}(${COMMON_CTRL[key]}) 기능 대신 자비스가 열려요.`;
    if (mods.length === 2 && mods.includes('Control') && mods.includes('Shift') && COMMON_CTRL[key]) {
      return `다른 프로그램의 ${label} 키 기능 대신 자비스가 열려요.`;
    }
    if (only('Alt') && key === 'Space') return `Windows의 ${label} 키(창 메뉴) 기능 대신 자비스가 열려요.`;
    if (mods.length === 0 && /^(?:Enter|Space|Backspace|Tab)$/.test(key)) {
      return `자비스 입력창을 포함한 모든 프로그램에서 ${label} 키가 동작하지 않아요.${key === 'Enter' ? ' 입력창에 쓴 글을 보낼 수 없게 돼요.' : ''}`;
    }
    if (mods.length <= 1 && !mods.includes('Super') && EDIT_KEY.test(key)) return `다른 프로그램에서 ${label} 키가 원래대로 동작하지 않아요.`;
    if (MEDIA_KEY.test(key)) return `${label} 키의 볼륨·재생 기능 대신 자비스가 열려요.`;
    if (key === 'PrintScreen') return `${label} 키의 화면 캡처 기능 대신 자비스가 열려요.`;
    return null;
  }

  function keyFromCode(code) {
    let m = /^Key([A-Z])$/.exec(code);
    if (m) return m[1];
    m = /^Digit(\d)$/.exec(code);
    if (m) return m[1];
    m = /^F(\d{1,2})$/.exec(code);
    if (m && Number(m[1]) >= 1 && Number(m[1]) <= 24) return `F${m[1]}`;
    m = /^Numpad(\d)$/.exec(code);
    if (m) return `num${m[1]}`;
    return KEY_NAMES[code] || null;
  }

  function modsOf(e) {
    const mods = [];
    if (e.ctrlKey) mods.push('Control');
    if (e.altKey) mods.push('Alt');
    if (e.shiftKey) mods.push('Shift');
    if (e.metaKey) mods.push('Super');
    return mods;
  }

  const msg = $('hotkey-msg');
  const HOTKEY_HINT = msg.textContent; // 처음 안내 문구
  function setMsg(text, kind = '') {
    msg.textContent = text;
    msg.className = `hint ${kind}`.trim();
  }

  function startRecording() {
    recording = true;
    sawKeyWhileRecording = false;
    api.setHotkeyRecording(true); // 기존 단축키를 눌러도 대화창이 열리지 않게
    $('hotkey-change').textContent = '취소';
    $('hotkey-change').classList.add('recording');
    $('hotkey-view').classList.add('recording');
    $('hotkey-view').textContent = '키를 누르세요…';
    setMsg('원하는 키를 누르세요. 누른 키가 그대로 단축키가 돼요. (Esc 하나만 누르면 취소)');
    // 버튼에 포커스가 남아 있으면 Enter·Space가 [취소] 클릭과 섞인다 → 포커스를 뺀다
    $('hotkey-change').blur();
  }

  function stopRecording() {
    recording = false;
    api.setHotkeyRecording(false);
    $('hotkey-change').textContent = '변경';
    $('hotkey-change').classList.remove('recording');
    $('hotkey-view').classList.remove('recording');
    if (current) $('hotkey-view').textContent = hotkeyLabel(current.hotkey);
  }

  $('hotkey-change').addEventListener('click', () => {
    if (recording) {
      stopRecording();
      setMsg('변경을 취소했어요.');
    } else {
      startRecording();
    }
  });

  /** 누른 키를 뗄 때까지(최대 1.5초) 기다린다 */
  function waitKeyUp(code) {
    return new Promise((resolve) => {
      const done = () => { window.removeEventListener('keyup', onUp, true); clearTimeout(timer); resolve(); };
      const onUp = (e) => { if (e.code === code) done(); };
      const timer = setTimeout(done, 1500);
      window.addEventListener('keyup', onUp, true);
    });
  }

  /** 누른 키를 단축키로 등록한다 (code가 있으면 그 키를 뗀 뒤 저장) */
  async function commit(mods, key, code) {
    if (mods.includes('Shift') && /^(?:num[0-9]|numdec)$/.test(key)) {
      // NumLock이 켜져 있으면 Windows가 Shift+숫자패드를 다른 키로 바꿔 보내 단축키가 눌리지 않는다
      setMsg('Shift+숫자패드는 Windows가 다른 키로 바꿔 보내서 단축키로 동작하지 않아요. 다른 키를 눌러 주세요.', 'error');
      return;
    }
    const accelerator = [...mods, key].join('+');
    const label = hotkeyLabel(accelerator);
    stopRecording();
    if (current && accelerator === current.hotkey) {
      setMsg('지금 쓰는 단축키와 같아요.');
      return;
    }
    if (code) await waitKeyUp(code); // 키를 뗀 뒤 등록해야 자동 반복으로 대화창이 바로 열리지 않는다
    const r = await save({ hotkey: accelerator }, `단축키를 ${label} 키로 바꿨어요`);
    if (r && r.ok) {
      const note = hotkeyNote(mods, key);
      setMsg(note
        ? `이제 ${label} 키를 누르면 말을 걸 수 있어요. 참고: ${note} 바꾸려면 다시 [변경]을 누르세요.`
        : `이제 ${label} 키를 누르면 말을 걸 수 있어요.`, 'ok');
    } else {
      setMsg((r && r.error) || '바꾸지 못했어요.', 'error');
    }
  }

  window.addEventListener('keydown', (e) => {
    if (!recording) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.repeat) return;
    const mods = modsOf(e);
    if (e.code === 'Escape' && mods.length === 0) {
      stopRecording();
      setMsg('변경을 취소했어요.');
      return;
    }
    if (MODIFIER_CODES.test(e.code)) {
      if (mods.length === 0) {
        // 수식키 코드인데 수식키 상태가 꺼져 있음: 한/영·한자 키를 오른쪽 Alt·Ctrl로 보내는 키보드
        sawKeyWhileRecording = true;
        setMsg('이 키는 단축키로 등록할 수 없어요. 다른 키를 눌러 주세요. (한/영·한자·메뉴·Pause 키 등)', 'error');
        return;
      }
      // 수식키만 누른 상태: 지금까지 누른 키를 보여준다
      $('hotkey-view').textContent = `${hotkeyLabel(mods.join('+'))}+…`;
      return;
    }
    sawKeyWhileRecording = true;
    if (e.code === 'PrintScreen') return; // Windows는 PrintScreen을 뗄 때만 알려준다 → keyup에서 처리
    if (/^Numpad(?:\d|Decimal)$/.test(e.code) && !/^[0-9.]$/.test(e.key)) {
      // NumLock이 꺼져 있거나 Shift와 함께 눌러 Windows가 이동 키로 바꿔 보낸 경우: 등록해도 눌리지 않는다
      setMsg('숫자패드 숫자 키는 NumLock을 켜고 Shift 없이 눌러 주세요. (Shift+숫자패드는 Windows가 다른 키로 바꿔 보내서 단축키로 동작하지 않아요)', 'error');
      return;
    }
    const key = keyFromCode(e.code);
    if (!key) {
      setMsg('이 키는 단축키로 등록할 수 없어요. 다른 키를 눌러 주세요. (한/영·한자·메뉴·Pause 키 등)', 'error');
      return;
    }
    commit(mods, key, e.code);
  }, true);

  window.addEventListener('keyup', (e) => {
    if (!recording) return;
    e.preventDefault();
    e.stopPropagation();
    const mods = modsOf(e);
    if (e.code === 'PrintScreen') {
      commit(mods, 'PrintScreen');
      return;
    }
    if (MODIFIER_CODES.test(e.code)) {
      if (mods.length > 0) {
        $('hotkey-view').textContent = `${hotkeyLabel(mods.join('+'))}+…`; // 아직 누르고 있는 수식키
        return;
      }
      $('hotkey-view').textContent = '키를 누르세요…';
      // 수식키만 눌렀다가 모두 뗀 경우
      if (!sawKeyWhileRecording) {
        setMsg('Ctrl·Alt·Shift·Win만으로는 단축키를 만들 수 없어요(Windows 제한). 다른 키와 함께 눌러 주세요.', 'error');
      }
    }
    if (mods.length === 0) sawKeyWhileRecording = false; // 모든 키를 뗐으면 다음 판단을 새로 한다
  }, true);

  // 창이 포커스를 잃으면 녹화를 멈춘다 (다른 창에서 누른 키가 잡히지 않게)
  window.addEventListener('blur', () => {
    if (recording) {
      stopRecording();
      setMsg('창을 벗어나서 변경을 취소했어요.');
    }
  });

  // ---------- 알림음 (위젯과 같은 소리) ----------
  let audioCtx = null;
  function beep() {
    try {
      audioCtx = audioCtx || new AudioContext();
      const t0 = audioCtx.currentTime;
      [880, 1175, 880].forEach((freq, i) => {
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0.0001, t0 + i * 0.22);
        gain.gain.exponentialRampToValueAtTime(0.18, t0 + i * 0.22 + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + i * 0.22 + 0.18);
        osc.connect(gain).connect(audioCtx.destination);
        osc.start(t0 + i * 0.22);
        osc.stop(t0 + i * 0.22 + 0.2);
      });
    } catch {
      // 오디오 장치 없음
    }
  }

  // ---------- 시작 ----------
  api.onChanged((s) => render(s)); // 트레이에서 바꿔도 이 창에 반영
  api.load().then((init) => {
    if (!init) return;
    defaults = init.defaults;
    $('scale').min = String(init.limits.scaleMin);
    $('scale').max = String(init.limits.scaleMax);
    $('version').textContent = `v${init.version}`;
    $('autolaunch-dev').classList.toggle('hidden', init.isPackaged);
    render(init.settings);
  });
})();
