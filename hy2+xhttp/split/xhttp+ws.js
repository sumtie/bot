const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const crypto = require('crypto');
const os = require('os');
const { pipeline } = require('stream/promises');
const { Readable } = require('stream');

// ===== 配置 =====

// ARGO_TOKEN 有填写开启固定隧道 xhttp 节点，不填写启用临时隧道 ws 节点
const ARGO_PORT = Number(process.env.ARGO_PORT) || 8080;
const ARGO_DOMAIN = process.env.ARGO_DOMAIN || '';
const ARGO_TOKEN = process.env.ARGO_TOKEN || '';

const SHOW_LOG = process.env.SHOW_LOG === 'true'; // true | false 显示或隐藏xray、argo终端日志打印

const IS_FIXED_ARGO = Boolean(ARGO_TOKEN);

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

// ===== 持久化状态 =====
const STATE_FILE = file('state.json');
const SAVED = (() => { try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return {}; } })();
const rand = (n) => crypto.randomBytes(n).toString('hex');

const STATE = {
  UUID: SAVED.UUID || crypto.randomUUID(),
  XHTTP_PATH: SAVED.XHTTP_PATH || rand(8),
  WS_PATH: SAVED.WS_PATH || rand(8),
};
fs.writeFileSync(STATE_FILE, JSON.stringify(STATE, null, 2));
const { UUID, XHTTP_PATH, WS_PATH } = STATE;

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

  // ===== Cloudflared =====
  const CF_BIN = file('cloudflared');
  await download(
    `https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${ARCH === 'x64' ? 'amd64' : 'arm64'}`,
    CF_BIN,
    `正在下载 cloudflared（${IS_FIXED_ARGO ? '固定' : '临时'}隧道，协议 ${ARGO_PROTOCOL}）...`
  );

  // ===== 配置文件 =====
  const NET_TYPE = IS_FIXED_ARGO ? 'xhttp' : 'ws';
  const INBOUND = {
    listen: '127.0.0.1',
    port: ARGO_PORT,
    protocol: 'vless',
    settings: { clients: [{ id: UUID }], decryption: 'none' },
    streamSettings: {
      network: NET_TYPE,
      [`${NET_TYPE}Settings`]: { path: '/' + (IS_FIXED_ARGO ? XHTTP_PATH : WS_PATH) },
    },
  };

  const CONFIG_FILE = file('config.json');
  fs.writeFileSync(
    CONFIG_FILE,
    JSON.stringify({ log: { loglevel: SHOW_LOG ? 'warning' : 'none' }, inbounds: [INBOUND], outbounds: [{ protocol: 'freedom' }] }, null, 2)
  );

  // ===== 节点链接 =====
  const buildLink = (quickDomain = '') => {
    const host = (IS_FIXED_ARGO ? ARGO_DOMAIN : quickDomain) || 'example.com';
    return IS_FIXED_ARGO
      ? `vless://${UUID}@${host}:443?encryption=none&security=tls&sni=${host}&fp=chrome&alpn=h2&type=xhttp&host=${host}&path=%2F${XHTTP_PATH}&mode=auto#XHTTP-Argo`
      : `vless://${UUID}@${host}:443?encryption=none&security=tls&sni=${host}&fp=chrome&alpn=h2&type=ws&host=${host}&path=%2F${WS_PATH}#WS-Argo`;
  };

  const publish = (quickDomain = '') => {
    const link = buildLink(quickDomain);
    const LINKS_FILE = file('links.txt');
    fs.writeFileSync(LINKS_FILE, link + '\n');
    console.log('\n=== 部署完成 ===');
    console.log(link);
    console.log(`节点链接已写入: ${LINKS_FILE}\n`);
  };

  // ===== 启动 =====
  start(MYBOT_BIN, ['run', '-c', CONFIG_FILE]);

  if (IS_FIXED_ARGO) {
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
