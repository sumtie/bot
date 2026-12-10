import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const __dirname = path.dirname(new URL(import.meta.url).pathname);
const WORK_DIR = path.join(__dirname, '.npm');
const STATE_FILE = path.join(WORK_DIR, 'state.json');
const LINKS_FILE = path.join(WORK_DIR, 'links.txt');
const XRAY_CONFIG_FILE = path.join(WORK_DIR, 'config.json');
const CERT_FILE = path.join(WORK_DIR, 'cert.pem');
const KEY_FILE = path.join(WORK_DIR, 'key.pem');

const HY2_PORT = Number(process.env.HY2_PORT || 0);
const ON_ARGO = String(process.env.ON_ARGO ?? 'true').toLowerCase() === 'true';
const ARGO_TOKEN = (process.env.ARGO_TOKEN || '').trim();
const ARGO_PORT = Number(process.env.ARGO_PORT || 8080);
const ARGO_DOMAIN = (process.env.ARGO_DOMAIN || '').trim();
const ARGO_PROTOCAL = (process.env.ARGO_PROTOCAL || 'http2').trim();
const SHOW_LOG = String(process.env.SHOW_LOG ?? 'true').toLowerCase() === 'true';
const SERVER_IP = (process.env.SERVER_IP || '').trim();

function getArch() {
  if (process.platform !== 'linux') {
    throw new Error(`Unsupported platform: ${process.platform}. Only linux is supported.`);
  }
  if (process.arch === 'x64') return 'amd64';
  if (process.arch === 'arm64') return 'arm64';
  throw new Error(`Unsupported arch: ${process.arch}. Only amd64 and arm64 are supported.`);
}

async function streamDownload(url, destPath) {
  const tmpPath = `${destPath}.tmp`;
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) {
    throw new Error(`Failed to download ${url}: HTTP ${res.status}`);
  }
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmpPath));
  fs.renameSync(tmpPath, destPath);
  fs.chmodSync(destPath, 0o755);
}

function loadOrCreateState() {
  let state = {};
  if (fs.existsSync(STATE_FILE)) {
    state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  }
  const updated = {
    password: state.password || crypto.randomBytes(16).toString('hex'),
    uuid: state.uuid || crypto.randomUUID(),
    xhttpPath: state.xhttpPath || `/${crypto.randomBytes(8).toString('hex')}`,
    wsPath: state.wsPath || `/${crypto.randomBytes(8).toString('hex')}`,
  };
  fs.writeFileSync(STATE_FILE, JSON.stringify(updated, null, 2));
  return updated;
}

function ensureCertAndSha256() {
  if (!fs.existsSync(CERT_FILE) || !fs.existsSync(KEY_FILE)) {
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048',
      '-nodes', '-keyout', KEY_FILE, '-out', CERT_FILE,
      '-days', '3650', '-subj', '/CN=bing.com'
    ], { stdio: 'ignore' });
  }
  const pem = fs.readFileSync(CERT_FILE, 'utf8');
  const x509 = new crypto.X509Certificate(pem);
  const sha256Hex = x509.fingerprint256.replace(/:/g, '').toLowerCase();
  return sha256Hex;
}

async function detectPublicIp() {
  if (SERVER_IP) return SERVER_IP;
  for (const url of ['https://api.ipify.org', 'https://ifconfig.me/ip']) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (r.ok) {
        const ip = (await r.text()).trim();
        if (ip) return ip;
      }
    } catch {}
  }
  return '127.0.0.1';
}

function buildXrayConfig(state) {
  const inbounds = [];

  if (HY2_PORT > 0) {
    inbounds.push({
      tag: 'hy2-in',
      listen: '0.0.0.0',
      port: HY2_PORT,
      protocol: 'hysteria',
      settings: {
        version: 2,
        clients: [{ auth: state.password }],
      },
      streamSettings: {
        network: 'hysteria',
        security: 'tls',
        tlsSettings: {
          alpn: ['h3'],
          certificates: [{ certificateFile: CERT_FILE, keyFile: KEY_FILE }],
        },
        hysteriaSettings: {
          version: 2,
          auth: state.password,
          congestion: 'brutal',
        },
        finalmask: {
          quicParams: {
            congestion: 'brutal',
            upMbps: 120 * 8,
            downMbps: 100 * 8,
          },
        },
      },
    });
  }

  if (ON_ARGO) {
    if (ARGO_TOKEN) {
      inbounds.push({
        tag: 'vless-xhttp-in',
        listen: '127.0.0.1',
        port: ARGO_PORT,
        protocol: 'vless',
        settings: {
          clients: [{ id: state.uuid }],
          decryption: 'none',
        },
        streamSettings: {
          network: 'xhttp',
          security: 'none',
          xhttpSettings: {
            path: state.xhttpPath,
            mode: 'auto',
          },
        },
      });
    } else {
      inbounds.push({
        tag: 'vless-ws-in',
        listen: '127.0.0.1',
        port: ARGO_PORT,
        protocol: 'vless',
        settings: {
          clients: [{ id: state.uuid }],
          decryption: 'none',
        },
        streamSettings: {
          network: 'ws',
          security: 'none',
          wsSettings: {
            path: state.wsPath,
          },
        },
      });
    }
  }

  return {
    log: { loglevel: SHOW_LOG ? 'warning' : 'none' },
    inbounds,
    outbounds: [{ protocol: 'freedom', tag: 'direct' }],
  };
}

function startProc(cmd, args, name) {
  const stdio = SHOW_LOG ? ['ignore', 'inherit', 'inherit'] : 'ignore';
  const child = spawn(cmd, args, { stdio });
  child.on('exit', (code) => {
    if (SHOW_LOG) console.log(`[${name}] exited with code ${code}`);
  });
  return child;
}

async function main() {
  fs.mkdirSync(WORK_DIR, { recursive: true });
  const arch = getArch();
  const state = loadOrCreateState();

  const links = [];
  if (HY2_PORT > 0) {
    const sha256Hex = ensureCertAndSha256();
    const ip = await detectPublicIp();
    const hy2Link =
      `hysteria2://${encodeURIComponent(state.password)}@${ip}:${HY2_PORT}` +
      `?sni=bing.com&alpn=h3&pinSHA256=${sha256Hex}&up=120MB&down=100MB#hy2`;
    links.push(hy2Link);
  }

  const xrayBin = path.join(WORK_DIR, 'xray');
  if (!fs.existsSync(xrayBin)) {
    const xrayUrl =
      arch === 'amd64'
        ? 'https://github.com/sumtie/files/releases/download/261109/xray-linux-amd64'
        : 'https://github.com/sumtie/files/releases/download/261109/xray-linux-arm64';
    await streamDownload(xrayUrl, xrayBin);
  }

  const cloudflaredBin = path.join(WORK_DIR, 'cloudflared');
  if (ON_ARGO && !fs.existsSync(cloudflaredBin)) {
    const cfUrl = `https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${arch}`;
    await streamDownload(cfUrl, cloudflaredBin);
  }

  fs.writeFileSync(XRAY_CONFIG_FILE, JSON.stringify(buildXrayConfig(state), null, 2));

  if (ON_ARGO) {
    if (ARGO_TOKEN) {
      const host = ARGO_DOMAIN || 'example.com';
      const xhttpLink =
        `vless://${state.uuid}@${host}:443?encryption=none&security=tls&sni=${host}` +
        `&type=xhttp&host=${host}&path=${encodeURIComponent(state.xhttpPath)}&mode=auto#vless-xhttp-argo`;
      links.push(xhttpLink);
    } else {
      const stdio = SHOW_LOG ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'];
      const cf = spawn(
        cloudflaredBin,
        ['tunnel', '--url', `http://127.0.0.1:${ARGO_PORT}`, '--protocol', ARGO_PROTOCAL, '--no-autoupdate'],
        { stdio }
      );
      let tempArgoHost = '';
      const onData = (buf) => {
        const text = buf.toString();
        if (SHOW_LOG) process.stdout.write(text);
        const match = text.match(/https:\/\/([a-zA-Z0-9-]+\.trycloudflare\.com)/);
        if (match && !tempArgoHost) {
          tempArgoHost = match[1];
          const wsLink =
            `vless://${state.uuid}@${tempArgoHost}:443?encryption=none&security=tls&sni=${tempArgoHost}` +
            `&type=ws&host=${tempArgoHost}&path=${encodeURIComponent(state.wsPath)}#vless-ws-argo`;
          fs.writeFileSync(LINKS_FILE, [...links, wsLink].join('\n') + '\n');
          if (SHOW_LOG) console.log('\n[Argo Temp Domain]', tempArgoHost);
        }
      };
      cf.stdout.on('data', onData);
      cf.stderr.on('data', onData);
    }
  }

  fs.writeFileSync(LINKS_FILE, links.join('\n') + (links.length ? '\n' : ''));
  startProc(xrayBin, ['run', '-c', XRAY_CONFIG_FILE], 'xray');

  if (ON_ARGO && ARGO_TOKEN) {
    startProc(
      cloudflaredBin,
      ['tunnel', '--no-autoupdate', 'run', '--token', ARGO_TOKEN, '--protocol', ARGO_PROTOCAL],
      'cloudflared'
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});