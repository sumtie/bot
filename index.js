'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const DIR = path.join(__dirname, '.npm');
const SB_BIN = path.join(DIR, 'sing-box');
const CF_BIN = path.join(DIR, 'cloudflared');
const CERT = path.join(DIR, 'cert.pem');
const KEY = path.join(DIR, 'key.pem');
const CFG = path.join(DIR, 'config.json');
const LINKS = path.join(DIR, 'links.txt');

const SB_VER = '1.14.10';
const ARCH = process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'amd64' : null;

const UUID = (process.env.UUID || '').trim() || crypto.randomUUID();
const SNI = 'www.bing.com';
// const PASS = UUID.slice(UUID.lastIndexOf('-') + 1);
const PASS = UUID;

// 有开放端口，可以填写端口开启的三种协议
const TUIC_PORT = +process.env.TUIC_PORT || 0;
const HY2_PORT = +process.env.HY2_PORT || 0;
const ANYTLS_PORT = +process.env.ANYTLS_PORT || 0;

// 无需开放端口也能走的 argo 隧道
const ON_ARGO = String(process.env.ON_ARGO ?? 'true').toLowerCase() === 'true';
const ARGO_PORT = +process.env.ARGO_PORT || 8080;
const ARGO_DOMAIN = (process.env.ARGO_DOMAIN || '').trim();
const ARGO_PROTOCAL = (process.env.ARGO_PROTOCAL || 'http2').trim(); // http2 | quic
const ARGO_TOKEN = (process.env.ARGO_TOKEN || '').trim();

const SHOW_LOG = String(process.env.SHOW_LOG ?? 'true').toLowerCase() === 'true';

const STDIO = SHOW_LOG ? 'inherit' : 'ignore';
const children = [];

async function download(url, dest) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`下载失败 ${res.status}: ${url}`);
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(dest));
}

async function installSingBox() {
  if (fs.existsSync(SB_BIN)) return;
  const name = `sing-box-${SB_VER}-linux-${ARCH}-musl`;
  const tgz = path.join(DIR, 'sb.tar.gz');
  await download(`https://github.com/SagerNet/sing-box/releases/download/v${SB_VER}/${name}.tar.gz`, tgz);
  execFileSync('tar', ['-xzf', tgz, '-C', DIR, '--strip-components=1', `${name}/sing-box`]);
  fs.rmSync(tgz, { force: true });
  fs.chmodSync(SB_BIN, 0o755);
}

async function installCloudflared() {
  if (fs.existsSync(CF_BIN)) return;
  await download(`https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${ARCH}`, CF_BIN);
  fs.chmodSync(CF_BIN, 0o755);
}

function makeCert() {
  if (fs.existsSync(CERT) && fs.existsSync(KEY)) return;

  // 有效期 120 个月（约 10 年），需在 installSingBox() 之后调用
  const out = execFileSync(SB_BIN, ['generate', 'tls-keypair', SNI, '-m', '120'], {
    encoding: 'utf8',
  });

  const certMatch = out.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/);
  const keyMatch = out.match(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/);

  if (!certMatch || !keyMatch) {
    throw new Error('未能从 sing-box 输出中解析出证书或私钥，请检查 sing-box 版本输出格式');
  }

  fs.writeFileSync(CERT, certMatch[0].trim() + '\n');
  fs.writeFileSync(KEY, keyMatch[0].trim() + '\n');
}

function fingerprint() {
  const pem = fs.readFileSync(CERT, 'utf8');
  const x509 = new crypto.X509Certificate(pem);
  // Node 20 的 X509Certificate 原生提供 fingerprint256（通常为 "XX:YY:..." 格式）
  if (x509.fingerprint256) return x509.fingerprint256.trim();

  const der = Buffer.from(
    pem.replace(/-----BEGIN CERTIFICATE-----|-----END CERTIFICATE-----|\s+/g, ''),
    'base64'
  );
  const hex = crypto.createHash('sha256').update(der).digest('hex').toUpperCase();
  return hex.match(/.{1,2}/g).join(':');
}


async function getIP() {
  for (const u of ['https://api.ipify.org', 'https://ipv4.icanhazip.com', 'https://v6.ident.me']) {
    try {
      const r = await fetch(u, { signal: AbortSignal.timeout(8000) });
      const t = (await r.text()).trim();
      if (/^[0-9a-f:.]+$/i.test(t)) return t;
    } catch {}
  }
  return '127.0.0.1';
}

let ip = '127.0.0.1';
let domain = ARGO_DOMAIN;
let FP = '';

function writeLinks() {
  const host = ip.includes(':') ? `[${ip}]` : ip;
  const out = [];
  if (TUIC_PORT) {
    out.push(`tuic://${UUID}:${PASS}@${host}:${TUIC_PORT}?congestion_control=bbr&udp_relay_mode=native&alpn=h3&sni=${SNI}&allow_insecure=1&pinSHA256=${FP}#tuic-${host}`);
  }
  if (HY2_PORT) {
    out.push(`hysteria2://${PASS}@${host}:${HY2_PORT}?sni=${SNI}&insecure=1&pinSHA256=${FP}#hy2-${host}`);
  }
  if (ANYTLS_PORT) {
    out.push(`anytls://${PASS}@${host}:${ANYTLS_PORT}?sni=${SNI}&insecure=1&pinSHA256=${FP}#anytls-${host}`);
  }
  if (domain) {
    const p = encodeURIComponent('/');
    out.push(`vless://${UUID}@${domain}:443?encryption=none&security=tls&sni=${domain}&fp=chrome&type=ws&host=${domain}&path=${p}#vless-${domain}`);
  }
  fs.writeFileSync(LINKS, out.join('\n') + (out.length ? '\n' : ''));
}

function buildConfig() {
  const inbounds = [];
  const tls = alpn => ({
    enabled: true, server_name: SNI, alpn,
    certificate_path: CERT, key_path: KEY,
  });

  if (TUIC_PORT) {
    inbounds.push({
      type: 'tuic', tag: 'tuic', listen: '::', listen_port: TUIC_PORT,
      users: [{ uuid: UUID, password: PASS }],
      congestion_control: 'bbr', tls: tls(['h3']),
    });
  }
  if (HY2_PORT) {
    inbounds.push({
      type: 'hysteria2', tag: 'hysteria2', listen: '::', listen_port: HY2_PORT,
      users: [{ password: PASS }], tls: tls(['h3']),
    });
  }
  if (ANYTLS_PORT) {
    inbounds.push({
      type: 'anytls', tag: 'anytls', listen: '::', listen_port: ANYTLS_PORT,
      users: [{ password: PASS }], tls: tls(['h2', 'http/1.1']),
    });
  }
  if (ON_ARGO) {
    inbounds.push({
      type: 'vless', tag: 'vless', listen: '127.0.0.1', listen_port: ARGO_PORT,
      users: [{ uuid: UUID }],
      transport: { type: 'ws', path: '/' },
    });
  }

  return {
    log: { level: 'info', timestamp: true },
    inbounds,
    outbounds: [{ type: 'direct', tag: 'direct' }],
  };
}

function runSingBox() {
  fs.writeFileSync(CFG, JSON.stringify(buildConfig(), null, 2));
  const p = spawn(SB_BIN, ['run', '-c', CFG], { stdio: STDIO });
  children.push(p);
  p.on('exit', c => console.log(`[sing-box] 退出 ${c}`));
}

function runArgo() {
  const args = ['tunnel', '--no-autoupdate', '--protocol', ARGO_PROTOCAL];
  if (ARGO_TOKEN) {
    args.push('run', '--token', ARGO_TOKEN);
  } else {
    args.push('--url', `http://localhost:${ARGO_PORT}`);
  }
  const p = spawn(CF_BIN, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(p);

  const onData = d => {
    const s = d.toString();
    if (SHOW_LOG) process.stdout.write(s);
    if (!domain) {
      const m = s.match(/https:\/\/([a-z0-9-]+\.trycloudflare\.com)/i);
      if (m) { domain = m[1]; writeLinks(); }
    }
  };
  p.stdout.on('data', onData);
  p.stderr.on('data', onData);
  p.on('exit', c => console.log(`[cloudflared] 退出 ${c}`));
}

async function main() {
  if (!ARCH) throw new Error(`不支持的架构: ${process.arch}`);
  fs.mkdirSync(DIR, { recursive: true });

  await installSingBox();
  if (ON_ARGO) await installCloudflared();

  if (TUIC_PORT || HY2_PORT || ANYTLS_PORT) {
    makeCert();
    FP = fingerprint();
  }

  ip = await getIP();
  writeLinks();
  console.log(`UUID: ${UUID}`);
  console.log(`节点链接已写入 ${LINKS}`);

  runSingBox();
  if (ON_ARGO) runArgo();
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { children.forEach(c => c.kill('SIGTERM')); process.exit(0); });
}

main().catch(e => { console.error(e); process.exit(1); });
