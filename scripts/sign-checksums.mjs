import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export function generateUpdateKeypair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  return { privateKeyPem: privateKey, publicKeyPem: publicKey };
}

export function normalizePem(raw) {
  const pem = raw.trim();
  return pem.includes('\n') ? pem : pem.replaceAll('\\n', '\n').trim();
}

export function signBytes(data, privateKeyPem) {
  const privateKey = createPrivateKey(normalizePem(privateKeyPem));
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('需要 Ed25519 私钥');
  return sign(null, data, privateKey).toString('base64');
}

export function verifyBytes(data, sigBase64, publicKeyPem) {
  const encoded = sigBase64.trim();
  const signature = Buffer.from(encoded, 'base64');
  if (signature.length !== 64 || signature.toString('base64') !== encoded) return false;

  try {
    const publicKey = createPublicKey(normalizePem(publicKeyPem));
    return publicKey.asymmetricKeyType === 'ed25519' && verify(null, data, publicKey, signature);
  } catch {
    return false;
  }
}

export function derivePublicKeyPem(privateKeyPem) {
  const privateKey = createPrivateKey(normalizePem(privateKeyPem));
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('需要 Ed25519 私钥');
  return createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }).toString().trim();
}

export function extractEmbeddedPublicKey(sourceText) {
  const nullMatch = /export\s+const\s+UPDATE_SIGNING_PUBLIC_KEY_PEM\s*:\s*string\s*\|\s*null\s*=\s*null\s*;/.exec(sourceText);
  if (nullMatch) return null;
  const pemMatch = /export\s+const\s+UPDATE_SIGNING_PUBLIC_KEY_PEM\s*:\s*string\s*\|\s*null\s*=\s*(['"`])([\s\S]*?)\1\s*;/.exec(sourceText);
  if (!pemMatch) throw new Error('无法解析 UPDATE_SIGNING_PUBLIC_KEY_PEM');
  return normalizePem(pemMatch[2]);
}

export function verifyPrivateKeyMatchesPublicKey(privateKeyPem, expectedPublicKeyPem) {
  const derived = derivePublicKeyPem(privateKeyPem);
  const expected = createPublicKey(normalizePem(expectedPublicKeyPem)).export({ type: 'spki', format: 'pem' }).toString().trim();
  return derived === expected;
}

async function main(args) {
  if (args.length === 1 && args[0] === '--keygen') {
    const { privateKeyPem, publicKeyPem } = generateUpdateKeypair();
    console.log('将以下私钥完整保存到 GitHub Actions Secret UPDATE_SIGNING_KEY，并离线备份到密码管理器。请勿提交私钥。');
    console.log(privateKeyPem.trimEnd());
    console.log('\n将以下公钥完整填入 src/main/update-installer.ts 的 UPDATE_SIGNING_PUBLIC_KEY_PEM。');
    console.log(publicKeyPem.trimEnd());
    return;
  }

  let inputFile;
  let outputSigFile;
  let publicKeyFile = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--public-key-file') {
      publicKeyFile = args[++i] ?? null;
      if (!publicKeyFile) throw new Error('--public-key-file 缺少文件路径');
    } else if (!inputFile) {
      inputFile = args[i];
    } else if (!outputSigFile) {
      outputSigFile = args[i];
    } else {
      throw new Error('参数过多');
    }
  }
  if (!inputFile || !outputSigFile) {
    throw new Error('用法为 node scripts/sign-checksums.mjs --keygen 或 node scripts/sign-checksums.mjs <输入文件> <签名文件> [--public-key-file <源码文件>]');
  }

  const embeddedPublicKey = publicKeyFile ? extractEmbeddedPublicKey(await readFile(publicKeyFile, 'utf8')) : null;
  const privateKeyPem = normalizePem(process.env.UPDATE_SIGNING_KEY ?? '');
  if (!privateKeyPem) {
    if (embeddedPublicKey) {
      throw new Error('代码已启用 UPDATE_SIGNING_PUBLIC_KEY_PEM，发布必须配置匹配的 UPDATE_SIGNING_KEY');
    }
    if (publicKeyFile) {
      console.log('::notice::UPDATE_SIGNING_PUBLIC_KEY_PEM 未配置且未设置 UPDATE_SIGNING_KEY，跳过签名（客户端仅允许校验后手动打开安装包）');
      return;
    }
    throw new Error('未设置 UPDATE_SIGNING_KEY');
  }

  const data = await readFile(inputFile);
  let signature;
  try {
    if (embeddedPublicKey && !verifyPrivateKeyMatchesPublicKey(privateKeyPem, embeddedPublicKey)) {
      throw new Error('UPDATE_SIGNING_KEY 与源码中嵌入的 UPDATE_SIGNING_PUBLIC_KEY_PEM 不匹配');
    }
    signature = signBytes(data, privateKeyPem);
  } catch (err) {
    if (err instanceof Error && err.message.includes('不匹配')) throw err;
    throw new Error('UPDATE_SIGNING_KEY 无效，需要 Ed25519 私钥 PEM');
  }
  if (embeddedPublicKey && !verifyBytes(data, signature, embeddedPublicKey)) {
    throw new Error('生成的签名未能通过嵌入公钥验证');
  }
  await writeFile(outputSigFile, `${signature}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(`生成校验清单签名失败：${error.message}`);
    process.exitCode = 1;
  }
}
