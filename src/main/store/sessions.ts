// Saved sessions.
import { transaction, type Store } from './db.ts';
export class Sessions {
  store: Store;
  constructor(store: Store) { this.store = store; }
  save(data: unknown): void { transaction(this.store.db, () => { this.store.prepare('INSERT INTO sessions(saved,data) VALUES(?,?)').run(Date.now(),JSON.stringify(data)); this.store.prepare('DELETE FROM sessions WHERE id NOT IN (SELECT id FROM sessions ORDER BY id DESC LIMIT 5)').run(); }); }
  latest<T = unknown>(valid: (data: unknown) => boolean = () => true): T | null {
    for (const row of this.store.prepare('SELECT data FROM sessions ORDER BY id DESC').all()) {
      try { const data: unknown = JSON.parse(String(row.data)); if (valid(data)) return data as T; } catch { /* Try the previous snapshot. */ }
    }
    return null;
  }
  cleanQuit(restoreSession: boolean): void { if (!restoreSession) this.discardSnapshots(); }
  discardSnapshots(): void { this.store.db.exec('DELETE FROM sessions'); }
  clear(): void { this.store.db.exec('DELETE FROM sessions; DELETE FROM closed_tabs'); }
}
