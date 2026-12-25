import { describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { GITHUB_RELEASES_API, compareVersions, isAllowedGithubReleaseUrl, parseVersion, pickLatestRelease } from '../../src/shared/updates.ts';
import { UpdateChecker, type UpdateCheckerOptions, type UpdateState } from '../../src/main/updater.ts';

describe('updates semver & release selection', () => {
  it('parses valid versions and rejects invalid ones', () => {
    assert.deepEqual(parseVersion('v0.5.0'), { major: 0, minor: 5, patch: 0, pre: [] });
    assert.deepEqual(parseVersion('0.1.0-beta.4'), { major: 0, minor: 1, patch: 0, pre: ['beta', '4'] });
    assert.equal(parseVersion('0.5.0-01'), null);
    assert.equal(parseVersion('not-a-version'), null);
  });

  it('orders stable and pre-release versions by SemVer precedence', () => {
    assert.equal(compareVersions('0.5.0', '0.1.0-beta.4'), 1);
    assert.equal(compareVersions('0.5.0', '0.5.0-beta.1'), 1);
    assert.equal(compareVersions('0.5.1-beta.1', '0.5.0'), 1);
    assert.equal(compareVersions('0.5.1-beta.10', '0.5.1-beta.2'), 1);
    assert.equal(compareVersions('0.5.1-rc.1', '0.5.1-beta.9'), 1);
    assert.equal(compareVersions('v0.5.0', '0.5.0'), 0);
  });

  it('validates allowed GitHub repository and release URLs', () => {
    assert.equal(isAllowedGithubReleaseUrl('https://github.com/5nix/anyu-browser'), true);
    assert.equal(isAllowedGithubReleaseUrl('https://github.com/5nix/anyu-browser/releases/tag/v0.5.0'), true);
    assert.equal(isAllowedGithubReleaseUrl('https://github.com/other/repo/releases/tag/v0.5.0'), false);
    assert.equal(isAllowedGithubReleaseUrl('http://github.com/5nix/anyu-browser/releases'), false);
  });

  it('picks the highest non-draft release across stable and pre-releases', () => {
    const releases = [
      { tag_name: 'v0.6.0-alpha.1', html_url: 'https://github.com/5nix/anyu-browser/releases/tag/v0.6.0-alpha.1', draft: true, prerelease: true },
      { tag_name: 'v0.5.1-beta.2', html_url: 'https://github.com/5nix/anyu-browser/releases/tag/v0.5.1-beta.2', draft: false, prerelease: true },
      { tag_name: 'v0.5.0', html_url: 'https://github.com/5nix/anyu-browser/releases/tag/v0.5.0', draft: false, prerelease: false },
      { tag_name: 'v0.9.0', html_url: 'https://evil.example.com/v0.9.0', draft: false, prerelease: false },
    ];
    const picked = pickLatestRelease(releases, '0.5.0');
    assert.deepEqual(picked, {
      version: '0.5.1-beta.2',
      tag: 'v0.5.1-beta.2',
      url: 'https://github.com/5nix/anyu-browser/releases/tag/v0.5.1-beta.2',
      prerelease: true,
      assets: [],
      checksumsUrl: null,
      checksumsSigUrl: null,
    });
    assert.equal(pickLatestRelease(releases, '0.5.1-beta.2'), null);
  });
});

describe('UpdateChecker routing & auto-check', () => {
  it('uses proxyFetch when gate is open and directFetch when gate is closed', async (t) => {
    let gateOpen = false;
    const calls: string[] = [];
    const { checker } = downloadFixture(t, { checker: {
      isGateOpen: () => gateOpen,
      proxyFetch: async () => {
        calls.push('proxy');
        return new Response(JSON.stringify([
          { tag_name: 'v0.5.1-beta.1', html_url: 'https://github.com/5nix/anyu-browser/releases/tag/v0.5.1-beta.1', prerelease: true, draft: false },
        ]), { status: 200 });
      },
      directFetch: async () => {
        calls.push('direct');
        return new Response(JSON.stringify([
          { tag_name: 'v0.5.0', html_url: 'https://github.com/5nix/anyu-browser/releases/tag/v0.5.0', prerelease: false, draft: false },
        ]), { status: 200 });
      },
    } });

    const directState = await checker.checkNow();
    assert.deepEqual(calls, ['direct']);
    assert.equal(directState.status, 'latest');
    assert.equal(directState.via, 'direct');

    gateOpen = true;
    const proxyState = await checker.checkNow();
    assert.deepEqual(calls, ['direct', 'proxy']);
    assert.equal(proxyState.status, 'available');
    assert.equal(proxyState.via, 'proxy');
    assert.equal(proxyState.available?.tag, 'v0.5.1-beta.1');
  });

  it('rejects a redirect on a direct release check without following it', async (t) => {
    const directFetch = t.mock.fn(async (_url: string, _init?: RequestInit) => Response.redirect(
      'https://api.github.com/repos/5nix/anyu-browser/releases/latest',
    ));
    const { checker } = downloadFixture(t, { checker: { isGateOpen: () => false, directFetch } });

    const state = await checker.checkNow();
    assert.equal(state.status, 'error');
    assert.deepEqual(state.error, { kind: 'invalid' });
    assert.equal(directFetch.mock.callCount(), 1);
    assert.equal(directFetch.mock.calls[0].arguments[0], GITHUB_RELEASES_API);
    assert.equal(directFetch.mock.calls[0].arguments[1]?.redirect, 'manual');
  });

  it('follows proxy API redirects only inside the release repository while the gate is open', async (t) => {
    const allowedPath = '/repos/5nix/anyu-browser/releases?page=2';
    const allowedUrl = new URL(allowedPath, GITHUB_RELEASES_API).href;
    let location = allowedPath;
    let gateOpen = true;
    let closeGateOnRedirect = false;
    const proxyFetch = t.mock.fn(async (url: string, _init?: RequestInit) => {
      if (url === GITHUB_RELEASES_API) {
        if (closeGateOnRedirect) gateOpen = false;
        return new Response(null, { status: 302, headers: { location } });
      }
      assert.equal(url, allowedUrl);
      return Response.json([]);
    });
    const { checker, directCalls } = downloadFixture(t, { checker: { isGateOpen: () => gateOpen, proxyFetch } });

    assert.equal((await checker.checkNow()).status, 'latest');
    assert.deepEqual(proxyFetch.mock.calls.map(({ arguments: [url, init] }) => [url, init?.redirect]), [
      [GITHUB_RELEASES_API, 'manual'], [allowedUrl, 'manual'],
    ]);

    location = '/repos/another/repository/releases';
    assert.deepEqual((await checker.checkNow()).error, { kind: 'invalid' });
    assert.equal(proxyFetch.mock.callCount(), 3);

    location = allowedPath;
    closeGateOnRedirect = true;
    assert.deepEqual((await checker.checkNow()).error, { kind: 'invalid' });
    assert.equal(proxyFetch.mock.callCount(), 4);
    assert.deepEqual(directCalls, []);
  });

  it('falls back to direct auto-check after startup grace when gate does not open', { timeout: 3_000 }, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const calls: string[] = [];
    const { checker, proxyCalls } = downloadFixture(t, { checker: {
      autoCheck: true,
      startupGraceMs: 20,
      isGateOpen: () => false,
      directFetch: async () => {
        calls.push('direct');
        return new Response('[]', { status: 200 });
      },
    } });

    await checker.scheduleAutoCheck();
    t.mock.timers.tick(19);
    assert.deepEqual(calls, []);
    t.mock.timers.tick(1);
    while (checker.state.status !== 'latest') await new Promise(setImmediate);
    assert.deepEqual(calls, ['direct']);
    assert.deepEqual(proxyCalls, []);
  });

  it('uses a fresh cache for the startup auto-check instead of requesting', async (t) => {
    const now = 1_700_000_000_000;
    const { checker, cacheFile, proxyCalls, directCalls } = downloadFixture(t, { checker: {
      autoCheck: true, now: () => now, isGateOpen: () => false,
    } });
    writeFileSync(cacheFile, JSON.stringify({
      version: 2,
      currentVersion: '0.5.0',
      checkedAt: now - 1000,
      via: 'direct',
      available: {
        version: '0.5.1',
        tag: 'v0.5.1',
        url: 'https://github.com/5nix/anyu-browser/releases/tag/v0.5.1',
        prerelease: false,
        assets: [],
        checksumsUrl: null,
        checksumsSigUrl: null,
      },
    }));

    await checker.scheduleAutoCheck();
    assert.deepEqual([...proxyCalls, ...directCalls], []);
    assert.equal(checker.state.status, 'available');
    assert.equal(checker.state.available?.tag, 'v0.5.1');
  });

  it('reports a timeout when the answer stalls after its headers', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { checker } = downloadFixture(t, { checker: {
      proxyFetch: async (_url, init) => new Response(new ReadableStream({
        pull(controller) {
          t.mock.timers.tick(60_000);
          controller.error(init?.signal?.reason);
        },
      }, { highWaterMark: 0 })),
    } });

    assert.deepEqual((await checker.checkNow()).error, { kind: 'timeout' });
  });

  it('handles HTTP rate limit and network errors cleanly', async (t) => {
    const { checker } = downloadFixture(t, { checker: {
      isGateOpen: () => false,
      directFetch: async () => new Response('rate limited', { status: 403 }),
    } });
    const errState = await checker.checkNow();
    assert.equal(errState.status, 'error');
    assert.deepEqual(errState.error, { kind: 'rateLimit', status: 403 });
  });
});

const updateTag = 'v0.5.1';
const packageName = 'Anyu-0.5.1-win-x64.exe';
const assetBase = `https://github.com/5nix/anyu-browser/releases/download/${updateTag}`;
const packageUrl = `${assetBase}/${packageName}`;
const checksumsUrl = `${assetBase}/SHA256SUMS.txt`;
const signatureUrl = `${checksumsUrl}.sig`;
const packageBytes = Buffer.from('anyu update package');
const packageSha256 = createHash('sha256').update(packageBytes).digest('hex');
const checksums = `${packageSha256}  ${packageName}\n`;

function downloadFixture(t: TestContext, options: {
  packageName?: string;
  packageSize?: number;
  packageRedirect?: string;
  checksums?: string;
  signature?: string;
  packageResponse?: (signal: AbortSignal | null | undefined) => Response;
  checker?: Partial<UpdateCheckerOptions>;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cave-updater-download-'));
  const cacheFile = join(dir, 'update-check.json');
  const destDir = join(dir, 'updates', updateTag);
  const states: UpdateState[] = [];
  const proxyCalls: string[] = [];
  const redirectModes: Array<RequestRedirect | undefined> = [];
  const directCalls: string[] = [];
  const assetName = options.packageName ?? packageName;
  const assetUrl = `${assetBase}/${assetName}`;
  const manifest = options.checksums ?? `${packageSha256}  ${assetName}\n`;
  const assets = [
    { name: assetName, size: options.packageSize ?? packageBytes.length, browser_download_url: assetUrl },
    { name: 'SHA256SUMS.txt', size: manifest.length, browser_download_url: checksumsUrl },
  ];
  if (options.signature !== undefined) {
    assets.push({ name: 'SHA256SUMS.txt.sig', size: options.signature.length, browser_download_url: signatureUrl });
  }
  const release = [{ tag_name: updateTag, html_url: `https://github.com/5nix/anyu-browser/releases/tag/${updateTag}`, assets }];
  const checker = new UpdateChecker({
    currentVersion: '0.5.0',
    cacheFile,
    autoCheck: false,
    isGateOpen: () => true,
    getTarget: () => ({ platform: 'win32', arch: 'x64', winInstallKind: 'nsis' }),
    publicKeyPem: null,
    proxyFetch: async (url, init) => {
      proxyCalls.push(url);
      redirectModes.push(init?.redirect);
      if (url === GITHUB_RELEASES_API) return Response.json(release);
      if (url === checksumsUrl) return new Response(manifest);
      if (url === signatureUrl) return new Response(options.signature);
      if (url === assetUrl) {
        if (options.packageRedirect) return Response.redirect(options.packageRedirect);
        return options.packageResponse?.(init?.signal) ?? new Response(packageBytes);
      }
      if (url === options.packageRedirect) return new Response(packageBytes);
      assert.fail(`Unexpected proxied request: ${url}`);
    },
    directFetch: async (url) => {
      directCalls.push(url);
      assert.fail(`Unexpected direct request: ${url}`);
    },
    ...options.checker,
    onChange: state => { states.push(state); },
  });
  t.after(() => {
    checker.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  return { checker, cacheFile, states, proxyCalls, redirectModes, directCalls, destDir, filePath: join(destDir, assetName), assets };
}

describe('UpdateChecker downloads and installation', () => {
  it('refuses to download with the gate closed without fetching through either route', async (t) => {
    let gateOpen = true;
    const { checker, proxyCalls, directCalls } = downloadFixture(t, { checker: { isGateOpen: () => gateOpen } });
    assert.equal((await checker.checkNow()).status, 'available');
    gateOpen = false;
    proxyCalls.length = 0;

    const state = await checker.downloadUpdate();
    assert.equal(state.status, 'error');
    assert.equal(state.progress, null);
    assert.deepEqual(state.error, { kind: 'gateClosed' });
    assert.deepEqual(proxyCalls, []);
    assert.deepEqual(directCalls, []);
  });

  it('downloads directly only while no proxy is configured, and checks every redirect', async (t) => {
    let unconfigured = true;
    const directCalls: string[] = [];
    const cdn = 'https://release-assets.githubusercontent.com/package';
    let redirect = cdn;
    const assets = [
      { name: packageName, size: packageBytes.length, browser_download_url: `${assetBase}/${packageName}` },
      { name: 'SHA256SUMS.txt', size: 1, browser_download_url: checksumsUrl },
    ];
    const fixture = downloadFixture(t, { checker: {
      isGateOpen: () => false,
      isProxyUnconfigured: () => unconfigured,
      directFetch: async (url, init) => {
        directCalls.push(url);
        assert.equal(init?.redirect, 'manual');
        if (url === GITHUB_RELEASES_API) return Response.json([{ tag_name: updateTag, html_url: `https://github.com/5nix/anyu-browser/releases/tag/${updateTag}`, assets }]);
        if (url === checksumsUrl) return new Response(`${packageSha256}  ${packageName}\n`);
        if (url === `${assetBase}/${packageName}`) return Response.redirect(redirect);
        if (url === cdn) {
          fixture.checker.notifyGateChanged(false); // the gate still being closed must not stop it
          return new Response(packageBytes);
        }
        assert.fail(`Unexpected direct request: ${url}`);
      },
    } });
    const { checker } = fixture;
    await checker.checkNow();
    redirect = 'https://evil.example/package';
    assert.deepEqual((await checker.downloadUpdate()).error, { kind: 'invalid' });
    redirect = cdn;
    assert.equal((await checker.downloadUpdate()).status, 'ready');
    assert.equal(directCalls.at(-1), cdn);

    directCalls.length = 0;
    unconfigured = false;
    assert.deepEqual((await checker.downloadUpdate()).error, { kind: 'gateClosed' });
    assert.deepEqual(directCalls, []);
    assert.deepEqual(fixture.proxyCalls, []);
  });

  it('stops a direct download once a proxy is configured', { timeout: 3_000 }, async (t) => {
    let unconfigured = false;
    let gateOpen = true;
    let onReading: () => void;
    const reading = new Promise<void>(resolve => { onReading = resolve; });
    const { checker, destDir } = downloadFixture(t, { checker: {
      isGateOpen: () => gateOpen,
      isProxyUnconfigured: () => unconfigured,
      directFetch: async url => url === checksumsUrl ? new Response(`${packageSha256}  ${packageName}\n`)
        : new Response(new ReadableStream({ pull() { onReading(); } }, { highWaterMark: 0 })),
    } });
    await checker.checkNow();
    gateOpen = false;
    unconfigured = true;
    const downloading = checker.downloadUpdate();
    await reading;
    unconfigured = false;
    gateOpen = true;
    checker.notifyGateChanged(true);
    assert.deepEqual((await downloading).error, { kind: 'gateClosed' });
    assert.deepEqual(readdirSync(destDir), []);
  });

  it('follows allowed HTTPS download redirects manually and blocks foreign hosts before fetching them', async (t) => {
    const allowedUrl = 'https://objects.githubusercontent.com/anyu/update';
    const foreignUrl = 'https://example.com/anyu/update';
    const allowed = downloadFixture(t, { packageRedirect: allowedUrl });
    const blocked = downloadFixture(t, { packageRedirect: foreignUrl });
    await allowed.checker.checkNow();
    await blocked.checker.checkNow();

    assert.equal((await allowed.checker.downloadUpdate()).status, 'ready');
    assert.deepEqual(allowed.proxyCalls, [GITHUB_RELEASES_API, checksumsUrl, packageUrl, allowedUrl]);
    assert.deepEqual(allowed.redirectModes, ['manual', 'manual', 'manual', 'manual']);
    const rejected = await blocked.checker.downloadUpdate();
    assert.equal(rejected.status, 'error');
    assert.deepEqual(rejected.error, { kind: 'invalid' });
    assert.deepEqual(blocked.proxyCalls, [GITHUB_RELEASES_API, checksumsUrl, packageUrl]);
    assert.deepEqual(blocked.redirectModes, ['manual', 'manual', 'manual']);
  });

  it('streams via the proxy, reports progress and writes the verified package', async (t) => {
    const { checker, states, proxyCalls, directCalls, destDir, filePath } = downloadFixture(t, {
      packageSize: 0,
      packageResponse: () => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(packageBytes.subarray(0, 5));
          controller.enqueue(packageBytes.subarray(5));
          controller.close();
        },
      }), { headers: { 'content-length': String(packageBytes.length) } }),
    });
    assert.equal((await checker.checkNow()).selectedAsset?.asset.name, packageName);
    const updatesDir = dirname(destDir);
    const obsoleteDir = join(updatesDir, 'v0.4.8');
    const activePartialDir = join(updatesDir, 'v0.4.9');
    const currentVersionDir = join(updatesDir, 'v0.5.0');
    const otherUpdateDir = join(updatesDir, 'v0.5.1-beta.1');
    for (const dir of [obsoleteDir, activePartialDir, currentVersionDir, otherUpdateDir]) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(join(activePartialDir, `${packageName}.part.${process.pid}.a`), 'partial');
    const exited = spawnSync(process.execPath, ['-e', ''], { timeout: 5000 }).pid;
    for (const dir of [obsoleteDir, otherUpdateDir]) writeFileSync(join(dir, `${packageName}.part.${exited}.a`), 'partial');

    const state = await checker.downloadUpdate();
    assert.deepEqual(proxyCalls, [GITHUB_RELEASES_API, checksumsUrl, packageUrl]);
    assert.deepEqual(directCalls, []);
    assert.ok(states.some(state => state.status === 'downloading' && state.progress?.received === 0));
    assert.ok(states.some(state => state.status === 'downloading' && state.progress?.received === packageBytes.length
      && state.progress.total === packageBytes.length));
    assert.ok(states.some(state => state.status === 'verifying'));
    assert.equal(state.status, 'ready');
    assert.equal(state.progress, null);
    assert.deepEqual(state.ready, {
      tag: updateTag, filePath,
      assetUrl: packageUrl, sha256: packageSha256, installMode: 'manual', verifiedSignature: false,
    });
    assert.deepEqual(readFileSync(filePath), packageBytes);
    assert.deepEqual(readdirSync(destDir), [packageName]);
    assert.equal(existsSync(obsoleteDir), false);
    assert.ok(existsSync(activePartialDir));
    assert.ok(existsSync(currentVersionDir));
    assert.deepEqual(readdirSync(otherUpdateDir), []);

    const refreshed = await checker.checkNow();
    assert.equal(refreshed.status, 'ready');
    assert.deepEqual(refreshed.ready, state.ready);
  });

  it('invalidates the ready package when its asset URL changes on the same tag', async (t) => {
    const { checker, assets } = downloadFixture(t);
    await checker.checkNow();
    assert.equal((await checker.downloadUpdate()).ready?.assetUrl, packageUrl);

    const refreshedUrl = `${assetBase}/${packageName.replace(/^A/, '%41')}`;
    assets[0].browser_download_url = refreshedUrl;
    const state = await checker.checkNow();
    assert.equal(state.status, 'available');
    assert.equal(state.available?.tag, updateTag);
    assert.equal(state.selectedAsset?.asset.url, refreshedUrl);
    assert.equal(state.selectedAsset?.installMode, 'manual');
    assert.equal(state.ready, null);
  });

  it('invalidates the ready package when its install mode changes on the same tag and URL', async (t) => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const macZip = 'Anyu-0.5.1-mac-arm64.zip';
    const macChecksums = `${packageSha256}  ${macZip}\n`;
    const signature = sign(null, Buffer.from(macChecksums), privateKey).toString('base64');
    let macCanReplace = true;
    const { checker } = downloadFixture(t, {
      packageName: macZip,
      checksums: macChecksums,
      signature,
      checker: { publicKeyPem, getTarget: () => ({ platform: 'darwin', arch: 'arm64', macCanReplace }) },
    });
    await checker.checkNow();
    const { ready } = await checker.downloadUpdate();
    assert.equal(ready?.installMode, 'mac-app');
    assert.equal(ready?.verifiedSignature, true);

    macCanReplace = false;
    const state = await checker.checkNow();
    assert.equal(state.status, 'available');
    assert.equal(state.available?.tag, updateTag);
    assert.equal(state.selectedAsset?.asset.url, ready?.assetUrl);
    assert.equal(state.selectedAsset?.installMode, 'manual');
    assert.equal(state.ready, null);
  });

  it('stops reading a package as soon as it exceeds the declared size', { timeout: 3_000 }, async (t) => {
    let cancelled = false;
    const { checker, destDir } = downloadFixture(t, {
      packageSize: packageBytes.length - 1,
      packageResponse: () => new Response(new ReadableStream({
        start(controller) { controller.enqueue(packageBytes); },
        cancel() { cancelled = true; },
      })),
    });
    await checker.checkNow();

    const state = await checker.downloadUpdate();
    assert.equal(state.status, 'error');
    assert.deepEqual(state.error, { kind: 'checksum' });
    assert.ok(cancelled);
    assert.equal(state.ready, null);
    assert.deepEqual(readdirSync(destDir), []);
  });

  it('rejects a hash mismatch and removes the unverified temporary file', async (t) => {
    const { checker, destDir } = downloadFixture(t, { packageResponse: () => new Response(Buffer.alloc(packageBytes.length)) });
    await checker.checkNow();

    const state = await checker.downloadUpdate();
    assert.equal(state.status, 'error');
    assert.deepEqual(state.error, { kind: 'checksum' });
    assert.equal(state.ready, null);
    assert.equal(state.progress, null);
    assert.deepEqual(readdirSync(destDir), []);
  });

  describe('with an Ed25519 public key configured', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' });
    const signature = sign(null, Buffer.from(checksums), privateKey).toString('base64');

    it('rejects a modified manifest before fetching the package even when the hash still matches', async (t) => {
      const { checker, destDir, proxyCalls } = downloadFixture(t, { checksums: `${checksums}\n`, signature, checker: { publicKeyPem } });
      await checker.checkNow();

      const state = await checker.downloadUpdate();
      assert.equal(state.status, 'error');
      assert.deepEqual(state.error, { kind: 'signature' });
      assert.equal(state.ready, null);
      assert.deepEqual(proxyCalls, [GITHUB_RELEASES_API, checksumsUrl, signatureUrl]);
      assert.equal(existsSync(destDir), false);
    });

    it('rejects a release without a signature before fetching its package', async (t) => {
      const { checker, proxyCalls } = downloadFixture(t, { checker: { publicKeyPem } });
      await checker.checkNow();

      const state = await checker.downloadUpdate();
      assert.equal(state.status, 'error');
      assert.deepEqual(state.error, { kind: 'signature' });
      assert.equal(state.ready, null);
      assert.deepEqual(proxyCalls, [GITHUB_RELEASES_API, checksumsUrl]);
    });
  });

  it('reuses a verified package already on disk without fetching the asset', async (t) => {
    const { checker, proxyCalls, destDir, filePath } = downloadFixture(t);
    mkdirSync(destDir, { recursive: true });
    writeFileSync(filePath, packageBytes);
    await checker.checkNow();

    const state = await checker.downloadUpdate();
    assert.equal(state.status, 'ready');
    assert.equal(state.ready?.filePath, filePath);
    assert.equal(state.ready?.assetUrl, packageUrl);
    assert.equal(state.ready?.sha256, packageSha256);
    assert.deepEqual(proxyCalls, [GITHUB_RELEASES_API, checksumsUrl]);
  });

  it('immediately aborts the active download when notified that the gate closed', { timeout: 3_000 }, async (t) => {
    let gateOpen = true;
    let onReading: (signal: AbortSignal) => void;
    const reading = new Promise<AbortSignal>(resolve => { onReading = resolve; });
    let cancelled = false;
    const { checker, destDir } = downloadFixture(t, {
      checker: { isGateOpen: () => gateOpen },
      packageResponse: signal => {
        assert.ok(signal);
        return new Response(new ReadableStream({
          pull() { onReading(signal); },
          cancel() { cancelled = true; },
        }, { highWaterMark: 0 }));
      },
    });
    await checker.checkNow();
    const downloading = checker.downloadUpdate();
    const signal = await reading;

    gateOpen = false;
    checker.notifyGateChanged(false);
    assert.ok(signal.aborted);
    const state = await downloading;
    assert.equal(state.status, 'error');
    assert.deepEqual(state.error, { kind: 'gateClosed' });
    assert.ok(cancelled);
    assert.deepEqual(readdirSync(destDir), []);
  });

  it('lets a slow download finish as long as data keeps arriving', { timeout: 3_000 }, async (t) => {
    let sent = 0;
    const { checker } = downloadFixture(t, {
      packageResponse: () => new Response(new ReadableStream({
        pull(controller) {
          if (sent === packageBytes.length) return controller.close();
          t.mock.timers.tick(59_000);
          controller.enqueue(packageBytes.subarray(sent, ++sent));
        },
      }, { highWaterMark: 0 })),
    });
    await checker.checkNow();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    assert.equal((await checker.downloadUpdate()).status, 'ready');
  });

  it('cancels the active stream, removes its partial file and restores availability', { timeout: 3_000 }, async (t) => {
    let packageSignal: AbortSignal | null | undefined;
    let streamCancelled = false;
    const { checker, destDir, proxyCalls } = downloadFixture(t, {
      packageResponse: signal => {
        packageSignal = signal;
        return new Response(new ReadableStream({
          start(controller) { controller.enqueue(packageBytes.subarray(0, 5)); },
          cancel() { streamCancelled = true; },
        }));
      },
    });
    await checker.checkNow();
    const downloading = checker.downloadUpdate();
    try {
      for (let attempt = 0; attempt < 100 && !packageSignal; attempt++) await delay(10);
      assert.ok(packageSignal);
      for (let attempt = 0; attempt < 100 && readdirSync(destDir).length === 0; attempt++) await delay(10);
      assert.ok(readdirSync(destDir).some(name => name.startsWith(`${packageName}.part.`)));
      assert.equal((await checker.checkNow()).status, 'downloading');
      assert.deepEqual(proxyCalls, [GITHUB_RELEASES_API, checksumsUrl, packageUrl]);
    } finally {
      assert.equal(checker.cancelDownload().status, 'available');
      await downloading;
    }

    assert.ok(packageSignal.aborted);
    assert.ok(streamCancelled);
    assert.equal(checker.state.status, 'available');
    assert.equal(checker.state.progress, null);
    assert.equal(checker.state.error, null);
    assert.deepEqual(readdirSync(destDir), []);
  });

  it('keeps the verified package if other profiles are running and installs on retry', async (t) => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const signature = sign(null, Buffer.from(checksums), privateKey).toString('base64');
    let otherProfiles = 2;
    const launch = t.mock.fn();
    const prepareInstall = t.mock.fn(async (_ready: NonNullable<UpdateState['ready']>, _lockPath?: string) => ({ requiresQuit: true, launch }));
    const requestQuitForInstall = t.mock.fn((_launch: () => void) => {});
    const { checker } = downloadFixture(t, {
      signature,
      checker: { publicKeyPem, otherRunningProfiles: async () => otherProfiles, prepareInstall, requestQuitForInstall },
    });
    await checker.checkNow();
    const { ready } = await checker.downloadUpdate();
    assert.ok(ready);
    assert.equal(ready.installMode, 'win-nsis');
    assert.equal(ready.verifiedSignature, true);

    const blocked = await checker.installUpdate();
    assert.equal(blocked.status, 'error');
    assert.deepEqual(blocked.error, { kind: 'otherProfilesRunning', count: 2 });
    assert.deepEqual(blocked.ready, ready);
    assert.equal(prepareInstall.mock.callCount(), 0);
    assert.equal(requestQuitForInstall.mock.callCount(), 0);

    otherProfiles = 0;
    const installing = await checker.installUpdate();
    assert.equal(installing.status, 'installing');
    assert.equal(installing.error, null);
    const [preparedReady, lockPath] = prepareInstall.mock.calls[0].arguments;
    assert.deepEqual(preparedReady, ready);
    assert.ok(lockPath && existsSync(lockPath));
    assert.deepEqual(requestQuitForInstall.mock.calls[0]?.arguments, [launch]);
    assert.equal(launch.mock.callCount(), 0);
  });

  it('drops the staged update if another profile appeared while it was prepared', async (t) => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const signature = sign(null, Buffer.from(checksums), privateKey).toString('base64');
    let otherProfiles = 0;
    const discard = t.mock.fn(async () => {});
    const requestQuitForInstall = t.mock.fn();
    const { checker, states } = downloadFixture(t, {
      signature,
      checker: {
        publicKeyPem, requestQuitForInstall, otherRunningProfiles: () => otherProfiles,
        prepareInstall: async () => {
          assert.equal(states.at(-1)?.status, 'installing');
          otherProfiles = 1;
          return { requiresQuit: true, launch: () => {}, discard };
        },
      },
    });
    await checker.checkNow();
    await checker.downloadUpdate();

    assert.deepEqual((await checker.installUpdate()).error, { kind: 'otherProfilesRunning', count: 1 });
    assert.equal(discard.mock.callCount(), 1);
    assert.equal(requestQuitForInstall.mock.callCount(), 0);
  });

  it('reports a non-quit launch rejection and retains the verified package for retry', async (t) => {
    const launch = t.mock.fn(async () => { throw new Error('Could not open installer'); });
    const onError = t.mock.fn();
    const { checker } = downloadFixture(t, {
      packageName: 'Anyu-0.5.1-mac-arm64.dmg',
      checker: {
        onError,
        getTarget: () => ({ platform: 'darwin', arch: 'arm64' }),
        prepareInstall: async () => ({ requiresQuit: false, launch }),
      },
    });
    await checker.checkNow();
    const { ready } = await checker.downloadUpdate();
    assert.equal(ready?.installMode, 'mac-dmg');

    const state = await checker.installUpdate();
    assert.equal(launch.mock.callCount(), 1);
    assert.equal(state.status, 'error');
    assert.deepEqual(state.error, { kind: 'install', detail: 'Could not open installer' });
    assert.equal(onError.mock.calls[0]?.arguments[0], 'install');
    assert.deepEqual(state.ready, ready);
  });
});
