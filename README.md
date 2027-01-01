reference:
- https://github.com/eishare/Node.js
- https://github.com/eooce

Thank eishare and eooce

js obfuscator: https://obfuscator.io/legacy-playground

find something: https://freehosts.eu/hosts

部署说明:
```
部署条件: 平台开放至少一个支持 tcp / udp 连接的端口时可以开启 anytls / hysteria2 / tuic 节点，否则只能走 argo 隧道打通

隧道是部署在平台上的 cloudflared 二进制主动通过 7844 端口(平台机器本地端口，非公开外部端口)访问外部CF边缘建立连接

注意：临时隧道域名不支持xhttp

部分平台开隧道会炸内存，即OOM，能否开隧道，需要测试开了隧道后，下载 Ubuntu iso，然后观察运行内存和cpu情况。

```
