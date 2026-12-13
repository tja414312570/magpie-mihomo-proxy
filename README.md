# magpie-mihomo-proxy

Magpie 自定义代理插件：完全脱离外部 Clash 客户端，自主托管 `mihomo` 内核、导入多份订阅/分享链接，并通过单端口共享网关为 Codex 等供应商实现「一号一节点」代理分配。

## 核心特性

- **私有托管内核**：
  - 自动按优先级探测：`手动指定路径` → `MIHOMO_EXE` → `插件私有 bin 目录` → `本机常见 Clash Verge / Clash Party 安装位置`。
  - 未检测到或需切换版本时，可在页面内**手动指定路径**、**一键从 GitHub 官方 Releases 自动下载**，或按页面展示的**官方下载地址与目标目录**手动下载放置。
- **订阅与节点导入**：
  - 支持订阅 URL 拉取（Clash YAML / Base64 编码订阅或分享链接）。
  - 支持直接粘贴 Clash YAML 或 `ss://`、`vmess://`、`vless://`、`trojan://`、`hysteria2://` / `hy2://`、`socks5://`、`http://` 分享链接。
  - 订阅刷新时自动保留仍在绑定中的旧节点（`retired` 保护），避免已有账号意外断线或串节点。
- **单端口共享网关**：
  - 仅在 `127.0.0.1` 启动 1 个独立 `mixed` 网关端口，通过 `http://u-<nodeId>:<password>@127.0.0.1:<port>` + `IN-USER` 规则精确路由到对应节点，末尾 `MATCH,REJECT` 兜底防止静默直连。
  - Windows 上自动探测物理网卡并配置 `interface-name` 与独立公共 DNS，避免与本机其他 Clash 客户端的 TUN 模式冲突。
- **一号一节点**：
  - 直接写入 Magpie 的 `providers.json`（支持整供应商代理与按账号 `accountProxies`），支持一键「自动分配不同节点」与「还原」。

## 构建与安装

```powershell
node build.mjs
magpie plugin add D:\git\magpie-mihomo-proxy
```
