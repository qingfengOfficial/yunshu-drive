# 云枢网盘 v1.0.1

v1.0.1 是 v1.0.0 的手机端与文档修正版。

## 修复

- 新增 `一键部署-手机.sh`：Android / Termux 可启动账户版与公共版，自动读取已有端口和令牌，启动前检测端口占用，支持 `status / restart / stop / token`。
- 明确手机端能力边界：Android 可用 Termux 作实验性服务端；iPhone / iPad 不能运行 Node 服务端，只能作为客户端。
- 设备教程补充 Termux 安装、解压、局域网访问、休眠保活、端口冲突和常见问题。
- `docs/功能介绍.md` 与 `docs/设备端配置教程.md` 顶部加入宣传图，Markdown 内直接显示。
- 宣传图改为真实产品界面截图，不再使用 AI 插画。
- 安装包内 `config.json` 复位为空令牌、默认端口 8088 / 8089，不携带测试令牌或测试数据。

## 验证

- 一键部署脚本从压缩包解压后实测：启动、管理员登录、`status`、`restart`、`stop` 均通过。
- `一键部署-手机.sh` 在 Linux 上模拟 Termux 流程验证：自定义端口启动、登录、状态、重启、停止、端口冲突阻断均通过。
- 手机真机 Termux 仍建议按教程逐项确认；不同厂商的省电策略可能影响后台存活。

## 资产

- `yunshu-drive-v1.0.1.zip`
- SHA-256 见 Release 页面与 `PACKAGE_MANIFEST.txt`。
