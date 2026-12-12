const fs = require('fs');
const path = require('path');
const { execSync, spawn } = require('child_process');
const crypto = require('crypto');
const os = require('os');
const { pipeline } = require('stream/promises');
const { Readable } = require('stream');

// ===== 配置 =====
const int = (v, d) => parseInt(v ?? d, 10) || 0;

// HY2_PORT 默认为 0，不启用 hysteria2 节点，改为其他端口开启节点
const HY2_PORT = int(process.env.HY2_PORT, '0');

// ARGO_TOKEN 有填写开启固定隧道 xhttp 节点，不填写启用临时隧道 ws 节点
const ARGO_PORT = int(process.env.ARGO_PORT, '8080') || 8080;
const ARGO_DOMAIN = process.env.ARGO_DOMAIN || '';
const ARGO_TOKEN = process.env.ARGO_TOKEN || '';

const ON_ARGO = true; // true | false 开启或关闭 argo 隧道节点
const SHOW_LOG = process.env.SHOW_LOG === 'true'; // true | false 显示或隐藏xray、argo终端日志打印

// Hysteria2 brutal 拥塞控制的上下行带宽（全局）
const BRUTAL_UP = '150';
const BRUTAL_DOWN = '160';

const ENABLE_HY2 = HY2_PORT > 0;
const IS_FIXED_ARGO = ON_ARGO && Boolean(ARGO_TOKEN);

// Argo 传输协议: auto | http2 | quic，默认 http2（兼容 ARGO_PROTOCAL 拼写）
const ARGO_PROTOCOL = (() => {
  const p = (process.env.ARGO_PROTOCOL || process.env.ARGO_PROTOCAL || 'http2').trim().toLowerCase();
  if (['auto', 'http2', 'quic'].includes(p)) return p;
  console.log(`警告: 不支持的 ARGO_PROTOCOL=${p}，回退为 http2`);
  return 'http2';
})();

// ===== 环境校验 =====
const die = (msg) => { console.error(`错误: ${msg}`); process.exit(1); };
if (process.platform !== 'linux') die('本脚本仅支持 Linux 系统。');
const ARCH = os.arch();
if (!['x64', 'arm64'].includes(ARCH)) die(`不支持的架构 ${ARCH}，仅支持 amd64 (x64) 和 arm64。`);
if (!ENABLE_HY2 && !ON_ARGO) die('HY2_PORT 为 0 且 ON_ARGO 为 false，无任何可用节点。');

const DIR = path.join(__dirname, '.npm');
fs.mkdirSync(DIR, { recursive: true });
const file = (n) => path.join(DIR, n);

// 流式下载：直接写盘，避免整包进内存
const download = async (url, dest, label) => {
  if (fs.existsSync(dest)) return;
  if (label) console.log(label);
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`下载失败 ${res.status}: ${url}`);
  const tmp = `${dest}.part`;
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmp));
  fs.renameSync(tmp, dest);
  fs.chmodSync(dest, 0o755);
};

// ===== 持久化状态（按需生成）=====
const STATE_FILE = file('state.json');
const SAVED = (() => { try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return {}; } })();
const rand = (n) => crypto.randomBytes(n).toString('hex');

const STATE = {
  ...(ENABLE_HY2 && { PASSWORD: SAVED.PASSWORD || rand(16) }),
  ...(ON_ARGO && {
    UUID: SAVED.UUID || crypto.randomUUID(),
    XHTTP_PATH: SAVED.XHTTP_PATH || rand(8),
    WS_PATH: SAVED.WS_PATH || rand(8),
  }),
};
fs.writeFileSync(STATE_FILE, JSON.stringify(STATE, null, 2));
const { PASSWORD, UUID, XHTTP_PATH, WS_PATH } = STATE;

// ===== 启动进程 =====
const STDIO = SHOW_LOG ? 'inherit' : 'ignore';
const children = [];
const start = (bin, args, stdio = STDIO) => {
  const proc = spawn(bin, args, { stdio });
  children.push(proc);
  return proc;
};

const cleanup = () => { children.forEach((p) => p.kill()); process.exit(); };
process.on('SIGINT', cleanup);
process.on('SIGTERM', cleanup);

const main = async () => {
  // ===== 内核 =====
  const MYBOT_BIN = file('mybot');
  const BIN_NAME = `mybot-linux-${ARCH === 'x64' ? 'amd64' : 'arm64'}`;
  await download(`https://github.com/sumtie/files/releases/download/261109/${BIN_NAME}`, MYBOT_BIN, '正在下载内核...');

  // ===== 证书（仅在启用 hysteria2 时生成）=====
  let HY2_TLS;
  if (ENABLE_HY2) {
    const cert = file('fullchain.pem'), key = file('privkey.pem');
    if (!fs.existsSync(cert) || !fs.existsSync(key)) {
      console.log('正在生成 OpenSSL 自签证书...');
      execSync(
        `openssl req -x509 -newkey rsa:2048 -keyout "${key}" -out "${cert}" -days 3650 -nodes -subj "/CN=bing.com"`,
        { stdio: 'ignore' }
      );
    }
    const pin = execSync(`openssl x509 -noout -fingerprint -sha256 -in "${cert}"`)
      .toString().trim().split('=')[1];
    HY2_TLS = { certificateFile: cert, keyFile: key, pin };
  }

  // ===== Cloudflared =====
  const CF_BIN = file('cloudflared');
  if (ON_ARGO) {
    await download(
      `https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${ARCH === 'x64' ? 'amd64' : 'arm64'}`,
      CF_BIN,
      `ON_ARGO 已开启（${IS_FIXED_ARGO ? '固定' : '临时'}隧道，协议 ${ARGO_PROTOCOL}），正在下载 cloudflared...`
    );
  } else {
    console.log('ON_ARGO 为 false，跳过下载并禁用 Argo 隧道。');
  }

  // ===== 配置文件 =====
  const INBOUNDS = [];

  if (ENABLE_HY2) {
    INBOUNDS.push({
      listen: '0.0.0.0',
      port: HY2_PORT,
      protocol: 'hysteria',
      settings: { version: 2, clients: [{ auth: PASSWORD }] },
      streamSettings: {
        network: 'hysteria',
        security: 'tls',
        hysteriaSettings: { version: 2 },
        tlsSettings: { certificates: [{ certificateFile: HY2_TLS.certificateFile, keyFile: HY2_TLS.keyFile }] },
        finalmask: { quicParams: { congestion: 'brutal', brutalUp: `${BRUTAL_UP} Mbps`, brutalDown: `${BRUTAL_DOWN} Mbps` } },
      },
    });
  }

  if (ON_ARGO) {
    const NET_TYPE = IS_FIXED_ARGO ? 'xhttp' : 'ws';
    INBOUNDS.push({
      listen: '127.0.0.1',
      port: ARGO_PORT,
      protocol: 'vless',
      settings: { clients: [{ id: UUID }], decryption: 'none' },
      streamSettings: {
        network: NET_TYPE,
        [`${NET_TYPE}Settings`]: { path: '/' + (IS_FIXED_ARGO ? XHTTP_PATH : WS_PATH) },
      },
    });
  }

  const CONFIG_FILE = file('config.json');
  fs.writeFileSync(
    CONFIG_FILE,
    JSON.stringify({ log: { loglevel: SHOW_LOG ? 'warning' : 'none' }, inbounds: INBOUNDS, outbounds: [{ protocol: 'freedom' }] }, null, 2)
  );

  // ===== 节点链接 =====
  let SERVER_IP = '127.0.0.1';
  try {
    const r = await fetch('https://api.ipify.org');
    if (r.ok) SERVER_IP = (await r.text()).trim() || SERVER_IP;
  } catch {}

  const buildLinks = (quickDomain) => {
    const links = [];
    if (ENABLE_HY2) {
      links.push(
        `hysteria2://${PASSWORD}@${SERVER_IP}:${HY2_PORT}?sni=bing.com&insecure=1&pinSHA256=${HY2_TLS.pin}&congestion=brutal&up=${BRUTAL_UP}Mbps&down=${BRUTAL_DOWN}Mbps#Hysteria2-Brutal`
      );
    }
    if (ON_ARGO && (IS_FIXED_ARGO || quickDomain)) {
      const host = (IS_FIXED_ARGO ? ARGO_DOMAIN : quickDomain) || 'example.com';
      links.push(
        IS_FIXED_ARGO
          ? `vless://${UUID}@${host}:443?encryption=none&security=tls&sni=${host}&fp=chrome&alpn=h2&type=xhttp&host=${host}&path=%2F${XHTTP_PATH}&mode=auto#XHTTP-Argo`
          : `vless://${UUID}@${host}:443?encryption=none&security=tls&sni=${host}&fp=chrome&alpn=h2&type=ws&host=${host}&path=%2F${WS_PATH}#WS-Argo`
      );
    }
    return links;
  };

  function publish(quickDomain = '') {
    const links = buildLinks(quickDomain);
    if (!links.length) return;
    const LINKS_FILE = file('links.txt');
    fs.writeFileSync(LINKS_FILE, links.join('\n') + '\n');
    console.log('\n=== 部署完成 ===');
    links.forEach((l) => console.log(l));
    console.log(`节点链接已写入: ${LINKS_FILE}\n`);
  }

  // ===== 启动 =====
  start(MYBOT_BIN, ['run', '-c', CONFIG_FILE]);

  if (!ON_ARGO) {
    publish();
  } else if (IS_FIXED_ARGO) {
    start(CF_BIN, ['tunnel', '--no-autoupdate', '--protocol', ARGO_PROTOCOL, 'run', '--token', ARGO_TOKEN]);
    console.log(`Argo 固定隧道已启动，传输协议: ${ARGO_PROTOCOL}`);
    publish();
  } else {
    const argo = start(
      CF_BIN,
      ['tunnel', '--url', `http://127.0.0.1:${ARGO_PORT}`, '--no-autoupdate', '--protocol', ARGO_PROTOCOL],
      ['ignore', 'pipe', 'pipe']
    );
    console.log(`Argo 临时隧道已启动，传输协议: ${ARGO_PROTOCOL}`);
    let found = false;
    const onData = (chunk) => {
      const text = chunk.toString();
      if (SHOW_LOG) process.stdout.write(text);
      const match = !found && text.match(/https:\/\/([a-zA-Z0-9-]+\.trycloudflare\.com)/);
      if (match) { found = true; publish(match[1]); }
    };
    argo.stdout.on('data', onData);
    argo.stderr.on('data', onData);
  }
};

main().catch((e) => { console.error(`错误: ${e.message}`); cleanup(); });
