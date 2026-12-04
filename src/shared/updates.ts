export const GITHUB_REPO_URL = 'https://github.com/5nix/anyu-browser';
export const GITHUB_RELEASES_URL = `${GITHUB_REPO_URL}/releases`;
export const GITHUB_RELEASES_API = 'https://api.github.com/repos/5nix/anyu-browser/releases?per_page=10';
export const MIHOMO_VERSION = 'v1.19.34';

export interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  pre: string[];
}

export interface UpdateAsset {
  name: string;
  url: string;
  size: number;
}

export interface UpdateRelease {
  version: string;
  tag: string;
  url: string;
  prerelease: boolean;
  publishedAt: string | null;
  assets: UpdateAsset[];
  checksumsUrl: string | null;
  checksumsSigUrl: string | null;
}

export type UpdateInstallMode = 'mac-app' | 'mac-dmg' | 'win-nsis' | 'win-portable' | 'manual';

export interface UpdateTarget {
  platform: string;
  arch: string;
  runningUnderArm64Translation?: boolean;
  winInstallKind?: 'nsis' | 'portable';
  macCanReplace?: boolean;
  isPackaged?: boolean;
  signatureEnforced?: boolean;
}

export interface SelectedUpdateAsset {
  asset: UpdateAsset;
  fallbackAsset: UpdateAsset | null;
  installMode: UpdateInstallMode;
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/i;
const DIGITS_RE = /^\d+$/;

export function parseVersion(raw: string): ParsedVersion | null {
  if (typeof raw !== 'string') return null;
  const match = SEMVER_RE.exec(raw.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null;
  const pre = match[4] ? match[4].split('.') : [];
  if (pre.some((part) => !part || (DIGITS_RE.test(part) && part.length > 1 && part.startsWith('0')))) return null;
  return { major, minor, patch, pre };
}

export function normalizeVersion(raw: string): string | null {
  const parsed = parseVersion(raw);
  if (!parsed) return null;
  const base = `${parsed.major}.${parsed.minor}.${parsed.patch}`;
  return parsed.pre.length ? `${base}-${parsed.pre.join('.')}` : base;
}

function comparePreIdentifier(a: string, b: string): number {
  const aNum = DIGITS_RE.test(a);
  const bNum = DIGITS_RE.test(b);
  if (aNum && bNum) {
    const diff = Number(a) - Number(b);
    return diff === 0 ? 0 : diff > 0 ? 1 : -1;
  }
  if (aNum !== bNum) return aNum ? -1 : 1;
  return a === b ? 0 : a > b ? 1 : -1;
}

export function compareParsedVersions(a: ParsedVersion, b: ParsedVersion): number {
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (a[key] !== b[key]) return a[key] > b[key] ? 1 : -1;
  }
  if (!a.pre.length && !b.pre.length) return 0;
  if (!a.pre.length) return 1;
  if (!b.pre.length) return -1;
  const len = Math.max(a.pre.length, b.pre.length);
  for (let i = 0; i < len; i++) {
    const left = a.pre[i];
    const right = b.pre[i];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    const cmp = comparePreIdentifier(left, right);
    if (cmp !== 0) return cmp;
  }
  return 0;
}

export function compareVersions(a: string, b: string): number {
  const parsedA = parseVersion(a);
  const parsedB = parseVersion(b);
  if (!parsedA || !parsedB) throw new Error(`Invalid version comparison: ${a} vs ${b}`);
  return compareParsedVersions(parsedA, parsedB);
}

export function isAllowedGithubReleaseUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string' || !raw || raw.length > 2048 || !URL.canParse(raw)) return false;
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'github.com') return false;
  return url.pathname === '/5nix/anyu-browser' || url.pathname.startsWith('/5nix/anyu-browser/');
}

export function isAllowedGithubAssetUrl(raw: unknown, expectedTag?: string, expectedName?: string): raw is string {
  if (typeof raw !== 'string' || !URL.canParse(raw)) return false;
  const url = new URL(raw);
  const prefix = '/5nix/anyu-browser/releases/download/';
  if (url.protocol !== 'https:' || url.host !== 'github.com' || url.username || url.password
    || !url.pathname.startsWith(prefix)) return false;
  if (expectedTag === undefined || expectedName === undefined) return true;
  if (![expectedTag, expectedName].every(isAssetPathSegment)) return false;

  // The URL parser normalizes dot segments. Check the original path as well.
  const rawPath = /^https:\/\/[^/?#\\]+(\/[^?#]*)/i.exec(raw)?.[1];
  if (!rawPath?.startsWith(prefix)) return false;
  try {
    return [rawPath, url.pathname].every(path => {
      const segments = path.slice(prefix.length).split('/');
      return segments.length === 2 && decodeURIComponent(segments[0]) === expectedTag
        && decodeURIComponent(segments[1]) === expectedName;
    });
  } catch {
    return false;
  }
}

export function isAllowedGithubDownloadUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string' || !URL.canParse(raw)) return false;
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.username || url.password) return false;
  if (url.host === 'github.com') return url.pathname.startsWith('/5nix/anyu-browser/');
  return url.host === 'objects.githubusercontent.com' || url.host === 'release-assets.githubusercontent.com'
    || url.host === 'github-releases.githubusercontent.com';
}

function isAssetPathSegment(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && value !== '.' && value !== '..' && !/[/\\\x00-\x1f\x7f]/.test(value);
}

function parseUpdateAssets(raw: unknown, tag: string): UpdateAsset[] {
  if (!Array.isArray(raw)) return [];
  const assets: UpdateAsset[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const { name, browser_download_url: url, size } = item as Record<string, unknown>;
    if (!isAssetPathSegment(name) || !isAllowedGithubAssetUrl(url, tag, name)) continue;
    if (typeof size !== 'number' || !Number.isInteger(size) || size < 0) continue;
    assets.push({ name, url, size });
  }
  return assets;
}

export function pickLatestRelease(releases: unknown, currentVersion: string): UpdateRelease | null {
  const current = parseVersion(currentVersion);
  if (!current || !Array.isArray(releases)) return null;
  let best: { parsed: ParsedVersion; release: UpdateRelease } | null = null;
  for (const item of releases) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    if (record.draft === true) continue;
    if (typeof record.tag_name !== 'string') continue;
    const parsed = parseVersion(record.tag_name);
    const version = normalizeVersion(record.tag_name);
    if (!parsed || !version) continue;
    if (!isAllowedGithubReleaseUrl(record.html_url)) continue;
    if (compareParsedVersions(parsed, current) <= 0) continue;
    const tag = record.tag_name.trim();
    const assets = parseUpdateAssets(record.assets, tag);
    const candidate: UpdateRelease = {
      version,
      tag,
      url: record.html_url,
      prerelease: Boolean(record.prerelease) || parsed.pre.length > 0,
      publishedAt: typeof record.published_at === 'string' ? record.published_at : null,
      assets,
      checksumsUrl: assets.find(asset => asset.name === 'SHA256SUMS.txt')?.url ?? null,
      checksumsSigUrl: assets.find(asset => asset.name === 'SHA256SUMS.txt.sig')?.url ?? null,
    };
    if (!best || compareParsedVersions(parsed, best.parsed) > 0) {
      best = { parsed, release: candidate };
    }
  }
  return best?.release ?? null;
}

export function selectUpdateAsset(release: UpdateRelease, target: UpdateTarget): SelectedUpdateAsset | null {
  const { platform } = target;
  const os = platform === 'darwin' ? 'mac' : platform === 'win32' ? 'win' : platform;
  const arch = platform === 'darwin' && target.runningUnderArm64Translation ? 'arm64' : target.arch;
  // Match productName and build.artifactName from package.json.
  const find = (extension: string, artifactArch = arch) => {
    const name = `Anyu-${release.version}-${os}-${artifactArch}.${extension}`.toLowerCase();
    return release.assets?.find(asset => asset.name.toLowerCase() === name) ?? null;
  };

  const allowAutoInstall = target.signatureEnforced !== false;

  if (platform === 'darwin') {
    const zip = find('zip');
    const dmg = find('dmg');
    if (allowAutoInstall && target.macCanReplace === true && zip) return { asset: zip, fallbackAsset: dmg, installMode: 'mac-app' };
    if (dmg) return { asset: dmg, fallbackAsset: zip, installMode: 'mac-dmg' };
    if (zip) return { asset: zip, fallbackAsset: null, installMode: 'manual' };
  }
  if (platform === 'win32') {
    const exe = find('exe');
    const zip = find('zip');
    if (target.winInstallKind === 'portable') {
      if (zip) return { asset: zip, fallbackAsset: exe, installMode: 'win-portable' };
      return exe ? { asset: exe, fallbackAsset: null, installMode: 'manual' } : null;
    }
    if (exe) return { asset: exe, fallbackAsset: zip, installMode: allowAutoInstall ? 'win-nsis' : 'manual' };
    if (zip) return { asset: zip, fallbackAsset: null, installMode: 'win-portable' };
  }
  if (platform === 'linux') {
    const deb = arch === 'x64' ? find('deb', 'amd64') ?? find('deb') : find('deb');
    if (deb) return { asset: deb, fallbackAsset: null, installMode: 'manual' };
  }
  return null;
}

export function parseSha256Sums(text: string): Map<string, string> {
  const sums = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^([0-9a-fA-F]{64})\s+[* ]?(.+)$/.exec(line);
    if (!match || !match[2].trim()) continue;
    sums.set(match[2].replace(/^\.\//, ''), match[1].toLowerCase());
  }
  return sums;
}
