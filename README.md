<p align="center">
  <img src="docs/assets/yunshu-promo-real.png" alt="云枢网盘 · 双版本私有云盘" width="100%">
</p>

<h1 align="center">云枢网盘 · Yunshu Drive</h1>

<p align="center">开箱即用的双版本私有云盘 · Node.js 零依赖 · 一键部署</p>

<p align="center">
  <img src="https://img.shields.io/badge/version-v1.0.1-2f6f5e?style=flat-square" alt="version">
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A5%2018-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js">
  <img src="https://img.shields.io/badge/dependencies-0-6b7280?style=flat-square" alt="zero dependencies">
  <a href="https://github.com/qingfengOfficial/yunshu-drive/releases"><img src="https://img.shields.io/github/v/release/qingfengOfficial/yunshu-drive?style=flat-square&label=release" alt="release"></a>
</p>

<p align="center">
  <a href="#两种版本">两种版本</a> ·
  <a href="#核心能力">核心能力</a> ·
  <a href="#界面">界面</a> ·
  <a href="#一键启动">一键启动</a> ·
  <a href="#文档">文档</a>
</p>

> 同一套 `server.js` + `index.html`，拆成「账户空间版」和「公共投递版」：前者给需要登录、隔离、配额和权限的空间；后者给临时收文件、活动投稿和内网中转。

## 两种版本

| | 账户空间版 | 公共投递版 |
|---|---|---|
| 登录 | 必须登录 | 匿名，无需账号 |
| 空间 | 管理员 / 成员独立空间 | 单一公共空间 |
| 后台 / 导出 / WebDAV | 支持 | 不开放 |
| 默认端口 | `8088` | `8089` |
| 默认数据目录 | `./data` | `./data-public` |

两个版本必须使用不同的 `dataDir`，不要把数据目录指向同一个位置。

## 最新 · E48 个人主界面

- 账户版侧栏新增个人档案卡：头像首字母、账户名、角色、空间用量和文件数。
- 点击头像或档案卡打开个人中心：登录邮箱、空间类型、已用 / 配额 / 百分比，以及文件、文件夹、回收站统计。
- 管理员直达「后台总览」，成员直达「账户安全与设备管理」；同时提供存储分析和偏好设置。
- 390px 使用底部抽屉，按钮保持 40px 触控高度；公共投递版不注入个人中心。

## 核心能力

| 模块 | 能力 |
|---|---|
| 文件与空间 | 管理员 / 成员独立空间，配额、文件数、版本历史分别计算；回收站支持预览可清理数量并立即清理。 |
| 搜索 3.1 | 名称 / 路径 / 文本内容统一检索，作用域跟随当前视图；内容摘要、路径命中折叠、分页加载、真实总数和搜索词 URL 恢复。 |
| 分享与投递 | 文件分享、投递链接、访问上限、提取码、后台分享总览与强制下线。 |
| 传输 | 上传暂停 / 继续 / 取消、刷新恢复、服务端确认速率、断点续传与 Range 下载。 |
| WebDAV | 账户版可挂载为本地磁盘，或给 rclone / Cyberduck 同步；公共版不开放。 |
| 后台 | 成员、配额、回收站、审计、邮件验证码、Turnstile 和安全会话集中管理。 |

## 界面

### 文件管理与搜索

| 文件列表 / 网格 | 搜索 3.1 |
|:---:|:---:|
| ![文件管理：列表、网格、标签与传输队列](docs/assets/showcase-files.png) | ![搜索 3.1：名称、路径、正文统一检索](docs/assets/showcase-search.png) |
| 账户空间的文件列表、网格视图、标签筛选和传输队列。 | 名称 / 路径 / 正文统一检索；内容摘要、路径命中折叠和分页加载。 |

### 后台与移动端

| 后台管理 | 390px 移动端 |
|:---:|:---:|
| ![后台管理：存储、成员、回收站与分享治理](docs/assets/showcase-admin.png) | ![移动端：文件列表与底部导航](docs/assets/showcase-mobile.png) |
| 存储用量、成员账户、回收站、分享与安全会话集中管理。 | 手机文件列表、搜索、上传和底部导航。 |

### 公共投递版

![公共投递版：匿名上传、下载与公共空间](docs/assets/showcase-public.png)

无需账号即可上传、下载和整理公共空间；不开放后台、导出和 WebDAV。

## 架构

```mermaid
flowchart LR
  U[浏览器 / WebDAV 客户端] --> A[账户空间版 :8088]
  U --> P[公共投递版 :8089]
  A --> D[(data/)]
  P --> E[(data-public/)]
  A --> S[server.js + index.html]
  P --> S
```

同一套前端和后端代码，两个进程使用不同配置和独立数据目录。账户版负责认证、成员隔离、配额、分享和后台；公共版只保留匿名上传、下载和公共空间。

## 一键启动

从 GitHub Release 下载 `yunshu-drive-v1.0.1.zip`，解压后运行：

```bash
unzip yunshu-drive-v1.0.1.zip
cd 云枢网盘-双版本
bash 一键部署.sh
```

默认地址：

- 账户空间版：`http://127.0.0.1:8088/`
- 公共投递版：`http://127.0.0.1:8089/`

管理员账号为 `admin`，访问令牌会自动生成并打印，同时写入权限 `0600` 的 `运行信息.txt`。

端口被占用时：

```bash
bash 一键部署.sh --account-port 8098 --public-port 8099
```

root + systemd 环境可安装为开机自启：

```bash
sudo bash 一键部署.sh --systemd
```

日常管理：

```bash
bash 一键部署.sh status
bash 一键部署.sh restart
bash 一键部署.sh stop
bash 一键部署.sh token
```

## 已验证

- E44 回收站：**22/22**
- E43 分享 / 投递 / 后台分享：**24/24**
- E42 空间完整性 / 配额预留：**21/21**
- E41 个人空间与配置：**28/28**
- E40 邮件验证码与配置：**22/22**
- E39 公共版与账户版隔离：**24/24**
- 一键部署已从最终压缩包解压实测：启动、管理员登录、状态、重启、停止均通过。
- `一键部署-手机.sh` 已在 Linux 上模拟验证：启动、登录、`status`、`restart`、`stop`、端口复用均通过；Android Termux 仍需按教程在真机验证。

## 边界

- 对外发布请放在 HTTPS 反向代理之后；不要直接裸奔。
- 公共投递版是匿名空间：拿到地址的人可以上传、重命名、删除公共文件，不要放敏感资料。
- 真实 Resend 发信、ChmlFrp 隧道速度、物理磁盘租户隔离尚未在发布包中验证。
- 应用层空间隔离不等于磁盘加密；管理员仍拥有服务器文件系统权限。

## 文档

- [功能介绍](docs/功能介绍.md)
- [不同设备端配置教程](docs/设备端配置教程.md)
- [E48 个人主界面](docs/releases/E48个人主界面.md)
- [E44 回收站生命周期](docs/releases/E44回收站生命周期与运维清理.md)
- [E43 分享访问上限与传输恢复](docs/releases/E43分享访问上限与传输恢复.md)
- [v1.0.1 发布说明](docs/RELEASE_v1.0.1.md)
- [更新日志](CHANGELOG.md)
