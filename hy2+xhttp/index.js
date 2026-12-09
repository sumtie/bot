const fs = require('fs');
const path = require('path');
const { execSync, spawn } = require('child_process');
const crypto = require('crypto');
const os = require('os');

const hy2Port = process.env.HY2_PORT || 8443;
const argoPort = process.env.ARGO_PORT || 8080;
const argoDomain = process.env.ARGO_DOMAIN || '';
const argoToken = process.env.ARGO_TOKEN || '';
const onArgo = true; // true | false
const isFixedArgo = onArgo && Boolean(argoToken);
const enableLog = process.env.ENABLE_LOG === 'true'; // true | false

// Argo 隧道传输协议: auto | http2 | quic，默认 http2
// 同时兼容 ARGO_PROTOCAL 拼写
const ALLOWED_ARGO_PROTOCOLS = ['auto', 'http2', 'quic'];
let argoProtocol = (process.env.ARGO_PROTOCOL || process.env.ARGO_PROTOCAL || 'http2')
  .trim()
  .toLowerCase();
if (!ALLOWED_ARGO_PROTOCOLS.includes(argoProtocol)) {
  console.log(`警告: 不支持的 ARGO_PROTOCOL=${argoProtocol}，回退为 http2`);
  argoProtocol = 'http2';
}

if (process.platform !== 'linux') {
  console.error('错误: 本脚本仅支持 Linux 系统。');
  process.exit(1);
}
const arch = os.arch();
if (arch !== 'x64' && arch !== 'arm64') {
  console.error(`错误: 不支持的架构 ${arch}，仅支持 amd64 (x64) 和 arm64。`);
  process.exit(1);
}

const npmDir = path.join(__dirname, '.npm');
fs.mkdirSync(npmDir, { recursive: true });

const downloadBin = (url, dest, label) => {
  if (fs.existsSync(dest)) return;
  if (label) console.log(label);
  execSync(`curl -L "${url}" -o "${dest}"`, { stdio: 'inherit' });
  execSync(`chmod +x "${dest}"`);
};

// 持久化状态
const stateFile = path.join(npmDir, 'state.json');
let saved = {};
if (fs.existsSync(stateFile)) {
  try { saved = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch {}
}
const state = {
  password: saved.password || crypto.randomBytes(16).toString('hex'),
  uuid: saved.uuid || crypto.randomUUID(),
  xhttpPath: saved.xhttpPath || crypto.randomBytes(8).toString('hex'),
  wsPath: saved.wsPath || crypto.randomBytes(8).toString('hex'),
};
fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
const { password, uuid, xhttpPath, wsPath } = state;

// 内核与证书
const mybotBin = path.join(npmDir, 'mybot');
const binName = arch === 'x64' ? 'mybot-linux-amd64' : 'mybot-linux-arm64';
downloadBin(
  `https://github.com/sumtie/files/releases/download/261109/${binName}`,
  mybotBin,
  '正在下载内核...'
);

const fullchainPath = path.join(npmDir, 'fullchain.pem');
const privkeyPath = path.join(npmDir, 'privkey.pem');
if (!fs.existsSync(fullchainPath) || !fs.existsSync(privkeyPath)) {
  console.log('正在生成 OpenSSL 自签证书...');
  execSync(
    `openssl req -x509 -newkey rsa:2048 -keyout "${privkeyPath}" -out "${fullchainPath}" -days 365 -nodes -subj "/CN=bing.com"`,
    { stdio: 'ignore' }
  );
}
const sha256Pin = execSync(`openssl x509 -noout -fingerprint -sha256 -in "${fullchainPath}"`)
  .toString()
  .trim()
  .split('=')[1];

// Cloudflared
const cloudflaredBin = path.join(npmDir, 'cloudflared');
if (onArgo) {
  const cfArch = arch === 'x64' ? 'amd64' : 'arm64';
  downloadBin(
    `https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${cfArch}`,
    cloudflaredBin,
    isFixedArgo
      ? `ON_ARGO 已开启（固定隧道，协议 ${argoProtocol}），正在下载 cloudflared...`
      : `ON_ARGO 已开启（临时隧道，协议 ${argoProtocol}），正在下载 cloudflared...`
  );
} else {
  console.log('ON_ARGO 为 false，跳过下载并禁用 Argo 隧道。');
}

// 配置文件
const inbounds = [
  {
    listen: '0.0.0.0',
    port: hy2Port,
    protocol: 'hysteria',
    settings: { version: 2, clients: [{ auth: password }] },
    streamSettings: {
      network: 'hysteria',
      security: 'tls',
      hysteriaSettings: { version: 2 },
      tlsSettings: { certificates: [{ certificateFile: fullchainPath, keyFile: privkeyPath }] },
      finalmask: {
        quicParams: { congestion: 'brutal', brutalUp: '160 Mbps', brutalDown: '150 Mbps' },
      },
    },
  },
];

if (onArgo) {
  const netType = isFixedArgo ? 'xhttp' : 'ws';
  const netPath = '/' + (isFixedArgo ? xhttpPath : wsPath);
  inbounds.push({
    listen: '127.0.0.1',
    port: argoPort,
    protocol: 'vless',
    settings: { clients: [{ id: uuid }], decryption: 'none' },
    streamSettings: {
      network: netType,
      [`${netType}Settings`]: { path: netPath },
    },
  });
}

const configFile = path.join(npmDir, 'config.json');
fs.writeFileSync(
  configFile,
  JSON.stringify(
    { log: { loglevel: enableLog ? 'warning' : 'none' }, inbounds, outbounds: [{ protocol: 'freedom' }] },
    null,
    2
  )
);

// 节点生成与输出
let serverIp = '127.0.0.1';
try {
  serverIp = execSync('curl -s https://api.ipify.org').toString().trim() || '127.0.0.1';
} catch {}

const buildHy2Link = () =>
  `hysteria2://${password}@${serverIp}:${hy2Port}?sni=bing.com&insecure=1&pinSHA256=${sha256Pin}&congestion=brutal&up=100Mbps&down=100Mbps#Hysteria2-Brutal`;

const buildArgoLink = (domain) => {
  const host = domain || argoDomain || 'example.com';
  return isFixedArgo
    ? `vless://${uuid}@${host}:443?encryption=none&security=tls&sni=${host}&type=xhttp&host=${host}&path=%2F${xhttpPath}&mode=auto#XHTTP-Argo`
    : `vless://${uuid}@${host}:443?encryption=none&security=tls&sni=${host}&type=ws&host=${host}&path=%2F${wsPath}#WS-Argo`;
};

function writeAndPrintLinks(quickTunnelDomain = '') {
  const links = [buildHy2Link()];
  if (onArgo && (isFixedArgo || quickTunnelDomain)) {
    links.push(buildArgoLink(isFixedArgo ? argoDomain : quickTunnelDomain));
  }
  const linksFile = path.join(npmDir, 'links.txt');
  fs.writeFileSync(linksFile, links.join('\n') + '\n');
  console.log('\n=== 部署完成 ===');
  links.forEach((l) => console.log(l));
  console.log(`节点链接已写入: ${linksFile}\n`);
}

// 启动进程
const stdioMode = enableLog ? 'inherit' : 'ignore';
const mybotProcess = spawn(mybotBin, ['run', '-c', configFile], { stdio: stdioMode });

let argoProcess = null;
if (!onArgo) {
  writeAndPrintLinks();
} else if (isFixedArgo) {
  argoProcess = spawn(
    cloudflaredBin,
    ['tunnel', '--no-autoupdate', '--protocol', argoProtocol, 'run', '--token', argoToken],
    { stdio: stdioMode }
  );
  console.log(`Argo 固定隧道已启动，传输协议: ${argoProtocol}`);
  writeAndPrintLinks();
} else {
  argoProcess = spawn(
    cloudflaredBin,
    ['tunnel', '--url', `http://127.0.0.1:${argoPort}`, '--no-autoupdate', '--protocol', argoProtocol],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );
  console.log(`Argo 临时隧道已启动，传输协议: ${argoProtocol}`);
  let quickDomainFound = false;
  const handleArgoOutput = (chunk) => {
    const text = chunk.toString();
    if (enableLog) process.stdout.write(text);
    const match = !quickDomainFound && text.match(/https:\/\/([a-zA-Z0-9-]+\.trycloudflare\.com)/);
    if (match?.[1]) {
      quickDomainFound = true;
      writeAndPrintLinks(match[1]);
    }
  };
  argoProcess.stdout.on('data', handleArgoOutput);
  argoProcess.stderr.on('data', handleArgoOutput);
}

process.on('SIGINT', () => {
  mybotProcess.kill();
  argoProcess?.kill();
  process.exit();
});
