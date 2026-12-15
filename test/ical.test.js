// iCal 비공개 주소 연동 테스트: npm test (인터넷 없이 가짜 주소로 확인)
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseIcal } = require('../src/main/ical-parser');
const { createIcalFeed, parseAddress } = require('../src/main/ical-feed');
const { createGoogleAuth } = require('../src/main/google-auth');
const { createCalendarApi, googleAddUrl, isCalendarLink } = require('../src/main/google-calendar');
const { createCalendarService, toView } = require('../src/main/calendar-service');
const { createCalendarChat } = require('../src/main/calendar-chat');
const { createFakeGoogle } = require('./fake-google');

const logs = [];
console.error = (...a) => logs.push(a.join(' '));

const MIN = 60_000;
const ADDRESS = 'https://calendar.google.com/calendar/ical/me%40gmail.com/private-0123456789abcdef/basic.ics';
const at = (d, h, m = 0) => new Date(2026, 11, d, h, m).getTime(); // 2026년 12월, 이 PC 시간대
const NOW = at(15, 14);
const code = (c) => (err) => err.code === c;
const settle = () => new Promise((r) => setTimeout(r, 20));
const utc = (ms) => `${new Date(ms).toISOString().slice(0, 19).replace(/[-:]/g, '')}Z`;

const cal = (...events) => ['BEGIN:VCALENDAR', 'X-WR-CALNAME:내 캘린더', 'X-WR-TIMEZONE:Asia/Seoul', ...events.flat(), 'END:VCALENDAR', ''].join('\r\n');
const ev = (uid, ...lines) => ['BEGIN:VEVENT', `UID:${uid}`, ...lines, 'END:VEVENT'];
const timed = (uid, title, start, end, ...more) => ev(uid, `SUMMARY:${title}`, `DTSTART:${utc(start)}`, `DTEND:${utc(end)}`, ...more);
const WINDOW = { from: Date.UTC(2026, 11, 1), to: Date.UTC(2027, 2, 1) };
const parse = (text, opts) => parseIcal(text, { ...WINDOW, ...opts }).items;
const starts = (items) => items.map((i) => i.start.date || i.start.dateTime.slice(0, 16)).sort();

// ---------- 해석 ----------
test('해석: 이어진 줄, 특수 문자, 따옴표 속 구분자, 알림(VALARM) 내용 분리, 캘린더 이름', () => {
  const text = cal(ev('a@google.com',
    'SUMMARY:회의\\, 1차\; 준비', 'LOCATION:서울\\n3층', 'DTSTART;TZID=Asia/Seoul:20261216T150000', 'DTEND;TZID=Asia/Seoul:20261216T160000',
    'ATTENDEE;CN="김;철:수";PARTSTAT=DECLINED;X-NUM-GUESTS=0:mailto:Me@gmail.com', 'DESCRIPTION:참석 https://zoom.us/j/12', ' 34', 'X-GOOGLE-CONFERENCE:https://meet.google.com/abc-defg-hij',
    'BEGIN:VALARM', 'DESCRIPTION:알림', 'END:VALARM'));
  const { name, items: [e] } = parseIcal(text, { ...WINDOW, selfEmail: 'me@gmail.com' });
  assert.equal(name, '내 캘린더');
  assert.deepEqual([e.summary, e.location, e.description], ['회의, 1차; 준비', '서울\n3층', '참석 https://zoom.us/j/1234']);
  assert.deepEqual([e.start.dateTime, e.end.dateTime], ['2026-12-16T06:00:00.000Z', '2026-12-16T07:00:00.000Z']);
  assert.deepEqual(e.attendees, [{ self: true, responseStatus: 'declined' }]);
  assert.equal(e.hangoutLink, 'https://meet.google.com/abc-defg-hij');
});

test('해석: 종일·여러 날·끝 없음·DURATION·취소·기간 밖·깨진 날짜', () => {
  const items = parse(cal(
    ev('day', 'DTSTART;VALUE=DATE:20261225', 'DTEND;VALUE=DATE:20261226'),
    ev('trip', 'DTSTART;VALUE=DATE:20261128', 'DTEND;VALUE=DATE:20261203'),
    ev('noend', 'DTSTART;VALUE=DATE:20261224'),
    ev('dur', 'DTSTART:20261220T010000Z', 'DURATION:PT1H30M'),
    ev('off', 'DTSTART:20261220T010000Z', 'STATUS:CANCELLED'),
    ev('old', 'DTSTART:20200101T010000Z', 'DTEND:20200101T020000Z'),
    ev('bad', 'DTSTART:20260230T010000Z'), ev('none'),
  ));
  const by = Object.fromEntries(items.map((i) => [i.id, [i.start.date || i.start.dateTime, i.end.date || i.end.dateTime]]));
  assert.deepEqual(by, {
    day: ['2026-12-25', '2026-12-26'], trip: ['2026-11-28', '2026-12-03'], noend: ['2026-12-24', '2026-12-25'],
    dur: ['2026-12-20T01:00:00.000Z', '2026-12-20T02:30:00.000Z'],
  });
});

test('반복: 매주·격주·매달·매년, 제외한 날, 하루만 바꾼 날·취소한 날, 횟수·끝나는 날', () => {
  const weekly = cal(
    ev('w', 'SUMMARY:스터디', 'DTSTART;TZID=Asia/Seoul:20260901T190000', 'DTEND;TZID=Asia/Seoul:20260901T200000',
      'RRULE:FREQ=WEEKLY;UNTIL=20261231T145959Z;BYDAY=TU', 'EXDATE;TZID=Asia/Seoul:20261208T190000'),
    ev('w', 'SUMMARY:옮긴 스터디', 'DTSTART;TZID=Asia/Seoul:20261217T200000', 'DTEND;TZID=Asia/Seoul:20261217T210000', 'RECURRENCE-ID;TZID=Asia/Seoul:20261215T190000'),
    ev('w', 'DTSTART:20261222T100000Z', 'DTEND:20261222T110000Z', 'RECURRENCE-ID:20261222T100000Z', 'STATUS:CANCELLED'),
  );
  const items = parse(weekly);
  assert.deepEqual(starts(items), ['2026-12-01T10:00', '2026-12-17T11:00', '2026-12-29T10:00']);
  assert.equal(new Set(items.map((i) => i.id)).size, 3);
  const rule = (start, r) => starts(parse(cal(ev('r', `DTSTART;VALUE=DATE:${start}`, `RRULE:${r}`))));
  assert.deepEqual(rule('20261130', 'FREQ=WEEKLY;INTERVAL=2;COUNT=3;BYDAY=MO,WE').filter((d) => d >= '2026-12'), ['2026-12-02', '2026-12-14']);
  assert.deepEqual(rule('20260831', 'FREQ=MONTHLY'), ['2026-12-31', '2027-01-31']);
  assert.deepEqual(rule('20260130', 'FREQ=MONTHLY;BYDAY=-1FR'), ['2026-12-25', '2027-01-29', '2027-02-26']);
  assert.deepEqual(rule('20001225', 'FREQ=YEARLY'), ['2026-12-25']);
  assert.deepEqual(rule('20261201', 'FREQ=DAILY;UNTIL=20261203'), ['2026-12-01', '2026-12-02', '2026-12-03']);
  assert.deepEqual(rule('20261201', 'FREQ=SECONDLY'), ['2026-12-01']); // 지원하지 않는 규칙은 첫 일정만
  assert.deepEqual(rule('20261201', 'FREQ=MONTHLY;BYMONTH=2;BYMONTHDAY=31'), ['2026-12-01']); // 맞는 날이 없어도 끝난다
});

test('시간대: 서머타임 앞뒤로 현지 시각 유지, 모르는 시간대는 파일의 정의를 씀', () => {
  const ny = parse(cal(ev('n', 'DTSTART;TZID=America/New_York:20270301T090000', 'RRULE:FREQ=WEEKLY')), { from: Date.UTC(2027, 2, 2), to: Date.UTC(2027, 2, 20) });
  assert.deepEqual(starts(ny).slice(-2), ['2027-03-08T14:00', '2027-03-15T13:00']);
  const own = cal(['BEGIN:VTIMEZONE', 'TZID:Korea Standard Time', 'BEGIN:STANDARD', 'TZOFFSETTO:+0900', 'END:STANDARD', 'END:VTIMEZONE'],
    ev('k', 'DTSTART;TZID=Korea Standard Time:20261216T150000'));
  assert.deepEqual(starts(parse(own)), ['2026-12-16T06:00']);
});

test('드문 입력: 멈추거나 전체가 실패하지 않고, 일정이 사라지거나 중복되지 않는다', () => {
  for (const r of ['FREQ=YEARLY;INTERVAL=999999', 'FREQ=MONTHLY;INTERVAL=99999999']) {
    assert.deepEqual(starts(parse(cal(ev('r', 'DTSTART;VALUE=DATE:20261201', `RRULE:${r}`)))), ['2026-12-01']);
  }
  const broken = cal(ev('x', 'DTSTART:20261216T053000Z', 'DURATION:P99999999999W'), ev('ok', 'DTSTART:20261216T053000Z'));
  assert.deepEqual(parse(broken).map((i) => i.id), ['ok']);
  const allDay = cal(ev('d', 'DTSTART;VALUE=DATE:20261214', 'RRULE:FREQ=DAILY;COUNT=5', 'EXDATE;TZID=Asia/Seoul:20261217T000000', 'EXDATE:20261217T150000Z'),
    ev('d', 'DTSTART;VALUE=DATE:20261220', 'RECURRENCE-ID;TZID=Asia/Seoul:20261216T000000'));
  assert.deepEqual(starts(parse(allDay)), ['2026-12-14', '2026-12-15', '2026-12-20']);
  const sameUid = parse(cal(ev('u', 'DTSTART:20261216T053000Z'), ev('u', 'DTSTART:20261217T053000Z')));
  assert.equal(new Set(sameUid.map((i) => i.id)).size, 2);
  const [quote] = parse(cal(ev('q', 'DTSTART:20261216T053000Z', 'ATTENDEE;PARTSTAT=DECLINED;CN=ab"c:mailto:me@gmail.com')), { selfEmail: 'me@gmail.com' });
  assert.equal(quote.attendees[0].responseStatus, 'declined');
  const until = cal(ev('n', 'DTSTART;TZID=America/New_York:20261228T170000', 'RRULE:FREQ=DAILY;UNTIL=20261231T170000'));
  assert.equal(parse(until).length, 4);
});

// ---------- 주소 ----------
test('주소 검사: 올바른 주소만 받고, 잘못 넣은 값은 이유를 안내', () => {
  assert.equal(parseAddress(` ${ADDRESS}\n`), ADDRESS);
  assert.equal(parseAddress(`${ADDRESS.replace('https', 'webcal')}?x=1#y`), ADDRESS);
  for (const [input, why] of [
    ['', /붙여/], ['••••••••••', /복사 버튼/], ['AIzaSyA', /로그인용 키/], ['1-a.apps.googleusercontent.com', /로그인용 키/],
    [ADDRESS.replace(/private-\w+/, 'public'), /공개 주소/], ['me@gmail.com', /아니에요/],
    [ADDRESS.replace('https', 'http'), /아니에요/], [ADDRESS.replace('calendar.google.com', 'calendar.google.com.evil.com'), /아니에요/],
    [ADDRESS.replace('https://', 'https://u:p@'), /아니에요/], ['https://calendar.google.com/calendar/embed?src=x', /아니에요/],
  ]) assert.throws(() => parseAddress(input), (e) => e.code === 'invalid' && why.test(e.message), input);
});

// ---------- 연결·동기화 ----------
function memoryStore() {
  return {
    data: null,
    ok: true,
    available() { return this.ok; },
    read() { return this.data && JSON.parse(this.data); },
    write(v) { if (!this.ok) throw new Error('암호화 불가'); this.data = JSON.stringify(v); },
    remove() { if (!this.ok) throw new Error('잠김'); this.data = null; },
  };
}

function setup() {
  const g = createFakeGoogle();
  const t = {
    g, now: NOW, body: cal(), status: 200, online: true, requests: 0, alerts: [], invalid: 0, opened: [], bubbles: [],
    icalStore: memoryStore(), tokenStore: memoryStore(), cacheStore: memoryStore(),
  };
  const fetch = async (url, opts) => {
    if (!String(url).includes('/calendar/ical/')) return g.fetch(url, opts);
    t.requests += 1;
    if (!t.online) throw new TypeError(`fetch failed ${url}`);
    const { body, status } = t;
    if (t.hold) await t.hold;
    return new Response(body, { status });
  };
  t.build = () => {
    const auth = createGoogleAuth({
      fetch, openExternal: g.browser(), store: t.tokenStore, getCredentials: () => ({ clientId: 'test.apps.googleusercontent.com', clientSecret: 'shh' }),
    });
    t.service = createCalendarService({
      auth, api: createCalendarApi({ fetch, auth }), ical: createIcalFeed({ fetch, store: t.icalStore }), cacheStore: t.cacheStore,
      isAllowedMeetingUrl: (u) => u.startsWith('https://meet.google.com/'), alertsEnabled: () => true,
      onAlert: (l) => t.alerts.push(l), onAddressInvalid: () => { t.invalid += 1; }, now: () => t.now,
    });
    t.chat = createCalendarChat({
      service: t.service, showBubble: (b) => t.bubbles.push(b), openSettings: () => {}, openCalendar: () => {},
      openGoogleAdd: (e) => t.opened.push(googleAddUrl(e)), openGoogleCalendar: () => t.opened.push('calendar'), now: () => t.now,
    });
  };
  t.build();
  return t;
}
const titles = (t) => t.service.upcoming().map((e) => e.title);

test('연결: 주소만으로 조회·알림, 보기 전용, 주소는 화면·로그에 나가지 않음, 다시 켜도 유지', async () => {
  const t = setup();
  t.body = cal(timed('a', '회의', at(15, 14, 20), at(15, 15), 'X-GOOGLE-CONFERENCE:https://meet.google.com/abc-defg-hij'),
    timed('b', '거절', at(15, 14, 20), at(15, 15), 'ATTENDEE;PARTSTAT=DECLINED:mailto:me@gmail.com'));
  assert.deepEqual(await t.service.connectIcal(ADDRESS), { revoked: true });
  const st = t.service.status();
  assert.deepEqual([st.connected, st.method, st.readOnly, st.calendarName, st.syncMinutes, st.error], [true, 'ical', true, '내 캘린더', 5, null]);
  assert.deepEqual(titles(t), ['회의']);
  const view = toView(t.service.upcoming()[0]);
  assert.deepEqual([view.editable, view.hasMeeting, view.startTime], [false, true, '14:20']);
  for (; t.now < at(15, 14, 25); t.now += 10_000) { t.service.tick(); await null; }
  assert.deepEqual(t.alerts.map((l) => [l.length, l[0].title, l[0].minutesBefore]), [[1, '회의', 10], [1, '회의', 5]]);
  t.online = false;
  await assert.rejects(t.service.sync(), code('offline'));
  assert.equal(JSON.stringify([t.service.status(), t.service.upcoming()]).includes('private-'), false);
  assert.equal(logs.some((l) => l.includes('private-')), false);
  t.build(); // 오프라인으로 다시 켬
  t.service.start();
  t.service.stop();
  assert.deepEqual(titles(t), ['회의']);
  assert.match((await t.chat.handle('오늘 일정 알려줘')).text, /오프라인 기록[\s\S]*회의/);
});

test('연결 실패: 저장하지 않고 지금 연결을 그대로 둔다', async () => {
  const t = setup();
  for (const [status, body, want] of [[404, 'x', 'ical-address'], [200, '<html>로그인</html>', 'ical-address'], [200, 'BEGIN:VCALENDAR\r\nBEGIN:VEV', 'server'], [503, '', 'server'], [429, '', 'rate']]) {
    Object.assign(t, { status, body });
    await assert.rejects(t.service.connectIcal(ADDRESS), code(want), `${status} ${body}`);
  }
  assert.deepEqual([t.icalStore.data, t.service.status().connected], [null, false]);
  Object.assign(t, { status: 200, body: cal(timed('a', '회의', at(16, 10), at(16, 11))) });
  t.icalStore.ok = false;
  await assert.rejects(t.service.connectIcal(ADDRESS), code('storage'));
  t.icalStore.ok = true;
  await t.service.connectIcal(ADDRESS);
  t.status = 404;
  await assert.rejects(t.service.connectIcal(ADDRESS.replace('0123', '9999')), code('ical-address'));
  assert.equal(t.icalStore.read().address, ADDRESS);
  assert.deepEqual(titles(t), ['회의']);
});

test('동기화: 5분마다 전체를 받아 추가·삭제 반영, 주소가 재설정되면 한 번만 알리고 옛 기록으로 답하지 않음', async () => {
  const t = setup();
  t.body = cal(timed('a', '회의', at(16, 10), at(16, 11)));
  await t.service.connectIcal(ADDRESS);
  t.body = cal(timed('b', '새 일정', at(16, 12), at(16, 13)));
  const n = t.requests;
  t.now += 4 * MIN; t.service.tick(); await settle();
  assert.equal(t.requests, n);
  t.now += MIN; t.service.tick(); await settle();
  assert.equal(t.requests, n + 1);
  assert.deepEqual(titles(t), ['새 일정']);
  t.status = 404;
  t.now += 5 * MIN; t.service.tick(); await settle();
  assert.equal(t.invalid, 0); // 한 번은 일시적인 오류일 수 있다
  t.now += MIN; t.service.tick(); await settle();
  assert.equal(t.invalid, 1);
  t.now += 5 * MIN; t.service.tick(); await settle();
  assert.equal(t.invalid, 1);
  const r = await t.chat.handle('내일 일정 알려줘');
  assert.deepEqual([r.type, r.actions[0].label], ['error', '설정 열기']);
  t.status = 200;
  await t.service.sync();
  assert.equal(t.service.status().error, null);
});

test('보기 전용: 등록·수정은 구글 캘린더로 안내하고 구글 API를 부르지 않는다', async () => {
  const t = setup();
  t.body = cal(timed('a', '회의', at(16, 10), at(16, 11)));
  await t.service.connectIcal(ADDRESS);
  const ask = await t.chat.handle('내일 오후 3시 팀 회의 잡아줘');
  assert.equal(ask.actions[0].label, '구글에서 등록');
  ask.actions[0].run();
  const q = new URL(t.opened[0]).searchParams;
  assert.equal(isCalendarLink(t.opened[0]), true);
  assert.deepEqual([q.get('text'), q.get('dates')], ['팀 회의', `${utc(at(16, 15))}/${utc(at(16, 16))}`]);
  assert.equal(new URL(googleAddUrl({ title: 'x', allDay: true, start: at(25, 0), end: at(26, 0) })).searchParams.get('dates'), '20261225/20261226');
  assert.equal((await t.chat.handle('내일 회의 취소해줘')).actions[0].label, '구글 캘린더 열기');
  const input = { title: 'x', allDay: false, start: at(16, 10), end: at(16, 11) };
  await assert.rejects(t.service.create(input), code('readonly'));
  await assert.rejects(t.service.update('a', input), code('forbidden'));
  await assert.rejects(t.service.remove('a'), code('forbidden'));
  assert.equal(t.g.calls.length, 0);
});

test('방법 바꾸기: 구글 로그인 ↔ iCal 주소. 한쪽만 남고 일정이 섞이지 않는다', async () => {
  const t = setup();
  t.g.put({ id: 'ggggg', summary: '구글 일정', start: { dateTime: new Date(at(16, 10)).toISOString() }, end: { dateTime: new Date(at(16, 11)).toISOString() } });
  t.body = cal(timed('a', '주소 일정', at(16, 12), at(16, 13)));
  await t.service.connectIcal(ADDRESS);
  await t.service.connect();
  assert.deepEqual([t.service.status().method, t.icalStore.data, titles(t)], ['google', null, ['구글 일정']]);
  assert.deepEqual(await t.service.connectIcal(ADDRESS), { revoked: true });
  assert.deepEqual([t.service.status().method, t.tokenStore.data, t.g.refreshToken, titles(t)], ['ical', null, 'revoked', ['주소 일정']]);
  await t.service.disconnect();
  assert.deepEqual([t.service.status().connected, t.icalStore.data, t.cacheStore.data, titles(t)], [false, null, null, []]);
});

test('연결 해제: 주소를 못 지우면 알리고 연결 유지, 확인하는 사이 해제하면 저장하지 않음', async () => {
  const t = setup();
  await t.service.connectIcal(ADDRESS);
  t.icalStore.ok = false;
  await assert.rejects(t.service.disconnect(), code('storage'));
  assert.equal(t.service.status().connected, true);
  t.icalStore.ok = true;
  let release;
  t.hold = new Promise((r) => { release = r; });
  const p = t.service.connectIcal(ADDRESS);
  await t.service.disconnect();
  release();
  await assert.rejects(p, code('invalid'));
  assert.equal(t.icalStore.data, null);
});

test('방법을 바꿀 때 이전 파일을 못 지워도 마지막에 고른 방법을 쓰고, 다시 켤 때 지운다', async () => {
  const t = setup();
  await t.service.connect();
  t.tokenStore.ok = false; // 토큰 파일이 잠김 (읽기는 됨)
  await t.service.connectIcal(ADDRESS);
  assert.notEqual(t.tokenStore.data, null);
  t.tokenStore.ok = true;
  t.build(); t.service.start(); t.service.stop(); await settle();
  assert.deepEqual([t.service.status().method, t.service.status().needsReauth, t.tokenStore.data], ['ical', false, null]);

  const u = setup();
  await u.service.connectIcal(ADDRESS);
  u.icalStore.ok = false;
  await u.service.connect();
  assert.equal(u.service.status().method, 'google');
  u.build(); u.service.start(); u.service.stop(); await settle();
  assert.equal(u.service.status().method, 'google');
  await u.service.disconnect(); // 주소 파일이 잠겨 있어도 구글 연결은 해제된다
  assert.deepEqual([u.service.status().connected, u.tokenStore.data], [false, null]);
});

test('연결 직후: 확인하며 받은 내용을 그대로 쓰고, 기다리는 중 해제하면 성공이라고 하지 않는다', async () => {
  const t = setup();
  t.body = cal(timed('a', '회의', at(16, 10), at(16, 11)));
  await t.service.connectIcal(ADDRESS);
  assert.deepEqual([t.requests, titles(t)], [1, ['회의']]);
  const u = setup();
  await u.service.connect();
  let release;
  u.g.beforeReply = (c) => (c.url.includes('revoke') ? new Promise((r) => { release = r; }) : null);
  const p = u.service.connectIcal(ADDRESS);
  while (!release) await settle();
  await u.service.disconnect();
  release();
  await assert.rejects(p, code('cancelled'));
});

test('한글 글자 중간에서 접힌 줄도 깨지지 않는다', async () => {
  const t = setup();
  const bytes = Buffer.from(cal(timed('a', '가나다', at(16, 10), at(16, 11))));
  const cut = bytes.indexOf(Buffer.from('나')) + 1;
  t.body = Buffer.concat([bytes.subarray(0, cut), Buffer.from('\r\n '), bytes.subarray(cut)]);
  await t.service.connectIcal(ADDRESS);
  assert.deepEqual(titles(t), ['가나다']);
});

test('같은 주소를 다시 넣거나 시작할 때 파일을 잠깐 못 읽어도 알림이 중복·누락되지 않는다', async () => {
  const t = setup();
  t.body = cal(timed('a', '회의', at(15, 14, 9), at(15, 15)));
  await t.service.connectIcal(ADDRESS);
  t.service.tick();
  assert.equal(t.alerts.length, 1);
  await t.service.connectIcal(ADDRESS);
  t.service.tick();
  assert.equal(t.alerts.length, 1);
  t.online = false;
  const { read } = t.icalStore;
  t.icalStore.read = () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); };
  t.build(); t.service.start(); t.service.stop();
  assert.equal(t.service.status().connected, false);
  t.icalStore.read = read;
  t.service.tick(); await settle();
  assert.equal(t.alerts.length, 1);
  t.now = at(15, 14, 4); t.service.tick(); await settle();
  assert.deepEqual(t.alerts.map((l) => l[0].minutesBefore), [9, 5]);
});

test('주소 오류 안내는 중간에 오프라인이 끼어도 한 번, 구글 키를 저장해도 오류 표시는 그대로', async () => {
  const t = setup();
  await t.service.connectIcal(ADDRESS);
  const fail = () => assert.rejects(t.service.sync());
  t.status = 404; await fail(); await fail();
  t.online = false; await fail();
  t.online = true; await fail(); await fail();
  assert.equal(t.invalid, 1);
  await t.service.changeKey(() => {});
  assert.match(t.service.status().error, /읽을 수 없어요/);
});
