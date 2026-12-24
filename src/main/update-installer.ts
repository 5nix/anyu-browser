import { execFile, spawn } from 'node:child_process';
import { createHash, createPublicKey, timingSafeEqual, verify } from 'node:crypto';
import { accessSync, constants, createReadStream, lstatSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { access, chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { parseSha256Sums, type UpdateInstallMode, type UpdateTarget } from '../shared/updates.ts';

export const UPDATE_SIGNING_PUBLIC_KEY_PEM: string | null = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAWuNClTGTDvE/s+1vpX8xRHqQIhTSSPPa7VZNW5ubVh4=
-----END PUBLIC KEY-----`;

export interface UpdateEnvironment extends UpdateTarget {
  execPath: string;
  macAppPath: string | null;
}

export interface PreparedUpdateInstall {
  mode: UpdateInstallMode;
  filePath: string;
  requiresQuit: boolean;
  launch: () => void | Promise<void>;
}

function findMacApp(execPath: string): string | null {
  const executable = resolve(execPath);
  for (let dir = dirname(executable); dir !== dirname(dir); dir = dirname(dir)) {
    if (/\.app$/i.test(dir) && executable.startsWith(join(dir, 'Contents', 'MacOS') + sep)) return dir;
  }
  return null;
}

/** Translocated copies are temporary. A mounted DMG needs no rule of its own: it is read-only, unlike an external disk. */
function isTranslocated(path: string): boolean {
  return path.split(sep).join('/').includes('/AppTranslocation/');
}

function canReplaceMacApp(path: string): boolean {
  try {
    if (isTranslocated(path) || !lstatSync(path).isDirectory() || isTranslocated(realpathSync(path))) return false;
    accessSync(path, constants.W_OK);
    accessSync(dirname(path), constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export function inspectUpdateEnvironment(overrides?: {
  platform?: string;
  arch?: string;
  execPath?: string;
  isPackaged?: boolean;
  runningUnderArm64Translation?: boolean;
  publicKeyPem?: string | null;
}): UpdateEnvironment {
  const publicKeyPem = overrides?.publicKeyPem === undefined ? UPDATE_SIGNING_PUBLIC_KEY_PEM : overrides.publicKeyPem;
  const env: UpdateEnvironment = {
    platform: overrides?.platform ?? process.platform,
    arch: overrides?.arch ?? process.arch,
    execPath: overrides?.execPath ?? process.execPath,
    isPackaged: overrides?.isPackaged ?? false,
    runningUnderArm64Translation: overrides?.runningUnderArm64Translation,
    signatureEnforced: publicKeyPem !== null,
    macAppPath: null,
  };
  if (env.platform === 'darwin') {
    env.macAppPath = findMacApp(env.execPath);
    env.macCanReplace = env.isPackaged === true && env.macAppPath !== null && canReplaceMacApp(env.macAppPath);
  }
  if (env.platform === 'win32') {
    env.winInstallKind = 'portable';
    if (env.isPackaged) {
      try {
        const entries = readdirSync(dirname(env.execPath), { withFileTypes: true });
        if (entries.some(entry => entry.isFile() && /^uninstall.*\.exe$/i.test(entry.name))) env.winInstallKind = 'nsis';
      } catch {
        // An unreadable installation directory cannot identify an NSIS install.
      }
    }
  }
  return env;
}

export function verifyChecksumsSignature(checksumsBytes: Uint8Array, signatureBase64: string, publicKeyPem: string): boolean {
  try {
    const encoded = signatureBase64.trim();
    if (!/^[A-Za-z0-9+/]{86}(?:==)?$/.test(encoded)) return false;
    const signature = Buffer.from(encoded, 'base64');
    if (signature.toString('base64') !== encoded.padEnd(88, '=')) return false;
    const key = createPublicKey(publicKeyPem);
    return key.asymmetricKeyType === 'ed25519' && verify(null, checksumsBytes, key, signature);
  } catch {
    return false;
  }
}

export async function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

export function verifyChecksumHex(actualHex: string, expectedHex: string): boolean {
  const sha256Hex = /^[0-9a-fA-F]{64}$/;
  return sha256Hex.test(actualHex) && sha256Hex.test(expectedHex)
    && timingSafeEqual(Buffer.from(actualHex, 'hex'), Buffer.from(expectedHex, 'hex'));
}

export async function verifyUpdatePackage(opts: {
  filePath: string;
  assetName: string;
  checksumsBytes: Uint8Array;
  signatureBase64?: string | null;
  publicKeyPem?: string | null;
}): Promise<{ ok: true; sha256: string; verifiedSignature: boolean } | { ok: false; kind: 'checksum' | 'signature' }> {
  const verifiedSignature = opts.publicKeyPem != null;
  if (opts.publicKeyPem != null && (!opts.signatureBase64
    || !verifyChecksumsSignature(opts.checksumsBytes, opts.signatureBase64, opts.publicKeyPem))) {
    return { ok: false, kind: 'signature' };
  }

  const expected = parseSha256Sums(Buffer.from(opts.checksumsBytes).toString('utf8')).get(opts.assetName);
  if (!expected) return { ok: false, kind: 'checksum' };
  const sha256 = await sha256File(opts.filePath);
  if (!verifyChecksumHex(sha256, expected)) return { ok: false, kind: 'checksum' };
  return { ok: true, sha256, verifiedSignature };
}

const MALFORMED_INSTALL_LOCK_TTL_MS = 10 * 60 * 1000;

function installLockContents(pid: number): string {
  return JSON.stringify({ pid, startedAt: Date.now() });
}

function readInstallLockPid(contents: string): number | null {
  try {
    const { pid } = JSON.parse(contents);
    return Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff ? pid : null;
  } catch {
    return null;
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

const WINDOWS_FS_CONTENTION = new Set(['EPERM', 'EBUSY', 'EACCES']);

const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

async function removeRecoveryClaim(recoveryPath: string, marker: string): Promise<void> {
  await rm(join(recoveryPath, marker), { force: true, maxRetries: 4, retryDelay: 15 }).catch(error => {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && (!code || !WINDOWS_FS_CONTENTION.has(code))) throw error;
  });
  // rmdir leaves any new claim intact because it always contains a marker.
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await rmdir(recoveryPath);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTEMPTY' || code === 'EEXIST') return;
      if (!code || !WINDOWS_FS_CONTENTION.has(code)) throw error;
      if (attempt < 4) await delay(15);
    }
  }
}

async function claimInstallLockRecovery(recoveryPath: string): Promise<string | null> {
  const claim = await mkdtemp(`${recoveryPath}-${process.pid}-`);
  const marker = basename(claim);
  try {
    // A nonempty directory can be published atomically and survives a reaper crash with its PID intact.
    await writeFile(join(claim, marker), '', { flag: 'wx', mode: 0o600 });
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await rename(claim, recoveryPath);
        return marker;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOTEMPTY' && code !== 'EEXIST' && (!code || !WINDOWS_FS_CONTENTION.has(code))) throw error;
      }

      let contended = false;
      const markers = await readdir(recoveryPath).catch(error => {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') return [];
        if (code && WINDOWS_FS_CONTENTION.has(code)) { contended = true; return []; }
        throw error;
      });
      if (contended) {
        await delay(15);
        continue;
      }
      if (markers.length === 0) {
        // Windows can refuse to rename over an empty destination directory.
        await removeRecoveryClaim(recoveryPath, marker);
        continue;
      }
      const pid = /^\.install\.lock\.recovering-(\d+)-[a-zA-Z0-9]+$/.exec(markers[0])?.[1];
      if (markers.length !== 1 || !pid || isProcessAlive(Number(pid))) return null;
      await removeRecoveryClaim(recoveryPath, markers[0]);
    }
    return null;
  } finally {
    await rm(claim, { recursive: true, force: true, maxRetries: 4, retryDelay: 15 });
  }
}

export async function acquireInstallLock(updatesDir: string, pid = process.pid): Promise<string | null> {
  await mkdir(updatesDir, { recursive: true, mode: 0o700 });
  const lockPath = join(updatesDir, '.install.lock');
  const createLock = async () => {
    try {
      await writeFile(lockPath, installLockContents(pid), { flag: 'wx', mode: 0o600 });
      return lockPath;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      return null;
    }
  };
  if (await createLock()) return lockPath;

  // Serialize stale-lock recovery so two contenders can't both remove the old lock.
  const recoveryPath = `${lockPath}.recovering`;
  const recoveryMarker = await claimInstallLockRecovery(recoveryPath);
  if (!recoveryMarker) return null;

  try {
    const entry = await lstat(lockPath);
    const owner = entry.isFile() ? readInstallLockPid(await readFile(lockPath, 'utf8')) : null;
    const stale = owner === null ? Date.now() - entry.mtimeMs > MALFORMED_INSTALL_LOCK_TTL_MS : !isProcessAlive(owner);
    if (!stale) return null;
    const current = await lstat(lockPath);
    if (entry.dev !== current.dev || entry.ino !== current.ino || entry.mtimeMs !== current.mtimeMs) return null;
    await releaseInstallLock(lockPath);
    return await createLock();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return await createLock();
    throw error;
  } finally {
    await removeRecoveryClaim(recoveryPath, recoveryMarker);
  }
}

export async function releaseInstallLock(lockPath: string): Promise<void> {
  await rm(lockPath, { force: true });
}

export function buildMacSwapScript(): string {
  return `#!/bin/sh
trap 'rm -f "$0" \${7:+"$7"}' 0

waited=0
while kill -0 "$1" 2>/dev/null; do
  [ "$waited" -lt 150 ] || exit 1
  sleep 0.2
  waited=$((waited + 1))
done

[ -d "$2" ] && [ -d "$3" ] || exit 1
[ ! -e "$4" ] || exit 1
mv "$2" "$4" || exit 1
if ! mv "$3" "$2"; then
  mv "$4" "$2"
  exit 1
fi

xattr -dr com.apple.quarantine "$2" 2>/dev/null || true
if [ "$ANYU_UPDATE_NO_RELAUNCH" != 1 ]; then
  open_cmd=\${ANYU_UPDATE_OPEN_CMD:-open}
  if [ -n "$5" ]; then
    "$open_cmd" -n "$2" --args "--profile-id=$5"
  else
    "$open_cmd" -n "$2"
  fi
  if [ "$?" -ne 0 ]; then
    rm -rf "$2" && mv "$4" "$2" && rm -rf "$6"
    exit 1
  fi
fi
rm -rf "$4" "$6"
`;
}

export function buildWindowsInstallScript(): string {
  return String.raw`param(
  [int]$TargetPid,
  [string]$InstallerPath,
  [string]$ExecPath,
  [AllowEmptyString()][string]$ProfileId = '',
  [AllowEmptyString()][string]$TxDir = '',
  [AllowEmptyString()][string]$LockPath = ''
)

function Test-InstallLocation($registryPath, $installDir) {
  foreach ($entry in (Get-ItemProperty -Path $registryPath -ErrorAction SilentlyContinue)) {
    if (!$entry.InstallLocation) { continue }
    try {
      $location = [System.IO.Path]::GetFullPath($entry.InstallLocation).TrimEnd('\')
      if ($installDir.Equals($location, [StringComparison]::OrdinalIgnoreCase)) { return $true }
    } catch {
      # An unrelated uninstall entry may contain an invalid path.
    }
  }
  return $false
}

$ErrorActionPreference = 'Stop'
try {
  $target = Get-Process -Id $TargetPid -ErrorAction SilentlyContinue
  if ($target) { Wait-Process -InputObject $target -Timeout 30 }

  $installDir = Split-Path -Parent $ExecPath
  if (!$installDir -or $installDir -match '["\p{Cc}]') { throw 'Invalid installation directory' }
  $normalizedDir = [System.IO.Path]::GetFullPath($installDir).TrimEnd('\')
  $userUninstall = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*'
  $machineUninstall = 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
  $scope = '/allusers'
  if (Test-InstallLocation $userUninstall $normalizedDir) {
    $scope = '/currentuser'
  } elseif (!(Test-InstallLocation $machineUninstall $normalizedDir) -and $env:USERPROFILE) {
    $homeDir = [System.IO.Path]::GetFullPath($env:USERPROFILE).TrimEnd('\')
    if ($normalizedDir.Equals($homeDir, [StringComparison]::OrdinalIgnoreCase) -or
      $normalizedDir.StartsWith("$homeDir\", [StringComparison]::OrdinalIgnoreCase)) {
      $scope = '/currentuser'
    }
  }

  $installer = Start-Process -FilePath $InstallerPath -ArgumentList "$scope /S /D=$installDir" -Wait -PassThru
  if ($installer.ExitCode -ne 0) { exit $installer.ExitCode }
  if (!(Test-Path -LiteralPath $ExecPath -PathType Leaf)) { exit 1 }

  if ($ProfileId) {
    Start-Process -FilePath $ExecPath -ArgumentList "--profile-id=$ProfileId"
  } else {
    Start-Process -FilePath $ExecPath
  }
} finally {
  if ($TxDir) {
    Remove-Item -LiteralPath $TxDir -Recurse -Force -ErrorAction SilentlyContinue
  } else {
    Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue
  }
  if ($LockPath) { Remove-Item -LiteralPath $LockPath -Force -ErrorAction SilentlyContinue }
}
`;
}

async function extractMacApp(filePath: string, stageDir: string, appName: string): Promise<string> {
  await new Promise<void>((resolveExtract, reject) => {
    execFile('/usr/bin/ditto', ['-x', '-k', filePath, stageDir], error => {
      if (error) reject(error);
      else resolveExtract();
    });
  });

  const entries = await readdir(stageDir, { withFileTypes: true });
  const apps = entries.filter(entry => entry.isDirectory() && /\.app$/i.test(entry.name));
  const app = apps.find(entry => entry.name === appName) ?? (apps.length === 1 ? apps[0] : null);
  if (!app) throw new Error('No unambiguous .app bundle found in the update package');

  const stagedApp = join(stageDir, app.name);
  const contents = join(stagedApp, 'Contents');
  if (!(await stat(join(contents, 'Info.plist'))).isFile()) throw new Error('Missing Info.plist in the staged app');
  const macOS = join(contents, 'MacOS');
  const executables = await readdir(macOS, { withFileTypes: true });
  for (const entry of executables) {
    if (!entry.isFile()) continue;
    try {
      await access(join(macOS, entry.name), constants.X_OK);
      return stagedApp;
    } catch {
      // Another file in Contents/MacOS may be the executable.
    }
  }
  throw new Error('No executable found in the staged app');
}

async function verifyInstallChecksum(filePath: string, expectedSha256: string): Promise<void> {
  if (!verifyChecksumHex(await sha256File(filePath), expectedSha256)) {
    throw Object.assign(new Error('Update package checksum mismatch at install time'), { code: 'UPDATE_CHECKSUM_MISMATCH' });
  }
}

function launchInstallHelper(command: string, args: string[], txDir: string, lockPath: string): void {
  const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
  child.once('error', error => {
    console.error('Update install helper failed to start:', error);
    if (child.pid !== undefined) return;
    void rm(txDir, { recursive: true, force: true }).catch(() => {});
    if (lockPath) void releaseInstallLock(lockPath).catch(() => {});
  });
  child.unref();

  if (lockPath && child.pid !== undefined) {
    // The app is about to exit. Hand the lock to the helper before its owner disappears.
    const handoffPath = `${lockPath}.${child.pid}`;
    try {
      writeFileSync(handoffPath, installLockContents(child.pid), { flag: 'wx', mode: 0o600 });
      try {
        renameSync(handoffPath, lockPath);
      } finally {
        rmSync(handoffPath, { force: true });
      }
    } catch (error) {
      child.kill();
      throw error;
    }
  }
}

export async function prepareUpdateInstall(opts: {
  mode: UpdateInstallMode;
  filePath: string;
  expectedSha256: string;
  verifiedSignature?: boolean;
  tag: string;
  stagingRoot: string;
  env: UpdateEnvironment;
  profileId: string;
  pid?: number;
  lockPath?: string;
  openPath?: (path: string) => Promise<string> | void;
  showItemInFolder?: (path: string) => void;
}): Promise<PreparedUpdateInstall> {
  const { mode, filePath } = opts;
  if (!(await lstat(filePath)).isFile()) throw new Error('Update package is not a regular file');

  if (mode !== 'mac-app' && mode !== 'win-nsis') {
    await verifyInstallChecksum(filePath, opts.expectedSha256);
    return {
      mode, filePath, requiresQuit: false,
      launch: mode === 'mac-dmg' ? async () => {
        const error = await opts.openPath?.(filePath);
        if (typeof error === 'string' && error.trim()) throw new Error(error);
      } : () => { opts.showItemInFolder?.(filePath); },
    };
  }

  if (opts.verifiedSignature !== true) {
    throw Object.assign(new Error('Automatic installation requires a verified Ed25519 signature'), { code: 'UPDATE_SIGNATURE_REQUIRED' });
  }

  const stagingRoot = resolve(opts.stagingRoot);
  const pid = String(opts.pid ?? process.pid);
  const lockPath = opts.lockPath ?? '';
  const { macAppPath, macCanReplace } = opts.env;
  if (mode === 'mac-app' && (!macAppPath || !macCanReplace)) throw new Error('The current app bundle cannot be replaced');
  await mkdir(stagingRoot, { recursive: true, mode: 0o700 });

  let baseDir = stagingRoot;
  if (mode === 'mac-app' && macAppPath) {
    const appParent = dirname(macAppPath);
    // Keep staging on the same volume as the target app so `mv` is an atomic rename.
    if ((await stat(stagingRoot)).dev !== (await stat(appParent)).dev) baseDir = appParent;
  }

  const txDir = await mkdtemp(join(baseDir, 'tx-'));
  try {
    await chmod(txDir, 0o700);
    const txFile = join(txDir, basename(filePath));
    await copyFile(filePath, txFile, constants.COPYFILE_EXCL);
    await verifyInstallChecksum(txFile, opts.expectedSha256);

    if (mode === 'mac-app' && macAppPath) {
      let stagedApp: string;
      try {
        stagedApp = await extractMacApp(txFile, join(txDir, 'staged'), basename(macAppPath));
      } catch (cause) {
        throw Object.assign(new Error('Could not stage the macOS update', { cause }), { code: 'UPDATE_EXTRACT_FAILED' });
      }
      const backupApp = join(txDir, 'backup.app');
      const scriptPath = join(txDir, 'apply-update.sh');
      await writeFile(scriptPath, buildMacSwapScript(), { flag: 'wx', mode: 0o700 });
      return {
        mode, filePath, requiresQuit: true,
        launch: () => launchInstallHelper('/bin/sh', [
          scriptPath, pid, macAppPath, stagedApp, backupApp, opts.profileId, txDir, lockPath,
        ], txDir, lockPath),
      };
    }

    const scriptPath = join(txDir, 'apply-update.ps1');
    await writeFile(scriptPath, buildWindowsInstallScript(), { flag: 'wx', mode: 0o700 });
    return {
      mode, filePath, requiresQuit: true,
      launch: () => launchInstallHelper('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass',
        '-File', scriptPath, '-TargetPid', pid, '-InstallerPath', txFile,
        '-ExecPath', opts.env.execPath, '-ProfileId', opts.profileId, '-TxDir', txDir, '-LockPath', lockPath,
      ], txDir, lockPath),
    };
  } catch (error) {
    await rm(txDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
