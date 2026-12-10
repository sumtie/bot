#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const DIR = path.join(__dirname, '.npm');
const XRAY = path.join(DIR, 'xray');
const CFD = path.join(DIR, 'cloudflared');
const CERT = path.join(DIR, 'cert.pem');
const KEY = path.join(DIR, 'key.pem');
const CFG = path.join(DIR, 'config.json');
const STATE = path.join(DIR, 'state.json');
const LINKS = path.join(DIR, 'links.txt');

const e = process.env;
const isTrue = (v, def) => (v === undefined || v === '' ? def : String(v).toLowerCase() === 'true');
const HY2_PORT = Number(e.HY2_PORT || 0);
const ARGO_PORT = Number(e.ARGO_PORT || 8080);
const ARGO_DOMAIN = (e.ARGO_DOMAIN || '').trim();
const ARGO_TOKEN = (e.ARGO_TOKEN || '').trim();
const ARGO_PROTOCAL = (e.ARGO_PROTOCAL || 'http2').trim();
const ON_ARGO = isTrue(e.ON_ARGO, true);
const SHOW_LOG = isTrue(e.SHOW_LOG, true);
const UP = Number(e.UP_MBPS || 120);
const DOWN = Number(e.DOWN_MBPS || 100);

const children = [];
const log = (...a) => console.log('[xray-deploy]', ...a);
const rnd = (n) => crypto.randomBytes(n).toString('hex');
const rpath = () => rnd(5);

function check() {
  if (process.platform !== 'linux') throw new Error('仅支持 Linux');
  if (Number(process.versions.node.split('.')[0]) < 18) throw new Error('需要 Node.js 18+');
  const arch = { x64: 'amd64', arm64: 'arm64' }[process.arch];
  if (!arch) throw new Error(`不支持的架构: ${process.arch}`);
  if (HY2_PORT && (HY2_PORT < 1 || HY2_PORT > 65535)) throw new Error('HY2_PORT 非法');
  if (!HY2_PORT && !ON_ARGO) throw new Error('HY2_PORT 与 ON_ARGO 同时关闭，无节点可部署');
  if (ON_ARGO && ARGO_TOKEN && !ARGO_DOMAIN) throw new Error('使用固定隧道时必须设置 ARGO_DOMAIN');
  return arch;
}

async function download(url, file) {
  if (fs.existsSync(file) && fs.statSync(file).size > 1024 * 1024) return log('已存在，跳过', path.basename(file));
  log('下载', url);
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`下载失败 ${res.status} ${url}`);
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(file)); // 流式，防 OOM
  await fsp.chmod(file, 0o755);
}

async function publicIP() {
  for (const u of ['https://api.ipify.org', 'https://4.ipw.cn', 'https://ifconfig.me/ip']) {
    try {
      const t = (await (await fetch(u)).text()).trim();
      if (/^\d{1,3}(\.\d{1,3}){3}$/.test(t)) return t;
    } catch {}
  }
  throw new Error('无法获取公网 IP');
}

function makeCert(ip) {
  if (fs.existsSync(CERT) && fs.existsSync(KEY)) return;
  try {
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
      '-keyout', KEY, '-out', CERT, '-days', '3650',
      '-subj', '/CN=www.bing.com',
      '-addext', `subjectAltName=DNS:www.bing.com,IP:${ip}`,
    ], { stdio: 'ignore' });
  } catch {
    throw new Error('证书生成失败，请确认已安装 openssl');
  }
  log('已生成自签证书');
}

const certPin = () =>
  crypto.createHash('sha256').update(execFileSync('openssl', ['x509', '-in', CERT, '-outform', 'der'])).digest('hex');

// 仅在启用 hy2 时执行
async function prepareHy2() {
  const ip = await publicIP();
  const sni = 'www.bing.com';
  makeCert(ip);
  return { ip, sni, pin: certPin() };
}

async function loadState() {
  let s = {};
  try { s = JSON.parse(await fsp.readFile(STATE, 'utf8')); } catch {}
  s.password ||= rnd(12);
  s.uuid ||= crypto.randomUUID();
  s.xhttpPath ||= rpath();
  s.wsPath ||= rpath();
  await fsp.writeFile(STATE, JSON.stringify(s, null, 2));
  return s;
}

function quickTunnel() {
  const p = spawn(CFD, ['tunnel', '--no-autoupdate', '--protocol', ARGO_PROTOCAL, '--url', `http://127.0.0.1:${ARGO_PORT}`], { cwd: DIR });
  children.push(p);
  const domain = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('临时隧道域名获取超时')), 90000);
    const onData = (buf) => {
      const s = buf.toString();
      if (SHOW_LOG) process.stdout.write(s);
      const m = s.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
      if (m) { clearTimeout(timer); resolve(m[0].slice(8)); }
    };
    p.stdout.on('data', onData);
    p.stderr.on('data', onData);
    p.on('exit', (c) => { clearTimeout(timer); reject(new Error(`cloudflared 退出码 ${c}`)); });
  });
  return { proc: p, domain };
}

function buildConfig({ password, uuid, xhttpPath, wsPath, argoDomain, hy2 }) {
  const inbounds = [];

  if (hy2) {
    inbounds.push({
      tag: 'hy2',
      listen: '0.0.0.0',
      port: HY2_PORT,
      protocol: 'hysteria',
      settings: { version: 2, users: [{ auth: password, email: 'hy2' }] },
      streamSettings: {
        method: 'hysteria',
        security: 'tls',
        tlsSettings: {
          serverName: hy2.sni,
          alpn: ['h3'],
          certificates: [{ usage: 'encipherment', certificateFile: CERT, keyFile: KEY }],
        },
        hysteriaSettings: { version: 2, auth: password },
        finalmask: { quicParams: { congestion: 'brutal', brutalUp: `${UP} mbps`, brutalDown: `${DOWN} mbps` } },
      },
    });
  }

  if (ON_ARGO) {
    const useXhttp = !!ARGO_TOKEN;
    inbounds.push({
      tag: 'argo',
      listen: '127.0.0.1',
      port: ARGO_PORT,
      protocol: 'vless',
      settings: { clients: [{ id: uuid, flow: '', email: 'argo' }], decryption: 'none' },
      sniffing: { enabled: true, destOverride: ['http', 'tls', 'quic'] },
      streamSettings: useXhttp
        ? { method: 'xhttp', security: 'none', xhttpSettings: { path: `/${xhttpPath}`, host: argoDomain, mode: 'auto' } }
        : { method: 'websocket', security: 'none', wsSettings: { path: `/${wsPath}`, host: argoDomain } },
    });
  }

  const cfg = { log: { loglevel: 'warning' }, inbounds, outbounds: [{ tag: 'direct', protocol: 'freedom' }] };
  fs.writeFileSync(CFG, JSON.stringify(cfg, null, 2));
}

function vlessLink({ uuid, net, p, domain }) {
  const q = new URLSearchParams({ encryption: 'none', security: 'tls', sni: domain, fp: 'chrome', type: net, host: domain, path: `/${p}`, allowInsecure: '1' });
  if (net === 'xhttp') q.set('mode', 'auto');
  return `vless://${uuid}@${domain}:443?${q.toString()}#${os.hostname()}-${net}`;
}

async function main() {
  const arch = check();
  await fsp.mkdir(DIR, { recursive: true });
  const state = await loadState();

  await download(`https://github.com/sumtie/files/releases/download/261109/xray-linux-${arch}`, XRAY);
  if (ON_ARGO) await download(`https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${arch}`, CFD);

  const hy2 = HY2_PORT ? await prepareHy2() : null;

  let argoDomain = '';
  if (ON_ARGO) {
    if (ARGO_TOKEN) {
      argoDomain = ARGO_DOMAIN;
      const p = spawn(CFD, ['tunnel', '--no-autoupdate', '--protocol', ARGO_PROTOCAL, 'run', '--token', ARGO_TOKEN], { cwd: DIR });
      children.push(p);
      if (SHOW_LOG) { p.stdout.pipe(process.stdout); p.stderr.pipe(process.stdout); }
      log('固定隧道已启动:', argoDomain);
    } else {
      const t = quickTunnel();
      argoDomain = await t.domain;
      log('临时隧道:', argoDomain);
    }
  }

  buildConfig({ password: state.password, uuid: state.uuid, xhttpPath: state.xhttpPath, wsPath: state.wsPath, argoDomain, hy2 });

  const xray = spawn(XRAY, ['run', '-c', CFG], {
    cwd: DIR,
    env: { ...process.env, XRAY_LOCATION_ASSET: DIR },
    stdio: SHOW_LOG ? 'inherit' : 'ignore',
  });
  children.push(xray);
  xray.on('exit', (c) => { log('xray 退出码', c); if (!shuttingDown) process.exit(c || 1); });

  const links = [];
  if (hy2) links.push(`hysteria2://${encodeURIComponent(state.password)}@${hy2.ip}:${HY2_PORT}?sni=${hy2.sni}&insecure=1&pinSHA256=${hy2.pin}#${os.hostname()}-hy2`);
  if (ON_ARGO) links.push(vlessLink({ uuid: state.uuid, net: ARGO_TOKEN ? 'xhttp' : 'ws', p: ARGO_TOKEN ? state.xhttpPath : state.wsPath, domain: argoDomain }));

  await fsp.writeFile(LINKS, links.join('\n') + '\n');
  log('节点已写入', LINKS);
  for (const l of links) console.log(l);
  if (hy2) log(`请放行 UDP ${HY2_PORT}；brutal 上行 ${UP}Mbps / 下行 ${DOWN}Mbps`);
}

let shuttingDown = false;
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    shuttingDown = true;
    children.forEach((c) => { try { c.kill('SIGKILL'); } catch {} });
    process.exit(0);
  });
}

main().catch((err) => { console.error('[xray-deploy] 失败:', err.message); process.exit(1); });