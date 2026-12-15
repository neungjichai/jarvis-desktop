// 설정 창에 노출하는 최소 API (SER-001: contextIsolation + 허용 채널만)
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('jarvisSettings', {
  /** @returns {Promise<{ settings, defaults, limits, version, isPackaged }>} */
  load: () => ipcRenderer.invoke('settings:load'),
  /** @returns {Promise<{ ok: boolean, settings?: object, error?: string }>} */
  update: (patch) => ipcRenderer.invoke('settings:update', patch && typeof patch === 'object' ? { ...patch } : {}),
  reset: () => ipcRenderer.invoke('settings:reset'),
  /** 단축키를 새로 누르는 동안에는 기존 단축키를 잠시 끈다 */
  setHotkeyRecording: (on) => ipcRenderer.send('settings:hotkey-recording', Boolean(on)),
  openBugReport: () => ipcRenderer.send('settings:bug-report'),
  // 구글 캘린더 연결 (UI-005)
  calendarStatus: () => ipcRenderer.invoke('calendar:status'),
  /** iCal 비공개 주소로 연결. 저장한 주소는 다시 읽을 수 없다. @returns {Promise<{ ok: boolean, value?: { revoked: boolean }, error?: string }>} */
  calendarConnectIcal: (address) => ipcRenderer.invoke('calendar:connect-ical', String(address || '')),
  openGoogleCalendarSettings: () => ipcRenderer.send('calendar:open-google-settings'),
  /** 브라우저 로그인이 끝날 때까지 기다린다. @returns {Promise<{ ok: boolean, error?: string, code?: string }>} */
  calendarConnect: () => ipcRenderer.invoke('calendar:connect'),
  calendarCancelConnect: () => ipcRenderer.send('calendar:cancel-connect'),
  /** @returns {Promise<{ ok: boolean, value?: boolean }>} value=false면 구글 쪽 권한 취소는 실패 */
  calendarDisconnect: () => ipcRenderer.invoke('calendar:disconnect'),
  /** 구글 로그인 키 저장. input: { clientId, clientSecret } 또는 { json: 파일 내용 }. 저장한 보안 비밀은 다시 읽을 수 없다 */
  calendarSaveKey: (input) => ipcRenderer.invoke('calendar:save-key', input && typeof input === 'object' ? { ...input } : {}),
  calendarRemoveKey: () => ipcRenderer.invoke('calendar:remove-key'),
  openGoogleConsole: () => ipcRenderer.send('calendar:open-console'),
  openCalendar: () => ipcRenderer.send('calendar:open-window'),
  onCalendarChanged: (fn) => {
    const listener = (_e, status) => fn(status);
    ipcRenderer.on('calendar:changed', listener);
    return () => ipcRenderer.removeListener('calendar:changed', listener);
  },
  onChanged: (fn) => {
    const listener = (_e, s) => fn(s);
    ipcRenderer.on('settings:changed', listener);
    return () => ipcRenderer.removeListener('settings:changed', listener);
  },
});
