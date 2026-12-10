const fs = require('fs');
const path = require('path');
const { execSync, spawn } = require('child_process');
const crypto = require('crypto');
const os = require('os');

const argoPort = process.env.ARGO_PORT || 8080;
const argoDomain = process.env.ARGO_DOMAIN || '';
const argoToken = process.env.ARGO_TOKEN || '';
const isFixedArgo = Boolean(argoToken);
const enableLog = process.env.ENABLE_LOG === 'true'; // true | false

// Argo 传输协议，默认 http2
const ALLOWED_ARGO_PROTOCOLS = ['http2', 'quic', 'auto'];
const argoProtocol = (process.env.ARGO_PROTOCOL || 'http2').trim().toLowerCase();
if (!ALLOWED_ARGO_PROTOCOLS.includes(argoProtocol)) {
  console.error(
    `错误: 不支持的 ARGO_PROTOCOL "${argoProtocol}"，可选值: ${ALLOWED_ARGO_PROTOCOLS.join(' | ')}`
  );
  process.exit(1);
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
  uuid: saved.uuid || crypto.randomUUID(),
  xhttpPath: saved.xhttpPath || crypto.randomBytes(8).toString('hex'),
  wsPath: saved.wsPath || crypto.randomBytes(8).toString('hex'),
};
fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
const { uuid, xhttpPath, wsPath } = state;

// 内核
const mybotBin = path.join(npmDir, 'mybot');
const binName = arch === 'x64' ? 'mybot-linux-amd64' : 'mybot-linux-arm64';
downloadBin(
  `https://github.com/sumtie/files/releases/download/261109/${binName}`,
  mybotBin,
  '正在下载内核...'
);

// Cloudflared
const cloudflaredBin = path.join(npmDir, 'cloudflared');
const cfArch = arch === 'x64' ? 'amd64' : 'arm64';
downloadBin(
  `https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${cfArch}`,
  cloudflaredBin,
  isFixedArgo
    ? '正在下载 cloudflared（固定隧道）...'
    : '正在下载 cloudflared（临时隧道）...'
);

// 配置文件
const netType = isFixedArgo ? 'xhttp' : 'ws';
const netPath = '/' + (isFixedArgo ? xhttpPath : wsPath);
const inbounds = [
  {
    listen: '127.0.0.1',
    port: argoPort,
    protocol: 'vless',
    settings: { clients: [{ id: uuid }], decryption: 'none' },
    streamSettings: {
      network: netType,
      [`${netType}Settings`]: { path: netPath },
    },
  },
];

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
const buildArgoLink = (domain) => {
  const host = domain || argoDomain || 'example.com';
  return isFixedArgo
    ? `vless://${uuid}@${host}:443?encryption=none&security=tls&sni=${host}&type=xhttp&host=${host}&path=%2F${xhttpPath}&mode=auto#XHTTP-Argo`
    : `vless://${uuid}@${host}:443?encryption=none&security=tls&sni=${host}&type=ws&host=${host}&path=%2F${wsPath}#WS-Argo`;
};

function writeAndPrintLinks(quickTunnelDomain = '') {
  const host = isFixedArgo ? argoDomain : quickTunnelDomain;
  if (!host) return;
  const links = [buildArgoLink(host)];
  const linksFile = path.join(npmDir, 'links.txt');
  fs.writeFileSync(linksFile, links.join('\n') + '\n');
  console.log('\n=== 部署完成 ===');
  console.log(`Argo 协议: ${argoProtocol}`);
  links.forEach((l) => console.log(l));
  console.log(`节点链接已写入: ${linksFile}\n`);
}

// 启动进程
const stdioMode = enableLog ? 'inherit' : 'ignore';
const mybotProcess = spawn(mybotBin, ['run', '-c', configFile], { stdio: stdioMode });

let argoProcess = null;
if (isFixedArgo) {
  argoProcess = spawn(
    cloudflaredBin,
    ['tunnel', '--no-autoupdate', '--protocol', argoProtocol, 'run', '--token', argoToken],
    { stdio: stdioMode }
  );
  writeAndPrintLinks();
} else {
  argoProcess = spawn(
    cloudflaredBin,
    [
      'tunnel',
      '--url', `http://127.0.0.1:${argoPort}`,
      '--no-autoupdate',
      '--protocol', argoProtocol,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );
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
