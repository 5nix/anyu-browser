import assert from 'node:assert/strict';
import { it } from 'node:test';
// @ts-expect-error The standalone release script has no TypeScript declarations.
import { composeReleaseNotes, renderDownloadSection } from '../../scripts/release-notes.mjs';

it('renders direct download links and checksum metadata in order', () => {
  const section = renderDownloadSection({
    repo: '5nix/anyu-browser',
    tag: 'v0.8.0',
    files: [
      { name: 'Anyu-0.8.0-win-x64.zip', size: 128_000_000 },
      { name: 'Anyu-0.8.0-mac-arm64.dmg', size: 124_000_000 },
      { name: 'Anyu-0.8.0-mac-arm64.zip', size: 120_000_000 },
      { name: 'Anyu-0.8.0-mac-x64.dmg', size: 130_000_000 },
      { name: 'Anyu-0.8.0-win-x64.exe', size: 98_500_000 },
      { name: 'SHA256SUMS.txt', size: 512 },
      { name: 'SHA256SUMS.txt.sig', size: 89 },
    ],
  });

  assert.match(section, /\[Anyu-0\.8\.0-mac-arm64\.dmg\]\(https:\/\/github\.com\/5nix\/anyu-browser\/releases\/download\/v0\.8\.0\/Anyu-0\.8\.0-mac-arm64\.dmg\)/);
  assert.match(section, /\[Anyu-0\.8\.0-win-x64\.exe\]\(https:\/\/github\.com\/5nix\/anyu-browser\/releases\/download\/v0\.8\.0\/Anyu-0\.8\.0-win-x64\.exe\)/);
  assert.match(section, /\[SHA256SUMS\.txt\]\(.+\) · \[SHA256SUMS\.txt\.sig\]\(.+\)/);
  assert.match(section, /macOS `\.zip` 包供应用内自动更新使用/);
  assert.ok(section.indexOf('mac-arm64.dmg') < section.indexOf('mac-x64.dmg'));
  assert.ok(section.indexOf('mac-x64.dmg') < section.indexOf('win-x64.exe'));
  assert.ok(section.indexOf('win-x64.exe') < section.indexOf('win-x64.zip'));
});

it('replaces an existing download section or inserts before unsigned notice', () => {
  const downloadSection = renderDownloadSection({
    repo: '5nix/anyu-browser',
    tag: 'v0.8.0',
    files: [{ name: 'Anyu-0.8.0-mac-arm64.dmg', size: 104_857_600 }],
  });

  const replaced = composeReleaseNotes({
    existingNotes: 'Intro\n\n## 下载\n\n| 平台 |\n| --- |\n| 旧表格 |\n\n## 许可\n\nMPL-2.0\n',
    downloadSection,
  });
  assert.ok(!replaced.includes('旧表格') && !replaced.includes('| 平台 |\n| --- |\n|'));
  assert.ok(replaced.includes('Anyu-0.8.0-mac-arm64.dmg'));
  assert.ok(replaced.includes('## 许可\n\nMPL-2.0'));

  const inserted = composeReleaseNotes({
    existingNotes: 'Intro\n\n## 安装包没有签名\n\n说明\n',
    downloadSection,
  });
  assert.ok(inserted.indexOf('## 下载') < inserted.indexOf('## 安装包没有签名'));
});
