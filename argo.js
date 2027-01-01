#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const ARCH = {
  x64: { shoes: 'x86_64', cfd: 'amd64' },
  arm64: { shoes: 'aarch64', cfd: 'arm64' },
}[process.arch];

if (process.platform !== 'linux' || !ARCH) {
  console.error('仅支持 linux amd64/arm64');
  process.exit(1);
}

const DIR = path.join(process.cwd(), 'bin');
const SHOES = path.join(DIR, 'shoes');
const CFD = path.join(DIR, 'cloudflared');
const CFG = path.join(DIR, 'config.yaml');
const RES = path.join(__dirname, 'res.txt');
const WS_PATH = '/';

const UUID = process.env.UUID || crypto.randomUUID();
const PORT = Number(process.env.ARGO_PORT || 8080);
const DOMAIN = process.env.ARGO_DOMAIN || '';
const PROTO = process.env.ARGO_PROTOCAL || 'http2';
const TOKEN = process.env.ARGO_TOKEN || '';

// 流式下载：边读边写，不整块进内存
async function fetchStream(url, dest) {
  const res = await fetch(url, { redirect: 'follow', headers: { 'User-Agent': 'node' } });
  if (!res.ok || !res.body) throw new Error(`${url} -> ${res.status}`);
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(dest));
}

const untar = (file, dir) =>
  new Promise((resolve, reject) => {
    const p = spawn('tar', ['-xzf', file, '-C', dir], { stdio: 'inherit' });
    p.on('close', (c) => (c === 0 ? resolve() : reject(new Error('解压失败: ' + file))));
    p.on('error', reject);
  });

function printNode(host) {
  const link =
    `vless://${UUID}@${host}:443?encryption=none&security=tls&sni=${host}` +
    `&fp=chrome&type=ws&host=${host}&path=${encodeURIComponent(WS_PATH)}#${host}`;
  const b64 = Buffer.from(link).toString('base64');

  fs.writeFileSync(RES, b64 + '\n');
  console.log('\n节点(base64):\n' + b64 + '\n');
  console.log('节点(明文):\n' + link + '\n');
}

(async () => {
  fs.mkdirSync(DIR, { recursive: true });

  // 官方 release 的固定资产名，走 latest/download 重定向，无需 API（避开限流）
  const shoesTar = path.join(DIR, 'shoes.tar.gz');

  await Promise.all([
    (async () => {
      const url = `https://github.com/cfal/shoes/releases/latest/download/shoes-${ARCH.shoes}-unknown-linux-musl.tar.gz`;
      await fetchStream(url, shoesTar);
      await untar(shoesTar, DIR);
      fs.rmSync(shoesTar, { force: true });
      fs.chmodSync(SHOES, 0o755);
    })(),
    (async () => {
      const url = `https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${ARCH.cfd}`;
      await fetchStream(url, CFD);
      fs.chmodSync(CFD, 0o755);
    })(),
  ]);

  // shoes v0.4.0 配置：顶层 YAML 数组，监听器 + websocket 传输 + vless
  fs.writeFileSync(
    CFG,
    `- address: "0.0.0.0:${PORT}"
  protocol:
    type: websocket
    targets:
      - matching_path: "${WS_PATH}"
        protocol:
          type: vless
          user_id: "${UUID}"
`,
  );

  const shoes = spawn(SHOES, [CFG], { stdio: 'inherit' });

  const args = TOKEN
    ? ['tunnel', '--no-autoupdate', '--protocol', PROTO, 'run', '--token', TOKEN]
    : ['tunnel', '--no-autoupdate', '--protocol', PROTO, '--url', `http://localhost:${PORT}`];

  const cfd = spawn(CFD, args, { stdio: ['ignore', 'pipe', 'pipe'] });

  let printed = false;
  const onLog = (buf) => {
    const s = buf.toString();
    process.stdout.write(s);
    if (printed || TOKEN) return;
    const m = s.match(/https:\/\/([a-z0-9-]+\.trycloudflare\.com)/i);
    if (m) {
      printed = true;
      printNode(m[1]);
    }
  };
  cfd.stdout.on('data', onLog);
  cfd.stderr.on('data', onLog);

  if (TOKEN) {
    if (DOMAIN) printNode(DOMAIN);
    else console.error('ARGO_TOKEN 已设置但 ARGO_DOMAIN 为空，无法生成链接');
  }

  const kill = () => {
    shoes.kill('SIGTERM');
    cfd.kill('SIGTERM');
  };
  process.on('SIGINT', kill);
  process.on('SIGTERM', kill);
})().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});