// 캐릭터 위젯 렌더러 (UI-001 + 말풍선 + 시메지 동작)
// 상태: walk(걷기) sit(앉기) pet(쓰다듬기) notify(알림) thinking(응답 중) error(오류)
//       + drag(잡혀 있음) fall(떨어지는 중) — 시메지 동작, 설정에서 켜고 끈다
// 말풍선이 떠 있는 동안·응답 중·마우스를 올린 동안에는 이동을 멈춘다 (SFR-001).
(() => {
  const api = window.jarvis;
  const BASE = 128; // 캔버스 그림 해상도(px). 화면 크기는 설정의 캐릭터 크기(%)로 늘이고 줄인다
  const FRAME_FPS = 8; // PNG 프레임 재생 속도
  const WALK_PROB = { often: 0.75, sometimes: 0.35, never: 0 };
  const WALK_SPEED = { slow: 30, normal: 55, fast: 90 }; // px/s (100% 크기 기준)
  // 시메지 동작
  const DRAG_START_PX = 6; // 이만큼 움직여야 클릭이 아니라 잡기로 본다
  const GRAVITY = 2600; // px/s²
  const MAX_THROW = 2400; // px/s
  // drag·fall 전용 그림이 없을 때 대신 쓰는 상태 (팔을 든 모습 / 어지러운 눈)
  const FALLBACK_STATE = { drag: 'notify', fall: 'error' };

  const stage = document.getElementById('stage');
  const charEl = document.getElementById('character');
  const canvas = document.getElementById('sprite');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const offBtn = document.getElementById('off-btn');
  const bubbleEl = document.getElementById('bubble');
  const bubbleText = document.getElementById('bubble-text');
  const bubbleActions = document.getElementById('bubble-actions');
  const bubbleTail = document.getElementById('bubble-tail');
  const inputForm = document.getElementById('input-bubble');
  const inputEl = document.getElementById('chat-input');
  const inputTail = inputForm.querySelector('.bubble-tail');

  let settings = {
    moveFrequency: 'sometimes', walkSpeed: 'normal', characterScale: 100,
    dragEnabled: true, throwEnabled: true, bubbleAutoCloseSec: 8, soundEnabled: true,
  };
  let size = BASE; // 화면에 보이는 캐릭터 크기(px)
  const images = {}; // state -> HTMLImageElement[]

  const S = {
    x: Math.max(0, Math.random() * (window.innerWidth - BASE)),
    y: 0, // 작업 표시줄(창 아래쪽)에서 떠 있는 높이 — 잡거나 던졌을 때만 0보다 크다
    vx: 0,
    vy: 0, // 위쪽이 +
    mode: 'ground', // ground | drag | fall
    bounced: false,
    dir: Math.random() < 0.5 ? 1 : -1,
    behavior: 'sit',
    behaviorUntil: 0,
    pettingUntil: 0,
    hover: false,
    waiting: false, // AI 응답 대기
    inputOpen: false,
    bubble: null, // { type, timer }
  };

  // ---------- 설정 반영 ----------
  function applySettings(s) {
    settings = { ...settings, ...s };
    size = Math.round((BASE * (settings.characterScale || 100)) / 100);
    charEl.style.width = `${size}px`;
    charEl.style.height = `${size}px`;
    canvas.style.width = `${size}px`;
    canvas.style.height = `${size}px`;
    S.x = clamp(S.x, 0, Math.max(0, window.innerWidth - size));
    if (S.bubble) scheduleAutoClose(); // 바뀐 자동 닫힘 시간을 바로 적용
  }

  const bubbleAutoCloseMs = () => Math.max(1, Number(settings.bubbleAutoCloseSec) || 8) * 1000;
  const groundHeight = () => stage.clientHeight;

  // ---------- 상태 결정 ----------
  function currentState(now) {
    if (S.mode === 'drag') return 'drag';
    if (S.mode === 'fall') return 'fall';
    if (S.bubble && S.bubble.type === 'error') return 'error';
    if (S.waiting) return 'thinking';
    if (S.bubble) return 'notify';
    if (now < S.pettingUntil) return 'pet';
    if (S.inputOpen) return 'sit';
    return S.behavior;
  }

  function pickBehavior(now) {
    const p = WALK_PROB[settings.moveFrequency] ?? WALK_PROB.sometimes;
    if (Math.random() < p) {
      S.behavior = 'walk';
      S.behaviorUntil = now + 4000 + Math.random() * 6000;
      if (Math.random() < 0.5) S.dir = -S.dir;
    } else {
      S.behavior = 'sit';
      S.behaviorUntil = now + 4000 + Math.random() * 8000;
    }
  }

  // ---------- 그리기 ----------
  function drawCharacter(state, tSec) {
    let frames = images[state];
    if (!(frames && frames.length) && FALLBACK_STATE[state]) frames = images[FALLBACK_STATE[state]];
    if (frames && frames.length) {
      const img = frames[Math.floor(tSec * FRAME_FPS) % frames.length];
      ctx.clearRect(0, 0, BASE, BASE);
      ctx.save();
      // 프레임 이미지는 왼쪽을 바라보는 것으로 가정 (Shimeji-ee 관례)
      if (S.dir > 0) { ctx.translate(BASE, 0); ctx.scale(-1, 1); }
      if (img.complete) ctx.drawImage(img, 0, 0, BASE, BASE);
      ctx.restore();
    } else {
      window.JarvisSprite.draw(ctx, FALLBACK_STATE[state] || state, tSec, S.dir);
    }
  }

  function clamp(v, min, max) {
    return Math.min(Math.max(v, min), max);
  }

  // 말풍선을 캐릭터 머리 위에 두고, 화면 끝에서는 안쪽으로 보정 (UIR-001)
  function placeBubble(el, tail) {
    const W = window.innerWidth;
    const bw = el.offsetWidth;
    const center = S.x + size / 2;
    const left = clamp(center - bw / 2, 8, Math.max(8, W - bw - 8));
    el.style.left = `${left}px`;
    el.style.bottom = `${Math.round(size + 8 + S.y)}px`;
    tail.style.left = `${clamp(center - left, 18, bw - 18)}px`;
  }

  // ---------- 메인 루프 ----------
  let last = performance.now();
  function tick(now) {
    const dt = Math.min((now - last) / 1000, 0.05);
    last = now;
    const W = window.innerWidth;

    if (S.mode === 'fall') stepFall(dt, now, W);
    if (S.mode === 'ground' && now > S.behaviorUntil) pickBehavior(now);
    const state = currentState(now);

    if (state === 'walk' && !S.hover) {
      const speed = (WALK_SPEED[settings.walkSpeed] ?? WALK_SPEED.normal) * (size / BASE);
      S.x += S.dir * speed * dt;
      if (S.x <= 0) { S.x = 0; S.dir = 1; }
      if (S.x >= W - size) { S.x = W - size; S.dir = -1; }
    }
    S.x = clamp(S.x, 0, Math.max(0, W - size));

    charEl.style.transform = `translate(${Math.round(S.x)}px, ${-Math.round(S.y)}px)`;
    drawCharacter(state, now / 1000);
    if (S.bubble) placeBubble(bubbleEl, bubbleTail);
    if (S.inputOpen) placeBubble(inputForm, inputTail);

    requestAnimationFrame(tick);
  }

  // ---------- 시메지 동작: 잡기·던지기·떨어지기 ----------
  let press = null; // 누르고 있는 동안의 정보
  let suppressClick = false; // 끌고 난 뒤의 click은 쓰다듬기로 치지 않는다
  let lastDragEndAt = -Infinity; // 끌기를 끝낸 시각 (직후의 우클릭은 설정 창을 열지 않는다)

  function stagePoint(clientX, clientY) {
    const r = stage.getBoundingClientRect();
    return { x: clientX - r.left, fromBottom: r.bottom - clientY };
  }

  function startDrag() {
    press.dragging = true;
    press.dragStartAt = performance.now();
    S.mode = 'drag';
    S.vx = 0;
    S.vy = 0;
    closeInput(); // 입력 중이었다면 포커스를 원래 창으로 돌려준다
    charEl.classList.add('dragging');
    charEl.classList.remove('hover');
    setIgnore(false);
    api.setDragMode(true); // 창을 화면 높이로 늘린다
  }

  function moveDragTo(clientX, clientY) {
    const p = stagePoint(clientX, clientY);
    S.x = clamp(p.x - press.offX, 0, Math.max(0, window.innerWidth - size));
    S.y = clamp(p.fromBottom - press.offBottom, 0, Math.max(0, groundHeight() - size));
    const now = performance.now();
    press.samples.push({ t: now, x: S.x, y: S.y });
    while (press.samples.length > 2 && now - press.samples[0].t > 100) press.samples.shift();
    if (press.samples.length >= 2) {
      const dx = S.x - press.samples[press.samples.length - 2].x;
      if (Math.abs(dx) > 1) S.dir = dx > 0 ? 1 : -1;
    }
  }

  function endDrag() {
    lastDragEndAt = performance.now();
    charEl.classList.remove('dragging');
    suppressClick = true;
    setTimeout(() => { suppressClick = false; }, 0);
    let vx = 0;
    let vy = 0;
    // 놓기 직전 100ms 동안의 움직임만 본다 (멈췄다가 놓으면 던지지 않고 떨어지기만)
    const now = performance.now();
    const s = press.samples.filter((p) => now - p.t <= 100);
    if (settings.throwEnabled && s.length >= 2) {
      const a = s[0];
      const b = s[s.length - 1];
      const dt = (b.t - a.t) / 1000;
      if (dt > 0.008) {
        vx = clamp((b.x - a.x) / dt, -MAX_THROW, MAX_THROW);
        vy = clamp((b.y - a.y) / dt, -MAX_THROW, MAX_THROW);
      }
    }
    S.vx = vx;
    S.vy = vy;
    S.bounced = false;
    if (S.y <= 0 && Math.abs(vx) < 50 && vy <= 0) land(performance.now());
    else S.mode = 'fall';
  }

  function stepFall(dt, now, W) {
    const H = groundHeight();
    S.vy -= GRAVITY * dt;
    S.vx *= 1 - Math.min(0.9, 0.8 * dt); // 공기 저항
    S.x += S.vx * dt;
    S.y += S.vy * dt;
    if (S.x < 0) { S.x = 0; S.vx = -S.vx * 0.5; }
    if (S.x > W - size) { S.x = W - size; S.vx = -S.vx * 0.5; }
    if (S.y > H - size) { S.y = H - size; S.vy = -Math.abs(S.vy) * 0.3; }
    if (Math.abs(S.vx) > 30) S.dir = S.vx > 0 ? 1 : -1;
    if (S.y <= 0) {
      S.y = 0;
      if (!S.bounced && S.vy < -900) {
        S.bounced = true; // 세게 떨어지면 한 번 통통
        S.vy = -S.vy * 0.25;
        S.vx *= 0.6;
      } else {
        land(now);
      }
    }
  }

  function land(now) {
    S.mode = 'ground';
    S.y = 0;
    S.vx = 0;
    S.vy = 0;
    S.behavior = 'sit'; // 착지하면 잠깐 앉아 쉰다
    S.behaviorUntil = now + 2500;
    api.setDragMode(false); // 창을 원래 높이로
    setIgnore(true); // 다음 마우스 이동 때 다시 판정
  }

  /** 끌기·낙하를 바로 끝내고 바닥에 내려놓는다 (숨김·단축키 등) */
  function cancelDrag() {
    if (press && press.dragging) lastDragEndAt = performance.now();
    press = null;
    charEl.classList.remove('dragging');
    if (S.mode !== 'ground') land(performance.now());
  }

  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !settings.dragEnabled) return;
    // 다른 포인터(손가락·펜)로 끄는 중이면 무시한다 — 끌기 상태가 덮어써져 멈추지 않게.
    // 끌기 전의 누름(놓음을 못 받고 남은 것 포함)은 새 누름으로 바꾼다.
    if (press && press.dragging && press.id !== e.pointerId) return;
    const r = charEl.getBoundingClientRect();
    press = {
      id: e.pointerId,
      sx: e.clientX,
      sy: e.clientY,
      offX: e.clientX - r.left,
      offBottom: r.bottom - e.clientY,
      dragging: false,
      samples: [],
    };
    // 떨어지는 도중에 잡으면 바로 다시 잡는다
    if (S.mode === 'fall') startDrag();
    try { canvas.setPointerCapture(e.pointerId); } catch { /* 이미 놓음 */ }
  });

  // 창 크기가 바뀌면(잡는 순간 창을 늘림) Chromium이 포인터 캡처를 놓는다.
  // 그래서 캔버스가 아니라 창 전체에서 움직임을 받고, 손을 뗐는지는 버튼 상태로 판단한다.
  window.addEventListener('pointermove', (e) => {
    if (!press || e.pointerId !== press.id) return;
    // 창 밖에서 놓아 pointerup을 못 받은 경우: 버튼이 떼어진 이동이 연달아 오면 놓은 것으로 본다.
    // (창 크기가 바뀐 직후 Chromium이 커서 위치를 맞추려고 버튼 0인 이동을 보내는 경우가 있어,
    //  끌기 시작 후 300ms 동안과 처음 한 번은 무시)
    if ((e.buttons & 1) === 0) {
      // 창을 늘린 직후 잠깐은 버튼 상태를 믿지 않는다
      if (press.dragging && performance.now() - press.dragStartAt < 300) return;
      press.releasedMoves = (press.releasedMoves || 0) + 1;
      if (press.releasedMoves >= 2) onPointerEnd(e);
      return;
    }
    press.releasedMoves = 0;
    if (!press.dragging) {
      if (Math.hypot(e.clientX - press.sx, e.clientY - press.sy) < DRAG_START_PX) return;
      startDrag();
    }
    moveDragTo(e.clientX, e.clientY);
  }, true);

  function onPointerEnd(e) {
    if (!press || e.pointerId !== press.id) return;
    if (press.dragging) endDrag();
    press = null;
  }
  window.addEventListener('pointerup', onPointerEnd, true);
  window.addEventListener('pointercancel', onPointerEnd, true);
  canvas.addEventListener('lostpointercapture', (e) => {
    // 아직 누르고 있으면 다시 잡는다 (실패해도 위의 창 전체 이벤트로 계속 끌 수 있다)
    if (press && e.pointerId === press.id) {
      try { canvas.setPointerCapture(e.pointerId); } catch { /* 이미 놓음 */ }
    }
  });

  // ---------- 클릭 통과 제어 ----------
  let ignoring = true;
  function setIgnore(ignore) {
    if (ignore === ignoring) return;
    ignoring = ignore;
    api.setIgnoreMouse(ignore);
  }

  function inside(el, x, y) {
    const r = el.getBoundingClientRect();
    return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  }

  function onCharacterPixel(x, y) {
    const r = canvas.getBoundingClientRect();
    if (x < r.left || x > r.right || y < r.top || y > r.bottom || !r.width) return false;
    try {
      // 화면 크기와 캔버스 해상도(128)가 다를 수 있으므로 비율로 바꾼다
      const px = clamp(Math.floor(((x - r.left) * BASE) / r.width), 0, BASE - 1);
      const py = clamp(Math.floor(((y - r.top) * BASE) / r.height), 0, BASE - 1);
      return ctx.getImageData(px, py, 1, 1).data[3] > 16; // 투명 픽셀은 통과
    } catch {
      return true; // 캔버스가 오염되면 사각형 기준
    }
  }

  document.addEventListener('mousemove', (e) => {
    if (S.mode === 'drag') { setIgnore(false); return; } // 잡고 있는 동안은 계속 받는다
    const { clientX: x, clientY: y } = e;
    const overOff = S.hover && inside(offBtn, x, y);
    const overChar = overOff || onCharacterPixel(x, y);
    const overBubble = (S.bubble && inside(bubbleEl, x, y)) || (S.inputOpen && inside(inputForm, x, y));

    if (overChar !== S.hover) {
      S.hover = overChar;
      charEl.classList.toggle('hover', overChar);
    }
    setIgnore(!(overChar || overBubble));
  });

  document.addEventListener('mouseleave', () => {
    if (S.mode === 'drag') return;
    S.hover = false;
    charEl.classList.remove('hover');
    setIgnore(true);
  });

  // ---------- 캐릭터 상호작용 ----------
  // 클릭: 쓰다듬기 / 더블클릭: 대화 입력 / 누른 채 끌기: 들어 올리기 / 우클릭: 설정 창
  // (TODO(확정 필요): 위젯 클릭 동작)
  canvas.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    // 캐릭터 그림 위에서, 바닥에 있을 때만.
    // 끌거나 떨어지는 중, 왼쪽 버튼·손가락으로 누르고 있는 중(터치 길게 누르기 포함),
    // 끌기를 막 끝낸 직후(오른쪽 버튼을 나중에 뗀 경우)에는 무시한다.
    if (S.mode !== 'ground' || press || performance.now() - lastDragEndAt < 300) return;
    if (!onCharacterPixel(e.clientX, e.clientY)) return;
    closeInput(false); // 포커스는 곧 열릴 설정 창이 가져간다
    api.openSettings();
  });
  canvas.addEventListener('click', () => {
    if (suppressClick || S.mode !== 'ground') return;
    S.pettingUntil = performance.now() + 1600;
    spawnHearts();
  });
  canvas.addEventListener('dblclick', () => {
    if (S.mode === 'ground') openInput();
  });

  offBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    closeInput(false);
    closeBubble();
    S.hover = false;
    charEl.classList.remove('hover');
    setIgnore(true);
    api.hide();
  });

  function spawnHearts() {
    for (let i = 0; i < 3; i += 1) {
      const h = document.createElement('span');
      h.className = 'heart';
      h.textContent = '♥';
      h.style.left = `${S.x + size * 0.31 + Math.random() * size * 0.375}px`;
      h.style.bottom = `${S.y + size * 0.78 + Math.random() * 16}px`;
      h.style.animationDelay = `${i * 140}ms`;
      stage.appendChild(h);
      setTimeout(() => h.remove(), 1500);
    }
  }

  // ---------- 말풍선 ----------
  function closeBubble() {
    if (!S.bubble) return;
    clearTimeout(S.bubble.timer);
    S.bubble = null;
    bubbleEl.classList.add('hidden');
    bubbleEl.classList.remove('error');
  }

  function scheduleAutoClose() {
    clearTimeout(S.bubble.timer);
    S.bubble.timer = setTimeout(() => {
      // 마우스를 올려 읽는 중이면 조금 더 기다린다
      if (bubbleEl.matches(':hover')) scheduleAutoClose();
      else closeBubble();
    }, Math.max(bubbleAutoCloseMs(), S.bubble.keepMs));
  }

  /** @param {{type?: 'notify'|'error', text: string, actions?: {label: string, action: string}[], sound?: boolean}} b */
  function showBubble(b) {
    if (!b || !b.text) return;
    closeBubble();
    S.bubble = { type: b.type === 'error' ? 'error' : 'notify', timer: null, keepMs: (Number(b.keepSec) || 0) * 1000 };
    bubbleText.textContent = String(b.text); // HTML로 그리지 않는다
    bubbleActions.replaceChildren();
    for (const a of Array.isArray(b.actions) ? b.actions.slice(0, 3) : []) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = String(a.label);
      btn.addEventListener('click', () => {
        api.bubbleAction(a.action);
        closeBubble();
      });
      bubbleActions.appendChild(btn);
    }
    bubbleEl.classList.toggle('error', S.bubble.type === 'error');
    bubbleEl.classList.remove('hidden');
    placeBubble(bubbleEl, bubbleTail);
    scheduleAutoClose();
    if (b.sound && settings.soundEnabled !== false) beep();
  }

  bubbleEl.addEventListener('click', (e) => {
    if (e.target === bubbleEl || e.target === bubbleText) closeBubble();
  });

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

  // ---------- 대화 입력 말풍선 (UI-002 껍데기) ----------
  function openInput() {
    // 이미 열려 있으면 쓰던 글을 지우지 않고 포커스만 (Shift+Q 같은 단축키를 입력 중에 눌러도 안전)
    if (S.inputOpen) {
      closeBubble(); // 입력 중에 뜬 말풍선이 입력창과 겹치지 않게
      inputEl.focus();
      return;
    }
    closeBubble();
    S.inputOpen = true;
    inputEl.value = '';
    inputForm.classList.remove('hidden');
    placeBubble(inputForm, inputTail);
    inputEl.focus();
  }

  function closeInput(releaseFocus = true) {
    if (!S.inputOpen) return;
    S.inputOpen = false;
    inputForm.classList.add('hidden');
    inputEl.blur();
    if (releaseFocus) api.releaseFocus();
  }

  inputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeInput();
    }
    // 한글 입력기 조합 중 Enter는 제출하지 않는다 (TER-001 한글 입력기)
    if (e.key === 'Enter' && (e.isComposing || e.keyCode === 229)) e.preventDefault();
  });

  // 다른 곳을 눌러 포커스를 잃으면 닫는다 (작업 방해 최소화)
  window.addEventListener('blur', () => closeInput(false));

  // 연속 제출 방지 (COR-001 Debounce)
  let lastSubmitAt = 0;
  inputForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = inputEl.value.trim();
    if (!text) return;
    const now = performance.now();
    if (S.waiting || now - lastSubmitAt < 800) return;
    lastSubmitAt = now;

    closeInput();
    S.waiting = true;
    try {
      const reply = await api.submitChat(text);
      S.waiting = false;
      if (reply) showBubble(reply);
    } catch {
      S.waiting = false;
      showBubble({ type: 'error', text: '요청을 처리하지 못했어요. 잠시 후 다시 시도해 주세요.' });
    }
  });

  // ---------- 메인 프로세스 이벤트 ----------
  api.on('widget:pop', () => {
    charEl.classList.remove('pop');
    void charEl.offsetWidth; // 애니메이션 재시작
    charEl.classList.add('pop');
  });
  api.on('bubble:show', showBubble);
  api.on('input:open', () => {
    cancelDrag(); // 끌거나 떨어지는 중이어도 단축키를 누르면 내려놓고 입력창을 연다
    openInput();
  });
  api.on('widget:cancel-drag', cancelDrag);
  api.on('settings:changed', (s) => { applySettings(s); S.behaviorUntil = 0; });
  api.on('widget:thinking', (ms) => {
    closeBubble();
    S.waiting = true;
    setTimeout(() => { S.waiting = false; }, Number(ms) || 2000);
  });

  // 네트워크 끊김·복구 안내 (UI-008, COR-002)
  window.addEventListener('offline', () => api.networkChanged(false));
  window.addEventListener('online', () => api.networkChanged(true));

  window.addEventListener('resize', () => {
    S.x = clamp(S.x, 0, Math.max(0, window.innerWidth - size));
  });

  // ---------- 시작 ----------
  api.setIgnoreMouse(true); // 다시 로드된 경우에도 클릭 통과 상태에서 시작한다
  applySettings(settings);
  api.init().then((init) => {
    applySettings(init.settings || {});
    for (const [state, urls] of Object.entries(init.frames || {})) {
      images[state] = urls.map((url) => {
        const img = new Image();
        img.src = url;
        return img;
      });
    }
    if (!navigator.onLine) api.networkChanged(false);
  });

  requestAnimationFrame(tick);
})();
