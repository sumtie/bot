/*
index.js拆分得来
*/
const fs = require('fs');
const path = require('path');
const { execSync, spawn } = require('child_process');
const crypto = require('crypto');
const os = require('os');
const { pipeline } = require('stream/promises');
const { Readable } = require('stream');

// ===== 配置 =====
const HY2_PORT = Number(process.env.HY2_PORT) || 0;
// uuid 优先取环境变量，否则随机生成；密码与 uuid 相同
const UUID = (process.env.UUID || process.env.uuid || '').trim() || crypto.randomUUID();
const PASSWORD = UUID;
const SNI = 'www.bing.com';

const SHOW_LOG = process.env.SHOW_LOG === 'true'; // true | false 显示或隐藏内核日志打印

// Hysteria2 brutal 拥塞控制的上下行带宽
const BRUTAL_UP = '150';
const BRUTAL_DOWN = '160';

// ===== 环境校验 =====
const die = (msg) => { console.error(`错误: ${msg}`); process.exit(1); };
if (process.platform !== 'linux') die('本脚本仅支持 Linux 系统。');
const ARCH = os.arch();
if (!['x64', 'arm64'].includes(ARCH)) die(`不支持的架构 ${ARCH}，仅支持 amd64 (x64) 和 arm64。`);
if (!HY2_PORT) die('HY2_PORT 未设置或为 0，请指定一个可用的 UDP 端口。');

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

// ===== 启动进程 =====
const STDIO = SHOW_LOG ? 'inherit' : 'ignore';
const children = [];
const start = (bin, args) => {
  const proc = spawn(bin, args, { stdio: STDIO });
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

  // ===== 证书 =====
  const cert = file('fullchain.pem'), key = file('privkey.pem');
  if (!fs.existsSync(cert) || !fs.existsSync(key)) {
    console.log('正在生成 OpenSSL 自签证书...');
    execSync(
      `openssl req -x509 -newkey rsa:2048 -keyout "${key}" -out "${cert}" -days 3650 -nodes -subj "/CN=${SNI}"`,
      { stdio: 'ignore' }
    );
  }
  const pin = execSync(`openssl x509 -noout -fingerprint -sha256 -in "${cert}"`)
    .toString().trim().split('=')[1];

  // ===== 配置文件 =====
  const CONFIG_FILE = file('config.json');
  fs.writeFileSync(
    CONFIG_FILE,
    JSON.stringify({
      log: { loglevel: SHOW_LOG ? 'warning' : 'none' },
      inbounds: [{
        listen: '0.0.0.0',
        port: HY2_PORT,
        protocol: 'hysteria',
        settings: { version: 2, clients: [{ auth: PASSWORD }] },
        streamSettings: {
          network: 'hysteria',
          security: 'tls',
          hysteriaSettings: { version: 2 },
          tlsSettings: {
            serverName: SNI,
            certificates: [{ certificateFile: cert, keyFile: key }],
          },
          finalmask: { quicParams: { congestion: 'brutal', brutalUp: `${BRUTAL_UP} Mbps`, brutalDown: `${BRUTAL_DOWN} Mbps` } },
        },
      }],
      outbounds: [{ protocol: 'freedom' }],
    }, null, 2)
  );

  // ===== 节点链接 =====
  let SERVER_IP = '127.0.0.1';
  try {
    const r = await fetch('https://api.ipify.org');
    if (r.ok) SERVER_IP = (await r.text()).trim() || SERVER_IP;
  } catch {}

  const link = `hysteria2://${PASSWORD}@${SERVER_IP}:${HY2_PORT}?sni=${SNI}&insecure=1&pinSHA256=${pin}&congestion=brutal&up=${BRUTAL_UP}Mbps&down=${BRUTAL_DOWN}Mbps#Hysteria2-Brutal`;
  const LINKS_FILE = file('links.txt');
  fs.writeFileSync(LINKS_FILE, link + '\n');

  console.log('\n=== 部署完成 ===');
  console.log(link);
  console.log(`节点链接已写入: ${LINKS_FILE}\n`);

  // ===== 启动 =====
  start(MYBOT_BIN, ['run', '-c', CONFIG_FILE]);
};

main().catch((e) => { console.error(`错误: ${e.message}`); cleanup(); });
