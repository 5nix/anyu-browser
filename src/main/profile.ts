import { t } from '../shared/i18n/index.ts';
// Reads, creates and saves <profile>/profile.json.
import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { defaultProfile, normalizeProfile, validateProfile, ProfileError, type Profile, type ProfilePatch, type SetupChoices } from '../shared/profile.ts';

/** `proxy` and `setup` take only the fields that change. */
type StorePatch = Omit<ProfilePatch, 'setup'> & { proxy?: Partial<Profile['proxy']>; setup?: Partial<SetupChoices> };

export class ProfileStore {
  /** Set when profile.json could not be read; the defaults are used and the file is left alone. */
  private errorMessage: string | ProfileError | null = null;
  get error(): string | null { return this.errorMessage === null ? null : t('profileFailed', { error: this.errorMessage instanceof ProfileError ? this.errorMessage.localized() : this.errorMessage }); }

  readonly dir: string;
  current: Profile;
  private writable: boolean;
  private listeners: (() => void)[] = [];
  private saving: Promise<unknown> = Promise.resolve();
  private constructor(dir: string, current: Profile, writable: boolean) { this.dir = dir; this.current = current; this.writable = writable; }

  get file(): string {
    return join(this.dir, 'profile.json');
  }

  static async open(dir: string): Promise<ProfileStore> {
    await mkdir(dir, { recursive: true });
    const host = Intl.DateTimeFormat().resolvedOptions();
    const fallback = defaultProfile(host.locale, host.timeZone);
    const file = join(dir, 'profile.json');
    if (!existsSync(file)) {
      const store = new ProfileStore(dir, fallback, true);
      await store.write(fallback);
      return store;
    }
    try {
      const raw = JSON.parse(await readFile(file, 'utf8'));
      const store = new ProfileStore(dir, normalizeProfile(raw, fallback), true);
      // Written back when the setup choices had to be filled in.
      if (JSON.stringify(raw?.setup) !== JSON.stringify(store.current.setup)) await store.write(store.current);
      return store;
    } catch (err: any) {
      const store = new ProfileStore(dir, fallback, false);
      store.errorMessage = err instanceof ProfileError ? err : String(err.message);
      return store;
    }
  }

  /** Saves run one at a time: they share the temp file, and each builds on the one before it.
   *  A change is in use only once it is on disk. */
  update(patch: StorePatch): Promise<Profile> {
    const done = this.saving.then(() => this.apply(patch));
    this.saving = done.catch(() => undefined);
    return done;
  }

  private async apply(patch: StorePatch): Promise<Profile> {
    const merged = { ...this.current, ...patch, proxy: { ...this.current.proxy, ...patch.proxy }, setup: { ...this.current.setup, ...patch.setup } };
    const next = validateProfile(merged, this.current);
    if (this.writable) await this.write(next);
    this.current = next;
    for (const listener of this.listeners) listener();
    return this.current;
  }

  /** Called after every successful update. */
  onChange(listener: () => void): void { this.listeners.push(listener); }

  // Owner-only: it holds proxy passwords and subscription URLs.
  private async write(profile: Profile): Promise<void> {
    const temp = this.file + '.tmp';
    // The mode only applies to a new file, and a crash may have left one behind.
    await rm(temp, { force: true });
    await writeFile(temp, JSON.stringify(profile, null, 2) + '\n', { mode: 0o600 });
    await rename(temp, this.file);
  }
}
