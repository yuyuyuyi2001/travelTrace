# infra

基础设施模板目录，当前只包含未部署的参考配置。

| 文件 | 用途 | 状态 |
| --- | --- | --- |
| `amap-proxy.nginx.conf.template` | 生产 Nginx 同源高德安全代理模板 | 模板，未部署、未验证 |

本地开发不需要这些模板：`apps/api` 内置固定路径高德代理（仅 loopback、要求配置完整、白名单路径、生产禁用），Vite 开发服务器同源转发 `/api` 与 `/_AMapService`。

Compose、HTTPS 与持久卷在 R04 阶段按实际服务器情况落地，当前不创建空配置。
