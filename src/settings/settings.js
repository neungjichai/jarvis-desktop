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
