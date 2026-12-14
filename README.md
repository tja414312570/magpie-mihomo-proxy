# magpie-mihomo-proxy

Magpie 独立 mihomo 代理插件：自带私有内核托管、真实出口 IP 整合、业务连通性检测、Magpie 全局代理联动与 Codex/供应商一号一节点分配。

## 界面预览

### 一号一节点与防撞 IP 分配
![代理分配](assets/preview-assign.png)

### 账号级实时流量与协议监控
![流量监控](assets/preview-traffic.png)

### 订阅整合与真实出口 IP / 连通性核验
![订阅与节点](assets/preview-nodes.png)

## 安装

```powershell
# 从 npm 安装（推荐）
magpie plugin add magpie-mihomo-proxy

# 或从 GitHub 安装
magpie plugin add github:tja414312570/magpie-mihomo-proxy
```

安装后在 Magpie 侧栏 **Plugins → Mihomo 代理** 中打开。

## 核心特性

- **私有内核管理（脱离外部客户端）**：
  - 按优先级自动探测：`手动指定路径` → `MIHOMO_EXE` → `插件私有 bin 目录` → `本机常见 Clash Verge / Clash Party 安装位置`。
  - 未检测到时支持在设置页 **手动指定路径**、**一键从 GitHub 官方 Releases 自动下载**，或按页面提示的官方地址手动下载放置。
- **订阅与分享链接导入**：
  - 支持订阅 URL 拉取（兼容 Clash YAML 与 Base64 订阅）或直接粘贴 Clash YAML / `ss://`、`vmess://`、`vless://`、`trojan://`、`hysteria2://` / `hy2://`、`socks5://`、`http://` 分享链接。
  - 自动过滤广告节点，并在更新订阅时保留仍在绑定中的旧节点（`retired` 保护）。
- **按真实出口 IP 整合 + 业务连通性检测**：
  - 测速时支持跨运营商 HTTPS 探测核验每个节点的真实公网出口 IP，仅按真实出口 IP 将重复多协议节点整合成 `url-test` 组（避免被中转域名或本机 TUN Fake-IP 误合并）。
  - 内置 ChatGPT / Codex、Claude、Antigravity / Gemini 业务连通性检测地址，支持在设置页启用/停用或自由增删自定义地址，精准踢掉假可用节点。
- **Magpie 深度联动（全局代理 + 异常诊断 + 自动故障转移）**：
  - **全局代理联动（默认关闭）**：仅在用户主动开启后，接管 Magpie 全局设置里的 `proxy` / `pluginProxy` / `updateProxy`（走内置 `g_global` 智能择优组）。当核心停止时自动还原，若核心在退出后异常消失，则在插件下次启动时自动还原。**注意：禁用或卸载本插件时不会自动运行清理，请在停用或卸载本插件前先点击页面上的「还原（Restore）」按钮**（否则若已开启全局代理同步，Magpie 将继续指向 `127.0.0.1:18280`，并在独立内核退出后无法联网）。
  - **一号一节点与防撞 IP**：自动分配优先剔除业务不可达节点并严格按独立出口 IP 分配；对 Magpie 额度刷新滞后或目标站不可达的账号支持一键替换与后台自动故障转移。
- **实时流量监控 & 出站网卡锁定**：
  - 基于 mihomo `/connections` WebSocket 的事件驱动实时流监控（页面仅在有流量波动或任务进度时按 0.8s–5s 自适应退避刷新），展示各账号累计上下行流量、实际出站协议、最近连接（区分上传、下载、实时速度）及下级全量连接筛选页。
  - 支持手动指定出站物理网卡（`interface-name`）与独立公共 DNS，避免走入本机其他代理的 TUN 虚拟网卡。

## 本地开发构建

```powershell
node build.mjs
magpie plugin add <path-to-magpie-mihomo-proxy>
```
