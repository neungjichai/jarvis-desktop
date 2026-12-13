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
    Control: 'Ctrl', Super: 'Win', Scrolllock: 'ScrollLock',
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
  let recording = false;
  const KEY_NAMES = {
    Space: 'Space', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
    Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown', Insert: 'Insert', Delete: 'Delete',
    Backspace: 'Backspace', Tab: 'Tab', Enter: 'Enter', NumpadEnter: 'Enter',
    Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Semicolon: ';', Quote: "'",
    Comma: ',', Period: '.', Slash: '/', Backquote: '`', Backslash: '\\',
    ScrollLock: 'Scrolllock',
    NumpadDecimal: 'numdec', NumpadAdd: 'numadd', NumpadSubtract: 'numsub',
    NumpadMultiply: 'nummult', NumpadDivide: 'numdiv',
  };
  // main/settings.js TYPING_KEY_RE와 같은 규칙 (혼자서는 등록 불가)
  const TYPING_KEY = /^(?:[A-Z0-9]|Space|Backspace|Tab|Enter|num[0-9]|numdec|numadd|numsub|nummult|numdiv|[-=[\];',./`\\])$/;
  const CHAR_KEY = /^(?:[A-Z0-9]|[-=[\];',./`\\])$/; // Shift와 누르면 대문자·기호가 되는 키
  // 다른 프로그램에서 이동·선택·편집에 쓰는 키
  const EDIT_KEY = /^(?:Up|Down|Left|Right|Home|End|PageUp|PageDown|Insert|Delete|Space|Backspace|Tab|Enter)$/;
  // Ctrl+글자 중 대부분의 프로그램이 쓰는 것
  const COMMON_CTRL = { A: '전체 선택', C: '복사', V: '붙여넣기', X: '잘라내기', Z: '되돌리기', Y: '다시 실행', S: '저장', F: '찾기', P: '인쇄', N: '새로 만들기', O: '열기', W: '창 닫기', T: '새 탭', R: '새로 고침' };

  /** 쓸 수는 있지만 다른 프로그램 사용에 지장을 줄 수 있으면 경고 문구, 아니면 null */
  function hotkeyWarning(mods, key) {
    const label = hotkeyLabel([...mods, key].join('+'));
    const only = (m) => mods.length === 1 && mods[0] === m;
    if (only('Shift') && CHAR_KEY.test(key)) {
      return `${label} 키로 정하면 다른 프로그램에서 ${label} 키로 대문자·기호를 입력할 수 없게 돼요.`;
    }
    if (only('Control') && COMMON_CTRL[key]) {
      return `${label} 키로 정하면 다른 프로그램의 ${label}(${COMMON_CTRL[key]}) 기능 대신 자비스가 열려요.`;
    }
    const isCtrlShift = mods.length === 2 && mods.includes('Control') && mods.includes('Shift');
    if (isCtrlShift && COMMON_CTRL[key]) {
      return `${label} 키로 정하면 다른 프로그램에서 ${label} 키 기능 대신 자비스가 열려요.`;
    }
    if (mods.length <= 1 && !mods.includes('Super') && EDIT_KEY.test(key)) {
      return `${label} 키로 정하면 다른 프로그램에서 ${label} 키(이동·선택·편집)가 동작하지 않아요.`;
    }
    if (only('Alt') && (key === 'F4' || key === 'Tab' || key === 'Space')) {
      return `${label} 키로 정하면 Windows의 ${label} 키 기능 대신 자비스가 열려요.`;
    }
    return null;
  }

  /** 누른 키를 뗄 때까지(최대 1초) 기다린다 — 확인창이 키 자동 반복으로 저절로 눌리지 않게 */
  function waitKeyUp(code) {
    return new Promise((resolve) => {
      const done = () => { window.removeEventListener('keyup', onUp, true); clearTimeout(timer); resolve(); };
      const onUp = (e) => { if (e.code === code) done(); };
      const timer = setTimeout(done, 1000);
      window.addEventListener('keyup', onUp, true);
    });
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
    api.setHotkeyRecording(true); // 기존 단축키를 눌러도 대화창이 열리지 않게
    $('hotkey-change').textContent = '취소';
    $('hotkey-change').classList.add('recording');
    $('hotkey-view').classList.add('recording');
    $('hotkey-view').textContent = '키를 누르세요…';
    setMsg('새 단축키를 눌러 주세요. Esc를 누르면 취소돼요.');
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

  window.addEventListener('keydown', async (e) => {
    if (!recording) return;
    e.preventDefault();
    e.stopPropagation();
    const mods = modsOf(e);
    if (e.code === 'Escape' && mods.length === 0) {
      stopRecording();
      setMsg('변경을 취소했어요.');
      return;
    }
    const key = keyFromCode(e.code);
    if (!key) {
      // 수식키만 누른 상태: 지금까지 누른 키를 보여준다
      $('hotkey-view').textContent = mods.length ? `${hotkeyLabel(mods.join('+'))}+…` : '키를 누르세요…';
      return;
    }
    if (mods.length === 0 && TYPING_KEY.test(key)) {
      // 글자 키 하나만 등록하면 모든 프로그램에서 그 글자를 칠 수 없게 된다 → 계속 녹화하며 다시 받는다
      setMsg(`${hotkeyLabel(key)} 하나만으로는 쓸 수 없어요. 모든 프로그램에서 그 키를 칠 수 없게 돼요. Ctrl·Alt·Shift·Win과 함께 누르거나 F1 같은 기능키를 눌러 주세요.`, 'error');
      return;
    }
    if (key === 'F12') {
      setMsg('F12는 Windows가 예약해 둔 키라 쓸 수 없어요. 다른 키를 눌러 주세요.', 'error');
      return;
    }
    if (mods.includes('Shift') && /^(?:num[0-9]|numdec)$/.test(key)) {
      setMsg('Shift+숫자패드는 Windows가 다른 키로 바꿔 보내서 동작하지 않아요. 다른 키를 눌러 주세요.', 'error');
      return;
    }
    const accelerator = [...mods, key].join('+');
    stopRecording();
    if (current && accelerator === current.hotkey) {
      setMsg('지금 쓰는 단축키와 같아요.');
      return;
    }
    const warning = hotkeyWarning(mods, key);
    if (warning) {
      await waitKeyUp(e.code);
      if (!window.confirm(`${warning}\n\n그래도 이 키로 바꿀까요?`)) {
        setMsg('변경을 취소했어요.');
        return;
      }
    }
    const r = await save({ hotkey: accelerator }, `단축키를 ${hotkeyLabel(accelerator)} 키로 바꿨어요`);
    if (r && r.ok) setMsg(`이제 ${hotkeyLabel(accelerator)} 키를 누르면 말을 걸 수 있어요.`, 'ok');
    else setMsg((r && r.error) || '바꾸지 못했어요.', 'error');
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
