// 브라우저 백업 데모용 가짜 메인 프로세스.
// Electron이 없어도 같은 렌더러 코드(src/renderer)를 그대로 돌려서 화면을 보여준다.
(() => {
  const listeners = {};
  const actions = new Map();
  let seq = 0;
  const emit = (ch, p) => listeners[ch] && listeners[ch](p);

  const stage = () => document.getElementById('stage');

  function bubble(b) {
    const payload = {
      type: b.type,
      text: b.text,
      sound: b.sound,
      actions: (b.actions || []).map((a) => {
        seq += 1;
        actions.set(`a${seq}`, a.run);
        return { label: a.label, action: `a${seq}` };
      }),
    };
    showWidget();
    emit('bubble:show', payload);
  }

  function showWidget(pop) {
    stage().style.visibility = 'visible';
    if (pop) emit('widget:pop');
  }

  // main/timers.js 와 같은 규칙
  const MAX_MS = 24 * 3_600_000;

  // "타이머"·"알람"이라고 분명히 말했는지
  const EXPLICIT_TIMER_RE = /타이머|알람/;
  // 타이머 표현: "3분 타이머", "10초 뒤", "1시간 반 후에", "20분만 있다가", "10분이 지나면", "10분 이후에", "5분 기다렸다가"
  // ("오후"의 '후'처럼 단위와 떨어진 글자는 치지 않는다)
  const TIMER_WORD_RE = /타이머|알람|(?:시간|분|초|반)\s*(?:만|정도|쯤|이)?\s*(?:뒤|후|있다|있으면|이따|지나|지난|지났|기다)/;
  // 날짜·시각이 들어 있으면 일정 문장이다 (예: "내일 오후 3시 30분", "3시 회의 10분 전에") → 로컬 타이머가 아님
  // ("10분 전화"의 '전', "월급", "2일차"는 치지 않는다)
  const DATE_TIME_RE = /오전|오후|정오|자정|오늘|내일|모레|글피|어제|이번\s*주|다음\s*주|주말|[월화수목금토일]요일|\d+\s*시(?!간)|\d+\s*월(?!급)|\d+\s*일(?![차째])|\d{1,2}\s*:\s*\d{2}|(?:시간|분|초|반)\s*전(?:에|부터|까지)?(?![가-힣])/;
  // 일정 등록·변경 표현. "타이머"·"알람"이라고 말하지 않았으면 일정 문장으로 본다 (예: "10분 뒤 회의 잡아줘", "회의 30분 뒤로 미뤄줘")
  // ("물 추가해야 하니까 알려줘"처럼 할 일을 알려 달라는 말은 타이머다)
  const SCHEDULE_WORD_RE = /일정|캘린더|스케줄|잡아|(?:등록|예약)\s*해|(?:등록|예약|추가)\s*(?:좀\s*)?(?:부탁|해\s*(?:줘|주|줄|$))|(?:회의|미팅|약속|예약|수업|모임).*(?:넣어|만들어|적어|취소|삭제|미뤄|미루|당겨|옮겨|변경|바꿔)/;
  // 이어진 시간 표현 한 덩어리: "1시간 30분", "1시간 반", "3분 30초", "3분 반", "10초"
  const DURATION_RE = /(?<![\d.])(?:(\d+)\s*시간(?:\s*(반)|(?:\s*(\d+)\s*분)?(?:\s*(\d+)\s*초)?)|(\d+)\s*분(?:\s*(반)|\s*(\d+)\s*초)?|(\d+)\s*초)(?![\d.])/g;

  /** @returns {null | { ms: number, label: string }} */
  function parseLocalTimer(text) {
    const t = String(text || '');
    if (!TIMER_WORD_RE.test(t) || DATE_TIME_RE.test(t)) return null;
    if (SCHEDULE_WORD_RE.test(t) && !EXPLICIT_TIMER_RE.test(t)) return null;
    if (/\d\s*\.\s*\d/.test(t)) return null; // "1.5시간"은 로컬에서 다루지 않는다
    const found = [...t.matchAll(DURATION_RE)];
    if (found.length !== 1) return null; // "3분, 5분"처럼 시간이 여러 개면 AI에 맡긴다
    const g = found[0];
    const h = Number(g[1] || 0);
    const m = Number(g[3] || g[5] || 0) + (g[2] ? 30 : 0);
    const s = Number(g[4] || g[7] || g[8] || 0) + (g[6] ? 30 : 0);
    const ms = ((h * 60 + m) * 60 + s) * 1000;
    if (!ms || ms > MAX_MS) return null;
    const label = [h && `${h}시간`, m && `${m}분`, s && `${s}초`].filter(Boolean).join(' ');
    return { ms, label };
  }

  // main/settings.js DEFAULTS와 같은 값 (이동 빈도만 시연용으로 '자주')
  const demoSettings = {
    moveFrequency: 'often', walkSpeed: 'normal', characterScale: 100,
    dragEnabled: true, throwEnabled: true, bubbleAutoCloseSec: 8, soundEnabled: true,
    hotkey: 'Control+Alt+J', autoLaunch: false,
  };

  window.jarvis = {
    init: async () => ({
      settings: { ...demoSettings },
      frames: {},
      characterSize: 128,
    }),
    setIgnoreMouse: () => {},
    // 잡아서 옮기는 동안 위젯 영역을 작업 표시줄 위 전체 높이로 늘린다 (main의 widget:drag-mode 흉내)
    setDragMode: (on) => { stage().classList.toggle('expanded', Boolean(on)); },
    hide: () => { stage().style.visibility = 'hidden'; },
    releaseFocus: () => {},
    // 데모에는 설정 창이 없으므로 안내만 한다 (실제 앱에서는 캐릭터 우클릭 → 설정 창)
    openSettings: () => bubble({ type: 'notify', text: '실제 앱에서는 여기서 설정 창이 열려요. (데모에는 설정 창이 없어요)' }),
    networkChanged: (online) => bubble(online
      ? { type: 'notify', text: '인터넷에 다시 연결됐어요!' }
      : { type: 'error', text: '인터넷 연결이 끊겼어요. 연결되면 다시 시도할게요. 타이머는 계속 쓸 수 있어요.' }),
    submitChat: async (text) => {
      const t = parseLocalTimer(text);
      if (t) {
        setTimeout(() => bubble({ type: 'notify', text: `⏰ ${t.label} 타이머가 끝났어요!`, sound: true }), t.ms);
        return { type: 'notify', text: `${t.label} 타이머를 맞췄어요. 끝나면 알려드릴게요!` };
      }
      await new Promise((r) => setTimeout(r, 1500));
      return { type: 'notify', text: '데모에서는 "3분 타이머 맞춰줘"처럼 타이머만 맞출 수 있어요. 일정 조회·등록은 실제 앱에서 구글 캘린더를 연결하면 돼요.' };
    },
    bubbleAction: (id) => { const fn = actions.get(id); actions.delete(id); if (fn) fn(); },
    on: (ch, fn) => { listeners[ch] = fn; return () => delete listeners[ch]; },
  };

  // 데모 패널 버튼
  window.demo = {
    show: () => showWidget(true),
    chat: () => emit('input:open'),
    schedule: () => bubble({
      type: 'notify', sound: true,
      text: '📅 5분 뒤 "캡스톤 팀 회의" 일정이 있어요.',
      actions: [{ label: '회의 참석', run: () => window.open('https://meet.google.com/', '_blank') }],
    }),
    scheduleNoLink: () => bubble({ type: 'notify', sound: true, text: '📅 10분 뒤 "도서관 스터디" 일정이 있어요.' }),
    thinking: () => {
      emit('widget:thinking', 2500);
      setTimeout(() => bubble({ type: 'notify', text: '오늘 남은 일정은 2개예요.\n· 15:00 팀 회의\n· 19:00 헬스장' }), 2500);
    },
    timer: () => {
      setTimeout(() => bubble({ type: 'notify', text: '⏰ 10초 타이머가 끝났어요!', sound: true }), 10000);
      bubble({ type: 'notify', text: '10초 타이머를 맞췄어요. 끝나면 알려드릴게요!' });
    },
    update: () => bubble({
      type: 'notify', text: '새 버전 v0.2.0이 나왔어요!',
      actions: [{ label: '다운로드', run: () => {} }],
    }),
    offline: () => window.jarvis.networkChanged(false),
    freq: (f) => { demoSettings.moveFrequency = f; emit('settings:changed', { ...demoSettings }); },
    scale: (n) => {
      demoSettings.characterScale = n;
      stage().style.height = `${Math.round((128 * n) / 100) + 132}px`; // main/widget-window.js와 같은 규칙
      emit('settings:changed', { ...demoSettings });
    },
  };

  // Ctrl+Alt+J 흉내
  window.addEventListener('keydown', (e) => {
    if (e.ctrlKey && e.altKey && (e.key === 'j' || e.key === 'J')) { e.preventDefault(); showWidget(); emit('input:open'); }
  });
})();
