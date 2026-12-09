# Hermes Agent for fnOS

[![Platform](https://img.shields.io/badge/platform-fnOS%20%7C%20x86__64%20%2B%20aarch64-4b6cf7)](https://developer.fnnas.com/)
[![Hermes](https://img.shields.io/badge/Hermes%20Agent-1.0.0-6c8cff)](https://github.com/NousResearch/hermes-agent/releases/tag/v1.0.0)
[![License](https://img.shields.io/badge/license-MIT-35c884)](LICENSE)

把 [Nous Research 的 Hermes Agent](https://github.com/NousResearch/hermes-agent)（v1.0.0 “Olympus”）打包成**飞牛 fnOS 原生应用**：不依赖 Docker，通过应用中心安装，桌面图标直接打开 Hermes 官方 WebApp。

> 本仓库只负责**打包与集成**，Hermes Agent 本身的版权与许可见上游仓库。上游为 MIT 许可，打包脚本与面板代码同样以 MIT 发布。

---

## 特性

- **原生运行**：应用本体是 Node.js 面板进程（只用内置模块，无需 npm 安装），Python 运行时在应用数据目录内自举，不污染系统、不使用 root。
- **统一网关接入**：注册 `/app/hermes-agent`，复用飞牛登录态，HTTP 与 WebSocket 都能走，**不需要额外开放端口**。
- **对话页就是官方 WebApp**：面板把请求反向代理到 Hermes Gateway，界面与上游一致。
- **运行时按需准备**：安装包很小；首次打开应用时自动下载私有 CPython 3.14 与 uv，并按上游 `pyproject.toml` / `uv.lock` 在应用目录创建虚拟环境安装依赖（带 SHA256 校验，国内镜像优先）。
- **双架构单包**：`platform=all`，x86_64 与 aarch64 通用；运行时按设备架构下载对应 Python。
- **可维护**：面板提供运行状态、一键准备/重试运行时、Gateway 重启、日志查看。

## 目录结构

```
hermes-agent/                 # 仓库根 = FPK 打包目录
├── manifest                  # 应用元数据（appname=hermes-agent）
├── ICON.PNG / ICON_256.PNG   # 包图标 64 / 256
├── config/
│   ├── privilege             # run-as=package，专用用户 hermes-agent-fnos
│   ├── resource              # 声明共享目录 hermes-agent
│   └── runtime.env           # 固定的 Python / uv / 镜像 / SHA256 清单
├── cmd/                      # 生命周期脚本（install/upgrade/uninstall/config/main）
├── wizard/                   # 安装、升级、卸载向导
├── app/
│   ├── ui/                   # 管理面板静态页 + 入口配置（统一网关）
│   └── server/               # 面板服务：Unix Socket、面板 API、反向代理、运行时装管
├── build.sh                  # 本地打包脚本
└── .github/workflows/        # CI：打包并发布 .fpk 到 Release
```

安装后的运行时目录（`TRIM_PKGHOME` = `/vol{n}/@apphome/hermes-agent`）：

```
/apphome/hermes-agent/data/          # 用户数据与私有运行时
├── config.yaml / .env / state.db    # Hermes 自身配置与状态
├── sessions/ memories/ skills/ cron/ workspace/
├── logs/                            # gateway.log、panel.log
└── runtime/                         # 私有运行时（不随备份导出）
    ├── python/                      # CPython 3.14（install_only）
    ├── bin/uv                       # uv 包管理器
    ├── src/                         # Hermes 内核源码
    └── venv/                        # 虚拟环境
```

## 安装

1. 在飞牛应用中心添加第三方源或直接上传 `hermes-agent-<版本>.fpk`。
2. 安装（会自动装好依赖的官方 Node.js v26）。
3. 打开桌面图标，面板会提示准备运行时；首次约需下载 800 MB，进度实时显示。
4. 运行时就绪后点「打开对话」即可使用官方 WebApp；模型与 API Key 在 WebApp 的「设置」里填写。

## 打包

```bash
# 本机安装 fnpack 后（https://developer.fnnas.com/docs/cli/fnpack）
./build.sh          # 生成 dist/hermes-agent-<版本>.fpk（无签名，本地测试用）
./build.sh --sign   # 使用已导入的开发者证书签名
```

推送 `v*` 标签时，GitHub Actions 会自动打包并发布 Release 资产。

## 安全说明

- 面板以专用包用户 `hermes-agent-fnos` 运行，不使用 root。
- 面板只监听应用目录下的 Unix Socket，由飞牛统一网关转发；`/app/hermes-agent` 仅在通过飞牛登录校验后可达。
- Gateway 只监听 `127.0.0.1`，不对局域网暴露。
- 面板会把 `X-Trim-Userid` / `X-Trim-Username` / `X-Trim-Isadmin` 原样转发给 Gateway，便于上游识别当前用户。
