// Sandboxed browsing-session preload. No shell API, IPC object or OS state is
// installed on window. Native notifications stay denied even if this script fails.
import { contextBridge, ipcRenderer } from 'electron';

type NoticeEvent = 'click' | 'change';
interface Bridge {
  permission(): NotificationPermission;
  request(): Promise<NotificationPermission>;
  show(id: number, title: string, body: string, tag: string, silent: boolean): Promise<boolean>;
  close(id: number): void;
}

// Serialized by contextBridge. Keep this function self-contained.
function install(bridge: Bridge) {
  const live = new Map<number, Notification>();
  let sequence = 0;
  type Listener = ((event: Event) => void) | null;
  class Notification extends EventTarget {
    static get permission() { return bridge.permission(); }
    static get maxActions() { return 0; }
    static async requestPermission(callback?: NotificationPermissionCallback) {
      const result = await bridge.request();
      callback?.(result);
      return result;
    }
    readonly title: string;
    readonly body: string;
    readonly tag: string;
    readonly silent: boolean;
    readonly data: unknown;
    readonly icon = '';
    readonly image = '';
    readonly badge = '';
    readonly #id = ++sequence;
    onclick: Listener = null;
    onclose: Listener = null;
    onshow: Listener = null;
    onerror: Listener = null;

    constructor(title: string, options: NotificationOptions = {}) {
      super();
      this.title = String(title);
      this.body = String(options?.body ?? '');
      this.tag = String(options?.tag ?? '');
      this.silent = !!options?.silent;
      this.data = options?.data ?? null;
      for (const type of ['click', 'close', 'show', 'error'] as const) {
        this.addEventListener(type, event => this[`on${type}`]?.(event));
      }
      // Never read image URLs or pass the options object across the bridge.
      live.set(this.#id, this);
      if (live.size > 64) live.values().next().value?.close();
      void bridge.show(this.#id, this.title.slice(0, 256), this.body.slice(0, 1024), this.tag.slice(0, 256), this.silent).then(ok => {
        if (!live.has(this.#id)) return;
        if (!ok) live.delete(this.#id);
        this.dispatchEvent(new Event(ok ? 'show' : 'error'));
      });
    }

    close() {
      if (!live.delete(this.#id)) return;
      bridge.close(this.#id);
      queueMicrotask(() => this.dispatchEvent(new Event('close')));
    }
  }

  // Native status always says denied. Keep both document APIs consistent
  // without changing permission queries for any other capability.
  class Status extends EventTarget {
    get name() { return 'notifications'; }
    get state() { const value = bridge.permission(); return value === 'default' ? 'prompt' : value; }
    onchange: Listener = null;
    constructor() { super(); this.addEventListener('change', event => this.onchange?.(event)); }
  }
  const status = new Status();
  const query = navigator.permissions.query.bind(navigator.permissions);
  Object.defineProperty(navigator.permissions, 'query', {
    configurable: true, writable: true,
    value: (descriptor: PermissionDescriptor) => {
      if (descriptor?.name !== 'notifications') return query(descriptor);
      void status.state; // Subscribe even when the caller only listens for change.
      return Promise.resolve(status);
    },
  });
  Object.defineProperty(window, 'Notification', { configurable: true, writable: true, value: Notification });
  return (type: NoticeEvent, id: number) => {
    if (type === 'change') { status.dispatchEvent(new Event('change')); return; }
    const notice = live.get(id);
    if (!notice) return;
    notice.dispatchEvent(new Event('click'));
    if (live.delete(id)) notice.dispatchEvent(new Event('close'));
  };
}

if (process.isMainFrame && window.isSecureContext && window.origin === location.origin && /^https?:$/.test(location.protocol)) {
  const bridge: Bridge = {
    permission: () => {
      try { return ipcRenderer.sendSync('notice:permission') ?? 'denied'; }
      catch { return 'denied'; }
    },
    request: () => ipcRenderer.invoke('notice:request').catch(() => 'denied'),
    show: (id, title, body, tag, silent) => ipcRenderer.invoke('notice:show', { id, title, body, tag, silent }).catch(() => false),
    close: id => ipcRenderer.send('notice:close', id),
  };
  const dispatch = contextBridge.executeInMainWorld({ func: install, args: [bridge] });
  ipcRenderer.on('notice:event', (_event, type: NoticeEvent, id: number) => dispatch(type, id));
}
