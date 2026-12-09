#!/bin/bash
# =============================================================================
# 覆盖安装前的检查与备份
#
# 请在已经装过 Hermes Agent（旧版本）的设备上、安装本应用**之前**运行：
#
#   bash preflight-upgrade.sh
#
# 它会：
#   1. 检查旧版本的应用目录、数据目录、运行时、配置是否齐全
#   2. 备份用户数据（config.yaml、.env、state.db、sessions、skills、memories 等）
#   3. 列出新旧版本会用到的端口，检查是否被占用
#   4. 给出覆盖安装后是否需要重新下载运行时的结论
#
# 本脚本只读旧数据 + 写备份目录，不会修改或删除任何现有文件。
# =============================================================================
set -uo pipefail

GREEN=$'\033[0;32m'; YELLOW=$'\033[1;33m'; RED=$'\033[0;31m'; NC=$'\033[0m'
info() { printf '%s[信息]%s %s\n' "$GREEN" "$NC" "$*"; }
warn() { printf '%s[注意]%s %s\n' "$YELLOW" "$NC" "$*"; }
err()  { printf '%s[错误]%s %s\n' "$RED" "$NC" "$*"; }

APP_NAME="hermes-agent"
APP_ROOT="/var/apps/${APP_NAME}"
DATA_ROOT=""
[[ -d "${APP_ROOT}/home" ]] && DATA_ROOT="$(readlink -f "${APP_ROOT}/home")/data"

STAMP="$(date '+%Y%m%d-%H%M%S')"
# 备份目录：优先用调用者指定的，其次当前目录，最后家目录
BACKUP_BASE="${HERMES_BACKUP_DIR:-$(pwd)/hermes-agent-backup}"
BACKUP_DIR="${BACKUP_BASE}/${STAMP}"
mkdir -p "$BACKUP_BASE" 2>/dev/null || {
    BACKUP_BASE="${HOME:-/tmp}/hermes-agent-backup"
    BACKUP_DIR="${BACKUP_BASE}/${STAMP}"
    mkdir -p "$BACKUP_BASE" 2>/dev/null
}

echo "=============================================="
echo " Hermes Agent 覆盖安装前检查"
echo "=============================================="
echo

# ---------------------------------------------------------------------------
# 1. 环境检查
# ---------------------------------------------------------------------------
echo "—— 1. 当前环境 ——"
if [ ! -d "$APP_ROOT" ]; then
    warn "没有检测到已安装的 ${APP_NAME}。如果是全新安装，本脚本无需运行。"
    exit 0
fi

OLD_VERSION="$(sed -n 's/^version[[:space:]]*=[[:space:]]*//p' "${APP_ROOT}/manifest" 2>/dev/null | head -1 | tr -d '\r"')"
OLD_DIST="$(sed -n 's/^distributor[[:space:]]*=[[:space:]]*//p' "${APP_ROOT}/manifest" 2>/dev/null | head -1 | tr -d '\r"')"
info "已安装版本：${OLD_VERSION:-未知}（发布者：${OLD_DIST:-未知}）"
info "数据目录：  ${DATA_ROOT:-未找到}"

if [ -z "$DATA_ROOT" ] || [ ! -d "$DATA_ROOT" ]; then
    warn "找不到数据目录，可能未初始化或已损坏；覆盖安装后需要重新配置。"
fi

# ---------------------------------------------------------------------------
# 2. 运行时检查（决定覆盖安装后要不要重新下载）
# ---------------------------------------------------------------------------
echo
echo "—— 2. 运行时（决定是否需要重新下载 800MB）——"
NEED_RUNTIME_DOWNLOAD=1
if [ -n "$DATA_ROOT" ] && [ -d "$DATA_ROOT" ]; then
    VENV_PY="${DATA_ROOT}/venv/bin/python"
    if [ -x "$VENV_PY" ]; then
        PYVER="$("$VENV_PY" -c 'import sys; print(".".join(map(str, sys.version_info[:3])))' 2>/dev/null)"
        info "已有虚拟环境：Python ${PYVER:-无法执行}"
        if "$VENV_PY" -c 'import sys; sys.exit(0 if sys.version_info[:2] >= (3, 11) else 1)' 2>/dev/null; then
            info "Python 版本符合 Hermes 1.0 要求（>=3.11,<3.15）"
            NEED_RUNTIME_DOWNLOAD=0
        else
            warn "Python 版本低于 3.11，覆盖安装后会重建运行时"
        fi
        if "$VENV_PY" -c 'import hermes_cli, gateway' 2>/dev/null; then
            info "现有依赖可导入，覆盖安装后可直接复用"
        else
            warn "现有依赖导入失败，覆盖安装后可能需重装依赖"
        fi
    else
        warn "没有找到 ${VENV_PY}，覆盖安装后会重新下载运行时"
    fi

    KERNEL_COUNT="$(find "${DATA_ROOT}/packaged-kernels" -maxdepth 4 -name pyproject.toml 2>/dev/null | wc -l)"
    if [ "${KERNEL_COUNT:-0}" -gt 0 ]; then
        info "已有 ${KERNEL_COUNT} 套内核源码，可复用"
    else
        warn "没有找到内核源码，覆盖安装后需要下载（约 110MB）"
    fi

    if [ -f "${DATA_ROOT}/apps" ] || [ -d "${DATA_ROOT}/packaged-kernels" ]; then
        WEBAPP_FOUND="$(find "${DATA_ROOT}" -maxdepth 5 -type d -name dist-webapp -exec test -f '{}/index.html' \; -print 2>/dev/null | head -1)"
        if [ -n "$WEBAPP_FOUND" ]; then
            info "已有 WebApp 前端产物：${WEBAPP_FOUND}"
        else
            warn "没有找到 WebApp 前端产物，覆盖安装后会自动下载（同时会用面板「修复对话界面」兜底）"
        fi
    fi
fi

if [ "$NEED_RUNTIME_DOWNLOAD" -eq 0 ]; then
    echo
    info "结论：覆盖安装后可直接复用现有运行时，不需要重新下载 800MB。"
else
    echo
    warn "结论：覆盖安装后需要重新下载运行时（Python/uv/依赖），首次启动约需 5-15 分钟。"
fi

# ---------------------------------------------------------------------------
# 3. 端口检查
# ---------------------------------------------------------------------------
echo
echo "—— 3. 端口 ——"
check_port() {
    local port="$1" name="$2"
    if command -v ss >/dev/null 2>&1; then
        if ss -tln 2>/dev/null | awk '{print $4}' | grep -qE "[:.]${port}\$"; then
            warn "${name} 端口 ${port} 正在被占用（如果就是当前 Hermes 在用，属于正常）"
            return 0
        fi
    fi
    return 1
}
check_port 8642 "Gateway" || info "Gateway 端口 8642 空闲"
check_port 9119 "Dashboard" || info "Dashboard 端口 9119 空闲"
check_port 9120 "WebApp" || info "WebApp 端口 9120 空闲"
info "本应用与已装版本使用同一组端口，安装后会由系统停止旧版再启动新版。"
info "若端口被其他程序占用，会自动回退到 28642 / 29119 / 29120。"

# ---------------------------------------------------------------------------
# 4. 备份用户数据
# ---------------------------------------------------------------------------
echo
echo "—— 4. 备份用户数据 ——"
if [ -z "$DATA_ROOT" ] || [ ! -d "$DATA_ROOT" ]; then
    warn "数据目录不存在，跳过备份。"
else
    if ! mkdir -p "$BACKUP_DIR" 2>/dev/null; then
        err "无法创建备份目录 ${BACKUP_DIR}"
        echo
        echo "请改用有写权限的位置，例如："
        echo "  HERMES_BACKUP_DIR=/vol1/1000/hermes-backup bash preflight-upgrade.sh"
        echo "或在 NAS 上手动备份整个目录："
        echo "  /vol1/@apphome/hermes-agent/data/"
        exit 1
    fi
    info "备份位置：${BACKUP_DIR}"

    # 只备份业务数据，不备份运行时（venv/python/packaged-kernels 体积大且可重建）
    ITEMS=(config.yaml .env state.db sessions memories skills cron workspace profiles
           SOUL.md AGENTS.md .backup-state)
    SAVED=0
    for item in "${ITEMS[@]}"; do
        src="${DATA_ROOT}/${item}"
        if [ -e "$src" ]; then
            if cp -a "$src" "${BACKUP_DIR}/" 2>/dev/null; then
                SAVED=$((SAVED + 1))
                info "  已备份 ${item}"
            else
                warn "  备份 ${item} 失败（权限不足？）"
            fi
        fi
    done

    if [ "$SAVED" -eq 0 ]; then
        warn "没有可备份的业务数据（可能是全新安装或目录为空）。"
        rmdir "$BACKUP_DIR" 2>/dev/null
    else
        cat > "${BACKUP_DIR}/README.txt" <<EOF
Hermes Agent 覆盖安装前备份
时间：${STAMP}
来源：${DATA_ROOT}
旧版本：${OLD_VERSION}
发布者：${OLD_DIST}

恢复方法：
  1. 在应用中心停止 Hermes Agent
  2. 把本目录下的文件复制回 ${DATA_ROOT}/
  3. 重新启动应用

注意：本备份不含运行时（venv/python/packaged-kernels），
      这些会在应用启动时自动重建或复用。
EOF
        info "共备份 ${SAVED} 项，已写入恢复说明。"
    fi
fi

# ---------------------------------------------------------------------------
# 5. 提示
# ---------------------------------------------------------------------------
echo
echo "=============================================="
echo " 检查完成"
echo "=============================================="
echo
echo "接下来："
echo "  1. 在飞牛应用中心安装新版 hermes-agent-*.fpk（会覆盖旧版）"
echo "  2. 安装时请选择「保留数据」"
echo "  3. 打开应用，确认运行状态；首次启动会复用或重建运行时"
echo "  4. 如需回滚：卸载新版 → 重装旧版 → 用 ${BACKUP_DIR} 恢复数据"
echo
if [ "$NEED_RUNTIME_DOWNLOAD" -eq 0 ]; then
    info "预计覆盖安装耗时：1-3 分钟（复用运行时）"
else
    warn "预计覆盖安装耗时：5-15 分钟（需下载运行时）"
fi
