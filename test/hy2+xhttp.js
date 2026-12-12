#!/usr/bin/env node
/**
 * 一键部署：Hysteria2 (Xray 原生) + Cloudflare Argo (VLESS-XHTTP / VLESS-WS)
 * 仅支持 Linux amd64 / arm64。所有产物统一放在 .npm/ 目录。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';

const ROOT = import.meta.dirname;
const DIR = path.join(ROOT, '.npm');
fs.mkdirSync(DIR, { recursive: true });

const ARCH = os.arch() === 'arm64' ? 'arm64' : 'amd64';
const E = process.env;
const SHOW_LOG = E.SHOW_LOG === 'true';
const ON_ARGO = (E.ON_ARGO ?? 'true') !== 'false';
const ARGO_TOKEN = E.ARGO_TOKEN || '';
const ARGO_PORT = Number(E.ARGO_PORT || 8080);
const ARGO_DOMAIN = E.ARGO_DOMAIN || '';
const ARGO_PROTOCAL = E.ARGO_PROTOCAL || 'http2';
const HY2_PORT = Number(E.HY2_PORT || 0);
const SNI = 'www.bing.com';

const XRAY = path.join(DIR, 'xray');
const CF = path.join(DIR, 'cloudflared');
const CRT = path.join(DIR, 'cert.pem');
const KEY = path.join(DIR, 'key.pem');
const STATE = path.join(DIR, 'state.json');
const CFG = path.join(DIR, 'config.json');
const LINKS = path.join(DIR, 'links.txt');

const log = (...a) => console.log('[node]', ...a);
const rnd = (n = 8) => crypto.randomBytes(n).toString('hex');

async function dl(url, out) {
  const res = await fetch(url, { redirect: 'follow', headers: { 'User-Agent': 'node' } });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} ${url}`);
  const tmp = `${out}.part`;
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmp));
  fs.renameSync(tmp, out);
  fs.chmodSync(out, 0o755);
  log('已下载', path.basename(out));
}

async function ensureXray() {
  if (fs.existsSync(XRAY)) return;
  await dl(`https://github.com/sumtie/files/releases/download/261109/xray-linux-${ARCH}`, XRAY);
}

async function ensureCloudflared() {
  if (fs.existsSync(CF)) return;
  const r = await fetch('https://api.github.com/repos/cloudflare/cloudflared/releases/latest', {
    headers: { 'User-Agent': 'node', Accept: 'application/vnd.github+json' },
  });
  const j = await r.json();
  const asset = (j.assets || []).find((a) => a.name === `cloudflared-linux-${ARCH}`);
  if (!asset) throw new Error('未找到 cloudflared 安装包');
  await dl(asset.browser_download_url, CF);
}

/* ---------- 持久化状态 ---------- */
const state = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : {};
state.password ||= rnd(20);
state.uuid ||= crypto.randomUUID();
state.xhttpPath ||= '/' + rnd(12);
state.wsPath ||= '/' + rnd(12);
fs.writeFileSync(STATE, JSON.stringify(state, null, 2));
fs.writeFileSync(LINKS, '');

/* ---------- 证书 ---------- */
let pin = '';
if (HY2_PORT) {
  if (!fs.existsSync(CRT) || !fs.existsSync(KEY)) {
    execFileSync('openssl', ['ecparam', '-genkey', '-name', 'prime256v1', '-noout', '-out', KEY]);
    execFileSync('openssl', [
      'req', '-new', '-x509', '-days', '3650', '-key', KEY, '-out', CRT,
      '-subj', `/CN=${SNI}`,
      '-addext', `subjectAltName=DNS:${SNI},DNS:localhost`,
    ]);
    log('已生成自签证书');
  }
  pin = crypto
    .createHash('sha256')
    .update(execFileSync('openssl', ['x509', '-in', CRT, '-outform', 'der']))
    .digest('base64');
}

/* ---------- 配置 ---------- */
const inbounds = [];
const sniffing = { enabled: true, destOverride: ['http', 'tls', 'quic'] };

if (HY2_PORT) {
  inbounds.push({
    tag: 'hy2',
    listen: '0.0.0.0',
    port: HY2_PORT,
    protocol: 'hysteria',
    settings: { version: 2, users: [{ auth: state.password, email: 'hy2' }] },
    streamSettings: {
      network: 'hysteria',
      security: 'tls',
      tlsSettings: {
        serverName: SNI,
        alpn: ['h3'],
        certificates: [{ usage: 'encipherment', certificateFile: CRT, keyFile: KEY }],
      },
      hysteriaSettings: { version: 2, auth: state.password },
      finalmask: {
        quicParams: { congestion: 'brutal', brutalUp: '160 mbps', brutalDown: '150 mbps' },
      },
    },
    sniffing,
  });
}

if (ON_ARGO) {
  const base = {
    listen: '127.0.0.1',
    port: ARGO_PORT,
    protocol: 'vless',
    settings: { clients: [{ id: state.uuid, email: 'argo' }], decryption: 'none' },
    sniffing,
  };
  inbounds.push(
    ARGO_TOKEN
      ? {
          ...base,
          tag: 'argo-xhttp',
          streamSettings: {
            network: 'xhttp',
            security: 'none',
            xhttpSettings: { path: state.xhttpPath, mode: 'auto' },
          },
        }
      : {
          ...base,
          tag: 'argo-ws',
          streamSettings: {
            network: 'ws',
            security: 'none',
            wsSettings: { path: state.wsPath, ...(ARGO_DOMAIN ? { host: ARGO_DOMAIN } : {}) },
          },
        },
  );
}

fs.writeFileSync(
  CFG,
  JSON.stringify(
    {
      log: { loglevel: SHOW_LOG ? 'info' : 'none' },
      inbounds,
      outbounds: [{ protocol: 'freedom', tag: 'direct' }],
    },
    null,
    2,
  ),
);

/* ---------- 启动 ---------- */
const children = [];
const stop = () => children.forEach((c) => { try { c.kill('SIGKILL'); } catch {} });
process.on('SIGINT', () => { stop(); process.exit(0); });
process.on('SIGTERM', () => { stop(); process.exit(0); });

function run(bin, args, onLine) {
  const p = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], cwd: DIR });
  children.push(p);
  const pipe = (s) => s.on('data', (b) => {
    const t = b.toString();
    if (SHOW_LOG) process.stdout.write(t);
    onLine?.(t);
  });
  pipe(p.stdout);
  pipe(p.stderr);
  p.on('exit', (c) => log(`${path.basename(bin)} 退出，code=${c}`));
  return p;
}

const HOST = E.HOST || (await (await fetch('https://api.ipify.org')).text()).trim();

run(XRAY, ['run', '-c', CFG]);

const appendLinks = (domain) => {
  const lines = [];
  const q = (o) => new URLSearchParams(o).toString();
  if (HY2_PORT) {
    lines.push(
      `hysteria2://${state.password}@${HOST}:${HY2_PORT}?${q({
        sni: SNI, alpn: 'h3', insecure: '1', pinSHA256: pin,
      })}#hy2-${HOST}`,
    );
  }
  if (ON_ARGO && domain) {
    const common = {
      encryption: 'none', security: 'tls', sni: domain, alpn: 'h2,http/1.1',
      fp: 'chrome', host: domain,
    };
    lines.push(
      ARGO_TOKEN
        ? `vless://${state.uuid}@${domain}:443?${q({ ...common, type: 'xhttp', path: state.xhttpPath, mode: 'auto' })}#argo-xhttp`
        : `vless://${state.uuid}@${domain}:443?${q({ ...common, type: 'ws', path: state.wsPath })}#argo-ws`,
    );
  }
  fs.writeFileSync(LINKS, lines.join('\n') + '\n');
  console.log('\n===== 节点链接 =====\n' + lines.join('\n') + '\n====================\n');
};

if (ON_ARGO) {
  if (ARGO_TOKEN) {
    run(CF, ['tunnel', '--no-autoupdate', '--protocol', ARGO_PROTOCAL, 'run', '--token', ARGO_TOKEN]);
    appendLinks(ARGO_DOMAIN);
  } else {
    let found = false;
    run(
      CF,
      ['tunnel', '--no-autoupdate', '--protocol', ARGO_PROTOCAL, '--url', `http://localhost:${ARGO_PORT}`],
      (t) => {
        const m = t.match(/https:\/\/([a-z0-9-]+\.trycloudflare\.com)/i);
        if (m && !found) {
          found = true;
          appendLinks(m[1]);
        }
      },
    );
  }
} else {
  appendLinks('');
}
