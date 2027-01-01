提示词

```
编写nodejs代码index.js

fetch 流式下载 https://github.com/cfal/shoes

fetch 流式下载 cloudflared 最新版，防止OOM

部署在nodejs主机上，只考虑linux系统amd64和arm64。

UUID 为空字符串时随机生成

ARGO_TOKEN有填写就启用固定隧道vless+ws节点，没有填写就启用vless+ws临时隧道节点。

ARGO_PORT 默认 8080，ARGO_DOMAIN 默认为空字符串，ARGO_PROTOCAL 默认为 http2

节点协议链接编码成base64输出到终端并写到 res.txt

简洁代码
```