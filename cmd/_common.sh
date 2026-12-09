#!/bin/bash
# =============================================================================
# Hermes Agent for fnOS — 生命周期脚本公共库
# 被 cmd/main、cmd/install_callback、cmd/upgrade_callback 等 source。
#
# 约定：
#   * 所有路径来自 TRIM_* 环境变量，不硬编码卷号。
#   * 应用本体在 ${TRIM_APPDEST}（升级时整体替换），用户数据在 ${TRIM_PKGHOME}/data。
#   * 面板进程由 Node.js 运行（依赖飞牛官方 nodejs_v26），面板负责拉起 Python Gateway。
# =============================================================================

APPNAME="hermes-agent"
GATEWAY_PREFIX="/app/hermes-agent"
SOCKET_NAME="hermes-agent.sock"

# 端口与已装版本保持一致：gateway 8642 / dashboard 9119 / webapp 9120，
# 被占用时面板会回退到 28642 / 29119 / 29120，并记录在 ${TRIM_PKGVAR}/service-ports.json。
GATEWAY_PORT="${GATEWAY_PORT:-8642}"
DASHBOARD_PORT="${DASHBOARD_PORT:-9119}"
WEBAPP_PORT="${WEBAPP_PORT:-9120}"

# 上游 Hermes 内核（通过 GitHub Release 资产固定版本，首启时下载）。
HERMES_UPSTREAM_REPO="NousResearch/hermes-agent"

# 运行时下载源（按顺序尝试）。
PYTHON_MIRROR_PRIMARY="https://registry.npmmirror.com/-/binary/python"
PYTHON_MIRROR_FALLBACK="https://github.com/astral-sh/python-build-standalone/releases/download"
UV_MIRROR_PRIMARY="https://registry.npmmirror.com/-/binary/astral-sh/uv"
PYPI_INDEX_PRIMARY="https://mirrors.aliyun.com/pypi/simple"
PYPI_INDEX_FALLBACK="https://pypi.org/simple"

hlog() {
    local line
    line="$(date '+%Y-%m-%d %H:%M:%S') [${TRIM_APP_STATUS:-MANUAL}] $*"
    echo "$line"
    [ -n "${LOG_FILE:-}" ] && echo "$line" >> "$LOG_FILE"
}

hfail() {
    # 写入用户可见错误（应用中心会展示），同时记录日志。
    hlog "ERROR: $*"
    if [ -n "${TRIM_TEMP_LOGFILE:-}" ]; then
        echo "Hermes Agent：$*" > "$TRIM_TEMP_LOGFILE"
    fi
    exit 1
}

resolve_paths() {
    APP_DIR="${TRIM_APPDEST:?missing TRIM_APPDEST}"
    DATA_DIR="${TRIM_PKGHOME:?missing TRIM_PKGHOME}/data"
    VAR_DIR="${TRIM_PKGVAR:?missing TRIM_PKGVAR}"
    ETC_DIR="${TRIM_PKGETC:?missing TRIM_PKGETC}"
    LOG_FILE="${VAR_DIR}/info.log"
    PID_FILE="${VAR_DIR}/monitor.pid"
    MONITOR_TOKEN_FILE="${VAR_DIR}/monitor.token"
    SOCKET_PATH="${APP_DIR}/${SOCKET_NAME}"
    mkdir -p "$DATA_DIR" "$VAR_DIR" "$ETC_DIR" 2>/dev/null
}

# Node.js 运行时（飞牛官方应用 nodejs_v26）的 bin 目录。
resolve_node_bin() {
    local cand
    for cand in "${TRIM_APPDEST_VOL:+}" /var/apps/nodejs_v26/target/bin /var/apps/nodejs_v24/target/bin; do
        [ -n "$cand" ] || continue
        if [ -x "$cand/node" ]; then
            echo "$cand"
            return 0
        fi
    done
    return 1
}

monitor_running() {
    local pid
    if [ -r "$PID_FILE" ]; then
        pid="$(head -n 1 "$PID_FILE" 2>/dev/null | tr -d '[:space:]')"
        if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
            return 0
        fi
        rm -f "$PID_FILE"
    fi
    return 1
}

socket_ready() {
    [ -S "$SOCKET_PATH" ]
}

# 等待面板 socket 就绪，最多 $2 秒。
wait_socket() {
    local i=0 max="${2:-60}"
    while [ "$i" -lt "$max" ]; do
        socket_ready && return 0
        monitor_running || return 1
        sleep 1
        i=$((i + 1))
    done
    return 1
}

stop_monitor() {
    local pid i=0
    if [ ! -r "$PID_FILE" ]; then
        rm -f "$SOCKET_PATH" 2>/dev/null
        return 0
    fi
    pid="$(head -n 1 "$PID_FILE" 2>/dev/null | tr -d '[:space:]')"
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
        kill -TERM "$pid" 2>/dev/null
        while [ "$i" -lt 20 ] && kill -0 "$pid" 2>/dev/null; do
            sleep 1
            i=$((i + 1))
        done
        if kill -0 "$pid" 2>/dev/null; then
            kill -KILL "$pid" 2>/dev/null
        fi
    fi
    rm -f "$PID_FILE" "$SOCKET_PATH" 2>/dev/null
}

ensure_monitor_token() {
    if [ ! -s "$MONITOR_TOKEN_FILE" ]; then
        (umask 077; head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$MONITOR_TOKEN_FILE")
        chmod 600 "$MONITOR_TOKEN_FILE" 2>/dev/null
    fi
}

# 冻结运行时版本清单（安装包内 version.json），供面板与 CLI 读取。
read_app_version() {
    sed -n 's/^version[[:space:]]*=[[:space:]]*//p' "${APP_DIR}/manifest" 2>/dev/null | head -1 | tr -d '\r"'
}
