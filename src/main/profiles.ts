import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync, rmSync } from 'node:fs';
import { chmod, copyFile, mkdir, readdir, readFile, realpath, writeFile, rename, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { accentValue, type Accent } from '../shared/appearance.ts';
import { defaultProfile, normalizeProfile, type Profile } from '../shared/profile.ts';
import {
  DEFAULT_PROFILE_ID, MAX_PROFILES, isValidProfileId, normalizeProfilesRegistry,
  parseProfileCliArg, pickNextAccent, sanitizeProfileName,
  type CreateProfileInput, type ProfileRegistryEntry, type ProfilesRegistry, type ProfileSummary,
} from '../shared/profiles.ts';
import { cacheDirs } from './storage-usage.ts';
import { isProcessAlive, writtenBeforeBoot } from './update-installer.ts';

export interface ProfileManagerOptions {
  baseDir: string;
  explicitProfileDir?: string;
  argv?: readonly string[];
  defaultName?: string;
  pid?: number;
  isPidAlive?: (pid: number) => boolean;
  spawnProcess?: (profileId: string, profileDir: string) => void;
}

function readLockPid(file: string): number | undefined {
  try {
    const pid = JSON.parse(readFileSync(file, 'utf8'))?.pid;
    return Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff ? pid : undefined;
  } catch {
    return undefined;
  }
}

// What is waiting to be deleted. Nothing reads these names as data, and whatever an interrupted
// delete left behind is picked up again by the next one.
const DELETED_PROFILE = '.deleting-';
const DELETED_CACHE = '.cache-trash-';

async function trashIn(dir: string, prefix: string): Promise<string[]> {
  try {
    return (await readdir(dir)).filter(name => name.startsWith(prefix)).map(name => join(dir, name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

function deleteTree(dir: string): Promise<void> {
  return rm(dir, { recursive: true, force: true, maxRetries: 3 });
}

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function ignoreMissing(error: NodeJS.ErrnoException): undefined {
  if (error.code !== 'ENOENT') throw error;
}

// Read through SQLite: the latest writes may still be in the WAL, and the source may be open.
async function copyDatabase(from: string, to: string): Promise<void> {
  const file = await realpath(from).catch(ignoreMissing);
  if (!file) return;
  try {
    const source = new DatabaseSync(file, { readOnly: true, timeout: 5_000 });
    try { await backup(source, to, { rate: 0x7fffffff }); } finally { source.close(); }
    forgetAccent(to);
  } catch (error) {
    // In a read-only folder SQLite cannot create the -shm index it reads a WAL database through.
    // Without one nothing has the database open, so the files themselves are a consistent copy.
    const code = ((error as { errcode?: number }).errcode ?? 0) & 0xff;
    // A damaged database is copied as it is: the first launch sets it aside and starts a new one.
    const damaged = code === 11 /* CORRUPT */ || code === 26 /* NOTADB */;
    if (!damaged && ((code !== 8 /* READONLY */ && code !== 14 /* CANTOPEN */) || existsSync(file + '-shm'))) throw error;
    for (const suffix of ['', '-wal']) {
      await copyFile(file + suffix, to + suffix).then(() => chmod(to + suffix, 0o600), ignoreMissing);
    }
    if (!damaged) forgetAccent(to);
  }
}

// A saved accent would win over the one this environment is listed with.
function forgetAccent(file: string): void {
  const database = new DatabaseSync(file);
  try {
    if (database.prepare("SELECT 1 FROM sqlite_master WHERE name = 'prefs'").get()) database.exec("DELETE FROM prefs WHERE key = 'accent'");
  } finally { database.close(); }
}

function spawnProfileProcess(profileId: string, argv: readonly string[]): void {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.CAVE_PROFILE;

  const args = argv.filter(arg => !arg.startsWith('--profile-id=') && !/^https?:\/\//i.test(arg));
  args.push(`--profile-id=${profileId}`);
  const child = spawn(process.execPath, args, { env, detached: true, stdio: 'ignore' });
  child.unref();
}

export class ProfileManager {
  private readonly baseDir: string;
  private readonly registryFile: string;
  private readonly defaultName: string;
  private readonly fallback: Profile;
  private readonly pid: number;
  private readonly probePid: (pid: number) => boolean;
  private readonly spawnProcess: NonNullable<ProfileManagerOptions['spawnProcess']>;
  private registry: ProfilesRegistry;
  private activeId = DEFAULT_PROFILE_ID;
  private customDefaultDir?: string;

  private constructor(options: ProfileManagerOptions) {
    this.baseDir = options.baseDir;
    this.registryFile = join(this.baseDir, 'profiles.json');
    this.defaultName = options.defaultName ?? '默认环境';
    this.registry = normalizeProfilesRegistry(undefined, this.defaultName);
    const host = Intl.DateTimeFormat().resolvedOptions();
    this.fallback = defaultProfile(host.locale, host.timeZone);
    this.pid = options.pid ?? process.pid;
    this.probePid = options.isPidAlive ?? isProcessAlive;
    this.spawnProcess = options.spawnProcess ?? (id => spawnProfileProcess(id, (options.argv ?? process.argv).slice(1)));
  }

  static async open(options: ProfileManagerOptions): Promise<ProfileManager> {
    const manager = new ProfileManager(options);
    await mkdir(join(manager.baseDir, 'profiles'), { recursive: true });
    await manager.updateRegistry(async () => {
      const registry = manager.registry;
      if (options.explicitProfileDir) {
        const explicitDir = resolve(options.explicitProfileDir);
        const entry = registry.entries.find(({ id }) => resolve(manager.dirFor(id)) === explicitDir);
        if (entry) manager.activeId = entry.id;
        else manager.customDefaultDir = explicitDir;
      } else {
        const cliId = parseProfileCliArg(options.argv ?? process.argv);
        manager.activeId = registry.entries.find(({ id }) => id === cliId)?.id ?? registry.lastActiveId;
      }
      await mkdir(manager.currentDir, { recursive: true });
      if (manager.customDefaultDir) {
        if (!existsSync(manager.registryFile)) await manager.saveRegistry();
      } else {
        registry.lastActiveId = manager.currentId;
        await manager.saveRegistry();
      }
    });
    return manager;
  }

  get currentId(): string { return this.activeId; }
  get currentDir(): string { return this.dirFor(this.currentId); }
  get currentEntry(): ProfileRegistryEntry { return { ...this.entryFor(this.currentId) }; }

  dirFor(id: string): string {
    if (!isValidProfileId(id)) throw new Error('Invalid profile ID');
    return id === DEFAULT_PROFILE_ID
      ? this.customDefaultDir ?? join(this.baseDir, 'profile')
      : join(this.baseDir, 'profiles', id);
  }

  // Every instance also leaves a marker in the folder they all share: one started with CAVE_PROFILE
  // is in no list. Named after its profile folder, so the next launch replaces what a crash left.
  private get runningMarker(): string {
    return join(this.baseDir, 'running', createHash('sha256').update(this.currentDir).digest('hex').slice(0, 16));
  }

  markCurrentRunning(): void {
    const lock = JSON.stringify({ pid: this.pid, startedAt: Date.now() });
    writeFileSync(join(this.currentDir, '.cave-lock.json'), lock);
    mkdirSync(dirname(this.runningMarker), { recursive: true });
    writeFileSync(this.runningMarker, lock);
  }

  releaseCurrentLock(): void {
    for (const file of [join(this.currentDir, '.cave-lock.json'), this.runningMarker]) {
      if (readLockPid(file) === this.pid) rmSync(file, { force: true });
    }
  }

  isRunning(id: string): boolean {
    if (id === this.currentId) return true;
    const pid = readLockPid(join(this.dirFor(id), '.cave-lock.json'));
    return pid !== undefined && this.probePid(pid);
  }

  async otherInstanceCount(): Promise<number> {
    const dir = dirname(this.runningMarker);
    const markers = (await readdir(dir).catch(ignoreMissing) ?? []).map(name => join(dir, name));
    // Up to 0.9.1 an instance leaves only the lock in its profile folder.
    const locks = (await this.readRegistry()).entries.map(({ id }) => join(this.dirFor(id), '.cave-lock.json'));
    const pids = new Set([...markers, ...locks].map(file => {
      const written = statSync(file, { throwIfNoEntry: false })?.mtimeMs;
      return written === undefined || writtenBeforeBoot(written) ? undefined : readLockPid(file);
    }));
    return [...pids].filter(pid => pid !== undefined && pid !== this.pid && this.probePid(pid)).length;
  }

  async list(currentProfileLive?: Profile): Promise<ProfileSummary[]> {
    const registry = await this.readRegistry();
    return Promise.all(registry.entries.map(async entry => {
      const current = entry.id === this.currentId;
      if (current && currentProfileLive) return this.summarize(entry, currentProfileLive);
      const raw = await readJson(join(this.dirFor(entry.id), 'profile.json'));
      return this.summarize(entry, normalizeProfile(raw, this.fallback));
    }));
  }

  async syncCurrentAccent(accent: Accent): Promise<void> {
    await this.updateRegistry(async () => {
      const entry = this.entryFor(this.currentId);
      if (entry.accent === accent) return;
      entry.accent = accent;
      await this.saveRegistry();
    });
  }

  async create(input: CreateProfileInput, currentProfile?: Profile): Promise<ProfileSummary> {
    return this.updateRegistry(async () => {
      this.checkCapacity();
      const name = sanitizeProfileName(input.name);
      if (!name) throw new Error('Invalid profile name');
      const accent = input.accent ? accentValue(input.accent) : pickNextAccent(this.registry.entries);
      const profile = defaultProfile(this.fallback.locale, this.fallback.timezone);
      if (input.cloneProxyFromCurrent && currentProfile) {
        profile.connectionMode = currentProfile.connectionMode;
        profile.externalProxy = structuredClone(currentProfile.externalProxy);
        profile.monitorUrls = [...currentProfile.monitorUrls];
        profile.proxy = {
          sources: structuredClone(currentProfile.proxy.sources),
          selected: currentProfile.proxy.selected ? { ...currentProfile.proxy.selected } : null,
        };
        profile.setup.started = profile.proxy.sources.length > 0 || profile.externalProxy.port > 0;
      }
      return this.addProfile(name, accent, profile);
    });
  }

  async rename(id: string, newName: string): Promise<void> {
    const name = sanitizeProfileName(newName);
    if (!name) throw new Error('Invalid profile name');
    await this.updateRegistry(async () => {
      this.entryFor(id).name = name;
      await this.saveRegistry();
    });
  }

  // Deleting gigabytes would outlast the registry lock, which others break after 5 s, so the
  // lock only covers the renames and the slow delete happens afterwards.
  async remove(id: string): Promise<void> {
    await this.updateRegistry(async () => {
      if (id === this.currentId) throw new Error('Cannot delete the current profile');
      if (this.isRunning(id)) throw new Error('Cannot delete a running profile');
      if (id === DEFAULT_PROFILE_ID) throw new Error('Cannot delete the default profile');
      const entry = this.entryFor(id);
      const dir = this.dirFor(id);
      const { entries, lastActiveId } = this.registry;
      this.registry.entries = entries.filter(candidate => candidate !== entry);
      if (lastActiveId === id) this.registry.lastActiveId = this.currentId;
      // Unlisted first: a folder named as deleted must never belong to a listed profile, or a crash
      // between the two steps would let the next sweep destroy it.
      await this.saveRegistry();
      try {
        await rename(dir, join(dirname(dir), DELETED_PROFILE + randomBytes(6).toString('hex')));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        this.registry.entries = entries;
        this.registry.lastActiveId = lastActiveId;
        await this.saveRegistry();
        throw error;
      }
    });
    await this.sweepTrash();
  }

  /** Finishes deletes, including ones a quit interrupted. What is still locked waits for the next sweep. */
  async sweepTrash(): Promise<void> {
    const trash = await Promise.all([trashIn(join(this.baseDir, 'profiles'), DELETED_PROFILE), trashIn(this.currentDir, DELETED_CACHE)]);
    await Promise.allSettled(trash.flat().map(deleteTree));
  }

  /** Deletes the rebuildable Chromium caches of an environment that is not running. The current
   *  one is cleared through its session instead. */
  async clearCache(id: string): Promise<void> {
    let failure: unknown;
    const trash = await this.updateRegistry(async () => {
      if (id === this.currentId) throw new Error('Cannot clear the cache of the current profile');
      this.entryFor(id);
      if (this.isRunning(id)) throw new Error('Cannot clear the cache of a running profile');
      const dir = this.dirFor(id);
      const trash = await trashIn(dir, DELETED_CACHE);
      for (const cache of await cacheDirs(dir)) {
        const target = join(dir, DELETED_CACHE + randomBytes(6).toString('hex'));
        try {
          await rename(cache, target);
          trash.push(target);
        } catch (error) {
          // Windows refuses to move a directory with open files. The others are still cleared.
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') failure ??= error;
        }
      }
      return trash;
    });
    for (const result of await Promise.allSettled(trash.map(deleteTree))) {
      if (result.status === 'rejected') failure ??= result.reason;
    }
    if (failure) throw failure;
  }

  async importDirectory(sourceDir: string): Promise<ProfileSummary> {
    const raw = await readJson(join(sourceDir, 'profile.json'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid profile.json');
    const profile = normalizeProfile(raw, this.fallback);
    const name = sanitizeProfileName(basename(sourceDir)) ?? 'Imported';
    return this.updateRegistry(async () => {
      this.checkCapacity();
      return this.addProfile(name, pickNextAccent(this.registry.entries), profile, sourceDir);
    });
  }

  async launch(id: string): Promise<void> {
    await this.updateRegistry(async () => {
      this.entryFor(id);
      this.registry.lastActiveId = id;
      await this.saveRegistry();
    });
    if (id !== this.currentId) this.spawnProcess(id, this.dirFor(id));
  }

  private entryFor(id: string): ProfileRegistryEntry {
    if (!isValidProfileId(id)) throw new Error('Invalid profile ID');
    const entry = this.registry.entries.find(candidate => candidate.id === id);
    if (!entry) throw new Error('Profile not found');
    return entry;
  }

  private checkCapacity(): void {
    if (this.registry.entries.length >= MAX_PROFILES) throw new Error('Maximum number of profiles reached');
  }

  private summarize(entry: ProfileRegistryEntry, profile: Profile): ProfileSummary {
    return {
      ...entry,
      dir: this.dirFor(entry.id),
      current: entry.id === this.currentId,
      running: this.isRunning(entry.id),
      egressCountry: profile.egressCountry,
      timezone: profile.timezone,
      nodeCount: profile.proxy.sources.reduce((count, source) => count + source.nodes.length, 0),
    };
  }

  private async addProfile(name: string, accent: Accent, profile: Profile, sourceDir?: string): Promise<ProfileSummary> {
    let id: string;
    do {
      id = 'prof_' + randomBytes(6).toString('hex');
    } while (this.registry.entries.some(entry => entry.id === id) || existsSync(this.dirFor(id)));

    const dir = this.dirFor(id);
    const entry = { id, name, accent, createdAt: Date.now() };
    await mkdir(dir);
    try {
      await writeFile(join(dir, 'profile.json'), JSON.stringify(profile, null, 2) + '\n', { mode: 0o600 });
      if (sourceDir) {
        await copyDatabase(join(sourceDir, 'cave.sqlite'), join(dir, 'cave.sqlite'));
      }
      this.registry.entries.push(entry);
      await this.saveRegistry();
    } catch (error) {
      this.registry.entries = this.registry.entries.filter(candidate => candidate !== entry);
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
    return this.summarize(entry, profile);
  }

  private async readRegistry(): Promise<ProfilesRegistry> {
    return normalizeProfilesRegistry(await readJson(this.registryFile), this.defaultName);
  }

  private async saveRegistry(): Promise<void> {
    const temp = this.registryFile + '.tmp';
    try {
      await writeFile(temp, JSON.stringify(this.registry, null, 2) + '\n');
      await rename(temp, this.registryFile);
    } catch (error) {
      await rm(temp, { force: true });
      throw error;
    }
  }

  // Serialize the read-modify-write sequence across windows and processes.
  private async updateRegistry<T>(update: () => Promise<T>): Promise<T> {
    const lock = this.registryFile + '.lock';
    let deadline = Date.now() + 5_000;
    for (;;) {
      try {
        await mkdir(lock);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (Date.now() >= deadline) {
          await rm(lock, { recursive: true, force: true });
          deadline = Date.now() + 5_000;
          continue;
        }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    }
    try {
      this.registry = await this.readRegistry();
      return await update();
    } finally {
      await rm(lock, { recursive: true, force: true });
    }
  }
}
