import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import {
  GITHUB_RELEASES_API,
  compareVersions,
  isAllowedGithubAssetUrl,
  isAllowedGithubDownloadUrl,
  isAllowedGithubReleaseUrl,
  normalizeVersion,
  parseSha256Sums,
  parseVersion,
  pickLatestRelease,
  selectUpdateAsset,
  type SelectedUpdateAsset,
  type UpdateInstallMode,
  type UpdateRelease,
  type UpdateTarget,
} from '../shared/updates.ts';
import {
  acquireInstallLock,
  releaseInstallLock,
  UPDATE_SIGNING_PUBLIC_KEY_PEM,
  verifyChecksumsSignature,
  verifyUpdatePackage,
  type PreparedUpdateInstall,
} from './update-installer.ts';

export type UpdateError =
  | { kind: 'rateLimit'; status: number }
  | { kind: 'http'; status: number }
  | { kind: 'timeout' }
  | { kind: 'network' }
  | { kind: 'invalid' }
  | { kind: 'gateClosed' }
  | { kind: 'noAsset' }
  | { kind: 'checksum' }
  | { kind: 'signature' }
  | { kind: 'extract' }
  | { kind: 'install'; detail?: string }
  | { kind: 'otherProfilesRunning'; count: number };

export type UpdateStatus = 'idle' | 'checking' | 'latest' | 'available' | 'downloading'
  | 'verifying' | 'ready' | 'installing' | 'error';

export interface UpdateDownloadProgress {
  received: number;
  total: number | null;
}

export interface UpdateReadyInfo {
  tag: string;
  version: string;
  filePath: string;
  fileName: string;
  assetUrl: string;
  sha256: string;
  installMode: UpdateInstallMode;
  verifiedSignature: boolean;
}

export interface UpdateState {
  currentVersion: string;
  autoCheck: boolean;
  status: UpdateStatus;
  checkedAt: number | null;
  via: 'proxy' | 'direct' | null;
  available: UpdateRelease | null;
  selectedAsset: SelectedUpdateAsset | null;
  progress: UpdateDownloadProgress | null;
  ready: UpdateReadyInfo | null;
  error: UpdateError | null;
}

export type DownloadRoute = 'proxy' | 'direct';
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;
type PreparedInstall = Pick<PreparedUpdateInstall, 'requiresQuit' | 'launch'>;

export interface UpdateCheckerOptions {
  currentVersion: string;
  cacheFile: string;
  autoCheck: boolean;
  isGateOpen: () => boolean;
  /** No proxy is set up at all, so an update may be downloaded directly. Not merely a closed gate. */
  isProxyUnconfigured?: () => boolean;
  proxyFetch: FetchLike;
  directFetch?: FetchLike;
  onChange: (state: UpdateState) => void;
  apiUrl?: string;
  cacheTtlMs?: number;
  startupGraceMs?: number;
  requestTimeoutMs?: number;
  now?: () => number;
  disableAutoSchedule?: boolean;
  updatesDir?: string;
  target?: UpdateTarget;
  getTarget?: () => UpdateTarget;
  publicKeyPem?: string | null;
  otherRunningProfiles?: () => number | Promise<number>;
  prepareInstall?: (ready: UpdateReadyInfo, lockPath?: string) => Promise<PreparedInstall>;
  requestQuitForInstall?: (launch: PreparedInstall['launch']) => void;
  onError?: (phase: 'check' | 'download' | 'install', error: UpdateError, cause?: unknown) => void;
  downloadTimeoutMs?: number;
}

interface CachedUpdateFile {
  version: 2;
  currentVersion: string;
  checkedAt: number;
  via: 'proxy' | 'direct';
  available: UpdateRelease | null;
}

const DEFAULT_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_STARTUP_GRACE_MS = 5_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 12_000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const DOWNLOAD_STALL_TIMEOUT_MS = 60_000;
const DOWNLOAD_PROGRESS_INTERVAL_MS = 150;
const MAX_CHECKSUM_FILE_BYTES = 1024 * 1024;
const MAX_PACKAGE_BYTES = 512 * 1024 * 1024;
const MAX_CHECK_REDIRECTS = 3;
const MAX_REDIRECTS = 5;
const DOWNLOAD_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DOWNLOAD_CANCELLED = Symbol('download cancelled');
const DOWNLOAD_GATE_CLOSED = Symbol('download gate closed');
const DOWNLOAD_TIMEOUT = Symbol('download timed out');

class UpdateDownloadError extends Error {
  readonly updateError: UpdateError;

  constructor(updateError: UpdateError) {
    super(updateError.kind);
    this.updateError = updateError;
  }
}

function isSafeAssetName(name: unknown): name is string {
  return typeof name === 'string' && /^[a-z0-9][a-z0-9._+-]*$/i.test(name) && !name.endsWith('.')
    && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name);
}

function readRedirect(response: Response, currentUrl: string): URL | null {
  const location = response.headers.get('location');
  void response.body?.cancel().catch(() => {});
  return location ? URL.parse(location, currentUrl) : null;
}

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    return (await lstat(filePath)).isFile();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

async function* readDownloadBody(response: Response, signal: AbortSignal): AsyncGenerator<Uint8Array> {
  signal.throwIfAborted();
  if (!response.body) throw new UpdateDownloadError({ kind: 'invalid' });
  const reader = response.body.getReader();
  let complete = false;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    while (true) {
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) {
        complete = true;
        return;
      }
      yield chunk.value;
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    if (!complete) cancel();
    reader.releaseLock();
  }
}

async function readChecksumFile(response: Response, signal: AbortSignal, kind: 'checksum' | 'signature', onChunk: () => void): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of readDownloadBody(response, signal)) {
    onChunk();
    size += chunk.byteLength;
    if (size > MAX_CHECKSUM_FILE_BYTES) throw new UpdateDownloadError({ kind });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export class UpdateChecker {
  private readonly opts: UpdateCheckerOptions;
  private readonly updatesDir: string;
  private currentState: UpdateState;
  private inFlight: Promise<UpdateState> | null = null;
  private downloadInFlight: Promise<UpdateState> | null = null;
  private installInFlight = false;
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  private startupAttempted = false;
  private startupCleanupStarted = false;
  private disposed = false;
  private controller: AbortController | null = null;
  private downloadController: AbortController | null = null;
  private downloadVia: DownloadRoute = 'proxy';

  constructor(opts: UpdateCheckerOptions) {
    this.opts = opts;
    this.updatesDir = opts.updatesDir ?? join(dirname(opts.cacheFile), 'updates');
    this.currentState = {
      currentVersion: opts.currentVersion,
      autoCheck: opts.autoCheck,
      status: 'idle',
      checkedAt: null,
      via: null,
      available: null,
      selectedAsset: null,
      progress: null,
      ready: null,
      error: null,
    };
  }

  get state(): UpdateState {
    return this.currentState;
  }

  /** How an update could be downloaded right now; null when a configured proxy is not open. */
  get downloadRoute(): DownloadRoute | null {
    if (this.opts.isGateOpen()) return 'proxy';
    return this.opts.isProxyUnconfigured?.() ? 'direct' : null;
  }

  private emit(next: Partial<UpdateState>): UpdateState {
    this.currentState = { ...this.currentState, ...next };
    if (!this.disposed) this.opts.onChange(this.currentState);
    return this.currentState;
  }

  private get cacheTtlMs(): number {
    return this.opts.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  }

  private get startupGraceMs(): number {
    return this.opts.startupGraceMs ?? DEFAULT_STARTUP_GRACE_MS;
  }

  private get requestTimeoutMs(): number {
    return this.opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  private clearStartupTimer(): void {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
  }

  private async readFreshCache(): Promise<CachedUpdateFile | null> {
    try {
      const raw = await readFile(this.opts.cacheFile, 'utf8');
      const data = JSON.parse(raw) as Partial<CachedUpdateFile>;
      if (data.version !== 2) return null;
      if (data.currentVersion !== this.opts.currentVersion) return null;
      if (typeof data.checkedAt !== 'number' || !Number.isFinite(data.checkedAt)) return null;
      if (this.now() - data.checkedAt >= this.cacheTtlMs || this.now() < data.checkedAt) return null;
      if (data.via !== 'proxy' && data.via !== 'direct') return null;
      const release = data.available;
      if (release !== null) {
        if (!release || typeof release !== 'object' || !parseVersion(release.version) || !parseVersion(release.tag)) return null;
        if (normalizeVersion(release.tag) !== release.version || !isAllowedGithubReleaseUrl(release.url)) return null;
        if (typeof release.prerelease !== 'boolean' || (release.publishedAt !== null && typeof release.publishedAt !== 'string')) return null;
        if (compareVersions(release.version, this.opts.currentVersion) <= 0) return null;
        if (!Array.isArray(release.assets) || !release.assets.every(asset => asset && isSafeAssetName(asset.name)
          && isAllowedGithubAssetUrl(asset.url, release.tag, asset.name) && Number.isSafeInteger(asset.size) && asset.size >= 0)) return null;
        if (release.checksumsUrl !== null && !isAllowedGithubAssetUrl(release.checksumsUrl, release.tag, 'SHA256SUMS.txt')) return null;
        if (release.checksumsSigUrl !== null && !isAllowedGithubAssetUrl(release.checksumsSigUrl, release.tag, 'SHA256SUMS.txt.sig')) return null;
      }
      return {
        version: 2,
        currentVersion: data.currentVersion,
        checkedAt: data.checkedAt,
        via: data.via,
        available: release,
      };
    } catch {
      return null;
    }
  }

  private async writeCache(entry: CachedUpdateFile): Promise<void> {
    try {
      await mkdir(dirname(this.opts.cacheFile), { recursive: true });
      await writeFile(this.opts.cacheFile, JSON.stringify(entry), 'utf8');
    } catch {
      // Cache persistence is best-effort and must never fail an update check.
    }
  }

  private get effectivePublicKeyPem(): string | null {
    return this.opts.publicKeyPem === undefined ? UPDATE_SIGNING_PUBLIC_KEY_PEM : this.opts.publicKeyPem;
  }

  private selectAsset(available: UpdateRelease | null): SelectedUpdateAsset | null {
    if (!available) return null;
    const target = this.opts.getTarget?.() ?? this.opts.target;
    if (!target) return null;
    const signatureEnforced = this.effectivePublicKeyPem !== null && target.signatureEnforced !== false;
    return selectUpdateAsset(available, { ...target, signatureEnforced });
  }

  private async pruneUpdates(shouldRemove: (tag: string) => boolean): Promise<void> {
    const entries = await readdir(this.updatesDir, { withFileTypes: true }).catch(() => []);
    await Promise.all(entries.filter(entry => entry.isDirectory() && parseVersion(entry.name) && shouldRemove(entry.name))
      .map(async entry => {
        const dirPath = join(this.updatesDir, entry.name);
        const files = await readdir(dirPath).catch(() => null);
        if (!files || files.some(name => name.includes('.part.'))) return;
        await rm(dirPath, { recursive: true, force: true }).catch(() => {});
      }));
  }

  async scheduleAutoCheck(): Promise<void> {
    if (this.disposed || this.opts.disableAutoSchedule) return;
    const version = this.opts.currentVersion;
    if (!this.startupCleanupStarted && parseVersion(version)) {
      this.startupCleanupStarted = true;
      void this.pruneUpdates(tag => compareVersions(tag, version) <= 0);
    }
    if (!this.currentState.autoCheck || this.startupAttempted) return;
    const cached = await this.readFreshCache();
    if (this.disposed || !this.currentState.autoCheck || this.startupAttempted) return;
    if (cached) {
      this.startupAttempted = true;
      this.emit({
        status: cached.available ? 'available' : 'latest',
        checkedAt: cached.checkedAt,
        via: cached.via,
        available: cached.available,
        selectedAsset: this.selectAsset(cached.available),
        error: null,
      });
      return;
    }
    if (this.startupAttempted || this.startupTimer) return;
    const delay = this.opts.isGateOpen() ? Math.min(500, this.startupGraceMs) : this.startupGraceMs;
    this.startupTimer = setTimeout(() => {
      this.startupTimer = null;
      if (this.disposed || !this.currentState.autoCheck || this.startupAttempted) return;
      this.startupAttempted = true;
      void this.checkNow();
    }, delay);
  }

  notifyGateOpen(): void {
    this.notifyGateChanged(true);
  }

  notifyGateChanged(open: boolean): void {
    // A download never changes route: it stops as soon as the one it started on is not allowed.
    if (this.downloadVia === 'proxy' ? !open : this.downloadRoute !== 'direct') {
      this.downloadController?.abort(DOWNLOAD_GATE_CLOSED);
    }
    if (!open) return;
    if (this.disposed || this.opts.disableAutoSchedule || !this.currentState.autoCheck) return;
    if (this.startupAttempted) return;
    if (!this.startupTimer) return;
    this.clearStartupTimer();
    this.startupAttempted = true;
    void this.checkNow();
  }

  setAutoCheck(enabled: boolean): void {
    const next = Boolean(enabled);
    if (next === this.currentState.autoCheck) return;
    this.emit({ autoCheck: next });
    if (!next) {
      this.clearStartupTimer();
      return;
    }
    if (this.currentState.status === 'idle' && !this.inFlight) {
      void this.scheduleAutoCheck();
    }
  }

  async checkNow(): Promise<UpdateState> {
    if (this.disposed || this.downloadInFlight || this.installInFlight || this.currentState.status === 'installing') return this.currentState;
    if (this.inFlight) return this.inFlight;
    this.clearStartupTimer();
    this.startupAttempted = true;
    const run = Promise.resolve().then(() => this.performCheck());
    this.inFlight = run;
    try {
      return await run;
    } finally {
      if (this.inFlight === run) this.inFlight = null;
    }
  }

  private async performCheck(): Promise<UpdateState> {
    if (this.disposed) return this.currentState;
    const via: 'proxy' | 'direct' = this.opts.isGateOpen() ? 'proxy' : 'direct';
    const fetcher = via === 'proxy' ? this.opts.proxyFetch : (this.opts.directFetch ?? fetch);
    const previousAvailable = this.currentState.available;
    const previousCheckedAt = this.currentState.checkedAt;
    const previousVia = this.currentState.via;

    this.emit({ status: 'checking', error: null });

    const controller = new AbortController();
    this.controller = controller;
    const timer = setTimeout(() => controller.abort(new Error('timeout')), this.requestTimeoutMs);

    try {
      const init: RequestInit = {
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': `Anyu/${normalizeVersion(this.opts.currentVersion) ?? this.opts.currentVersion}`,
        },
        signal: controller.signal,
        redirect: 'manual',
      };
      let url = this.opts.apiUrl ?? GITHUB_RELEASES_API;
      let response: Response;
      for (let redirects = 0; ; redirects++) {
        controller.signal.throwIfAborted();
        response = await fetcher(url, init);
        if (response.status < 300 || response.status >= 400) break;
        const next = readRedirect(response, url);
        if (via === 'direct' || redirects >= MAX_CHECK_REDIRECTS || !this.opts.isGateOpen()
          || next?.origin !== 'https://api.github.com' || next.username || next.password
          || !next.pathname.startsWith('/repos/5nix/anyu-browser/')) {
          return this.emit({ status: 'error', error: { kind: 'invalid' } });
        }
        url = next.href;
      }
      if (!response.ok) {
        const error: UpdateError = (response.status === 403 || response.status === 429)
          ? { kind: 'rateLimit', status: response.status }
          : { kind: 'http', status: response.status };
        return this.emit({
          status: 'error',
          checkedAt: previousCheckedAt,
          via: previousVia,
          available: previousAvailable,
          error,
        });
      }
      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        return this.emit({
          status: 'error',
          checkedAt: previousCheckedAt,
          via: previousVia,
          available: previousAvailable,
          error: { kind: 'invalid' },
        });
      }
      if (!Array.isArray(payload)) {
        return this.emit({
          status: 'error',
          checkedAt: previousCheckedAt,
          via: previousVia,
          available: previousAvailable,
          error: { kind: 'invalid' },
        });
      }

      const available = pickLatestRelease(payload, this.opts.currentVersion);
      const selectedAsset = this.selectAsset(available);
      const checkedAt = this.now();
      await this.writeCache({
        version: 2,
        currentVersion: this.opts.currentVersion,
        checkedAt,
        via,
        available,
      });
      const previousReady = this.currentState.ready;
      const ready = previousReady && available && selectedAsset && previousReady.tag === available.tag
        && previousReady.assetUrl === selectedAsset.asset.url && previousReady.installMode === selectedAsset.installMode
        && await isRegularFile(previousReady.filePath).catch(() => false) ? previousReady : null;
      return this.emit({
        status: ready ? 'ready' : available ? 'available' : 'latest',
        checkedAt,
        via,
        available,
        selectedAsset,
        ready,
        error: null,
      });
    } catch (err) {
      const aborted = controller.signal.aborted || (err instanceof Error && err.name === 'AbortError');
      const error: UpdateError = aborted ? { kind: 'timeout' } : { kind: 'network' };
      this.opts.onError?.('check', error, err);
      return this.emit({
        status: 'error',
        checkedAt: previousCheckedAt,
        via: previousVia,
        available: previousAvailable,
        error,
      });
    } finally {
      clearTimeout(timer);
      if (this.controller === controller) this.controller = null;
    }
  }

  async downloadUpdate(): Promise<UpdateState> {
    if (this.disposed || this.installInFlight || this.currentState.status === 'installing') return this.currentState;
    if (this.downloadInFlight) return this.downloadInFlight;
    const via = this.downloadRoute;
    if (!via) {
      return this.emit({ status: 'error', progress: null, error: { kind: 'gateClosed' } });
    }
    if (this.inFlight) {
      await this.inFlight;
      return this.downloadUpdate();
    }

    const available = this.currentState.available;
    const selectedAsset = this.selectAsset(available);
    if (!available || !selectedAsset || !isSafeAssetName(selectedAsset.asset.name)
      || !isAllowedGithubAssetUrl(selectedAsset.asset.url, available.tag, selectedAsset.asset.name)) {
      return this.emit({ status: 'error', selectedAsset, progress: null, error: { kind: 'noAsset' } });
    }
    const checksumsUrl = available.checksumsUrl;
    if (!isAllowedGithubAssetUrl(checksumsUrl, available.tag, 'SHA256SUMS.txt')) {
      return this.emit({ status: 'error', selectedAsset, progress: null, error: { kind: 'checksum' } });
    }

    const controller = new AbortController();
    this.downloadController = controller;
    this.downloadVia = via;
    const run = Promise.resolve().then(() => this.performDownload(available, selectedAsset, checksumsUrl, controller, via));
    this.downloadInFlight = run;
    this.emit({
      status: 'downloading', selectedAsset, ready: null, error: null,
      progress: { received: 0, total: selectedAsset.asset.size || null },
    });
    try {
      return await run;
    } finally {
      this.downloadInFlight = null;
      this.downloadController = null;
    }
  }

  private async fetchDownload(initialUrl: string, signal: AbortSignal, via: DownloadRoute): Promise<Response> {
    const fetcher = via === 'proxy' ? this.opts.proxyFetch : (this.opts.directFetch ?? fetch);
    let url = initialUrl;
    for (let redirects = 0; ; redirects++) {
      signal.throwIfAborted();
      if (this.downloadRoute !== via) throw new UpdateDownloadError({ kind: 'gateClosed' });
      const response = await fetcher(url, { signal, redirect: 'manual' });
      const allowed = !response.url || isAllowedGithubDownloadUrl(response.url);
      if (signal.aborted || !allowed) {
        void response.body?.cancel().catch(() => {});
        signal.throwIfAborted();
        throw new UpdateDownloadError({ kind: 'invalid' });
      }
      if (!DOWNLOAD_REDIRECT_STATUSES.has(response.status)) {
        if (!response.ok) void response.body?.cancel().catch(() => {});
        return response;
      }
      const next = readRedirect(response, url);
      if (redirects >= MAX_REDIRECTS || !next || !isAllowedGithubDownloadUrl(next.href)) {
        throw new UpdateDownloadError({ kind: 'invalid' });
      }
      url = next.href;
    }
  }

  private async performDownload(
    available: UpdateRelease,
    selectedAsset: SelectedUpdateAsset,
    checksumsUrl: string,
    controller: AbortController,
    via: DownloadRoute,
  ): Promise<UpdateState> {
    const { asset, installMode } = selectedAsset;
    const { signal } = controller;
    const safeTag = available.tag.trim().replace(/\.+$/, '');
    const destDir = join(this.updatesDir, safeTag);
    const filePath = join(destDir, asset.name);
    const partPath = `${filePath}.part.${process.pid}.${randomUUID()}`;
    const publicKeyPem = this.opts.publicKeyPem === undefined ? UPDATE_SIGNING_PUBLIC_KEY_PEM : this.opts.publicKeyPem;
    const timeOut = () => controller.abort(DOWNLOAD_TIMEOUT);
    const timer = setTimeout(timeOut, this.opts.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS);
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    const networkActivity = () => {
      clearTimeout(stallTimer);
      if (this.downloadRoute !== via) throw new UpdateDownloadError({ kind: 'gateClosed' });
      stallTimer = setTimeout(timeOut, DOWNLOAD_STALL_TIMEOUT_MS);
    };

    try {
      const readMetadata = async (url: string, kind: 'checksum' | 'signature'): Promise<Buffer | null> => {
        networkActivity();
        try {
          const response = await this.fetchDownload(url, signal, via);
          if (kind === 'signature' && (response.status === 404 || response.status === 410)) return null;
          if (!response.ok) throw new UpdateDownloadError({ kind: 'http', status: response.status });
          return await readChecksumFile(response, signal, kind, networkActivity);
        } finally {
          clearTimeout(stallTimer);
        }
      };
      const checksumsBytes = await readMetadata(checksumsUrl, 'checksum');
      if (!checksumsBytes) throw new UpdateDownloadError({ kind: 'checksum' });
      const signatureBase64 = isAllowedGithubAssetUrl(available.checksumsSigUrl, available.tag, 'SHA256SUMS.txt.sig')
        ? (await readMetadata(available.checksumsSigUrl, 'signature'))?.toString('utf8').trim() ?? null
        : null;
      if (publicKeyPem !== null && (!signatureBase64 || !verifyChecksumsSignature(checksumsBytes, signatureBase64, publicKeyPem))) {
        throw new UpdateDownloadError({ kind: 'signature' });
      }
      if (!parseSha256Sums(checksumsBytes.toString('utf8')).has(asset.name)) {
        throw new UpdateDownloadError({ kind: 'checksum' });
      }

      const verify = (path: string) => verifyUpdatePackage({ filePath: path, assetName: asset.name, checksumsBytes, signatureBase64, publicKeyPem });
      const markReady = async (sha256: string, verifiedSignature: boolean): Promise<UpdateState> => {
        await this.pruneUpdates(tag => compareVersions(tag, this.opts.currentVersion) < 0);
        signal.throwIfAborted();
        return this.emit({
          status: 'ready', progress: null, error: null,
          ready: {
            tag: available.tag, version: available.version, filePath, fileName: asset.name,
            assetUrl: asset.url, sha256, installMode, verifiedSignature,
          },
        });
      };

      await mkdir(destDir, { recursive: true });
      signal.throwIfAborted();
      if (await isRegularFile(filePath)) {
        const cached = await verify(filePath);
        signal.throwIfAborted();
        if (cached.ok) return await markReady(cached.sha256, cached.verifiedSignature);
        if (cached.kind === 'signature') throw new UpdateDownloadError({ kind: cached.kind });
        await rm(filePath, { force: true });
      }

      networkActivity();
      const response = await this.fetchDownload(asset.url, signal, via);
      if (!response.ok) throw new UpdateDownloadError({ kind: 'http', status: response.status });
      await this.streamPackage(response, partPath, asset.size, signal, networkActivity);
      clearTimeout(stallTimer);
      signal.throwIfAborted();
      this.emit({ status: 'verifying' });

      const verified = await verify(partPath);
      signal.throwIfAborted();
      if (!verified.ok) throw new UpdateDownloadError({ kind: verified.kind });
      await rename(partPath, filePath);
      return await markReady(verified.sha256, verified.verifiedSignature);
    } catch (err) {
      await rm(partPath, { force: true }).catch(() => {});
      if (this.disposed || signal.reason === DOWNLOAD_CANCELLED) return this.currentState;
      const error: UpdateError = signal.reason === DOWNLOAD_GATE_CLOSED ? { kind: 'gateClosed' }
        : signal.reason === DOWNLOAD_TIMEOUT ? { kind: 'timeout' }
        : err instanceof UpdateDownloadError ? err.updateError : { kind: 'network' };
      this.opts.onError?.('download', error, err);
      return this.emit({ status: 'error', progress: null, ready: null, error });
    } finally {
      clearTimeout(timer);
      clearTimeout(stallTimer);
    }
  }

  private async streamPackage(
    response: Response, partPath: string, assetSize: number, signal: AbortSignal, onChunk: () => void,
  ): Promise<void> {
    const contentLength = Number(response.headers.get('content-length'));
    const total = assetSize > 0 ? assetSize : Number.isSafeInteger(contentLength) && contentLength > 0 ? contentLength : null;
    const maxBytes = assetSize > 0 ? Math.min(assetSize, MAX_PACKAGE_BYTES) : MAX_PACKAGE_BYTES;
    let received = 0;
    let lastReport = performance.now();
    const report = () => {
      lastReport = performance.now();
      this.emit({ progress: { received, total } });
    };
    if (total !== this.currentState.progress?.total) report();

    const handle = await open(partPath, 'wx', 0o600);
    const out = handle.createWriteStream({ autoClose: true });
    try {
      await pipeline(async function* (options) {
        for await (const chunk of readDownloadBody(response, options?.signal ?? signal)) {
          onChunk();
          received += chunk.byteLength;
          if (received > maxBytes) throw new UpdateDownloadError({ kind: 'checksum' });
          if (performance.now() - lastReport >= DOWNLOAD_PROGRESS_INTERVAL_MS) report();
          yield chunk;
        }
      }, out, { signal });
    } finally {
      if (!out.closed) {
        if (!out.destroyed) out.destroy();
        await new Promise<void>(resolve => out.once('close', resolve));
      }
    }
    signal.throwIfAborted();
    if (assetSize > 0 && received !== assetSize) throw new UpdateDownloadError({ kind: 'checksum' });
    report();
  }

  cancelDownload(): UpdateState {
    const controller = this.downloadController;
    if (!controller || (this.currentState.status !== 'downloading' && this.currentState.status !== 'verifying')) return this.currentState;
    controller.abort(DOWNLOAD_CANCELLED);
    return this.emit({ status: this.currentState.available ? 'available' : 'idle', progress: null, error: null });
  }

  async installUpdate(): Promise<UpdateState> {
    const { ready, status } = this.currentState;
    if (this.disposed || this.inFlight || this.downloadInFlight || this.installInFlight
      || !ready || (status !== 'ready' && status !== 'error')) return this.currentState;
    this.installInFlight = true;
    let lockPath: string | null = null;
    try {
      if (!await isRegularFile(ready.filePath)) {
        return this.emit({ status: 'error', ready: null, error: { kind: 'install', detail: 'missing' } });
      }
      if (ready.installMode === 'mac-app' || ready.installMode === 'win-nsis') {
        if (!ready.verifiedSignature) {
          return this.emit({ status: 'error', error: { kind: 'signature' } });
        }
        lockPath = await acquireInstallLock(this.updatesDir);
        if (!lockPath) return this.emit({ status: 'error', error: { kind: 'otherProfilesRunning', count: 1 } });
        const count = await this.opts.otherRunningProfiles?.() ?? 0;
        if (count > 0) return this.emit({ status: 'error', error: { kind: 'otherProfilesRunning', count } });
      }
      if (this.disposed) return this.currentState;
      if (!this.opts.prepareInstall) return this.emit({ status: 'error', error: { kind: 'install' } });
      this.emit({ status: 'installing', error: null });

      let prepared: PreparedInstall;
      try {
        prepared = await this.opts.prepareInstall(ready, lockPath ?? undefined);
      } catch (err) {
        const code = (err as { code?: string } | null)?.code;
        if (code === 'UPDATE_SIGNATURE_REQUIRED') {
          return this.emit({ status: 'error', error: { kind: 'signature' } });
        }
        if (code === 'UPDATE_CHECKSUM_MISMATCH') {
          return this.emit({ status: 'error', ready: null, error: { kind: 'checksum' } });
        }
        if (code === 'UPDATE_EXTRACT_FAILED') return this.emit({ status: 'error', error: { kind: 'extract' } });
        throw err;
      }
      if (this.disposed) return this.currentState;
      if (prepared.requiresQuit) {
        if (!this.opts.requestQuitForInstall) return this.emit({ status: 'error', error: { kind: 'install' } });
        this.opts.requestQuitForInstall(prepared.launch);
        lockPath = null;
        return this.currentState;
      }
      await prepared.launch();
      return this.emit({ status: 'ready' });
    } catch (err) {
      return this.emit({ status: 'error', error: { kind: 'install', detail: err instanceof Error ? err.message : undefined } });
    } finally {
      if (lockPath) await releaseInstallLock(lockPath).catch(() => {});
      this.installInFlight = false;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.clearStartupTimer();
    this.controller?.abort();
    this.controller = null;
    this.downloadController?.abort();
  }
}
