# Serena MCP Gateway（跨平台 · 一键启动 · 多项目并行）

支持 **Windows / macOS / Linux**，零 npm 依赖，下载即用。内置 OAuth 2.1 + Bearer Token 鉴权代理与 Cloudflare Tunnel，支持单项目、单隧道多项目并行、多终端并行。

---

## 一、安装即用（Windows / macOS / Linux）

```bash
# 全局安装（推荐）
npm i -g serena-mcp-gateway

# 或免安装直接运行
npx serena-mcp-gateway ./proj-a ./proj-b
```

缺少依赖时，`uv` 可通过系统包管理器安装。需要回退到 astral.sh 的远端安装脚本时，显式传入 `--allow-remote-install` 才会执行。需要自动安装 `cloudflared` 时，下载 Cloudflare 2026.11.2 对应平台的发行文件，核对预置 SHA-256 后再安装到 `~/.serena-mcp/bin`。已安装的 `cloudflared` 继续沿用。Windows ARM64 可先手动准备兼容的 `cloudflared`。

### 推荐的本地使用方式

```bash
serena-mcp --no-tunnel ~/projects/my-app
```

传入具体项目目录可使用项目锁定模式；无目录的全局模式允许已授权客户端切换项目。只有远程连接需要 Cloudflare Tunnel。固定令牌请通过环境变量 `MCP_TOKEN` 注入（至少 32 个字符）。未指定时，启动器生成随机令牌并打印一次。

OAuth 客户端需要先注册回调地址，并在授权和换取令牌时提交同一个客户端 ID 和回调地址。回调支持 HTTPS 和本机回环 HTTP，PKCE 必须使用 S256。
---

## 二、常用启动方式

### 1. 全局模式（对话中动态切换项目）
```bash
serena-mcp
# 端点: https://<tunnel>.trycloudflare.com/mcp
```

### 2. 单项目锁定模式
```bash
serena-mcp ~/projects/my-app
# Windows:
serena-mcp D:\Projects\my-app
# 端点: https://<tunnel>.trycloudflare.com/mcp
```

### 3. 多项目并行（方式 A：单命令、单隧道、单 Token）
一次传入多个目录，自动为每个项目并行启动独立 Serena 实例，并通过同一个代理和 Cloudflare Tunnel 按路径分流：
```bash
serena-mcp ~/WebstormProjects/proj-a ~/WebstormProjects/proj-b
```
也可以自定义路由名（使用 `别名=路径`，兼容 Windows 盘符）：
```bash
serena-mcp web=D:\work\frontend api=D:\work\backend
```
终端会自动输出所有项目的专属 MCP 地址（共享同一个 Bearer Token）：
- `https://<tunnel>.trycloudflare.com/p/web/mcp`
- `https://<tunnel>.trycloudflare.com/p/api/mcp`

也可以用 JSON 配置文件批量启动（参考 `projects.example.json`）：
```bash
serena-mcp --config ./projects.json
```

### 4. 多项目并行（方式 B：多终端独立运行）
直接开多个终端分别运行 `serena-mcp <项目A>` 和 `serena-mcp <项目B>` 即可。启动器通过本机端口锁协调同一用户下的并发实例，并跳过已占用的端口。

---

## 三、常用参数

| 参数 | 说明 |
| --- | --- |
| `-c, --config <file.json>` | 从 JSON 加载多项目列表（支持路径数组或 `{"别名": "路径"}`） |
| `-p, --port <port>` | 起始本地端口（默认 `9121`，被占用会自动顺延） |
| `-t, --token <token>` | 指定固定 Bearer Token（至少 32 位；默认每次随机生成） |
| `--context <name>` | 传给 Serena 的 `--context`（默认 `claude-code`） |
| `--serena-ref <ref>` | 默认使用上游 `v2.1.0` 固定 commit SHA（已缓存时跳过远程 `git fetch`），可指定其他 release tag 或完整 40 位 commit SHA |
| `--timeout <sec>` | 等待 Serena 就绪的超时秒数（默认 `300`） |
| `--allow-remote-install` | 允许在需要时下载并执行 astral.sh 的 uv 安装脚本 |
| `--no-tunnel` | 仅启动本地 Serena + OAuth 代理，不启动 `cloudflared` |
| `--tunnel-direct` | 启动 `cloudflared` 时清除代理环境变量（直连模式） |
| `--tunnel-token <token>` | 使用 Cloudflare Named Tunnel Token（建议通过 `CLOUDFLARE_TUNNEL_TOKEN` 环境变量传入，彻底避开临时隧道 429 限流） |
| `--tunnel-url <url>` | 配合 `--tunnel-token` 指定你的公网 `https://` 域名（也可用 `CLOUDFLARE_TUNNEL_URL`） |
| `--setup` | 仅检查并自动安装缺失依赖（`uvx` / `cloudflared`），可结合 `--no-tunnel` 仅检查本地模式依赖 |
| `--no-auto-install` | 缺依赖时仅提示手动命令，不自动安装 |
| `-v, --version` | 查看版本 |
| `-h, --help` | 查看帮助 |

从源码全局安装时，可运行 `./install.sh --no-tunnel` 或 `./install.ps1 --no-tunnel`。安装脚本使用同一套依赖检查，接受 `--no-auto-install` 和 `--allow-remote-install`。

> **VPN / TUN 模式提示**：如果开启了 VPN 的 TUN 模式导致 `cloudflared` 报 `429` 或无法建立隧道，请在 VPN 规则中将 `cloudflared` 进程或 `*.trycloudflare.com`、`*.argotunnel.com` 设为 `DIRECT`（直连），也可使用 `--tunnel-direct`、切换代理节点、`CLOUDFLARE_TUNNEL_TOKEN`（自有 Named Tunnel）或 `serena-mcp --no-tunnel`。

---

## 四、安全考量

- **Token 与授权有效期**：未指定时每次启动随机生成高强度 Bearer Token；OAuth 2.1 强制使用 PKCE（`S256`），Access Token 与动态注册客户端有效期均为 **8 小时**，过期后返回 `401` 触发重新授权。固定令牌请通过环境变量 `MCP_TOKEN`（≥32 字符）传入，Named Tunnel 请使用 `CLOUDFLARE_TUNNEL_TOKEN`，避免暴露在命令行历史或进程列表中。
- **网络与代理隔离**：Serena 与 OAuth 代理均仅监听 `127.0.0.1`；代理转发前会剥离 `authorization`、`cookie`、`cf-*`、`x-forwarded-*`、`forwarded` 等请求头；`/oauth/authorize` 启用 `HttpOnly` + `SameSite=Strict` + 参数绑定 CSRF 校验、CSP、`X-Frame-Options: DENY` 及失败认证限流。
- **最小权限与供应链校验**：开启公网隧道时建议传入具体项目目录（项目锁定模式），避免全局模式暴露本机其他目录；默认固定上游 Serena `v2.1.0` 的 40 位 commit SHA；自动安装 `cloudflared` 强制核对预置 SHA-256，远端 `uv` 安装脚本默认禁用（需显式 `--allow-remote-install`）。
