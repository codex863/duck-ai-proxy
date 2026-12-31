# duck-ai-proxy

把 duck.ai 反代到自己域名下的零依赖 Node 代理。

- `GET /healthz` 健康检查
- 其余所有路径/接口转发到 `https://duck.ai`，并改写 HTML/JS/CSS 里的域名、去掉 CSP / X-Frame-Options，让页面在代理域名下同源工作。

部署：Railway 指向本仓库即可，自动识别 Dockerfile。
