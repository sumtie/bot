## 提示词：
```
编写index.js，

fetch 流式下载，防止OOM，https://github.com/sumtie/files/releases/download/261109/xray-linux-amd64 | https://github.com/sumtie/files/releases/download/261109/xray-linux-arm64

fetch 流式下载 cloudflared 最新版，防止OOM

部署在nodejs主机上，只考虑linux系统amd64和arm64。

部署 hysteria2 节点(xray本身支持，无需额外下载hysteria二进制)，brutal模式，上行宽带160MB，下行带宽150MB，HY2_PORT默认0不启用，密码随机生成，HY2_PORT为0时不生成证书，sni为www.bing.com

openssl 库自签证书，计算证书sha256，节点协议链接带上SHA256，适配v2rayN

ARGO_TOKEN有填写就启用固定隧道vless+xhttp节点，没有填写就启用vless+ws临时隧道节点。ON_ARGO为true，要下载cloudflared启用隧道，为false不下载不启用隧道，uuid随机生成，ARGO_PORT默认8080，ARGO_DOMAIN默认为空字符串，ARGO_PROTOCAL默认为http2，XHTTPPATH/WSPATH随机生成

密码、uuid、XHTTPPATH/WSPATH存到.npm/state.json里面，重启可复用

节点协议链接存到.npm/links.txt

index.js同目录下创建.npm文件夹，二进制、节点链接等文件统一放进去

按照最新的https://xtls.github.io/文档来写

SHOW_LOG 变量为true，xray和argo日志正常显示，为false不显示xray和argo日志

简洁代码
```

## ai回复：

已运行 52s · 13 个步骤

index.js 已经生成

A few notes to add below the code:

+ HY2_PORT 未设置/0 时不生成证书、不加 hy2 入站
+ brutal 用 finalmask.quicParams（按官方 Hysteria2 示例），160/150 Mbps 是服务器侧上限，客户端也需开 brutal 才会协商
+ ON_ARGO 为 false 时 cloudflared 不下载
+ 链接带 pinSHA256，v2rayN 直接导入

Also mention xray 的 hysteria 入站需要较新版本 core（官方文档字段为 protocol "hysteria" + version 2）。

Also note: if no argo and no hy2, xray has no inbound → still fine.

Mention `.npm/links.txt`, `.npm/state.json`.

Keep response concise.\</think>代码已写入 `index.js`。以下是要点说明。

**实现要点**

+ **流式下载**：`fetch` → `Readable.fromWeb` → `pipeline` 直接写入磁盘临时文件再 `rename`，全程不把二进制读进内存，不会 OOM。
+ **二进制**：xray 用你给的两个地址按 `os.arch()` 选 amd64/arm64；cloudflared 走 GitHub API 取 latest 的 `cloudflared-linux-{arch}`。`ON_ARGO=false` 时完全不下载 cloudflared。
+ **Hysteria2**：按官方 `Xray-examples/Hysteria2/server.jsonc` 的字段写：`protocol: "hysteria"` + `settings.version: 2` + `streamSettings.network: "hysteria"` + `tlsSettings.alpn: ["h3"]` + `finalmask.quicParams.congestion: "brutal"`（`brutalUp 160 mbps` / `brutalDown 150 mbps`，服务器侧上限，客户端也需开 brutal 才会协商）。
+ **证书**：仅 `HY2_PORT != 0` 时用 openssl 生成 P-256 自签证书（CN/SAN = www.bing.com），\`openssl x509 -outform der`后 sha256 → base64 得到`pinSHA256` 写进链接，v2rayN 可直接校验；`HY2_PORT=0\` 时既不生成证书也不加入站。
+ **Argo**：有 `ARGO_TOKEN` → 只起 `vless+xhttp`（`mode: auto`，随机 path）；无 token → 起 `vless+ws` 临时隧道，从 cloudflared 输出里正则抓 `trycloudflare.com` 域名再生成链接；`ARGO_DOMAIN` 仅在固定隧道时作为 Host/SNI 使用。
+ **持久化**：密码、UUID、XHTTP/WSPATH 落在 `.npm/state.json`，重启复用；链接写 `.npm/links.txt`。
+ **SHOW_LOG**：为 true 时 xray 子进程 stdout/stderr 直通，日志级别 info；为 false 时日志级别 none 且不打印。
+ Argo 入站只监听 `127.0.0.1`，由 cloudflared 反代，不直接暴露公网。

**运行**


```bash
ON_ARGO=false HY2_PORT=8443 SHOW_LOG=true node index.js
ARGO_TOKEN=xxxx ARGO_DOMAIN=a.example.com HY2_PORT=8443 node index.js
```

**注意**：hysteria 入站依赖较新的 xray core，2026 年 11 月的那个 release 才带 `hysteria` 协议和 `finalmask`，用旧 core 会报 unknown protocol。证书和端口各取所需，hy2 走 UDP，记得放行防火墙。
