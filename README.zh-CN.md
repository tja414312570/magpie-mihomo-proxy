<div align="center">

<img src="icon.svg" alt="magpie-mihomo-proxy" width="56" height="56" />

# magpie-mihomo-proxy

适用于 **[Magpie](https://github.com/magpie-community)** 的独立 **mihomo** 内核托管插件：提供真实出口 IP 去重整合、供应商一号一节点防撞 IP 分配与账号级实时流量监控。

[English](README.md) · **简体中文**

</div>

---

## 核心特性

- **私有 mihomo 内核托管（Windows）**
  - 按优先级自动探测内核：`手动指定路径` → `MIHOMO_EXE` 环境变量 → `插件私有 bin 目录` → 本机常见 Clash Verge / Clash Party 安装目录。
  - 支持在设置页手动指定路径、一键从 `MetaCubeX/mihomo` GitHub Releases 自动下载（未校验 release checksum），或按指引手动放置。
  - 通过 Windows PowerShell（`Start-Process`）启动独立后台进程并由 15 秒巡检保活，校验进程路径与配置文件后才发送启停信号，避免误伤其他进程。
- **订阅与分享链接导入**
  - 支持订阅 URL 拉取（兼容 Clash YAML 与 Base64 订阅），或直接粘贴 Clash YAML 与 `ss://`、`vmess://`、`vless://`、`trojan://`、`hysteria2://` / `hy2://`、`socks5://`、`http(s)://` 分享链接。
  - 自动过滤广告/信息节点，并在刷新订阅时保留仍在绑定中的旧节点（`retired` 保护）。
- **按真实出口 IP 去重整合 + 业务连通性检测**
  - 测速时通过跨运营商 HTTPS 探测核验每个节点的真实公网出口 IP，仅将真实出口 IP 相同的多协议重复节点整合成 `url-test` 组（避免被中转域名或本机 TUN Fake-IP 误合并）。
  - 内置 `ChatGPT / Codex`、`Claude`、`Antigravity / Gemini` 业务连通性检测，支持在设置页启停或自定义 HTTP(S) 测试地址，精确剔除假可用节点。
- **一号一节点分配、异常诊断与自动故障转移**
  - 支持按账号分别分配独立出口 IP（写入 `providers.json`），实时提示同 IP 冲突，支持一键复测替换异常节点及基于额度滞后的后台自动故障转移。
  - 支持锁定物理出站网卡（`interface-name`）与独立公共 DNS，防止流量误入本机其他代理 TUN 产生串流。
- **事件驱动实时流量监控 & 可选全局代理联动**
  - 基于 mihomo `/connections` WebSocket 推送与 0.8s–5s 自适应 UI 刷新，提供实时网速 / 流量排行双栏（默认折叠 5 条，支持展开全部）与可筛选的全量连接记录子页。
  - 提供可选的 Magpie 全局代理联动（默认关闭）。

---

## 真实生产环境审计摘要

基于实际 20 账号 Codex 池的 Magpie 网关真实运行日志（全量 `10,459` 条 Codex 非探活记录；切换前共享 TUN `47.5h` vs 切换后一号一独立出口 IP `12.1h`）：

| 核心指标 | 使用前 | 使用后 | 真实变化 |
| --- | ---: | ---: | --- |
| 紧邻切换 2 小时单次 `529` 概率 | 81.2% | **44.6%** | **-36.6 个百分点** |
| 紧邻切换 2 小时平均重试次数 / 请求 | 5.55 次 | **1.80 次** | **-67.6%** |
| 用户最终 `200` 成功率（高负载窗口 vs 开启后） | 95.84% | **98.80%** | **+2.96 个百分点** |
| `≥ 10 次` 极端重试雪崩请求数（高负载窗口 vs 开启后） | 45 条（最高 24 次） | **1 条**（最高 11 次） | **-97.8%** |
| 代理与账号侧有效成功率（剔除上游 `529` 与 `499`） | 94.18%（488 次 `401` / 14 次 `429`） | **99.84%**（`0` 次 `401` / `0` 次 `429`） | **+5.66 个百分点** |

> *提示：保持全局代理联动默认关闭，或在开启时把国内直连供应商（如火山方舟等）显式设为「直连」，避免被全局代理带出国。*

👉 **[查看完整真实数据审计报告](docs/BENCHMARK.zh-CN.md)**

---

## 界面预览

### 代理分配（一号一节点与同 IP 检测）
![代理分配](assets/preview-assign.png)

### 流量监控（实时网速与账号排行）
![流量监控](assets/preview-traffic.png)

### 订阅与节点（真实出口 IP 整合与连通性过滤）
![订阅与节点](assets/preview-nodes.png)

### 核心与联动设置
![核心与联动设置](assets/preview-settings.png)

---

## 安装与快速上手

```powershell
# 从 npm 安装（推荐）
magpie plugin add magpie-mihomo-proxy

# 或从 GitHub 安装
magpie plugin add github:tja414312570/magpie-mihomo-proxy
```

安装完成后在 Magpie 侧栏打开 **插件 → Mihomo 代理**：

1. **配置内核**：进入右上角 **设置**，确认已自动探测到 mihomo 内核（或手动指定路径 / 一键自动下载）。
2. **导入并测速**：切换到 **订阅与节点**，点击 **+ 导入订阅** 添加订阅链接或分享链接，再点击 **测速并验 IP**。
3. **分配节点**：在 **代理分配** 页开启 **按账号分配**，点击 **自动分配** 按独立出口 IP 预分配后点击 **应用**。
4. **观测流量**：切换到 **流量监控** 查看各账号实时网速、流量排行与连接明细。

---

## 全局代理联动与还原说明

> [!IMPORTANT]
> 全局代理同步**默认关闭**。仅当你主动开启后，插件才会通过 `magpie settings` 写入 `proxy`（及可选的 `pluginProxy` / `updateProxy`）并保留原始配置快照：
> - 当核心停止时会自动还原；若核心在运行后意外退出，会在下次启动插件时自动还原。
> - **由于 Magpie 插件运行时没有“停用/卸载”回调，如果你开启过全局代理同步，请在停用或移除本插件前先点击页面上的「还原（Restore）」按钮**，否则停止独立内核后 Magpie 仍可能指向 `127.0.0.1:18280` 导致无法联网。

---

## 架构、端口与网络行为说明

| 项目 | 说明 |
| --- | --- |
| **本地监听端口** | `127.0.0.1:18280`（带随机口令的混合代理端口）与 `127.0.0.1:19290`（带随机密钥的 mihomo 控制端口）；若端口被占用则自动顺延并同步更新 `providers.json`。 |
| **插件数据目录** | `~/.config/magpie/mihomo-proxy/`（存放 `store.json`、`restore-snapshot.json`、`traffic.json`、`bin/` 与 `runtime/`）。 |
| **Magpie 读写范围** | 读取 `providers.json`、`logins.json`、`quotas.json`、`limit-notices.json`；向 `providers.json` 写入各供应商的 `proxy` 与 `accountProxies`（JSON 解析失败即中止，不留备份副本）；仅在用户主动开启全局同步时修改 `settings.json`。 |
| **外发网络请求** | 用户添加的订阅地址；手动点击下载时访问 GitHub `MetaCubeX/mihomo` releases；出口 IP 与归属地探测（`icanhazip.com`、`checkip.amazonaws.com`、`whatismyip.akamai.com`、`1.1.1.1`、`api.ipify.org`、`geojs.io`）；业务连通性探测（`chatgpt.com`、`api.anthropic.com`、`generativelanguage.googleapis.com` 或自定义地址）；公共 DNS（`223.5.5.5`、`119.29.29.29`、`8.8.8.8`）。 |

---

## 本地开发构建

```powershell
node build.mjs
magpie plugin add <path-to-magpie-mihomo-proxy>
```

## 开源协议

[MIT](LICENSE)
