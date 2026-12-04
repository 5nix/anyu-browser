import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '-';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function downloadUrl(repo, tag, fileName) {
  return `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(fileName)}`;
}

const ARTIFACT_RULES = [
  {
    match: name => /-mac-arm64\.dmg$/i.test(name),
    platform: '**macOS（Apple Silicon）**',
    note: 'M1 / M2 / M3 / M4 等苹果芯片（推荐）',
  },
  {
    match: name => /-mac-x64\.dmg$/i.test(name),
    platform: '**macOS（Intel）**',
    note: 'Intel 芯片 Mac',
  },
  {
    match: name => /-win-x64\.exe$/i.test(name),
    platform: '**Windows（安装版）**',
    note: '64 位安装程序，支持应用内自动更新（推荐）',
  },
  {
    match: name => /-win-x64\.zip$/i.test(name),
    platform: '**Windows（便携版）**',
    note: '64 位免安装压缩包，解压即用',
  },
  {
    match: name => /-linux-(?:amd64|x64)\.deb$/i.test(name),
    platform: '**Linux（.deb）**',
    note: 'Debian / Ubuntu 64 位',
  },
  {
    match: name => /-linux-arm64\.deb$/i.test(name),
    platform: '**Linux（ARM64 .deb）**',
    note: 'Debian / Ubuntu ARM64',
  },
];

export function renderDownloadSection({ repo, tag, files }) {
  const rows = [];
  for (const rule of ARTIFACT_RULES) {
    const file = files.find(entry => rule.match(entry.name));
    if (!file) continue;
    const url = downloadUrl(repo, tag, file.name);
    rows.push(`| ${rule.platform} | ${rule.note} | [${file.name}](${url}) | ${formatBytes(file.size)} |`);
  }

  const lines = [
    '## 下载',
    '',
    '> 直接点击下方安装包即可下载，无需翻到页面底部找附件。',
    '',
    '| 平台 | 适用设备 / 说明 | 安装包 | 大小 |',
    '| --- | --- | --- | --- |',
    ...rows,
  ];

  const metaLinks = [];
  if (files.some(file => file.name === 'SHA256SUMS.txt')) {
    metaLinks.push(`[SHA256SUMS.txt](${downloadUrl(repo, tag, 'SHA256SUMS.txt')})`);
  }
  if (files.some(file => file.name === 'SHA256SUMS.txt.sig')) {
    metaLinks.push(`[SHA256SUMS.txt.sig](${downloadUrl(repo, tag, 'SHA256SUMS.txt.sig')})`);
  }
  const hasMacAutoUpdateZip = files.some(file => /-mac-(?:arm64|x64)\.zip$/i.test(file.name));

  const footNotes = [];
  if (metaLinks.length) footNotes.push(`校验与签名文件：${metaLinks.join(' · ')}`);
  if (hasMacAutoUpdateZip) footNotes.push('附件中的 macOS `.zip` 包供应用内自动更新使用，首次安装请下载上方 `.dmg`。');
  if (footNotes.length) {
    lines.push('', footNotes.join('；'));
  }

  return `${lines.join('\n')}\n`;
}

export function composeReleaseNotes({ existingNotes, downloadSection }) {
  const section = downloadSection.trimEnd();
  if (!existingNotes || !existingNotes.trim()) return `${section}\n`;

  const normalized = existingNotes.replace(/\r\n/g, '\n');
  const existingDownload = /^## 下载\s*\n[\s\S]*?(?=\n## |\s*$)/m;
  if (existingDownload.test(normalized)) {
    return `${normalized.replace(existingDownload, section).trimEnd()}\n`;
  }

  const unsignedHeading = /\n## 安装包没有签名(?=\s|$)/;
  if (unsignedHeading.test(normalized)) {
    return `${normalized.replace(unsignedHeading, `\n${section}\n\n## 安装包没有签名`).trimEnd()}\n`;
  }

  return `${normalized.trimEnd()}\n\n${section}\n`;
}

async function listArtifactFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const info = await stat(join(dir, entry.name));
    files.push({ name: entry.name, size: info.size });
  }
  return files.sort((a, b) => a.name.localeCompare(b.name));
}

async function main(args) {
  let dir = '';
  let tag = '';
  let repo = '';
  let outFile = '';
  let notesIn = '';
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === '--dir') dir = args[++i] ?? '';
    else if (flag === '--tag') tag = args[++i] ?? '';
    else if (flag === '--repo') repo = args[++i] ?? '';
    else if (flag === '--out') outFile = args[++i] ?? '';
    else if (flag === '--notes-in') notesIn = args[++i] ?? '';
    else throw new Error(`未知参数：${flag}`);
  }
  if (!dir || !tag || !repo || !outFile) {
    throw new Error('用法：node scripts/release-notes.mjs --dir <outDir> --tag <tag> --repo <owner/repo> --out <file> [--notes-in <md>]');
  }

  const files = await listArtifactFiles(dir);
  const downloadSection = renderDownloadSection({ repo, tag, files });
  const existingNotes = notesIn ? await readFile(notesIn, 'utf8') : '';
  const body = composeReleaseNotes({ existingNotes, downloadSection });
  await writeFile(outFile, body, 'utf8');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(`生成发布说明失败：${error.message}`);
    process.exitCode = 1;
  }
}
