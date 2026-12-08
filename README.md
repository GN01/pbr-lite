# pbr-lite

> 面向 OpenWrt（fw4 / nftables）的轻量策略路由：将「指定内网设备访问境外 IP」的流量打上 fwmark，
> 经独立路由表转发至同 LAN 旁路由（dae / clash 等）；国内 IP 与内网保留段直连并吃满硬件加速。

```
                        ┌─────────────────────────────────────────┐
  192.168.0.2 ──┐       │  OpenWrt (pbr-lite)                     │
  192.168.0.20 ─┼──►    │                                         │
  其他设备 ─────┘       │  mangle_prerouting: iifname br-lan jump │
                        │    └─► pbrlite_prerouting:              │
                        │        ├─ 非分流设备 → return (O(1))    │
                        │        ├─ ct mark 命中 → 复用标记返回   │
                        │        ├─ 命中 @pbrlite_direct → 直连   │
                        │        └─ 未命中 → 打 meta+ct mark      │
                        │                                         │
                        │  ip rule 28000: fwmark ─────────────────┼──► table 250 ──► 旁路由 192.168.0.253
                        │  其余流量 (直连 / 旁路由WAN出站) ───────┼──► 主表 ──► WAN 满血硬件加速
                        └─────────────────────────────────────────┘
```

## 为什么不用 pbr

传统 [pbr](https://github.com/openwrt/packages/tree/master/net/pbr) 将 CIDR 逐行拼接为 nft 规则，列表上万后装载缓慢；pbr-lite 生成单个 `nft set` include 文件由 `fw4 reload` 一次性批量插入：

| | pbr 1.2.2 | pbr 1.2.4 (ucode) | **pbr-lite** |
|---|---|---|---|
| 规则装载耗时 | ~90s | 210s | **< 1s** |
| reload 期间有无断档窗口 | 有 | 有 | **无（单事务换文件）** |
| 内容无变化时 | 仍全量重算 | 仍全量重算 | **0 秒跳过 reload** |

## 核心特性

- **正向直连集合 + 双态 `ct mark` 快路径**：合并「中国 IP + 14 个保留段 + 直连白名单」为 ~4,400 条无重叠集合 `pbrlite_direct`（较补集方案缩减 60%）；源地址全为单 IP 时自动使用 O(1) 哈希；代理流与未卸载国内 UDP/短连接均走 `ct mark` 快路径，**每条连接一生仅查 1 次大集合**。
- **硬件加速友好（PPE / NSS / HWNAT / SFE）**：`route.bypass_offload`（默认开）仅跳过同 LAN 单臂策略流的 flowtable 卸载，国内直连与旁路由 WAN 出站仍满血硬加速。
- **单臂拓扑防坑与安全校验**：内置双层源 MAC 循环兜底、上游列表下限/漂移阈值保护、`nft -c` 预检与失败自动回滚；可选绕过主路由 DNS 劫持（`lan.bypass_dns_redirect`）及单臂 ICMP Redirect 卸载（`route.send_redirects`）。
- **零第三方依赖**：内核包纯 shell + awk + nft，卸载 LuCI 界面包不影响分流管线；**能力边界**：仅 IPv4、仅按源 IP 分流、不做域名/透明代理本身。

## 前置条件

- OpenWrt 22.03+ / 23.05+ / 24.10+ / 25.12+（fw4 + nftables）
- 同 LAN 旁路由（需对转发流量做 SNAT 或 tproxy）
- 依赖包：`nftables`、`curl`、`ca-bundle`、`firewall4`、`ip`（`ip-tiny` 或 `ip-full` 均可）

## 安装

### 方式一：直接下载预编译包（推荐）

前往 [Releases](https://github.com/GN01/pbr-lite/releases) 或 [Actions](https://github.com/GN01/pbr-lite/actions/workflows/build.yml) 下载，两个包均为 `PKGARCH:=all`（架构无关）：

- `*.ipk`：OpenWrt 24.10 及以前（`opkg install /tmp/pbr-lite_*_all.ipk /tmp/luci-app-pbr-lite_*_all.ipk`）
- `*.apk`：OpenWrt 25.12 起（`apk add --allow-untrusted /tmp/pbr-lite-*.apk /tmp/luci-app-pbr-lite-*.apk`）

### 方式二：源码编译或直接铺文件

```sh
# 源码编译（放入 openwrt/package/pbr-lite 后）
make menuconfig   # Network → pbr-lite；LuCI → Applications → luci-app-pbr-lite
make package/pbr-lite/compile V=s

# 免编译铺文件（卸载加 --uninstall）
scp -r pbr-lite root@192.168.0.1:/tmp/pbr-lite-src
ssh root@192.168.0.1 'sh /tmp/pbr-lite-src/tools/install.sh'
```

## 快速开始

在 LuCI **服务 → PBR Lite → 分流设置** 中配置（支持旁路由 MAC/接口一键自动探测），或命令行初始化：

```sh
uci set pbr-lite.main.enabled='1'
uci add_list pbr-lite.lan.src_addr='192.168.0.2'
uci set pbr-lite.dae.next_hop='192.168.0.253'
uci set pbr-lite.dae.mac='a4:ae:12:77:5d:de'   # 旁路由 LAN 口 MAC（循环兜底用）
uci commit pbr-lite

/usr/share/pbr-lite/conf-export.sh
/usr/sbin/pbr-lite-update --force
/usr/share/pbr-lite/verify.sh
```

添加每日定时更新：

```sh
echo '17 4 * * * /usr/sbin/pbr-lite-update' >> /etc/crontabs/root
/etc/init.d/cron restart
```

## 常用命令

| 命令 | 用途 |
|---|---|
| `pbr-lite-update [--force\|--no-fetch\|--dry-run\|--rollback [N]]` | 更新/重建/预演/回滚直连集合与规则 |
| `/usr/share/pbr-lite/verify.sh [--fast\|--json]` | 9 组只读自检 |
| `/usr/share/pbr-lite/status.sh [--json]` | 内核运行事实汇总 |
| `/usr/share/pbr-lite/lookup-ip.sh <ip>` | 查询单个 IP 走代理或直连及命中 CIDR |
| `/usr/share/pbr-lite/peer-info.sh <ip>` | 自动探测旁路由出接口与邻居 MAC |
| `/usr/share/pbr-lite/diag.sh [--bundle]` | 生成排障报告或纯文本诊断包 |

## 关键机制与实测

### 1. nft 集合三段式更新
`fw4 reload` 的 `flush table` 不会清空已存在的 `nft set`，而 `add set` 为幂等 no-op，因此 include 必须严格按 `add set` → `flush set` → `add element` 三段式生成，否则新条目会被静默忽略。

### 2. 单臂拓扑与 `send_redirects` 取舍（AN7581 实测）

默认关闭主路由 LAN 口 `send_redirects=0`（规则切换即时生效、跨终端一致、统计准确）。在单臂高吞吐上传场景下，若**旁路由已设 `send_redirects=0` 且已做 SNAT**，可开启 ICMP Redirect 让支持重定向的终端首包后二层直奔旁路由；但实测仅开 `send_redirects=1` 会被 Linux 默认 `redirect_number=9` 截断：

| 主路由配置 | 发出 Redirect | Windows 接管境外 IP | 整轮测速经过主路由流量 |
|---|---|---|---|
| 默认关闭（`send_redirects=0`） | 0 | 0 | 100% 经主路由转发 |
| 仅开 `send_redirects=1`（内核默认 `redirect_number=9`） | 9 条即停 | 仅 6 个 | 90%+ 仍经主路由 |
| 全量放开（`10000 / 0 / 1`） | 57 条 | 28 个（几乎全量） | **仅 146 包 / 102 KB**（99.9%+ 上行绕过） |

**开启全量 Redirect 需接受的取舍（推荐仅在「只允许特定 IP 走分流」而非全 LAN 网段分流的场景下使用）**：
1. **前提严格**：旁路由必须已设 `send_redirects=0` 且开启 SNAT；非分流设备不进策略路由，完全不受影响。
2. **规则切换滞后**：客户端会缓存重定向目标（Windows 可用 `netsh interface ipv4 show destinationcache` 查看，默认 10 分钟滑动空闲超时，网页/长连接未关会持续续期；需立即生效可运行 `delete destinationcache`）。
3. **终端差异与退避调优**：Windows / Linux / macOS 会采纳，PS5 与部分手机（iOS/Android）会忽略并继续走主路由；若分流列表包含较多忽略 Redirect 的移动设备或全网段分流，建议将 `redirect_load` 调为 `2~5`、`redirect_silence` 调为 `200~5120` 启用指数退避，减少无效 ICMP 包。
4. **统计失真**：主路由仅收到首包，概览页的代理计数不再代表真实总流量。

> v2.3.0 起已在 LuCI **高级设置 → 路由层** 正式配置化（`send_redirects` 默认 `0`，关闭自动还原内核默认 `9 / 5 / 5120`；开启后联动显示 `redirect_number=10000`、`redirect_load=0`、`redirect_silence=1`，修改仅重装路由层 **约 1 秒生效**）。

## LuCI 界面

菜单位于 **服务 → PBR Lite**，五个页签自适应浅色 / 暗黑主题：

- **概览**：状态控制栏、4 联实时 KPI（快路径命中率、硬件加速引擎）、一键连通与选路快检、双列详情卡与 3 列折叠自检。
- **分流设置**：常用开关、生效地址、DNS 劫持绕过、直连白名单与旁路由自动探测，保存前自动预估生效半径（路由层 ~1s / 规则重建 3~5s）。
- **高级设置**：打标值（修改需输入 `CONFIRM`）、路由层（`bypass_offload`、`send_redirects` 及联动参数）与 nft 对象路径。
- **规则源**：列表来源、安全阈值校验、立即更新/重建与最多 5 份历史备份一键回滚。
- **诊断**：单个 IP 归属与实际选路查询、内核规则/日志预览及一键下载纯文本诊断包。

![概览](docs/screenshots/overview.png)

![分流设置](docs/screenshots/settings.png)

![规则源](docs/screenshots/source.png)

## 常见排障

优先使用 LuCI **诊断** 页或命令行 `/usr/share/pbr-lite/verify.sh` 定位：

| 现象 | 常见原因 |
|---|---|
| `verify` 报「内核 N 条 != 文件 M 条」 | include 未被 reload 或 fw4 启动失败 |
| 打标计数不涨 | 源地址未加入 `src_addr`；走了 IPv6；开启了 `send_redirects` 或未跳过 offload |
| 兜底计数持续飙升 | 旁路由缺少 SNAT 或将流量原样回弹（少量 40~60 B 为正常连接尾包） |
| 旁路由邻居与配置不一致 | 旁路由更换网卡/MAC，在「分流设置」重新自动探测即可 |
| 某站点选路不符合预期 | 诊断页查该 IP：`verdict` 看规则判定，「实际去向」看 `ip rule` / 表 250 |

更详细的设计取舍、架构细节与踩坑记录见 [`docs/architecture.md`](docs/architecture.md)。

## 许可证

MIT
