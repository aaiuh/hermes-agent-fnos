#!/bin/bash
# =============================================================================
# build.sh — 把本目录打成飞牛 fnOS 原生应用包（.fpk）
#
# 用法：
#   ./build.sh                  # 打包（默认无签名，用于本地安装测试）
#   ./build.sh --nosign         # 同上（CI 显式传入）
#   ./build.sh --sign           # 使用 fnpack 已导入的开发者证书签名
#   ./build.sh --out dist       # 指定输出目录
#
# 环境变量：
#   FNPACK      fnpack 可执行文件路径（默认从 PATH 查找）
#   --kernel <目录>    把该目录打包成 dist/hermes-<ver>-kernel.tar.gz（内核资产），
#                      并把 SHA256/大小写回 config/runtime.env，供面板下载时校验
#   --webapp <目录>    把该目录打包成 dist/hermes-<ver>-webapp.tar.gz（WebApp 前端资产），
#                      同样回写 SHA256/大小
# =============================================================================
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
OUT_DIR="${ROOT}/dist"
SIGN=0
KERNEL_SRC=""
WEBAPP_DIST=""

while [ $# -gt 0 ]; do
    case "$1" in
        --sign) SIGN=1; shift ;;
        --nosign) SIGN=0; shift ;;
        --out) OUT_DIR="${2:?--out 需要目录}"; shift 2 ;;
        --kernel) KERNEL_SRC="${2:?--kernel 需要内核源码目录}"; shift 2 ;;
        --webapp) WEBAPP_DIST="${2:?--webapp 需要前端产物目录}"; shift 2 ;;
        -h|--help) sed -n '2,16p' "$0"; exit 0 ;;
        *) echo "未知参数：$1" >&2; exit 1 ;;
    esac
done

FNPACK="${FNPACK:-$(command -v fnpack || true)}"
[ -n "$FNPACK" ] && [ -x "$FNPACK" ] || { echo "找不到 fnpack，请先安装：https://developer.fnnas.com/docs/cli/fnpack" >&2; exit 1; }

# ---- 1. 基本校验 ------------------------------------------------------------
for f in manifest ICON.PNG ICON_256.PNG config/privilege config/resource app/ui/config cmd/main; do
    [ -f "$ROOT/$f" ] || { echo "缺少必需文件：$f" >&2; exit 1; }
done
python3 - "$ROOT" <<'PY'
import json, sys, pathlib
root = pathlib.Path(sys.argv[1])
for rel in ('config/privilege', 'config/resource', 'app/ui/config',
            'wizard/install', 'wizard/upgrade', 'wizard/uninstall'):
    p = root / rel
    if p.exists():
        json.load(p.open(encoding='utf-8'))
print('配置 JSON 校验通过')
PY
for f in "$ROOT"/cmd/*; do bash -n "$f" || { echo "脚本语法错误：$f" >&2; exit 1; }; done
for f in "$ROOT"/app/server/*.js "$ROOT"/app/server/lib/*.js; do node --check "$f" || { echo "JS 语法错误：$f" >&2; exit 1; }; done
echo "脚本 / JS 语法校验通过"

# ---- 2. 版本与元数据 --------------------------------------------------------
APPNAME="$(sed -n 's/^appname[[:space:]]*=[[:space:]]*//p' "$ROOT/manifest" | head -1 | tr -d '\r"')"
VERSION="$(sed -n 's/^version[[:space:]]*=[[:space:]]*//p' "$ROOT/manifest" | head -1 | tr -d '\r"')"
HERMES_VERSION="$(sed -n 's/^HERMES_VERSION=//p' "$ROOT/config/runtime.env" | head -1)"
echo "打包：${APPNAME} v${VERSION}（Hermes ${HERMES_VERSION}），输出到 ${OUT_DIR}"

# ---- 3. 固定权限 ------------------------------------------------------------
find "$ROOT/app" "$ROOT/cmd" -type d -exec chmod 755 {} +
chmod 755 "$ROOT"/cmd/*
chmod 644 "$ROOT/manifest" "$ROOT/ICON.PNG" "$ROOT/ICON_256.PNG" \
      "$ROOT/config/privilege" "$ROOT/config/resource" "$ROOT/config/runtime.env" \
      "$ROOT/app/ui/config" "$ROOT/app/ui/index.html" "$ROOT/app/ui/app.css" "$ROOT/app/ui/app.js" \
      "$ROOT"/app/server/*.js "$ROOT"/app/server/lib/*.js "$ROOT"/wizard/* 2>/dev/null || true
find "$ROOT/app" -type f -name '*.js' -exec chmod 644 {} +
[ -d "$ROOT/app/bin" ] && chmod 755 "$ROOT"/app/bin/*
find "$ROOT/app" -type f -name '*.png' -exec chmod 644 {} +

# ---- 4. 打包 ----------------------------------------------------------------
mkdir -p "$OUT_DIR"
BUILD_ARGS=(build --directory "$ROOT")
if [ "$SIGN" -eq 0 ]; then
    BUILD_ARGS+=(--nosign)
fi
# fnpack 把产物写到当前工作目录。
(cd "$OUT_DIR" && "$FNPACK" "${BUILD_ARGS[@]}")

PKG="${OUT_DIR}/${APPNAME}.fpk"
[ -f "$PKG" ] || { echo "打包失败：未生成 $PKG" >&2; exit 1; }

# ---- 4b. 内核资产（可选）----------------------------------------------------
if [ -n "$KERNEL_SRC" ]; then
    [ -d "$KERNEL_SRC" ] || { echo "内核源码目录不存在：$KERNEL_SRC" >&2; exit 1; }
    [ -f "$KERNEL_SRC/pyproject.toml" ] || { echo "内核源码目录缺少 pyproject.toml：$KERNEL_SRC" >&2; exit 1; }
    KERNEL_TMP="$(mktemp -d)"
    mkdir -p "${KERNEL_TMP}/hermes-${HERMES_VERSION}"
    tar -C "$KERNEL_SRC" --exclude=.git --exclude=node_modules --exclude=__pycache__ -cf - . \
        | tar -C "${KERNEL_TMP}/hermes-${HERMES_VERSION}" -xf -
    KERNEL_PKG="${OUT_DIR}/hermes-${HERMES_VERSION}-kernel.tar.gz"
    tar -czf "$KERNEL_PKG" -C "$KERNEL_TMP" "hermes-${HERMES_VERSION}"
    rm -rf "$KERNEL_TMP"
    KSHA="$(sha256sum "$KERNEL_PKG" | cut -d ' ' -f 1)"
    KSIZE="$(stat -c %s "$KERNEL_PKG")"
    printf '%s  %s\n' "$KSHA" "$(basename "$KERNEL_PKG")" > "${KERNEL_PKG}.sha256"
    python3 - "$ROOT/config/runtime.env" "$KSHA" "$KSIZE" <<'PYEOF'
import re, sys, pathlib
path, sha, size = sys.argv[1], sys.argv[2], sys.argv[3]
p = pathlib.Path(path)
text = p.read_text(encoding='utf-8')
for key, val in (('HERMES_KERNEL_SHA256', sha), ('HERMES_KERNEL_SIZE', size)):
    if re.search(rf'^{key}=.*$', text, flags=re.M):
        text = re.sub(rf'^{key}=.*$', f'{key}={val}', text, flags=re.M)
    else:
        text = text.rstrip() + f'\n{key}={val}\n'
p.write_text(text, encoding='utf-8')
print(f'内核校验信息已写入 runtime.env：{sha[:12]}… {size} 字节')
PYEOF
    echo "内核资产：${KERNEL_PKG}（$((KSIZE / 1024 / 1024)) MB）"
fi

# ---- 4c. WebApp 前端资产（可选）---------------------------------------------
if [ -n "$WEBAPP_DIST" ]; then
    [ -f "$WEBAPP_DIST/index.html" ] || { echo "WebApp 产物目录缺少 index.html：$WEBAPP_DIST" >&2; exit 1; }
    WEBAPP_TMP="$(mktemp -d)"
    mkdir -p "${WEBAPP_TMP}/webapp"
    tar -C "$WEBAPP_DIST" -cf - . | tar -C "${WEBAPP_TMP}/webapp" -xf -
    WEBAPP_PKG="${OUT_DIR}/hermes-${HERMES_VERSION}-webapp.tar.gz"
    tar -czf "$WEBAPP_PKG" -C "$WEBAPP_TMP" webapp
    rm -rf "$WEBAPP_TMP"
    WSHA="$(sha256sum "$WEBAPP_PKG" | cut -d ' ' -f 1)"
    WSIZE="$(stat -c %s "$WEBAPP_PKG")"
    printf '%s  %s\n' "$WSHA" "$(basename "$WEBAPP_PKG")" > "${WEBAPP_PKG}.sha256"
    python3 - "$ROOT/config/runtime.env" "$WSHA" "$WSIZE" <<'PYEOF2'
import re, sys, pathlib
path, sha, size = sys.argv[1], sys.argv[2], sys.argv[3]
p = pathlib.Path(path)
text = p.read_text(encoding='utf-8')
for key, val in (('HERMES_WEBAPP_SHA256', sha), ('HERMES_WEBAPP_SIZE', size)):
    if re.search(rf'^{key}=.*$', text, flags=re.M):
        text = re.sub(rf'^{key}=.*$', f'{key}={val}', text, flags=re.M)
    else:
        text = text.rstrip() + f'\n{key}={val}\n'
p.write_text(text, encoding='utf-8')
print(f'WebApp 校验信息已写入 runtime.env：{sha[:12]}… {size} 字节')
PYEOF2
    echo "WebApp 资产：${WEBAPP_PKG}（$((WSIZE / 1024)) KB）"
fi

# ---- 5. 产物报告 ------------------------------------------------------------
SIZE="$(stat -c %s "$PKG")"
SHA="$(sha256sum "$PKG" | cut -d ' ' -f 1)"
FINAL="${OUT_DIR}/${APPNAME}-${VERSION}.fpk"
mv -f "$PKG" "$FINAL"
printf '%s  %s\n' "$SHA" "$(basename "$FINAL")" > "${FINAL}.sha256"

echo
echo "=========================================="
echo "  已生成：${FINAL}"
echo "  体积：  $((SIZE / 1024)) KB"
echo "  SHA256：${SHA}"
[ "$SIGN" -eq 0 ] && echo "  注意：当前为无签名包，只能本地安装测试，不能上架。"
echo "=========================================="
