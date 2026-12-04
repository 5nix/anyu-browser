import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  acquireInstallLock,
  buildMacSwapScript,
  buildWindowsInstallScript,
  inspectUpdateEnvironment,
  prepareUpdateInstall,
  releaseInstallLock,
  verifyChecksumHex,
  verifyChecksumsSignature,
  verifyUpdatePackage,
} from '../../src/main/update-installer.ts';
import {
  isAllowedGithubAssetUrl,
  isAllowedGithubDownloadUrl,
  parseSha256Sums,
  pickLatestRelease,
  selectUpdateAsset,
  type UpdateAsset,
} from '../../src/shared/updates.ts';

const tag = 'v0.7.1';
const releaseUrl = 'https://github.com/5nix/anyu-browser/releases';
const releaseRecord = { tag_name: tag, html_url: `${releaseUrl}/tag/${tag}` };
const downloadUrl = `${releaseUrl}/download/${tag}/`;

function releaseAsset(name: string): UpdateAsset {
  return { name, url: `${downloadUrl}${name}`, size: 100 };
}

function tempDir(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'anyu-update-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  return root;
}

test('allows release assets and official HTTPS download redirects', () => {
  const assetUrl = `${downloadUrl}Anyu-0.7.1-mac-arm64.zip`;
  assert.equal(isAllowedGithubAssetUrl(assetUrl), true);
  assert.equal(isAllowedGithubDownloadUrl(assetUrl), true);
  assert.equal(isAllowedGithubDownloadUrl(releaseRecord.html_url), true);
  assert.equal(isAllowedGithubAssetUrl(releaseRecord.html_url), false);
  for (const host of ['objects.githubusercontent.com', 'release-assets.githubusercontent.com', 'github-releases.githubusercontent.com']) {
    const url = `https://${host}/asset?token=example`;
    assert.equal(isAllowedGithubDownloadUrl(url), true);
    assert.equal(isAllowedGithubAssetUrl(url), false);
  }
  for (const url of [
    undefined, 'not a URL', assetUrl.replace('https:', 'http:'),
    assetUrl.replace('github.com', 'github.com.evil.test'),
    assetUrl.replace('anyu-browser/', 'anyu-browser-copy/'),
    'http://objects.githubusercontent.com/asset', 'https://github.com/other/project/releases/download/v1/file.zip',
  ]) {
    assert.equal(isAllowedGithubAssetUrl(url), false);
    assert.equal(isAllowedGithubDownloadUrl(url), false);
  }
});

test('binds first-hop asset URLs to the advertised tag and filename', () => {
  const name = 'Anyu+preview.zip';
  const previewTag = `${tag}+build`;
  const root = `${releaseUrl}/download/`;
  assert.equal(isAllowedGithubAssetUrl(`${root}${previewTag}/${name}`, previewTag, name), true);
  assert.equal(isAllowedGithubAssetUrl(`${root}${encodeURIComponent(previewTag)}/${encodeURIComponent(name)}`, previewTag, name), true);
  for (const url of [
    `${root}${tag}/${name}`,
    `${root}${previewTag}/different.zip`,
    `${root}${previewTag}/other/../${name}`,
    `${root}other/%2e%2e/${previewTag}/${name}`,
    `${root}${previewTag}/other%2f..%2f${name}`,
    `${root}${previewTag}/other\\..\\${name}`,
  ]) {
    assert.equal(isAllowedGithubAssetUrl(url, previewTag, name), false, url);
  }
});

test('parses valid release assets and their checksum metadata', () => {
  const checksums = releaseAsset('SHA256SUMS.txt');
  const signature = releaseAsset('SHA256SUMS.txt.sig');
  const empty = { ...releaseAsset('empty.txt'), size: 0 };
  const asset = { browser_download_url: checksums.url, size: 100 };
  const release = pickLatestRelease([{ ...releaseRecord, assets: [
    { name: checksums.name, browser_download_url: checksums.url, size: checksums.size },
    { name: signature.name, browser_download_url: signature.url, size: signature.size },
    { name: empty.name, browser_download_url: empty.url, size: empty.size },
    { ...asset, name: 'renamed.txt' },
    { ...asset, name: 'wrong-tag.zip', browser_download_url: `${releaseUrl}/download/v0.7.0/wrong-tag.zip` },
    null, { ...asset, name: '../file' }, { ...asset, name: 'dir\\file' },
    { ...asset, name: 'file', size: -1 }, { ...asset, name: 'file', size: 1.5 },
    { ...asset, name: 'file', size: Infinity }, { ...asset, name: 'file', size: '10' },
    { ...asset, name: 'file', browser_download_url: 'https://example.com/file' },
  ] }], '0.7.0');
  assert.ok(release);
  assert.deepEqual(release.assets, [checksums, signature, empty]);
  assert.equal(release.checksumsUrl, checksums.url);
  assert.equal(release.checksumsSigUrl, signature.url);

  const legacyRelease = pickLatestRelease([releaseRecord], '0.7.0');
  assert.ok(legacyRelease);
  assert.deepEqual(legacyRelease.assets, []);
  assert.equal(legacyRelease.checksumsUrl, null);
  assert.equal(legacyRelease.checksumsSigUrl, null);
});

test('selects artifacts by platform, effective architecture, and installation mode', () => {
  const armZip = releaseAsset('Anyu-0.7.1-mac-arm64.zip');
  const armDmg = releaseAsset('Anyu-0.7.1-mac-arm64.dmg');
  const intelZip = releaseAsset('ANYU-0.7.1-MAC-X64.ZIP');
  const intelDmg = releaseAsset('Anyu-0.7.1-mac-x64.dmg');
  const winExe = releaseAsset('Anyu-0.7.1-win-x64.exe');
  const winZip = releaseAsset('Anyu-0.7.1-win-x64.zip');
  const linuxDeb = releaseAsset('Anyu-0.7.1-linux-x64.deb');
  const amd64Deb = releaseAsset('Anyu-0.7.1-linux-amd64.deb');
  const arm64Deb = releaseAsset('Anyu-0.7.1-linux-arm64.deb');
  const decoys = ['Anyu-0.7.1-mac-arm64.zip.blockmap', 'SHA256SUMS.txt', 'Anyu-0.7.0-mac-arm64.zip'].map(releaseAsset);
  const assets = [...decoys, armZip, armDmg, intelZip, intelDmg, winExe, winZip, linuxDeb];
  const release = pickLatestRelease([releaseRecord], '0.7.0');
  assert.ok(release);
  release.assets = assets;

  const macArm = { platform: 'darwin', arch: 'arm64', macCanReplace: true };
  const macIntel = { platform: 'darwin', arch: 'x64', macCanReplace: true };
  const windows = { platform: 'win32', arch: 'x64' };
  assert.deepEqual(selectUpdateAsset(release, macArm), { asset: armZip, fallbackAsset: armDmg, installMode: 'mac-app' });
  assert.deepEqual(selectUpdateAsset(release, macIntel), { asset: intelZip, fallbackAsset: intelDmg, installMode: 'mac-app' });
  assert.deepEqual(selectUpdateAsset(release, { ...macIntel, runningUnderArm64Translation: true }), {
    asset: armZip, fallbackAsset: armDmg, installMode: 'mac-app',
  });
  assert.deepEqual(selectUpdateAsset(release, { ...macArm, macCanReplace: false }), {
    asset: armDmg, fallbackAsset: armZip, installMode: 'mac-dmg',
  });
  assert.deepEqual(selectUpdateAsset({ ...release, assets: [armDmg] }, macArm), {
    asset: armDmg, fallbackAsset: null, installMode: 'mac-dmg',
  });
  assert.deepEqual(selectUpdateAsset({ ...release, assets: [armZip] }, { ...macArm, macCanReplace: false }), {
    asset: armZip, fallbackAsset: null, installMode: 'manual',
  });
  assert.deepEqual(selectUpdateAsset(release, { ...windows, winInstallKind: 'nsis' }), {
    asset: winExe, fallbackAsset: winZip, installMode: 'win-nsis',
  });
  assert.deepEqual(selectUpdateAsset(release, { ...windows, winInstallKind: 'portable' }), {
    asset: winZip, fallbackAsset: winExe, installMode: 'win-portable',
  });
  assert.deepEqual(selectUpdateAsset({ ...release, assets: [winExe] }, { ...windows, winInstallKind: 'portable' }), {
    asset: winExe, fallbackAsset: null, installMode: 'manual',
  });
  assert.deepEqual(selectUpdateAsset({ ...release, assets: [winZip] }, windows), {
    asset: winZip, fallbackAsset: null, installMode: 'win-portable',
  });
  const linux = { platform: 'linux', arch: 'x64' };
  assert.deepEqual(selectUpdateAsset({ ...release, assets: [linuxDeb, amd64Deb, arm64Deb] }, linux), {
    asset: amd64Deb, fallbackAsset: null, installMode: 'manual',
  });
  assert.deepEqual(selectUpdateAsset({ ...release, assets: [amd64Deb, arm64Deb] }, { ...linux, arch: 'arm64' }), {
    asset: arm64Deb, fallbackAsset: null, installMode: 'manual',
  });
  assert.deepEqual(selectUpdateAsset(release, linux), {
    asset: linuxDeb, fallbackAsset: null, installMode: 'manual',
  });
  assert.equal(selectUpdateAsset({ ...release, assets: decoys }, macArm), null);
  assert.equal(selectUpdateAsset(release, { ...windows, arch: 'arm64' }), null);
  assert.equal(selectUpdateAsset(release, { platform: 'freebsd', arch: 'x64' }), null);
});

test('parses SHA256SUMS text and normalizes only the checksum and leading ./', () => {
  const plain = 'A'.repeat(64);
  const binary = 'b'.repeat(64);
  const relative = 'C'.repeat(64);
  const sums = parseSha256Sums([
    '', '# checksum manifest', `${plain}  Anyu.zip`, `${binary} *Anyu.exe`, `${relative}  ./Anyu build.dmg`,
    'bad Anyu.deb', `${'z'.repeat(64)}  bad-hex`, `${plain}Anyu.tar`, `${plain}    `,
  ].join('\r\n'));
  assert.deepEqual(sums, new Map([
    ['Anyu.zip', plain.toLowerCase()], ['Anyu.exe', binary], ['Anyu build.dmg', relative.toLowerCase()],
  ]));
});

test('verifies the exact package checksum and requires an Ed25519 signature when a key is set', async t => {
  const filePath = join(tempDir(t), 'Anyu.zip');
  const payload = Buffer.alloc(150_000, 0x61);
  writeFileSync(filePath, payload);
  const sha256 = createHash('sha256').update(payload).digest('hex');
  const checksumsBytes = Buffer.from(`${sha256}  Anyu.zip\n`);
  const options = { filePath, assetName: 'Anyu.zip', checksumsBytes };
  assert.deepEqual(await verifyUpdatePackage(options), { ok: true, sha256, verifiedSignature: false });
  assert.deepEqual(await verifyUpdatePackage({ ...options, checksumsBytes: Buffer.from(`${'0'.repeat(64)}  Anyu.zip\n`) }), {
    ok: false, kind: 'checksum',
  });
  assert.deepEqual(await verifyUpdatePackage({ ...options, assetName: 'anyu.zip' }), { ok: false, kind: 'checksum' });
  assert.equal(verifyChecksumHex(sha256, sha256.toUpperCase()), true);
  assert.equal(verifyChecksumHex(sha256, sha256.slice(1)), false);

  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ format: 'pem', type: 'spki' }).toString();
  const signatureBase64 = sign(null, checksumsBytes, privateKey).toString('base64');
  const signed = { ...options, publicKeyPem, signatureBase64: `${signatureBase64}\n` };
  assert.deepEqual(await verifyUpdatePackage(signed), { ok: true, sha256, verifiedSignature: true });
  assert.deepEqual(await verifyUpdatePackage({ ...signed, checksumsBytes: Buffer.concat([checksumsBytes, Buffer.from('\n')]) }), {
    ok: false, kind: 'signature',
  });
  assert.deepEqual(await verifyUpdatePackage({ ...signed, signatureBase64: null }), { ok: false, kind: 'signature' });
  assert.equal(verifyChecksumsSignature(checksumsBytes, `${signatureBase64}!`, publicKeyPem), false);
  assert.equal(verifyChecksumsSignature(checksumsBytes, signatureBase64, 'bad PEM'), false);
});

test('detects a writable macOS app and rejects translocated or mounted apps', t => {
  const root = tempDir(t);
  const macAppPath = join(root, 'Anyu Copy.app');
  const execPath = join(macAppPath, 'Contents', 'MacOS', 'Anyu');
  mkdirSync(dirname(execPath), { recursive: true });
  writeFileSync(execPath, '', { mode: 0o700 });
  const mac = { platform: 'darwin', arch: 'x64', execPath, isPackaged: true, runningUnderArm64Translation: true };
  const env = inspectUpdateEnvironment(mac);
  assert.equal(env.macAppPath, macAppPath);
  assert.equal(env.macCanReplace, true);
  assert.equal(env.runningUnderArm64Translation, true);
  assert.equal(inspectUpdateEnvironment({ ...mac, isPackaged: false }).macCanReplace, false);
  assert.equal(inspectUpdateEnvironment({ ...mac, execPath: join(macAppPath, 'bin', 'Anyu') }).macAppPath, null);

  const translocated = join(root, 'AppTranslocation', 'random-id', 'Anyu.app', 'Contents', 'MacOS', 'Anyu');
  mkdirSync(dirname(translocated), { recursive: true });
  assert.equal(inspectUpdateEnvironment({ ...mac, execPath: translocated }).macCanReplace, false);
  assert.equal(inspectUpdateEnvironment({ ...mac, execPath: '/Volumes/Anyu/Anyu.app/Contents/MacOS/Anyu' }).macCanReplace, false);
});

test('identifies packaged Windows NSIS installs by their uninstaller', t => {
  const root = tempDir(t);
  const windows = { platform: 'win32', arch: 'x64', execPath: join(root, 'Anyu.exe'), isPackaged: true };
  assert.equal(inspectUpdateEnvironment(windows).winInstallKind, 'portable');
  mkdirSync(join(root, 'uninstall-folder.exe'));
  assert.equal(inspectUpdateEnvironment(windows).winInstallKind, 'portable');
  writeFileSync(join(root, 'Uninstall Anyu.EXE'), '');
  assert.equal(inspectUpdateEnvironment(windows).winInstallKind, 'nsis');
  assert.equal(inspectUpdateEnvironment({ ...windows, isPackaged: false }).winInstallKind, 'portable');
  assert.equal(inspectUpdateEnvironment({ ...windows, execPath: join(root, 'missing', 'Anyu.exe') }).winInstallKind, 'portable');
});

function installFixture(t: TestContext) {
  const root = tempDir(t);
  const name = 'Anyu update.exe';
  const stagedBytes = 'verified update';
  const filePath = join(root, name);
  writeFileSync(filePath, stagedBytes);
  const expectedSha256 = createHash('sha256').update(stagedBytes).digest('hex');
  const env = inspectUpdateEnvironment({ platform: 'win32' });
  return { root, name, stagedBytes, opts: { env, filePath, expectedSha256, verifiedSignature: true, tag, stagingRoot: join(root, 'staging'), profileId: 'default' } };
}

test('refuses automatic installation modes when Ed25519 signature was not verified', async t => {
  const { root, opts } = installFixture(t);
  const env = { ...opts.env, macAppPath: join(root, 'Anyu.app'), macCanReplace: true };
  for (const mode of ['mac-app', 'win-nsis'] as const) {
    await assert.rejects(
      prepareUpdateInstall({ ...opts, env, mode, verifiedSignature: false }),
      { code: 'UPDATE_SIGNATURE_REQUIRED' },
    );
  }
  const manual = await prepareUpdateInstall({ ...opts, env, mode: 'manual', verifiedSignature: false });
  assert.equal(manual.requiresQuit, false);
});

test('prepares each NSIS install in a distinct directory with its own package and helper', async t => {
  const { name, stagedBytes, opts } = installFixture(t);
  const preparations = await Promise.all([
    prepareUpdateInstall({ ...opts, mode: 'win-nsis' }),
    prepareUpdateInstall({ ...opts, mode: 'win-nsis' }),
  ]);
  assert.ok(preparations.every(prepared => prepared.requiresQuit));
  const dirs = readdirSync(opts.stagingRoot);
  assert.equal(dirs.length, 2);
  for (const dir of dirs) {
    assert.match(dir, /^tx-/);
    const txDir = join(opts.stagingRoot, dir);
    if (process.platform !== 'win32') assert.equal(statSync(txDir).mode & 0o777, 0o700);
    assert.equal(readFileSync(join(txDir, name), 'utf8'), stagedBytes);
    assert.equal(readFileSync(join(txDir, 'apply-update.ps1'), 'utf8'), buildWindowsInstallScript());
  }
});

test('rejects a package changed after verification and removes failed transaction directories', async t => {
  const { root, opts } = installFixture(t);
  writeFileSync(opts.filePath, 'modified update');
  const env = { ...opts.env, macAppPath: join(root, 'Anyu.app'), macCanReplace: true };
  for (const mode of ['mac-app', 'win-nsis', 'mac-dmg', 'win-portable', 'manual'] as const) {
    await assert.rejects(prepareUpdateInstall({ ...opts, env, mode }), { code: 'UPDATE_CHECKSUM_MISMATCH' });
  }
  assert.deepEqual(readdirSync(opts.stagingRoot), []);
});

test('rejects a symlink to a package with the expected checksum', { skip: process.platform === 'win32' }, async t => {
  const { root, opts } = installFixture(t);
  const filePath = join(root, 'linked update.exe');
  symlinkSync(opts.filePath, filePath);
  await assert.rejects(prepareUpdateInstall({ ...opts, filePath, mode: 'win-nsis' }), {
    message: 'Update package is not a regular file',
  });
  assert.equal(existsSync(opts.stagingRoot), false);
});

test('hands manual installs to the supplied callbacks and reports DMG open errors', async t => {
  const { opts } = installFixture(t);

  const opens: string[] = [];
  const reveals: string[] = [];
  for (const mode of ['mac-dmg', 'win-portable', 'manual'] as const) {
    const manual = await prepareUpdateInstall({
      ...opts, mode, openPath: path => { opens.push(path); }, showItemInFolder: path => { reveals.push(path); },
    });
    assert.equal(manual.requiresQuit, false);
    await manual.launch();
  }
  assert.deepEqual(opens, [opts.filePath]);
  assert.deepEqual(reveals, [opts.filePath, opts.filePath]);
  const dmg = await prepareUpdateInstall({ ...opts, mode: 'mac-dmg', openPath: async () => 'Could not open disk image' });
  await assert.rejects(async () => dmg.launch(), { message: 'Could not open disk image' });
});

test('install locks reject a live owner and let only one contender recover a dead owner', async t => {
  const root = join(tempDir(t), 'updates');
  const lockPath = await acquireInstallLock(root);
  assert.equal(lockPath, join(root, '.install.lock'));
  assert.ok(lockPath);
  const owner = JSON.parse(readFileSync(lockPath, 'utf8'));
  assert.equal(owner.pid, process.pid);
  assert.ok(Number.isFinite(owner.startedAt));
  assert.equal(await acquireInstallLock(root), null);
  await releaseInstallLock(lockPath);
  assert.equal(existsSync(lockPath), false);

  const exited = spawnSync(process.execPath, ['-e', ''], { timeout: 5000 });
  assert.equal(exited.status, 0);
  assert.ok(exited.pid > 0);
  assert.equal(await acquireInstallLock(root, exited.pid), lockPath);
  const recoveryPath = `${lockPath}.recovering`;
  mkdirSync(recoveryPath);
  writeFileSync(join(recoveryPath, `.install.lock.recovering-${exited.pid}-ABC123`), '');
  const contenders = await Promise.all([acquireInstallLock(root), acquireInstallLock(root)]);
  assert.deepEqual(contenders.filter(Boolean), [lockPath]);
  assert.equal(await acquireInstallLock(root), null);
  assert.equal(existsSync(recoveryPath), false);
  await releaseInstallLock(lockPath);

  writeFileSync(lockPath, '');
  assert.equal(await acquireInstallLock(root), null);
  const staleTime = new Date(Date.now() - 11 * 60 * 1000);
  utimesSync(lockPath, staleTime, staleTime);
  assert.equal(await acquireInstallLock(root), lockPath);
  await releaseInstallLock(lockPath);
});

for (const { name, stagedAppExists, noRelaunch, succeeds } of [
  { name: 'renames the staged macOS app into place', stagedAppExists: true, noRelaunch: true, succeeds: true },
  { name: 'preserves the current macOS app when staging is missing', stagedAppExists: false, noRelaunch: true, succeeds: false },
  { name: 'restores the original macOS app when relaunch fails', stagedAppExists: true, noRelaunch: false, succeeds: false },
]) {
  test(name, { skip: process.platform === 'win32' }, t => {
    const root = tempDir(t);
    const targetApp = join(root, 'Anyu Copy.app');
    const txDir = join(root, 'tx-test');
    const backupApp = join(txDir, 'backup.app');
    const stagedApp = join(txDir, 'Anyu Copy.app');
    const scriptPath = join(txDir, 'apply-update.sh');
    const lockPath = join(root, 'update lock');
    mkdirSync(targetApp);
    mkdirSync(txDir);
    writeFileSync(join(targetApp, 'version'), 'old');
    if (stagedAppExists) {
      mkdirSync(stagedApp);
      writeFileSync(join(stagedApp, 'version'), 'new');
    }
    const expectedInode = statSync(succeeds ? stagedApp : targetApp).ino;
    writeFileSync(scriptPath, buildMacSwapScript(), { mode: 0o700 });
    if (!noRelaunch) writeFileSync(lockPath, 'held');

    const exited = spawnSync(process.execPath, ['-e', ''], { timeout: 5000 });
    assert.equal(exited.status, 0);
    assert.ok(exited.pid > 0);
    const swap = spawnSync('/bin/sh', [scriptPath, String(exited.pid), targetApp, stagedApp, backupApp, 'default', txDir, noRelaunch ? '' : lockPath], {
      encoding: 'utf8',
      env: { ...process.env, ANYU_UPDATE_NO_RELAUNCH: noRelaunch ? '1' : '0', ANYU_UPDATE_OPEN_CMD: 'false' },
      timeout: 5000,
    });
    assert.equal(swap.status, succeeds ? 0 : 1, swap.stderr);
    assert.equal(readFileSync(join(targetApp, 'version'), 'utf8'), succeeds ? 'new' : 'old');
    assert.equal(statSync(targetApp).ino, expectedInode);
    assert.equal(existsSync(backupApp), false);
    assert.equal(existsSync(scriptPath), false);
    assert.equal(existsSync(lockPath), false);
    if (stagedAppExists) assert.equal(existsSync(txDir), false);
  });
}
