// 구글 캘린더 연동 테스트: npm test (Electron·인터넷 없이 가짜 구글 서버로 확인)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createGoogleAuth, SCOPE } = require('../src/main/google-auth');
const { createCalendarApi, findMeetingUrl, normalizeEvent } = require('../src/main/google-calendar');
const { createCalendarService, fromForm, toView } = require('../src/main/calendar-service');
const { createCalendarChat } = require('../src/main/calendar-chat');
const { parseCalendarCommand } = require('../src/main/calendar-parser');
const { parseLocalTimer } = require('../src/main/timers');
const { findCredentials, parseKeyInput, createKeyStore } = require('../src/main/google-credentials');
const { createFakeGoogle } = require('./fake-google');

console.error = () => {}; // 일부러 낸 실패의 로그는 숨긴다

const MIN = 60_000;
const allowed = (url) => {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && ['meet.google.com', 'zoom.us'].some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`));
  } catch {
    return false;
  }
};

function memoryStore() {
  return {
    data: null,
    ok: true,
    available() { return this.ok; },
    read() { return this.data && JSON.parse(this.data); },
    write(v) { if (!this.ok) throw new Error('암호화 불가'); this.data = JSON.stringify(v); },
    remove() { this.data = null; },
  };
}

// 2026-12-15(화) 14:00
const NOW = new Date(2026, 11, 15, 14, 0).getTime();
const at = (d, h, m = 0) => new Date(2026, 11, d, h, m).getTime();

function setup({ browser = {}, creds = { clientId: 'test.apps.googleusercontent.com', clientSecret: 'shh' }, loginTimeoutMs } = {}) {
  const g = createFakeGoogle();
  const t = {
    g, now: NOW, alerts: [], reauth: 0, alertsOn: true, changes: 0, bubbles: [], tokenStore: memoryStore(), cacheStore: memoryStore(),
  };
  t.build = (getCredentials = () => creds) => {
    const auth = createGoogleAuth({
      fetch: g.fetch,
      openExternal: typeof browser === 'function' ? browser : g.browser(browser),
      store: t.tokenStore,
      getCredentials,
      onReauthNeeded: () => { t.reauth += 1; t.service.handleReauthNeeded(); },
      loginTimeoutMs,
    });
    t.auth = auth;
    t.service = createCalendarService({
      auth,
      api: createCalendarApi({ fetch: g.fetch, auth }),
      cacheStore: t.cacheStore,
      isAllowedMeetingUrl: allowed,
      alertsEnabled: () => t.alertsOn,
      onAlert: (list) => t.alerts.push(list),
      onChange: () => { t.changes += 1; },
      now: () => t.now,
    });
    t.chat = createCalendarChat({
      service: t.service, showBubble: (b) => t.bubbles.push(b), openSettings: () => { t.openedSettings = true; }, openCalendar: () => {}, now: () => t.now,
    });
  };
  t.build();
  return t;
}

const raw = (id, title, start, end, extra = {}) => ({
  id, summary: title, start: { dateTime: new Date(start).toISOString() }, end: { dateTime: new Date(end).toISOString() }, ...extra,
});
const settle = () => new Promise((r) => setTimeout(r, 20));
const titles = (list) => list.map((e) => e.title);
const code = (c) => (err) => err.code === c;

// ---------- 로그인 ----------
test('로그인: PKCE·state·최소 권한, 토큰은 저장소에만, 다른 state는 무시', async () => {
  const t = setup({ browser: { badStateFirst: true } });
  t.g.put(raw('aaaaa', '회의', at(16, 10), at(16, 11)));
  await t.service.connect();
  assert.equal(t.g.badStatus, 404);
  assert.equal(t.g.lastAuth.get('code_challenge_method'), 'S256');
  assert.equal(t.g.lastAuth.get('scope'), SCOPE);
  assert.match(t.g.lastAuth.get('redirect_uri'), /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.match(await t.g.page, /연결했어요/);
  const st = t.service.status();
  assert.equal(st.connected, true);
  assert.equal(st.calendarName, '내 캘린더');
  assert.equal(JSON.stringify(st).includes('refresh-1'), false);
  assert.equal(t.tokenStore.read().refreshToken, 'refresh-1');
  assert.deepEqual(titles(t.service.upcoming()), ['회의']);
});

test('로그인 실패: 거부·취소·시간 초과·권한 체크 해제·암호화 불가·정보 없음·브라우저 실패', async () => {
  await assert.rejects(setup({ browser: { deny: true } }).service.connect(), code('denied'));
  const c = setup({ browser: async () => {} });
  const p = c.service.connect();
  assert.equal(c.service.status().connecting, true);
  setTimeout(() => c.service.cancelConnect(), 30);
  await assert.rejects(p, code('cancelled'));
  assert.equal(c.service.status().connecting, false);
  await assert.rejects(setup({ browser: async () => {}, loginTimeoutMs: 30 }).service.connect(), code('timeout'));
  const s = setup();
  s.g.grantedScope = 'openid';
  await assert.rejects(s.service.connect(), code('denied'));
  assert.equal(s.tokenStore.data, null);
  const e = setup();
  e.tokenStore.ok = false;
  await assert.rejects(e.service.connect(), code('storage'));
  assert.equal(e.g.calls.length, 0);
  await assert.rejects(setup({ creds: null }).service.connect(), code('not-configured'));
  await assert.rejects(setup({ browser: async () => { throw new Error('x'); } }).service.connect(), code('browser'));
});

test('앱을 다시 켜도 연결 유지, 만료된 접근 토큰은 자동 갱신, 동시 요청은 한 번만 갱신', async () => {
  const t = setup();
  await t.service.connect();
  t.build();
  assert.equal(t.service.status().connected, true);
  const before = t.g.tokens;
  await Promise.all([t.auth.getAccessToken(), t.auth.getAccessToken()]);
  assert.equal(t.g.tokens, before + 1);
  t.g.accessToken = 'changed'; // 서버가 401을 주는 상황
  await t.service.sync();
  assert.equal(t.service.status().error, null);
});

test('토큰 폐기: 로그인 정보·일정 기록을 지우고 재로그인 안내 한 번', async () => {
  const t = setup();
  await t.service.connect();
  t.g.refreshToken = 'other';
  t.g.accessToken = 'other';
  await assert.rejects(t.service.sync(), code('reauth'));
  assert.equal(t.reauth, 1);
  assert.equal(t.tokenStore.data, null);
  assert.deepEqual(t.cacheStore.read(), { v: 1, needsReauth: true });
  t.build(); // 앱을 다시 켜도 만료 안내가 이어진다
  t.service.start();
  t.service.stop();
  const st = t.service.status();
  assert.deepEqual([st.connected, st.needsReauth], [false, true]);
  assert.match((await t.chat.handle('내일 일정 알려줘')).text, /만료/);
});

test('일시적인 오류·잘못된 클라이언트로는 로그인 정보를 지우지 않는다', async () => {
  const t = setup();
  await t.service.connect();
  t.build();
  t.g.failNext = { match: '/token', response: new Response('{"error":"invalid_client"}', { status: 401 }) };
  await assert.rejects(t.service.sync(), code('client'));
  t.g.failNext = { match: '/token', response: new Response('oops', { status: 503 }) };
  await assert.rejects(t.service.sync(), code('server'));
  t.g.online = false;
  await assert.rejects(t.service.sync(), code('offline'));
  assert.equal(t.service.status().connected, true);
});

test('연결 해제: 구글 권한 취소, 파일 삭제, 진행 중이던 동기화 결과는 버림', async () => {
  const t = setup();
  t.g.put(raw('aaaaa', '회의', at(16, 10), at(16, 11)));
  await t.service.connect();
  let release;
  t.g.beforeReply = (c) => (c.url.includes('/events') ? new Promise((r) => { release = r; }) : null);
  const p = t.service.sync();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(await t.service.disconnect(), true);
  release();
  await assert.rejects(p);
  assert.deepEqual([t.service.status().connected, t.service.upcoming().length, t.cacheStore.data, t.tokenStore.data], [false, 0, null, null]);
  const o = setup();
  await o.service.connect();
  o.g.online = false;
  assert.equal(await o.service.disconnect(), false);
  assert.equal(o.service.status().connected, false);
});

// ---------- 동기화 ----------
test('증분 동기화: 추가·수정·삭제 반영, 여러 쪽, 토큰 만료·날짜 변경 시 전체 다시', async () => {
  const t = setup();
  for (let i = 0; i < 5; i += 1) t.g.put(raw(`aaaa${i}`, `일정${i}`, at(16 + i, 10), at(16 + i, 11)));
  await t.service.connect();
  assert.equal(t.service.upcoming().length, 5);
  t.g.put(raw('aaaa0', '바뀐 일정', at(17, 9), at(17, 10)));
  t.g.cancel('aaaa1');
  t.g.put(raw('bbbbb', '새 일정', at(15, 18), at(15, 19)));
  await t.service.sync();
  assert.match(t.g.calls.at(-1).url, /syncToken=/);
  assert.deepEqual(titles(t.service.upcoming()), ['새 일정', '바뀐 일정', '일정2', '일정3', '일정4']);
  t.g.minToken = t.g.seq + 1;
  await t.service.sync();
  assert.match(t.g.calls.at(-1).url, /timeMin=/);
  assert.equal(t.service.upcoming().length, 5);
  t.g.minToken = 0;
  t.now = at(16, 0, 1);
  await t.service.sync();
  assert.match(t.g.calls.at(-1).url, /timeMin=/);
  assert.equal(titles(t.service.upcoming()).includes('새 일정'), false);
});

test('자동 동기화: 3분마다, 실패하면 1분 뒤', async () => {
  const t = setup();
  await t.service.connect();
  const lists = () => t.g.calls.filter((c) => c.method === 'GET').length;
  const flush = () => new Promise((r) => setTimeout(r, 10));
  const n = lists();
  t.now += 2 * MIN; t.service.tick(); await flush();
  assert.equal(lists(), n);
  t.now += MIN; t.g.online = false; t.service.tick(); await flush();
  assert.equal(lists(), n + 1);
  assert.match(t.service.status().error, /인터넷/);
  t.now += 30_000; t.service.tick(); await flush();
  assert.equal(lists(), n + 1);
  t.now += 30_000; t.g.online = true; t.service.tick(); await flush();
  assert.equal(lists(), n + 2);
  assert.equal(t.service.status().error, null);
});

test('오프라인으로 다시 켜도 저장해 둔 일정으로 알림·조회', async () => {
  const t = setup();
  t.g.put(raw('aaaaa', '회의', at(15, 14, 10), at(15, 15)));
  await t.service.connect();
  t.g.online = false;
  t.build();
  t.service.start();
  try {
    assert.deepEqual(t.alerts.map((l) => l[0].minutesBefore), [10]);
    t.now += MIN;
    const r = await t.chat.handle('오늘 일정 알려줘');
    assert.match(r.text, /오프라인 기록[\s\S]*14:10 회의/);
  } finally {
    t.service.stop();
  }
});

// ---------- 알림 ----------
test('알림: 10분·5분 전 한 번씩, 회의 링크 포함, 종일·거절·지난 일정 제외', async () => {
  const t = setup();
  t.g.put(raw('aaaaa', '회의', at(15, 14, 20), at(15, 15), { hangoutLink: 'https://meet.google.com/abc-defg-hij' }));
  t.g.put(raw('bbbbb', '거절', at(15, 14, 20), at(15, 15), { attendees: [{ self: true, responseStatus: 'declined' }] }));
  t.g.put({ id: 'ccccc', summary: '종일', start: { date: '2026-12-15' }, end: { date: '2026-12-16' } });
  t.g.put(raw('ddddd', '진행 중', at(15, 13), at(15, 15)));
  await t.service.connect();
  for (; t.now < at(15, 14, 25); t.now += 10_000) t.service.tick();
  assert.deepEqual(t.alerts, [10, 5].map((m) => [{ title: '회의', minutesBefore: m, meetingUrl: 'https://meet.google.com/abc-defg-hij' }]));
});

test('알림: 동시 일정은 한 번에, 절전으로 놓치면 남은 시간으로 한 번, 끄면 안 울림, 시각이 바뀌면 다시', async () => {
  const t = setup();
  t.g.put(raw('aaaaa', 'A', at(15, 14, 30), at(15, 15)));
  t.g.put(raw('bbbbb', 'B', at(15, 14, 30), at(15, 15)));
  await t.service.connect();
  t.now = at(15, 14, 27); t.service.tick(); t.service.tick();
  assert.equal(t.alerts.length, 0); // 오래 동기화하지 못했으면 먼저 동기화한다
  await settle();
  assert.equal(t.alerts.length, 1);
  assert.deepEqual(t.alerts[0].map((e) => [e.title, e.minutesBefore]), [['A', 3], ['B', 3]]);
  await t.service.syncQuietly();
  t.g.put(raw('aaaaa', 'A', at(15, 14, 50), at(15, 15)));
  await t.service.sync();
  t.alertsOn = false;
  t.now = at(15, 14, 40); t.service.tick(); await settle();
  assert.equal(t.alerts.length, 1);
  t.alertsOn = true; t.service.tick();
  assert.equal(t.alerts.length, 2);
});

// ---------- 등록·수정·삭제 ----------
test('등록·수정·삭제가 구글과 목록에 반영되고, 바뀐 항목만 보낸다', async () => {
  const t = setup();
  await t.service.connect();
  const e = await t.service.create({ title: ' 팀 회의 ', allDay: false, start: at(16, 15), end: at(16, 16) });
  const g = () => t.g.events.get(e.id);
  assert.equal(g().summary, '팀 회의');
  g().description = '메모';
  await t.service.update(e.id, { title: '주간 회의', location: '', allDay: false, start: at(16, 15), end: at(16, 16) });
  assert.deepEqual(JSON.parse(t.g.calls.at(-1).body), { summary: '주간 회의' });
  assert.equal(g().description, '메모');
  await t.service.update(e.id, { title: '주간 회의', location: '', allDay: true, start: at(17, 0), end: at(18, 0) });
  assert.deepEqual(g().start, { date: '2026-12-17' });
  await t.service.update(e.id, { title: '주간 회의', location: '', allDay: false, start: at(17, 9), end: at(17, 10) });
  assert.equal(g().start.date, undefined);
  assert.equal(new Date(g().start.dateTime).getTime(), at(17, 9));
  await t.service.remove(e.id);
  assert.equal(g().status, 'cancelled');
  assert.equal(t.service.upcoming().length, 0);
});

test('응답을 못 받아 다시 등록해도 한 번만 등록된다', async () => {
  const t = setup();
  await t.service.connect();
  t.g.failNext = { match: '/events', method: 'POST', after: true, error: new TypeError('timeout') };
  const ask = await t.chat.handle('내일 3시 팀 회의 잡아줘');
  assert.match(ask.text, /12월 16일\(수\) 15:00~16:00[\s\S]*팀 회의/);
  assert.equal(t.g.events.size, 0); // 확인 전에는 등록하지 않는다
  await ask.actions[0].run();
  assert.equal(t.bubbles[0].type, 'error');
  assert.equal(t.bubbles[0].actions[0].label, '다시 시도');
  await t.bubbles[0].actions[0].run();
  assert.match(t.bubbles[1].text, /등록했어요/);
  assert.equal(t.g.events.size, 1);
});

test('다른 곳에서 먼저 바뀌거나 지워진 일정, 남의 일정은 덮어쓰지 않는다', async () => {
  const t = setup();
  t.g.put(raw('aaaaa', '회의', at(16, 10), at(16, 11)));
  t.g.put(raw('bbbbb', '초대', at(16, 12), at(16, 13), { organizer: { email: 'x' } }));
  await t.service.connect();
  const input = { title: '내 수정', allDay: false, start: at(16, 10), end: at(16, 11) };
  t.g.put(raw('aaaaa', '폰에서 수정', at(16, 10), at(16, 11)));
  await assert.rejects(t.service.update('aaaaa', input), code('conflict'));
  assert.equal(t.service.find('aaaaa').title, '폰에서 수정');
  await assert.rejects(t.service.update('bbbbb', input), code('forbidden'));
  await assert.rejects(t.service.remove('bbbbb'), code('forbidden'));
  t.g.cancel('aaaaa');
  await assert.rejects(t.service.remove('aaaaa'));
  assert.equal(t.service.find('aaaaa'), null);
});

test('동기화 도중 등록한 일정이 옛 결과에 덮이지 않는다', async () => {
  const t = setup();
  await t.service.connect();
  t.g.minToken = t.g.seq + 1; // 전체 동기화를 하게 만든다
  let first = true;
  let release;
  t.g.beforeReply = (c) => (first && c.url.includes('timeMin') ? (first = false, new Promise((r) => { release = r; })) : null);
  const p = t.service.sync();
  while (!release) await new Promise((r) => setTimeout(r, 5));
  t.g.minToken = 0;
  const e = await t.service.create({ title: '새 일정', allDay: false, start: at(16, 15), end: at(16, 16) });
  release();
  await p;
  assert.ok(t.service.find(e.id));
});

test('방금 등록한 일정은 지난 알림 시점을 건너뛴다', async () => {
  const t = setup();
  await t.service.connect();
  await t.service.create({ title: '곧', allDay: false, start: t.now + 7 * MIN, end: t.now + 60 * MIN });
  t.service.tick();
  assert.equal(t.alerts.length, 0);
  t.now += 2 * MIN; t.service.tick();
  assert.deepEqual(t.alerts.map((l) => l[0].minutesBefore), [5]);
});

test('입력 검사와 일정 창 변환', async () => {
  const t = setup();
  await t.service.connect();
  const ok = { title: 'x', allDay: false, startDate: '2026-12-16', startTime: '10:00', endDate: '2026-12-16', endTime: '11:00' };
  const bad = [{ title: ' ' }, { title: 'x'.repeat(201) }, { startDate: '2026-02-30' }, { startTime: '25:00' }, { endTime: '09:00' }, { allDay: true, endDate: '2026-12-15' }];
  for (const b of bad) await assert.rejects(t.service.create(fromForm({ ...ok, ...b })), code('invalid'), JSON.stringify(b));
  await assert.rejects(t.service.create(fromForm(null)), code('invalid'));
  assert.equal(t.g.events.size, 0);
  const e = await t.service.create(fromForm({ ...ok, allDay: true, endDate: '2026-12-18' }));
  assert.deepEqual(t.g.events.get(e.id).end, { date: '2026-12-19' });
  const v = toView(e);
  assert.deepEqual([v.startDate, v.endDate, v.startTime], ['2026-12-16', '2026-12-18', '']);
  assert.deepEqual([fromForm(v).start, fromForm(v).end], [e.start, e.end]);
});

// ---------- 회의 링크 ----------
test('회의 링크 찾기', () => {
  const f = (r) => findMeetingUrl(r, allowed);
  assert.equal(f({ location: '참석: https://us02web.zoom.us/j/123?pwd=a.b).' }), 'https://us02web.zoom.us/j/123?pwd=a.b');
  assert.equal(f({ description: '<a href="https://zoom.us/j/1?a=1&amp;b=2">x</a>' }), 'https://zoom.us/j/1?a=1&b=2');
  assert.equal(f({ description: 'https://zoom.us/download 그리고 https://zoom.us/j/9' }), 'https://zoom.us/j/9');
  assert.equal(f({ description: 'https://zoom.us.evil.com/j/1 http://zoom.us/j/1 https://evil.com/?u=https://zoom.us/j/1' }), null);
  assert.equal(f({ conferenceData: { entryPoints: [{ entryPointType: 'video', uri: 'https://zoom.us/j/7' }] } }), 'https://zoom.us/j/7');
  assert.equal(f({}), null);
  assert.equal(normalizeEvent({ id: 'x', start: { dateTime: 'bad' }, end: { dateTime: 'bad' } }, allowed), null);
  assert.equal(normalizeEvent({ ...raw('x', 'a', NOW, NOW), htmlLink: 'https://evil.com/calendar/' }, allowed).link, null);
});

// ---------- 문장 해석 ----------
const fmt = (ms) => { const d = new Date(ms); return `${d.getMonth() + 1}/${d.getDate()} ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`; };

test('등록 문장', () => {
  const cases = {
    '내일 오후 3시에 팀 회의 잡아줘': ['팀 회의', '12/16 15:00', '12/16 16:00'],
    '내일 3시 회의 잡아줘': ['회의', '12/16 15:00', '12/16 16:00'],
    '내일 3시 30분 회의를 등록해 주세요.': ['회의', '12/16 15:30', '12/16 16:30'],
    '모레 10시 반 치과 예약해줘': ['치과 예약', '12/17 10:30', '12/17 11:30'],
    '내일 오후 3시부터 5시까지 스터디 추가해줘': ['스터디', '12/16 15:00', '12/16 17:00'],
    '내일 10시~12시 발표 연습 등록해줘': ['발표 연습', '12/16 10:00', '12/16 12:00'],
    '10시부터 12시까지 회의 잡아줘': ['회의', '12/16 10:00', '12/16 12:00'],
    '금요일 오후 11시부터 오전 1시까지 게임 일정 추가해줘': ['게임', '12/18 23:00', '12/19 1:00'],
    '다음 주 화요일 14:00 멘토링 2시간 동안 잡아줘': ['멘토링', '12/22 14:00', '12/22 16:00'],
    '이번 주 금요일 저녁 7시 친구 약속 넣어줘': ['친구 약속', '12/18 19:00', '12/18 20:00'],
    '1월 3일 오전 9시 병원 일정 등록해줘': ['병원', '1/3 9:00', '1/3 10:00'],
    '오늘 9시 헬스장 추가해줘': ['헬스장', '12/15 21:00', '12/15 22:00'],
    '9시 헬스장 추가해줘': ['헬스장', '12/15 21:00', '12/15 22:00'],
    '오전 9시 회의 잡아줘': ['회의', '12/16 9:00', '12/16 10:00'],
    '화요일 오전 9시 회의 잡아줘': ['회의', '12/22 9:00', '12/22 10:00'],
    '30분 뒤 회의 잡아줘': ['회의', '12/15 14:30', '12/15 15:30'],
    '1시간 반 뒤에 전화 일정 등록해줘': ['전화', '12/15 15:30', '12/15 16:30'],
    '등록해줘 내일 3시 팀 회의': ['팀 회의', '12/16 15:00', '12/16 16:00'],
    '구글 캘린더에 내일 정오 점심 약속 추가해줘': ['점심 약속', '12/16 12:00', '12/16 13:00'],
    '내일 3시에 "기말 발표"라고 등록해줘': ['기말 발표', '12/16 15:00', '12/16 16:00'],
    '12월 25일 크리스마스 파티 일정 추가해줘': ['크리스마스 파티', '12/25 0:00', '12/26 0:00'],
    '20일 여행 등록해줘': ['여행', '12/20 0:00', '12/21 0:00'],
    '3일 여행 등록해줘': ['여행', '1/3 0:00', '1/4 0:00'],
    '내일 밤 12시 배포 등록해줘': ['배포', '12/17 0:00', '12/17 1:00'],
    '내일 3시 은행 가기 추가해줘': ['은행 가기', '12/16 15:00', '12/16 16:00'],
    '내일 6시 노을 보기 추가해줘': ['노을 보기', '12/16 18:00', '12/16 19:00'],
    '내일 밤 10시부터 12시까지 게임 등록해줘': ['게임', '12/16 22:00', '12/17 0:00'],
    '내일 저녁 6시~12시 파티 등록해줘': ['파티', '12/16 18:00', '12/17 0:00'],
    '내일 세 시에 회의 잡아줘': ['회의', '12/16 15:00', '12/16 16:00'],
    '내일 오후 두시 반에 회의 잡아줘': ['회의', '12/16 14:30', '12/16 15:30'],
    '한 시간 뒤 회의 잡아줘': ['회의', '12/15 15:00', '12/15 16:00'],
    '이번 금요일 3시 회의 등록해줘': ['회의', '12/18 15:00', '12/18 16:00'],
    '다음다음 주 금요일 3시 회의 등록해줘': ['회의', '1/1 15:00', '1/1 16:00'],
    '27년 1월 5일 3시 회의 잡아줘': ['회의', '1/5 15:00', '1/5 16:00'],
    '금일 5시 회의 잡아줘': ['회의', '12/15 17:00', '12/15 18:00'],
    '내일 3시 세미나 잡아줘': ['세미나', '12/16 15:00', '12/16 16:00'],
    '내일 3~5시 회의 잡아줘': ['회의', '12/16 15:00', '12/16 17:00'],
    '내일 오후 3-5시 회의 잡아줘': ['회의', '12/16 15:00', '12/16 17:00'],
    '내일 저녁 약속 8시에 잡아줘': ['저녁 약속', '12/16 20:00', '12/16 21:00'],
    '내일 저녁에 8시 영화 잡아줘': ['영화', '12/16 20:00', '12/16 21:00'],
    '내일 오전 회의 7시 잡아줘': ['회의', '12/16 7:00', '12/16 8:00'],
    '내년 12월 20일 3시 동창회 등록해줘': ['동창회', '12/20 15:00', '12/20 16:00'],
    '담주 수요일 4시 회의 잡아줘': ['회의', '12/23 16:00', '12/23 17:00'],
    '토욜 3시 회의 잡아줘': ['회의', '12/19 15:00', '12/19 16:00'],
    '2026-12-20 3시 회의 잡아줘': ['회의', '12/20 15:00', '12/20 16:00'],
    '다음 달 3일 3시 회의 잡아줘': ['회의', '1/3 15:00', '1/3 16:00'],
    '9시부터 6시까지 근무 등록해줘': ['근무', '12/16 9:00', '12/16 18:00'],
    '내일 3시 회의 잡아줄 수 있어?': ['회의', '12/16 15:00', '12/16 16:00'],
    '내일 3시쯤 회의 추가해 주시겠어요?': ['회의', '12/16 15:00', '12/16 16:00'],
    '내일 3시 캘린더 개발 회의 잡아줘': ['캘린더 개발 회의', '12/16 15:00', '12/16 16:00'],
    '자비스야 내일 3시 회의 잡아줘': ['회의', '12/16 15:00', '12/16 16:00'],
    '1시간 뒤 병원 예약 부탁해': ['병원 예약', '12/15 15:00', '12/15 16:00'],
    '12/24 18:30 저녁 식사 잡아줘': ['저녁 식사', '12/24 18:30', '12/24 19:30'],
  };
  for (const [text, want] of Object.entries(cases)) {
    const r = parseCalendarCommand(text, new Date(NOW));
    assert.equal(r && r.kind, 'create', `${text} → ${JSON.stringify(r)}`);
    assert.deepEqual([r.event.title, fmt(r.event.start), fmt(r.event.end)], want, text);
  }
});

test('애매한 등록 문장은 추측하지 않고 안내한다', () => {
  for (const text of ['회의 잡아줘', '내일 3시 잡아줘', '내일 일정 등록해줘', '매주 화요일 3시 회의 잡아줘', '2월 30일 회의 잡아줘',
    '내일 25시 회의 잡아줘', '오늘 오전 9시 회의 잡아줘', '내일 3시랑 모레 4시 회의 잡아줘', '다음 주 회의 잡아줘', '내일 오후에 회의 잡아줘',
    '내일 5시까지 과제 등록해줘', '3시 10분 전에 회의 잡아줘', '어제 회의 등록해줘', '이틀 뒤 3시 회의 잡아줘', '한 달 뒤 2시 회의 잡아줘', '12.20 3시 회의 잡아줘', '지난주 금요일 3시 회의 등록해줘', '지난 금요일 3시 회의 등록해줘', '다음 금요일 3시 회의 등록해줘',
    '마지막 주 금요일 3시 회의 잡아줘', '크리스마스에 3시 파티 잡아줘', '월수금 10시 수업 등록해줘', '내일 3,4시 회의 잡아줘', '내일 3시간 회의 잡아줘',
    '내일부터 3일간 여행 등록해줘', '내일 저녁에 치킨 약속 잡아줘', '오늘 9시부터 6시까지 근무 등록해줘', '내일 3시 이후 회의 잡아줘']) {
    const r = parseCalendarCommand(text, new Date(NOW));
    assert.equal(r && r.kind, 'problem', `${text} → ${JSON.stringify(r)}`);
  }
});

test('조회·수정 문장과 일정이 아닌 문장', () => {
  const q = (text) => { const r = parseCalendarCommand(text, new Date(NOW)); return r && (r.kind === 'query' ? `${r.label} ${fmt(r.from)} ${fmt(r.to)}` : r.kind); };
  assert.equal(q('오늘 일정 알려줘'), '오늘 12/15 0:00 12/16 0:00');
  assert.equal(q('일정 뭐 있어?'), '오늘 12/15 0:00 12/16 0:00');
  assert.equal(q('내일 일정'), '내일 12/16 0:00 12/17 0:00');
  assert.equal(q('내일 회의 있어?'), '내일 12/16 0:00 12/17 0:00');
  assert.equal(q('이번 주 일정 보여줘'), '이번 주 12/15 0:00 12/21 0:00');
  assert.equal(q('다음 주 일정 알려줘'), '다음 주 12/21 0:00 12/28 0:00');
  assert.equal(q('주말에 일정 있어?'), '이번 주말 12/19 0:00 12/21 0:00');
  assert.equal(q('다다음 주 일정 알려줘'), '다다음 주 12/28 0:00 1/4 0:00');
  assert.equal(q('1월 일정 알려줘'), '1월 1/1 0:00 2/1 0:00');
  assert.equal(q('토욜 일정 알려줘'), '12월 19일 12/19 0:00 12/20 0:00');
  assert.equal(q('12월 10일 일정 뭐였어?'), '12월 10일 12/10 0:00 12/11 0:00');
  assert.equal(q('1월 3일 일정 알려줘'), '2027년 1월 3일 1/3 0:00 1/4 0:00');
  assert.equal(q('1일 일정 뭐 있었지?'), '12월 1일 12/1 0:00 12/2 0:00');
  assert.equal(q('20일 일정 뭐 있었지?'), '11월 20일 11/20 0:00 11/21 0:00');
  for (const text of ['지난주 일정 알려줘', '그저께 일정 뭐였어', '앞으로 일주일 일정 알려줘', '내일이랑 모레 일정 알려줘', '치과 예약 언제야?', '12월 20일부터 25일까지 일정 알려줘']) assert.equal(q(text), 'problem', text);
  assert.equal(q('12월 25일 일정 알려줘'), '12월 25일 12/25 0:00 12/26 0:00');
  assert.equal(q('다음 일정 뭐야'), 'next');
  assert.equal(q('내일 3시 회의 취소해줘'), 'change');
  assert.equal(q('내일 회의 4시로 옮겨줘'), 'change');
  assert.equal(q('내일 3시 회의 10분 전에 알려줘'), 'problem');
  for (const text of ['안녕', '회의 잘하는 방법 알려줘', '약속 시간에 늦었는데 뭐라고 하지?', '내일 발표 대본 만들어줘', '일정 추가 어떻게 해?', '모임 이름 뭐가 좋을까?', '노래 만들어줘', '3분 타이머 추가해줘', '오늘 날씨 알려줘', '', '고마워']) assert.equal(q(text), null, text);
});

test('대화 답변: 줄 수 제한, 오늘은 끝난 일정 제외, 연결 전 안내', async () => {
  const t = setup();
  const r0 = await t.chat.handle('내일 일정 알려줘');
  assert.equal(r0.actions[0].label, '설정 열기');
  await t.service.connect();
  assert.match((await t.chat.handle('내일 일정 알려줘')).text, /일정이 없어요/);
  t.g.put(raw('aaaaa', '끝남', at(15, 9), at(15, 10)));
  for (let i = 0; i < 6; i += 1) t.g.put(raw(`bbbb${i}`, `수업 ${i}`, at(15, 15 + i), at(15, 16 + i)));
  t.now += MIN;
  const r = await t.chat.handle('오늘 일정 알려줘');
  assert.equal(r.text, '오늘 남은 일정은 6개예요.\n· 15:00 수업 0\n· 16:00 수업 1\n· 17:00 수업 2\n· 그 밖에 3개');
  assert.match((await t.chat.handle('다음 일정 알려줘')).text, /15:00[\s\S]*수업 0/);
  assert.equal(await t.chat.handle('안녕'), null);
});

// ---------- 클라이언트 정보 ----------
test('클라이언트 정보: 환경변수 → 파일 → 빌드 값, 잘못된 값은 무시', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-'));
  const file = path.join(dir, 'google-oauth.json');
  const id = (n) => `${n}.apps.googleusercontent.com`;
  const buildInfo = { googleClientId: id('b'), googleClientSecret: 'bs' };
  try {
    assert.equal(findCredentials({ env: {}, file }), null);
    assert.equal(findCredentials({ env: {}, file, buildInfo }).clientId, id('b'));
    fs.writeFileSync(file, `﻿${JSON.stringify({ installed: { client_id: id('f'), client_secret: 'fs' } })}`);
    assert.deepEqual(findCredentials({ env: {}, file, buildInfo }), { clientId: id('f'), clientSecret: 'fs', source: 'file' });
    assert.equal(findCredentials({ env: { JARVIS_GOOGLE_CLIENT_ID: id('e') }, file, buildInfo }).clientId, id('e'));
    assert.equal(findCredentials({ env: { JARVIS_GOOGLE_CLIENT_ID: 'x' }, file: 'none' }), null);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

test('개인 키 입력 검사: 값·JSON 파일, 잘못된 종류의 키는 이유를 안내', () => {
  const ID = 'me.apps.googleusercontent.com';
  const key = { clientId: ID, clientSecret: 'GOCSPX-abc' };
  assert.deepEqual(parseKeyInput({ clientId: ` ${ID}\n`, clientSecret: ' GOCSPX-abc ' }), key);
  assert.deepEqual(parseKeyInput({ json: `\uFEFF${JSON.stringify({ installed: { client_id: ID, client_secret: 'GOCSPX-abc' } })}` }), key);
  for (const [input, why] of [
    [{ clientId: 'AIzaSyabc', clientSecret: 'x' }, /API 키/], [{ clientId: 'abc', clientSecret: 'GOCSPX-abc' }, /클라이언트 ID/],
    [{ clientId: ID, clientSecret: '' }, /보안 비밀/], [{ json: '-' }, /JSON/], [{ json: 'null' }, /JSON/],
    [{ json: '{"web":{"client_id":"x"}}' }, /데스크톱 앱/], [{ json: '{"type":"service_account"}' }, /서비스 계정/], [null, /클라이언트 ID/],
  ]) assert.throws(() => parseKeyInput(input), (e) => e.code === 'invalid' && why.test(e.message), JSON.stringify(input));
});

test('개인 키: 앱 기본 키보다 먼저, 다른 키로 바꾸거나 지우면 연결 해제, 저장 실패면 그대로', async () => {
  const t = setup();
  const store = memoryStore();
  const base = { clientId: 'test.apps.googleusercontent.com', clientSecret: 'shh', source: 'build' };
  const keys = createKeyStore({ store, fallback: () => base });
  t.build(keys.get);
  await t.service.connect();
  const save = (clientId, clientSecret = 'GOCSPX-abc') => t.service.changeKey(() => keys.save({ clientId, clientSecret }));
  await assert.rejects(save('bad'), code('invalid'));
  store.ok = false;
  await assert.rejects(save('me.apps.googleusercontent.com'), code('storage'));
  assert.equal(t.service.status().connected, true);
  store.ok = true;
  assert.deepEqual(await save(base.clientId), { disconnected: false }); // 같은 클라이언트면 연결 유지
  assert.deepEqual(await save('me.apps.googleusercontent.com'), { disconnected: true, revoked: true });
  const st = t.service.status();
  assert.deepEqual([st.connected, st.keySource, st.clientId], [false, 'user', 'me.apps.googleusercontent.com']);
  assert.equal(JSON.stringify(st).includes('GOCSPX'), false);
  assert.equal(createKeyStore({ store, fallback: () => base }).get().source, 'user'); // 다시 켜도 유지
  await t.service.changeKey(() => keys.remove());
  assert.equal(t.service.status().keySource, 'build');
  assert.equal(store.data, null);
});

test('수정 창을 연 사이 폰에서 바꾼 내용을 되돌리지 않는다', async () => {
  const t = setup();
  t.g.put(raw('aaaaa', '회의', at(16, 10), at(16, 11)));
  await t.service.connect();
  const view = toView(t.service.find('aaaaa'));
  t.g.put(raw('aaaaa', '회의', at(16, 15), at(16, 16)));
  await t.service.sync(); // 배경 동기화로 앱도 새 버전을 알게 된 상태
  const save = (v) => t.service.update('aaaaa', { ...fromForm(v), title: '새 제목' }, { base: fromForm(v), etag: v.version });
  await assert.rejects(save(view), code('conflict'));
  await assert.rejects(t.service.remove('aaaaa', view.version), code('conflict'));
  await save(toView(t.service.find('aaaaa')));
  const e = t.service.find('aaaaa');
  assert.deepEqual([e.title, e.start], ['새 제목', at(16, 15)]);
});

test('제목만 고치면 긴 장소·여러 줄 장소는 건드리지 않는다', async () => {
  const t = setup();
  t.g.put(raw('aaaaa', '회의', at(16, 10), at(16, 11), { location: `본관\n${'가'.repeat(400)}` }));
  await t.service.connect();
  const v = toView(t.service.find('aaaaa'));
  const form = { ...v, location: v.location.replace(/\n/g, '') }; // 한 줄 입력칸은 줄바꿈을 없앤다
  await t.service.update('aaaaa', fromForm({ ...form, title: '새 제목' }), { base: fromForm(form), etag: v.version });
  assert.deepEqual(JSON.parse(t.g.calls.at(-1).body), { summary: '새 제목' });
});

test('등록 재시도: 고친 내용으로 맞추고, 그사이 지운 일정은 새로 등록', async () => {
  const t = setup();
  await t.service.connect();
  const id = t.service.newEventId();
  const input = { id, title: '회의', allDay: false, start: at(16, 10), end: at(16, 11) };
  const lose = () => { t.g.failNext = { match: '/events', method: 'POST', after: true, error: new TypeError('timeout') }; };
  lose();
  await assert.rejects(t.service.create(input), code('offline'));
  await t.service.create({ ...input, title: '고친 회의' });
  assert.deepEqual([...t.g.events.values()].map((e) => e.summary), ['고친 회의']);
  t.g.cancel(id);
  const again = await t.service.create(input);
  assert.notEqual(again.id, id);
  assert.equal(t.g.events.get(again.id).status, 'confirmed');
});

test('자는 동안 취소된 일정은 알리지 않고, 다시 켜도 같은 알림을 반복하지 않는다', async () => {
  const t = setup();
  t.g.put(raw('aaaaa', '취소될 회의', at(15, 16), at(15, 17)));
  t.g.put(raw('bbbbb', '회의', at(15, 18), at(15, 19)));
  await t.service.connect();
  t.g.cancel('aaaaa');
  t.now = at(15, 15, 52); t.service.tick(); await settle();
  assert.equal(t.alerts.length, 0);
  t.now = at(15, 17, 50); t.service.tick(); await settle();
  assert.equal(t.alerts.length, 1);
  t.now += 2 * MIN;
  t.build();
  t.service.start(); await settle(); t.service.stop();
  assert.equal(t.alerts.length, 1);
});

test('키·토큰 파일을 잠깐 못 읽어도 로그인 정보를 지우지 않는다', async () => {
  const t = setup();
  const keyStore = memoryStore();
  const other = { clientId: 'other.apps.googleusercontent.com', clientSecret: 'x', source: 'build' };
  keyStore.write({ clientId: 'test.apps.googleusercontent.com', clientSecret: 'shh' });
  t.build(createKeyStore({ store: keyStore, fallback: () => other }).get);
  await t.service.connect();
  const locked = () => { throw Object.assign(new Error('잠김'), { code: 'EBUSY' }); };
  const read = memoryStore().read;
  keyStore.read = locked;
  t.tokenStore.read = locked;
  t.build(createKeyStore({ store: keyStore, fallback: () => other }).get);
  assert.equal(t.service.status().connected, false);
  t.tokenStore.read = read;
  await assert.rejects(t.service.sync(), code('client'));
  assert.equal(t.service.status().connected, true);
  keyStore.read = read;
  await t.service.sync();
  assert.equal(t.service.status().error, null);
});

test('타이머와 일정 문장 구분 (데모와 같은 규칙)', () => {
  for (const text of ['3분 타이머 맞춰줘', '10초 뒤 알려줘', '10분 뒤에 물 추가해야 하니까 알려줘', '5분 타이머 추가해줘', '3분 뒤 계란 넣으라고 알려줘']) assert.ok(parseLocalTimer(text), text);
  for (const text of ['회의 30분 뒤로 미뤄줘', '30분 뒤 회의 취소해줘', '1시간 뒤 병원 예약 부탁해', '30분 뒤 회의 추가해줘', '2시간 후 미팅 만들어줘', '내일 3시 회의']) assert.equal(parseLocalTimer(text), null, text);
  const rules = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8').match(/const \w+_RE = .*;/g);
  assert.deepEqual(rules('demo/stub.js'), rules('src/main/timers.js'));
});

test('올해가 아닌 날짜는 확인 말풍선에 연도를 보여준다', async () => {
  const t = setup();
  await t.service.connect();
  assert.match((await t.chat.handle('12월 10일 3시 회의 잡아줘')).text, /^2027년 12월 10일/);
  assert.match((await t.chat.handle('내일 3시 회의 잡아줘')).text, /^12월 16일/);
});
