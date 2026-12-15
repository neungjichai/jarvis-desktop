// 구글 캘린더 동기화 + 일정 알림 엔진 (SFR-003).
// - 오늘 0시부터 SYNC_DAYS일치 일정을 받아 두고, 이후에는 바뀐 것만 받는다(증분 동기화).
// - 받아 둔 일정은 암호화해 저장한다. 인터넷이 끊겨도 알림이 동작한다 (DAR-001).
// - 시작 10분·5분 전에 onAlert를 부른다.
// - 연결 방법은 둘 중 하나: iCal 비공개 주소(읽기만, ical-feed.js) 또는 구글 로그인(읽기·쓰기, google-auth.js).
const crypto = require('crypto');
const { CalendarError } = require('./calendar-errors');
const {
  normalizeEvent, toApiTimes, toDateStr, parseDateStr, addDays,
} = require('./google-calendar');

const SYNC_DAYS = 90;
const SYNC_EVERY_MS = 3 * 60_000;
const ICAL_SYNC_EVERY_MS = 5 * 60_000; // iCal은 바뀐 것만 받을 수 없어 매번 전체를 받으므로 덜 자주
const RETRY_MS = 60_000; // 실패했을 때 다시 시도하는 간격
const TICK_MS = 10_000;
const FRESH_MS = 5_000; // 이보다 최근에 동기화했으면 조회 전에 다시 받지 않는다
const LEAD_MINUTES = [10, 5];
const TITLE_MAX = 200;
const LOCATION_MAX = 300;
const CACHE_VERSION = 1;
const ALERT_WAIT_MS = 4_000; // 그때 동기화를 기다리는 최대 시간
const EVENT_ID_RE = /^hj[0-9a-f]{32}$/;
const NO_ICAL = { isConnected: () => false, remove() {} };

/**
 * @param {{
 *   auth: object, api: object, ical?: object,
 *   cacheStore: { read(): any, write(v: any): void, remove(): void },
 *   isAllowedMeetingUrl: (url: string) => boolean,
 *   alertsEnabled: () => boolean,
 *   onAlert: (events: { title: string, minutesBefore: number, meetingUrl: string | null }[]) => void,
 *   onChange?: () => void,
 *   onAddressInvalid?: () => void, iCal 주소가 재설정되는 등 더는 읽을 수 없을 때 한 번
 *   now?: () => number,
 * }} deps
 */
function createCalendarService({
  auth, api, ical = NO_ICAL, cacheStore, isAllowedMeetingUrl, alertsEnabled, onAlert, onChange = () => {}, onAddressInvalid = () => {}, now = Date.now,
}) {
  let events = new Map(); // id → 일정
  let syncToken = null;
  let windowFrom = 0; // 마지막 전체 동기화의 기간
  let windowTo = 0;
  let calendarName = '';
  let lastSyncAt = 0;
  let nextSyncAt = 0;
  let lastError = null;
  let needsReauth = false;
  let addressFailures = 0; // 마지막 성공 뒤 iCal 주소가 거절된 횟수
  let chosen = null; // 마지막으로 고른 연결 방법
  let cachePending = false; // 시작할 때 파일을 잠깐 못 읽어 캐시를 아직 못 불러옴
  let generation = 0; // 연결·해제 때마다 +1. 그 전에 시작한 동기화 결과는 버린다
  let mutations = 0; // 앱에서 일정을 바꾼 횟수. 동기화 도중 바뀌면 다시 받는다
  let syncing = null;
  let timer = null;
  let alertsHeld = false; // 알리기 전에 동기화를 기다리는 중
  const alerted = new Map(); // "id|시작|분" → 시작 시각. 같은 알림을 두 번 띄우지 않는다 (앱을 다시 켜도)

  const startOfToday = () => {
    const d = new Date(now());
    return new Date(d.getFullYear(), d.getMonth(), d.getDate());
  };
  /** 지금 연결 방법. 둘 다 남아 있으면(바꿀 때 파일을 못 지운 경우) 마지막으로 고른 것 */
  const method = () => {
    const [google, address] = [auth.isConnected(), ical.isConnected()];
    if (google && address) return chosen || 'google';
    return google ? 'google' : address ? 'ical' : null;
  };
  const isConnected = () => method() !== null;
  const source = () => (method() === 'ical' ? ical : api);
  const syncEvery = () => (method() === 'ical' ? ICAL_SYNC_EVERY_MS : SYNC_EVERY_MS);
  const notConnected = () => new CalendarError(needsReauth ? 'reauth' : 'not-connected');

  function resetData({ keepAlerted = false } = {}) {
    generation += 1;
    cachePending = false;
    events = new Map();
    syncToken = null;
    windowFrom = 0;
    windowTo = 0;
    calendarName = '';
    lastSyncAt = 0;
    nextSyncAt = 0;
    lastError = null;
    addressFailures = 0;
    syncing = null;
    if (!keepAlerted) alerted.clear();
    try {
      cacheStore.remove();
    } catch (err) {
      console.error('[calendar] 캐시 삭제 실패', err.code);
    }
  }

  function saveCache() {
    try {
      cacheStore.write({
        v: CACHE_VERSION, method: method(), events: [...events.values()], syncToken, windowFrom, windowTo, calendarName, lastSyncAt, alerted: [...alerted],
      });
    } catch (err) {
      console.error('[calendar] 캐시 저장 실패', err.message); // 캐시가 없어도 동작은 한다
    }
  }

  function loadCache() {
    let c = null;
    cachePending = false;
    try {
      c = cacheStore.read();
    } catch (err) {
      cachePending = true;
      console.error('[calendar] 캐시를 읽지 못함', err.code);
    }
    if (!c || c.v !== CACHE_VERSION) return;
    chosen = c.method || chosen;
    if (!isConnected()) {
      cachePending = true; // 주소·토큰 파일을 잠깐 못 읽은 것일 수 있다 → 읽히면 다시 불러온다
      needsReauth = c.needsReauth === true; // 앱을 다시 켜도 "만료됐어요" 안내를 이어 간다
      return;
    }
    if (!Array.isArray(c.events) || (c.method || 'google') !== method()) return; // 다른 방법으로 받은 기록은 쓰지 않는다
    events = new Map(c.events.map((e) => [e.id, e]));
    syncToken = c.syncToken || null;
    windowFrom = c.windowFrom || 0;
    windowTo = c.windowTo || 0;
    calendarName = c.calendarName || '';
    lastSyncAt = c.lastSyncAt || 0;
    for (const [key, start] of c.alerted || []) alerted.set(key, start);
  }

  /** 연결 방법을 바꿀 때 지우지 못하고 남은 이전 연결을 지운다 */
  function dropLeftover() {
    if (!chosen || !auth.isConnected() || !ical.isConnected()) return;
    if (chosen === 'ical') auth.disconnect();
    else removeAddress();
  }

  /** 구글 로그인을 쓰는 동안에는 주소 파일을 못 지워도 계속한다 (다음에 켤 때 다시 지운다) */
  function removeAddress() {
    try {
      ical.remove({ force: true });
    } catch (err) {
      console.error('[calendar] iCal 주소 삭제 실패', err.detail);
    }
  }

  const inWindow = (e) => e.end >= windowFrom && e.start < windowTo;

  function applyRaw(raw) {
    const e = normalizeEvent(raw, isAllowedMeetingUrl);
    if (e && inWindow(e)) events.set(e.id, e);
    else if (raw && raw.id) events.delete(raw.id);
    return e;
  }

  // ---------- 동기화 ----------
  async function fetchAndApply(gen) {
    for (let attempt = 0; ; attempt += 1) {
      const seen = mutations;
      const from = startOfToday().getTime();
      const to = addDays(new Date(from), SYNC_DAYS).getTime();
      const incremental = Boolean(syncToken) && windowFrom === from; // 날짜가 바뀌면 기간을 옮겨 전체를 다시 받는다
      let r;
      try {
        r = incremental ? await api.listChanges(syncToken) : await source().listRange(from, to);
      } catch (err) {
        if (gen === generation && incremental && (err.code === 'gone' || err.code === 'invalid')) {
          syncToken = null; // 동기화 토큰 만료 → 전체 다시 받기
          continue;
        }
        throw err;
      }
      if (gen !== generation) return;
      if (seen !== mutations && attempt < 3) continue; // 받는 동안 앱에서 일정을 바꿈 → 옛 결과로 덮지 않게 다시
      if (!incremental) {
        events = new Map();
        windowFrom = from;
        windowTo = to;
      }
      for (const raw of r.items) applyRaw(raw);
      syncToken = r.syncToken;
      calendarName = r.calendarName || calendarName;
      return;
    }
  }

  /** 지금 동기화한다. 진행 중이면 그 결과를 기다린다. 실패하면 예외 */
  function sync() {
    if (!isConnected()) return Promise.reject(notConnected());
    if (syncing) return syncing;
    if (cachePending) loadCache();
    const gen = generation;
    const p = (async () => {
      try {
        await fetchAndApply(gen);
        if (gen !== generation) throw notConnected();
        lastError = null;
        addressFailures = 0;
        lastSyncAt = now();
        nextSyncAt = lastSyncAt + syncEvery();
        saveCache();
      } catch (err) {
        if (gen === generation) {
          lastError = err instanceof CalendarError ? err : new CalendarError('server', { detail: err.message });
          const rejected = lastError.code === 'ical-address';
          if (rejected) addressFailures += 1;
          nextSyncAt = now() + (lastError.code === 'rate' || (rejected && addressFailures > 1) ? syncEvery() : RETRY_MS);
          console.error('[calendar] 동기화 실패', lastError.code, lastError.detail || '');
          if (rejected && addressFailures === 2) onAddressInvalid(); // 한 번은 일시적인 오류일 수 있다
        }
        throw err;
      } finally {
        if (syncing === p) syncing = null;
        if (gen === generation) onChange();
      }
    })();
    syncing = p;
    return p;
  }

  const syncQuietly = () => sync().catch(() => {});

  // ---------- 일정 알림 ----------
  const alertKey = (e, lead) => `${e.id}|${e.start}|${lead}`;
  const dueLeads = (e, t) => LEAD_MINUTES.filter((lead) => e.start - t <= lead * 60_000);

  function checkAlerts() {
    const t = now();
    for (const [key, start] of alerted) if (start <= t) alerted.delete(key);
    if (!alertsEnabled()) return;
    const due = [];
    for (const e of events.values()) {
      if (e.allDay || e.declined || e.start <= t) continue;
      const leads = dueLeads(e, t);
      if (!leads.length) continue;
      const lead = Math.min(...leads); // 절전 등으로 10분 전을 놓쳤으면 5분 전 알림 한 번만
      const isNew = !alerted.has(alertKey(e, lead));
      for (const l of leads) alerted.set(alertKey(e, l), e.start);
      if (isNew) due.push(e);
    }
    if (!due.length) return;
    saveCache();
    due.sort((a, b) => a.start - b.start);
    onAlert(due.map((e) => ({
      title: e.title || '(제목 없음)',
      minutesBefore: Math.ceil((e.start - t) / 60_000),
      meetingUrl: e.meetingUrl,
    })));
  }

  /** 방금 앱에서 등록·수정한 일정은 이미 지난 알림 시점을 다시 알리지 않는다 */
  function skipPassedAlerts(e) {
    if (!e || e.allDay) return;
    for (const l of dueLeads(e, now())) alerted.set(alertKey(e, l), e.start);
  }

  function tick() {
    if (!isConnected()) return;
    if (cachePending) loadCache();
    const every = syncEvery();
    const wait = nextSyncAt - now();
    // 시계를 뒤로 돌렸으면(wait가 주기보다 김) 기다리지 않는다
    if ((wait <= 0 || wait > every) && !syncing) {
      const p = syncQuietly();
      if (now() - lastSyncAt > 2 * every && !alertsHeld) { // 절전·재시작 등으로 오래 동기화하지 못함
        // 자는 동안 폰에서 취소·변경한 일정을 알리지 않게 먼저 동기화한다. 늦어지면 받아 둔 일정으로 알린다
        alertsHeld = true;
        let late;
        Promise.race([p, new Promise((r) => { late = setTimeout(r, ALERT_WAIT_MS); })]).then(() => {
          clearTimeout(late);
          alertsHeld = false;
          if (isConnected()) checkAlerts();
        });
      }
    }
    if (!alertsHeld) checkAlerts();
  }

  // ---------- 조회 ----------
  const overlapping = (list, from, to) => list
    .filter((e) => !e.declined && e.start < to && (e.end > from || (e.start === e.end && e.start >= from)))
    .sort((a, b) => a.start - b.start || Number(b.allDay) - Number(a.allDay) || a.end - b.end);

  /**
   * 기간 안의 일정. 먼저 동기화하고, 실패하면 저장해 둔 일정으로 답한다.
   * @returns {Promise<{ events: object[], stale: boolean }>} stale=true면 마지막 동기화 기준
   */
  async function range(from, to) {
    if (!isConnected()) throw notConnected();
    let failure = null;
    if (Math.abs(now() - lastSyncAt) > FRESH_MS || windowFrom !== startOfToday().getTime()) {
      try {
        await sync();
      } catch (err) {
        if (!isConnected() || (err.code === 'ical-address' && addressFailures > 1)) throw err; // 주소를 다시 넣어야 하는데 옛 기록으로 답하지 않는다
        failure = err;
      }
    }
    if (from >= windowFrom && to <= windowTo) {
      return { events: overlapping([...events.values()], from, to), stale: Boolean(failure) };
    }
    if (failure) throw failure; // 받아 둔 기간 밖은 인터넷이 있어야 한다
    const r = await source().listRange(from, to);
    const list = r.items.map((raw) => normalizeEvent(raw, isAllowedMeetingUrl)).filter(Boolean);
    return { events: overlapping(list, from, to), stale: false };
  }

  /** 받아 둔 일정 중 오늘부터의 목록 (일정 창용) */
  function upcoming() {
    return overlapping([...events.values()], startOfToday().getTime(), Infinity);
  }

  // ---------- 등록·수정·삭제 ----------
  const invalid = (message) => new CalendarError('invalid', { message });

  function checkTitle(value) {
    const title = String(value || '').trim();
    if (!title) throw invalid('일정 제목을 입력해 주세요.');
    if (title.length > TITLE_MAX) throw invalid(`제목은 ${TITLE_MAX}자까지 쓸 수 있어요.`);
    return title;
  }

  function checkLocation(value) {
    const location = String(value || '').trim();
    if (location.length > LOCATION_MAX) throw invalid(`장소는 ${LOCATION_MAX}자까지 쓸 수 있어요.`);
    return location;
  }

  function checkTimes({ allDay, start, end }) {
    if (!Number.isFinite(start) || !Number.isFinite(end)) throw invalid('날짜와 시간을 확인해 주세요.');
    if (end < start || (allDay && end === start)) throw invalid('끝나는 때가 시작보다 빨라요.');
    return { allDay: Boolean(allDay), start, end };
  }

  /** 등록 요청 ID. 같은 ID로 다시 보내면 구글이 중복 등록을 막아 준다 (허용 문자: a~v, 0~9) */
  const newEventId = () => `hj${crypto.randomBytes(16).toString('hex')}`;

  function afterMutation(raw) {
    mutations += 1;
    const e = applyRaw(raw);
    skipPassedAlerts(e);
    saveCache();
    onChange();
    return e;
  }

  /** 요청하는 사이 연결을 끊었거나 다른 계정으로 바꿨으면 결과를 목록에 넣지 않는다 */
  async function guarded(fn) {
    if (method() === 'ical') throw new CalendarError('readonly');
    if (!auth.isConnected()) throw notConnected();
    const gen = generation;
    const r = await fn();
    if (gen !== generation) throw notConnected();
    return r;
  }

  /** @param {{ title, location?, allDay, start: number, end: number, id?: string }} input id는 다시 시도할 때 같은 값을 쓴다 */
  async function create(input) {
    const summary = checkTitle(input.title);
    const location = checkLocation(input.location);
    const times = checkTimes(input);
    const id = EVENT_ID_RE.test(input.id) ? input.id : newEventId();
    const insert = (eventId) => api.insert({ id: eventId, summary, ...(location ? { location } : {}), ...toApiTimes(times) });
    const raw = await guarded(async () => {
      try {
        return await insert(id);
      } catch (err) {
        if (err.code !== 'exists') throw err;
        // 앞선 요청이 이미 등록됐는데 응답만 못 받은 경우. 그 뒤 고친 내용이 있을 수 있으니 지금 내용으로 맞춘다.
        const made = await api.get(id);
        if (made.status === 'cancelled') return insert(newEventId()); // 그사이 다른 곳에서 지웠으면 새로 등록
        return api.patch(id, { summary, location, ...toApiTimes(times, true) });
      }
    });
    return afterMutation(raw);
  }

  function editable(id) {
    const e = events.get(String(id));
    if (!e) throw new CalendarError('gone');
    if (!e.editable) throw new CalendarError('forbidden');
    return e;
  }

  /** 다른 곳에서 먼저 바뀌었거나 지워졌으면 목록을 새로 받고 알린다 */
  async function withRefreshOnConflict(id, fn) {
    try {
      return await guarded(fn);
    } catch (err) {
      if (err.code === 'gone' && events.delete(id)) {
        mutations += 1;
        saveCache();
        onChange();
      }
      if (err.code === 'conflict') await syncQuietly();
      throw err;
    }
  }

  const minute = (ms) => Math.floor(ms / 60_000);

  /**
   * @param {string} id
   * @param {object} input
   * @param {{ base?: object, etag?: string }} [opened] 수정 창을 열었을 때의 내용과 버전.
   *   사용자가 바꾼 항목만 골라 보내고, 그사이 다른 곳에서 바뀌었으면 덮어쓰지 않고 'conflict'로 알린다.
   */
  async function update(id, input, { base, etag } = {}) {
    const before = editable(id);
    const from = base || before;
    const body = {}; // 바뀐 항목만 보낸다 (설명·참석자 등은 그대로 남는다)
    const changed = (key) => String(input[key] || '').trim() !== String(from[key] || '').trim();
    if (changed('title')) body.summary = checkTitle(input.title);
    if (changed('location')) body.location = checkLocation(input.location);
    if (Boolean(input.allDay) !== from.allDay || minute(input.start) !== minute(from.start) || minute(input.end) !== minute(from.end)) {
      Object.assign(body, toApiTimes(checkTimes(input), true));
    }
    if (!Object.keys(body).length) return before;
    return afterMutation(await withRefreshOnConflict(before.id, () => api.patch(before.id, body, etag || before.etag)));
  }

  /** @param {string} [etag] 사용자가 보고 있던 버전. 그사이 바뀐 일정은 지우지 않는다 */
  async function remove(id, etag) {
    const before = editable(id);
    await withRefreshOnConflict(before.id, () => api.remove(before.id, etag || before.etag));
    mutations += 1;
    events.delete(before.id);
    saveCache();
    onChange();
  }

  // ---------- 연결 ----------
  async function connect() {
    const p = auth.connect();
    onChange(); // "브라우저에서 로그인 중" 표시
    try {
      await p;
    } catch (err) {
      onChange();
      throw err;
    }
    needsReauth = false;
    chosen = 'google';
    if (ical.isConnected()) removeAddress(); // 연결은 한 가지만 쓴다
    resetData(); // 다른 계정으로 바꿔 연결했을 수 있다
    await firstSync();
    return status();
  }

  /** 연결 직후의 동기화. 기다리는 동안 연결을 끊거나 바꿨으면 "연결했어요"라고 하지 않게 예외를 던진다 */
  async function firstSync(alsoWait) {
    const gen = generation;
    saveCache(); // 고른 방법을 먼저 남긴다
    await syncQuietly();
    const r = await alsoWait;
    if (gen !== generation) throw new CalendarError('cancelled', { message: '그사이 연결 상태가 바뀌었어요.' });
    return r;
  }

  /**
   * iCal 비공개 주소로 연결한다(주소 변경 포함). 읽어지는 주소인지 확인한 뒤에만 저장하고, 실패하면 지금 연결을 그대로 둔다.
   * @returns {Promise<{ revoked: boolean }>} revoked=false면 쓰던 구글 로그인의 권한을 구글 쪽에서 취소하지 못함
   */
  async function connectIcal(input) {
    const gen = generation;
    const checked = await ical.check(input);
    if (gen !== generation) throw invalid('그사이 연결 상태가 바뀌어서 저장하지 않았어요. 다시 시도해 주세요.');
    const keepAlerted = method() === 'ical'; // 같은 주소를 다시 넣어도 이미 알린 일정을 또 알리지 않는다
    ical.save(checked);
    needsReauth = false;
    chosen = 'ical';
    const revoking = auth.disconnect(); // 로그인 대기도 취소한다
    resetData({ keepAlerted });
    onChange();
    return { revoked: await firstSync(revoking) };
  }

  /** @returns {Promise<boolean>} 구글 쪽 권한까지 취소했는지 (이 PC의 정보는 항상 지운다. 쓰던 iCal 주소를 지우지 못하면 예외) */
  async function disconnect() {
    if (method() === 'google') removeAddress(); // 전에 못 지운 파일이 있으면 함께
    else ical.remove();
    needsReauth = false;
    const revoked = auth.disconnect();
    resetData();
    onChange();
    return revoked;
  }

  /**
   * 구글 키를 바꾸거나 지운다. 로그인은 키에 묶여 있으므로 다른 키가 되면 연결도 해제한다.
   * @param {() => void} change 키 저장·삭제. 실패해 예외를 던지면 연결은 그대로 둔다
   * @returns {Promise<{ disconnected: boolean, revoked?: boolean }>} revoked=false면 구글 쪽 권한은 취소하지 못함
   */
  async function changeKey(change) {
    const linked = auth.linkedClientId();
    change();
    auth.cancelConnect(); // 이전 키로 로그인하던 중이면 그만둔다
    if (method() === 'ical') { // 주소 연결은 구글 키와 상관없다
      onChange();
      return { disconnected: false };
    }
    const key = auth.credentials();
    if (linked && (!key || key.clientId !== linked)) {
      return { disconnected: true, revoked: await disconnect() };
    }
    auth.dropPendingRefresh();
    generation += 1; // 예전 보안 비밀로 하던 동기화는 버린다
    syncing = null;
    lastError = null;
    nextSyncAt = 0; // 보안 비밀만 고쳤으면 바로 다시 시도한다
    onChange();
    return { disconnected: false };
  }

  /** 토큰이 만료·폐기됐을 때 auth가 부른다 */
  function handleReauthNeeded() {
    needsReauth = true;
    resetData();
    try {
      cacheStore.write({ v: CACHE_VERSION, needsReauth: true });
    } catch (err) {
      console.error('[calendar] 상태 저장 실패', err.message);
    }
    onChange();
  }

  function status() {
    const how = method();
    const connected = how !== null;
    const key = auth.credentials();
    return {
      configured: Boolean(key),
      keySource: key ? key.source : null, // 'user'면 설정 창에서 입력한 키
      clientId: key ? key.clientId : '', // 보안 비밀은 화면으로 보내지 않는다
      connected,
      method: how, // 'google' | 'ical' | null. iCal 주소 자체는 화면으로 보내지 않는다
      readOnly: how === 'ical',
      syncMinutes: syncEvery() / 60_000,
      connecting: auth.isConnecting(),
      needsReauth: needsReauth && !connected,
      calendarName: connected ? calendarName : '',
      lastSyncAt: connected ? lastSyncAt : 0,
      error: connected && lastError ? lastError.message : null,
      syncDays: SYNC_DAYS,
    };
  }

  function start() {
    if (timer) return;
    loadCache();
    dropLeftover();
    timer = setInterval(tick, TICK_MS);
    tick();
  }

  function stop() {
    clearInterval(timer);
    timer = null;
    auth.cancelConnect();
  }

  return {
    start,
    stop,
    tick,
    sync,
    syncQuietly,
    connect,
    connectIcal,
    cancelConnect: () => auth.cancelConnect(),
    disconnect,
    handleReauthNeeded,
    changeKey,
    status,
    range,
    upcoming,
    create,
    update,
    remove,
    newEventId,
    find: (id) => events.get(String(id)) || null,
  };
}

/**
 * 일정 창 입력칸 → { title, location, allDay, start, end }. 종일 일정의 endDate는 마지막 날(그날 포함)이다.
 * 형식이 틀리면 start·end가 NaN이 되고 checkInput이 안내한다.
 */
function fromForm(form) {
  const f = form && typeof form === 'object' ? form : {};
  const allDay = Boolean(f.allDay);
  const at = (date, time) => {
    const d = parseDateStr(date);
    if (!d) return NaN;
    if (allDay) return d.getTime();
    const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(time || ''));
    return m ? new Date(d.getFullYear(), d.getMonth(), d.getDate(), Number(m[1]), Number(m[2])).getTime() : NaN;
  };
  const start = at(f.startDate, f.startTime);
  const last = at(f.endDate, f.endTime);
  const end = allDay && last >= start ? addDays(new Date(last), 1).getTime() : last;
  return { title: String(f.title || ''), location: String(f.location || ''), allDay, start, end };
}

/** 일정 → 일정 창에 보낼 내용 */
function toView(e) {
  const pad = (n) => String(n).padStart(2, '0');
  const time = (d) => (e.allDay ? '' : `${pad(d.getHours())}:${pad(d.getMinutes())}`);
  const first = new Date(e.start);
  const last = e.allDay ? addDays(new Date(e.end), -1) : new Date(e.end);
  return {
    id: e.id,
    version: e.etag,
    title: e.title,
    location: e.location,
    allDay: e.allDay,
    startDate: toDateStr(first),
    startTime: time(first),
    endDate: toDateStr(last),
    endTime: time(last),
    hasMeeting: Boolean(e.meetingUrl),
    hasLink: Boolean(e.link),
    recurring: e.recurring,
    editable: e.editable,
  };
}

module.exports = { createCalendarService, fromForm, toView };
