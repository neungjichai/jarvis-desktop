// 일정 창에 노출하는 최소 API (SER-001: contextIsolation + 허용 채널만)
const { contextBridge, ipcRenderer } = require('electron');

const copy = (v) => (v && typeof v === 'object' ? { ...v } : {});

contextBridge.exposeInMainWorld('jarvisCalendar', {
  /** @returns {Promise<{ status: object, events: object[] }>} 받아 둔 일정 (바로 돌아옴) */
  load: () => ipcRenderer.invoke('calendar:events'),
  /** 아래는 모두 @returns {Promise<{ ok: boolean, error?: string, code?: string }>} */
  refresh: () => ipcRenderer.invoke('calendar:refresh'),
  create: (form) => ipcRenderer.invoke('calendar:create', copy(form)),
  /** opened: { form, version } 수정 창을 열었을 때의 내용과 버전 */
  update: (id, form, opened) => ipcRenderer.invoke('calendar:update', String(id), copy(form), copy(opened)),
  remove: (id, version) => ipcRenderer.invoke('calendar:remove', String(id), String(version || '')),
  join: (id) => ipcRenderer.send('calendar:join', String(id)),
  openInGoogle: (id) => ipcRenderer.send('calendar:open-link', String(id || '')),
  /** 보기 전용(iCal 주소) 연결일 때: 구글 캘린더 웹의 등록 화면 */
  addInGoogle: () => ipcRenderer.send('calendar:add-in-google'),
  openSettings: () => ipcRenderer.send('calendar:open-settings'),
  onChanged: (fn) => {
    const listener = () => fn();
    ipcRenderer.on('calendar:changed', listener);
    return () => ipcRenderer.removeListener('calendar:changed', listener);
  },
});
