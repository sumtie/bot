reference:
- https://github.com/eishare/Node.js
- https://github.com/eooce

Thank eishare and eooce

js obfuscator: https://obfuscator.io/legacy-playground

混淆选项选择 **Medium**

find something: https://freehosts.eu/hosts

部署说明:
```
部署条件: 平台开放至少一个支持 tcp / udp 连接的端口时可以开启 anytls / hysteria2 / tuic 节点，否则只能走 argo 隧道打通

隧道是部署在平台上的 cloudflared 二进制主动通过 7844 端口(平台机器本地端口，非公开外部端口)访问外部CF边缘建立连接

注意：临时隧道域名不支持xhttp

部分平台开隧道会炸内存，即OOM，能否开隧道，需要测试开了隧道后，下载 Ubuntu iso，然后观察运行内存和cpu情况。

```

代码生成提示词：
```
编写nodejs代码index.js 和 package.json，

fetch 流式下载 https://github.com/SagerNet/sing-box/releases/download/v1.14.10/sing-box-1.14.10-linux-amd64-musl.tar.gz,

fetch 流式下载 cloudflared 最新版，防止OOM

部署在nodejs主机上，只考虑linux系统amd64和arm64。

UUID 为空字符串时随机生成

sni为www.bing.com

部署 tuic 节点，TUIC_PORT默认0不启用，密码截取UUID末尾段

部署 hysteria2 节点，HY2_PORT默认0不启用，密码=UUID

部署anytls节点，端口号可以与hysteria2/tuic共存，密码=UUID

tuic_PORT=HY2_PORT=ANYTLS_PORT=0 时不生成证书

sing-box 自签证书，计算证书指纹（SHA-256），节点协议链接带上证书指纹，格式为这种 AF:57:0F:FF:66:...

ARGO_TOKEN有填写就启用固定隧道vless+ws节点，没有填写就启用vless+ws临时隧道节点。

ON_ARGO为true，要下载cloudflared启用隧道，为false不下载不启用隧道

ARGO_PORT 默认 8080，ARGO_DOMAIN 默认为空字符串，ARGO_PROTOCAL 默认为 http2

节点协议链接存到.npm/links.txt

index.js同目录下创建.npm文件夹，二进制等文件统一放进去

SHOW_LOG 变量为true，sing-box 和 argo 日志正常显示，为false不显示 sing-box 和 argo 日志

以sing-box官方最新文档https://sing-box.sagernet.org/为主，编写代码配置

简洁代码
```
