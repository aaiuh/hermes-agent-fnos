#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""校验 fnOS 应用包（.fpk）的结构是否符合上架要求。

用法：
    python3 build/verify-fpk.py dist/hermes-agent-1.0.0.fpk
    python3 build/verify-fpk.py --list dist/*.fpk      # 只看包内清单
    python3 build/verify-fpk.py --strict xxx.fpk       # 警告也算失败

.fpk 的真实结构是「gzip 压缩的 tar」，里面 app/ 目录会被 fnpack 再压一层
app.tgz（同样 tar.gz）。所以本脚本要拆两层：

    外层 tar.gz
    ├── manifest            应用元数据（key = value）
    ├── ICON.PNG            64x64 PNG
    ├── ICON_256.PNG        256x256 PNG
    ├── cmd/*               生命周期脚本，必须有可执行位
    ├── config/privilege    JSON
    ├── config/resource     JSON
    ├── wizard/*            安装 / 升级 / 卸载向导（JSON）
    └── app.tgz  ──────────┐ 内层 tar.gz
                           ├── server/boot.js
                           ├── server/lib/*.js
                           ├── ui/index.html
                           └── ui/config        JSON

检查项分三档：
    [✗] 错误 —— 直接决定安装能否成功，会让脚本以非 0 退出
    [!] 警告 —— 不阻断，但建议修（--strict 下升级为错误）
    [✓] 通过

只依赖标准库（tarfile / gzip / json / struct），可以在任何装了 Python 3.7+
的机器上直接跑，不需要 fnpack、node 或飞牛环境。
"""

from __future__ import annotations

import argparse
import fnmatch
import gzip
import io
import json
import os
import struct
import sys
import tarfile
import zipfile

# ---------------------------------------------------------------------------
# 终端颜色（管道/重定向时自动关闭，避免日志里出现乱码）
# ---------------------------------------------------------------------------
_COLOR = sys.stdout.isatty() and os.environ.get("NO_COLOR") is None


def _c(text: str, code: str) -> str:
    return f"\033[{code}m{text}\033[0m" if _COLOR else text


def ok(msg: str) -> str:
    return _c("  [✓] ", "32") + msg


def warn(msg: str) -> str:
    return _c("  [!] ", "33") + msg


def bad(msg: str) -> str:
    return _c("  [✗] ", "31") + msg


def title(msg: str) -> str:
    return _c(msg, "1;36")


# ---------------------------------------------------------------------------
# PNG 尺寸：读 IHDR（第一个 chunk），比 PIL 更轻
# ---------------------------------------------------------------------------
PNG_SIG = b"\x89PNG\r\n\x1a\n"


def png_size(data: bytes):
    """返回 (宽, 高)；不是合法 PNG 时返回 None。"""
    if len(data) < 33 or not data.startswith(PNG_SIG):
        return None
    # IHDR 必须紧跟在签名后面：8 字节签名 + 4 字节长度 + 4 字节类型「IHDR」
    if data[12:16] != b"IHDR":
        return None
    width, height = struct.unpack(">II", data[16:24])
    return width, height


# ---------------------------------------------------------------------------
# tar 成员查找工具
# ---------------------------------------------------------------------------
class Bundle:
    """包内一层视图：把 tar 成员按规范化路径建索引，方便按名取。"""

    def __init__(self, tf: tarfile.TarFile, label: str):
        self.tf = tf
        self.label = label
        self.members = {}
        for m in tf.getmembers():
            self.members[normalize(m.name)] = m
        self.names = sorted(self.members)

    def get(self, name: str):
        return self.members.get(normalize(name))

    def exists(self, name: str) -> bool:
        return normalize(name) in self.members

    def read(self, name: str):
        m = self.get(name)
        if m is None or not m.isfile():
            return None
        try:
            f = self.tf.extractfile(m)
            return f.read() if f else None
        except (KeyError, OSError, tarfile.TarError):
            return None

    def glob(self, pattern: str):
        return [n for n in self.names if fnmatch.fnmatch(n, pattern)]


def normalize(name: str) -> str:
    """统一成 `a/b/c` 形式，去掉开头的 ./ 与 /。"""
    n = name.replace("\\", "/")
    while n.startswith("./"):
        n = n[2:]
    return n.strip("/")


# ---------------------------------------------------------------------------
# 校验结果收集
# ---------------------------------------------------------------------------
class Report:
    def __init__(self):
        self.errors = []
        self.warnings = []

    def fail(self, msg: str):
        self.errors.append(msg)
        print(bad(msg))

    def soft(self, msg: str):
        self.warnings.append(msg)
        print(warn(msg))

    def good(self, msg: str):
        print(ok(msg))


def check_json(report: Report, bundle: Bundle, path: str, label: str, required=True):
    """校验一个 JSON 文件：存在 + 能解析 + 是对象或数组。"""
    raw = bundle.read(path)
    if raw is None:
        if required:
            report.fail(f"{label}：缺少 {path}")
        else:
            report.soft(f"{label}：没有 {path}（可选）")
        return None
    try:
        doc = json.loads(raw.decode("utf-8-sig"))
    except UnicodeDecodeError as e:
        report.fail(f"{label}：{path} 不是 UTF-8 编码（{e}）")
        return None
    except json.JSONDecodeError as e:
        report.fail(f"{label}：{path} 不是合法 JSON（第 {e.lineno} 行第 {e.colno} 列：{e.msg}）")
        return None
    if not isinstance(doc, (dict, list)):
        report.fail(f"{label}：{path} 顶层必须是对象或数组，实际是 {type(doc).__name__}")
        return None
    report.good(f"{label}：{path} 是合法 JSON")
    return doc


def parse_manifest(raw: bytes):
    """manifest 是 key = value 的文本，值可能为空，键名右侧空白不敏感。"""
    meta = {}
    dups = []
    for line in raw.decode("utf-8-sig", "replace").splitlines():
        s = line.strip()
        if not s or s.startswith("#") or "=" not in s:
            continue
        k, _, v = s.partition("=")
        k = k.strip()
        if not k:
            continue
        if k in meta:
            dups.append(k)
        # 只去掉首尾空白和包裹的空引号，值内部的原样保留
        meta[k] = v.strip().strip('"')
    return meta, sorted(set(dups))


# ---------------------------------------------------------------------------
# 主体
# ---------------------------------------------------------------------------
def verify(path: str, strict: bool = False, list_only: bool = False) -> int:
    report = Report()

    print(title(f"\n== 校验 {os.path.basename(path)} =="))
    if not os.path.isfile(path):
        print(bad(f"文件不存在：{path}"))
        return 2

    size = os.path.getsize(path)
    print(f"  路径：{path}")
    print(f"  体积：{size} 字节（{size / 1024 / 1024:.2f} MB）" if size >= 1024 * 1024
          else f"  体积：{size} 字节")

    # ---- 1. 打开外层 tar.gz ----
    raw = open(path, "rb").read()
    if not raw.startswith(b"\x1f\x8b"):
        report.fail("不是 gzip 文件：.fpk 必须是 gzip 压缩的 tar（不是 zip，也不是裸 tar）")
        summary(report, strict)
        return 1
    try:
        # 只用内存里的数据，绝不解压到磁盘（避免把别人给的包解到本机）
        outer_tf = tarfile.open(fileobj=io.BytesIO(raw), mode="r:gz")
        outer = Bundle(outer_tf, "outer")
    except (tarfile.TarError, OSError, EOFError) as e:
        report.fail(f"外层不是合法的 tar.gz（{e}）")
        summary(report, strict)
        return 1
    report.good(f"外层是合法的 tar.gz，共 {len(outer.names)} 个成员")

    if list_only:
        for m in sorted(outer_tf.getmembers(), key=lambda x: x.name):
            print(f"    {oct(m.mode)[-4:]} {m.size:>9}  {normalize(m.name)}")
        return 0

    # ---- 2. manifest ----
    manifest_raw = outer.read("manifest")
    meta = {}
    if manifest_raw is None:
        report.fail("缺少 manifest（包内根目录必须有 manifest）")
    else:
        meta, dups = parse_manifest(manifest_raw)
        report.good(f"manifest 存在（{len(meta)} 个键）")
        for key in ("appname", "version", "display_name", "platform"):
            if not meta.get(key):
                report.fail(f"manifest 缺少必填项 {key}")
        if dups:
            report.soft(f"manifest 有重复键（只取第一次出现的值）：{', '.join(dups)}")
        # 一键回显，方便人工核对
        for key in ("appname", "version", "display_name", "platform",
                    "desktop_applaunchname", "install_dep_apps"):
            if meta.get(key):
                print(f"    {key} = {meta[key]}")

    # ---- 3. 图标 ----
    for name, expect in (("ICON.PNG", 64), ("ICON_256.PNG", 256)):
        data = outer.read(name)
        if data is None:
            report.fail(f"缺少图标 {name}")
            continue
        wh = png_size(data)
        if wh is None:
            report.fail(f"{name} 不是合法 PNG（签名或 IHDR 不对）")
            continue
        w, h = wh
        if (w, h) != (expect, expect):
            report.fail(f"{name} 尺寸应为 {expect}x{expect}，实际 {w}x{h}")
        else:
            report.good(f"{name} 是合法 PNG，尺寸 {w}x{h}")

    # ---- 4. cmd/ 脚本 + 可执行位 ----
    cmd_files = [n for n in outer.names if n.startswith("cmd/") and outer.members[n].isfile()]
    if not cmd_files:
        report.fail("缺少 cmd/ 生命周期脚本目录")
    else:
        report.good(f"cmd/ 下有 {len(cmd_files)} 个脚本")
        # main 是应用中心的入口，必须有
        if "cmd/main" not in cmd_files:
            report.fail("cmd/ 里没有 main（应用中心靠它启停应用）")
        for n in cmd_files:
            m = outer.members[n]
            if m.mode & 0o111 == 0:
                report.fail(f"{n} 没有可执行位（当前 {oct(m.mode)[-3:]}，至少要是 755）")
        noexec = [n for n in cmd_files if outer.members[n].mode & 0o111 == 0]
        if not noexec:
            report.good("cmd/ 下所有脚本都有可执行位")
        # 顺手做一次「是不是脚本」的粗检：有内容且不像二进制
        for n in cmd_files:
            body = outer.read(n) or b""
            if b"\x00" in body[:4096]:
                report.soft(f"{n} 看起来是二进制文件，cmd/ 下通常是 shell 脚本")

    # ---- 5. config/ 下的 JSON ----
    priv = check_json(report, outer, "config/privilege", "config")
    check_json(report, outer, "config/resource", "config")
    if isinstance(priv, dict):
        runas = (priv.get("defaults") or {}).get("run-as")
        if runas and runas != "package":
            report.soft(f"config/privilege 的 run-as 是 {runas!r}，第三方应用一般用 'package'")
        for key in ("username", "groupname"):
            val = priv.get(key)
            if key in priv and val and not _valid_unix_name(str(val)):
                report.soft(f"config/privilege 的 {key}={val!r} 不是合法的 Unix 名称")

    # ---- 6. wizard/（可选，但存在就必须是合法 JSON）----
    wizards = [n for n in outer.names if n.startswith("wizard/") and outer.members[n].isfile()]
    for n in wizards:
        check_json(report, outer, n, "wizard")
    if not wizards:
        report.soft("没有 wizard/ 向导文件（可选，但建议提供安装向导）")

    # ---- 7. 内层 app.tgz ----
    inner = None
    app_dir = [n for n in outer.names if n.startswith("app/")]
    app_tgz_raw = outer.read("app.tgz")
    if app_tgz_raw is not None:
        report.good(f"app.tgz 存在（{len(app_tgz_raw)} 字节）")
        inner = open_inner(app_tgz_raw, report, "app.tgz")
    else:
        # 兼容另一种打包形态：app/ 直接铺在外层 tar 里
        if app_dir:
            report.soft("没有 app.tgz，改为直接校验外层 app/ 目录（非 fnpack 标准布局）")
            inner = outer
        else:
            report.fail("既没有 app.tgz，也没有 app/ 目录：包里没有应用本体")

    if inner is not None:
        verify_app(inner, report, launch_name=meta.get("desktop_applaunchname", ""))

    # ---- 8. 总览：未知的顶层条目给个提示 ----
    # 目录条目（如 "cmd"、"config"）本身就算标准条目，只有真正多出来的文件才提示。
    known = {"manifest", "ICON.PNG", "ICON_256.PNG", "app.tgz"}
    known_dirs = ("cmd", "config", "wizard", "app")
    seen_unknown = []
    for n in outer.names:
        m = outer.members[n]
        head, sep, _ = n.partition("/")
        if not sep:
            # 顶层条目：要么是已知文件，要么是已知目录（tar 里可能带目录条目）
            if n in known:
                continue
            if n in known_dirs and m.isdir():
                continue
        else:
            if head in known_dirs:
                continue
        seen_unknown.append(n)
    for n in seen_unknown:
        report.soft(f"包内有非标准条目：{n}")

    return summary(report, strict)


def _valid_unix_name(name: str) -> bool:
    if not name or len(name) > 32:
        return False
    allowed = set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-")
    return all(ch in allowed for ch in name)


def open_inner(data: bytes, report: Report, label: str):
    """打开内层 app.tgz。fnpack 用 tar.gz；这里也兼容 zip，方便手工打包的包。"""
    # tar.gz
    if data.startswith(b"\x1f\x8b"):
        try:
            return Bundle(tarfile.open(fileobj=io.BytesIO(data), mode="r:gz"), label)
        except (tarfile.TarError, OSError, EOFError) as e:
            report.fail(f"{label} 不是合法的 tar.gz（{e}）")
            return None
    # 裸 tar（没压缩）
    try:
        return Bundle(tarfile.open(fileobj=io.BytesIO(data), mode="r:"), label)
    except (tarfile.TarError, OSError, EOFError):
        pass
    # zip
    if data.startswith(b"PK\x03\x04"):
        report.soft(f"{label} 是 zip 而不是 tar.gz（fnpack 打出来的是 tar.gz）")
        try:
            zf = zipfile.ZipFile(io.BytesIO(data))
        except zipfile.BadZipFile as e:
            report.fail(f"{label} 是坏掉的 zip（{e}）")
            return None
        return _ZipBundle(zf, label)
    report.fail(f"{label} 既不是 tar.gz 也不是 zip")
    return None


class _ZipBundle(Bundle):
    """让 zip 也能走同一套按名取文件的逻辑（app.tgz 正常是 tar，只是兜底）。"""

    def __init__(self, zf: zipfile.ZipFile, label: str):
        self.zf = zf
        self.label = label
        self._zipinfo = {normalize(i.filename): i for i in zf.infolist()}

        class _M:
            def __init__(self, info):
                self.name = info.filename
                self.size = info.file_size
                self.mode = (info.external_attr >> 16) or 0o644
                self._is_dir = info.is_dir()

            def isfile(self):
                return not self._is_dir

        self.members = {n: _M(i) for n, i in self._zipinfo.items()}
        self.names = sorted(self.members)

    def read(self, name):
        n = normalize(name)
        if n not in self._zipinfo or self._zipinfo[n].is_dir():
            return None
        try:
            return self.zf.read(self._zipinfo[n])
        except (KeyError, OSError, zipfile.BadZipFile):
            return None


def verify_app(inner: Bundle, report: Report, launch_name: str = ""):
    """校验内层 app/ 的内容：面板服务、前端页面、UI 入口配置。

    launch_name 取自 manifest 的 desktop_applaunchname，用来核对
    ui/config 里确实存在这个入口（对不上时桌面图标会点不开）。
    """

    # server/boot.js —— 应用进程入口
    boot = inner.get("server/boot.js")
    if boot is None or not boot.isfile():
        report.fail("app 内缺少 server/boot.js（应用进程入口）")
    elif boot.size == 0:
        report.fail("server/boot.js 是空文件")
    else:
        report.good(f"server/boot.js 存在（{boot.size} 字节）")
        if boot.mode & 0o444 == 0:
            report.fail("server/boot.js 没有可读权限")

    # server/lib/*.js —— 至少一个模块
    libs = [n for n in inner.names if n.startswith("server/lib/") and n.endswith(".js")]
    if not libs:
        report.fail("app 内缺少 server/lib/*.js（面板模块）")
    else:
        empty = [n for n in libs if (inner.get(n).size or 0) == 0]
        if empty:
            report.fail(f"server/lib 下有空的模块文件：{', '.join(empty)}")
        else:
            report.good(f"server/lib/ 下有 {len(libs)} 个模块：{', '.join(os.path.basename(n) for n in libs)}")
    # 顶层 server/*.js 也一起列出来，便于核对
    extra = [n for n in inner.names if n.startswith("server/") and n.count("/") == 1 and n.endswith(".js")]
    if extra:
        report.good(f"server/ 入口脚本：{', '.join(extra)}")

    # ui/index.html —— 面板首页
    html = inner.get("ui/index.html")
    if html is None or not html.isfile():
        report.fail("app 内缺少 ui/index.html（面板首页）")
    elif html.size == 0:
        report.fail("ui/index.html 是空文件")
    else:
        report.good(f"ui/index.html 存在（{html.size} 字节）")
        head = (inner.read("ui/index.html") or b"")[:2048].lower()
        if b"<html" not in head:
            report.soft("ui/index.html 前 2 KB 里没有 <html 标签，确认是不是真的页面")

    # ui/config —— 桌面入口配置，必须是 JSON
    uicfg = check_json(report, inner, "ui/config", "app")
    if isinstance(uicfg, dict):
        entries = uicfg.get(".url")
        if not isinstance(entries, dict) or not entries:
            report.fail("ui/config 里有 .url 但没有任何入口")
        else:
            report.good(f"ui/config 声明了 {len(entries)} 个入口：{', '.join(sorted(entries))}")
            for key, val in entries.items():
                if not isinstance(val, dict):
                    report.fail(f"ui/config 的 .url.{key} 不是对象")
                    continue
                url = val.get("url")
                if url is not None and not (isinstance(url, str) and url.startswith("/")):
                    report.soft(f"ui/config 的 .url.{key}.url 不是以 / 开头的路径：{url!r}")
            if launch_name:
                if launch_name in entries:
                    report.good(f"manifest 的 desktop_applaunchname={launch_name} 在 ui/config 里存在")
                else:
                    report.fail(f"manifest 声明 desktop_applaunchname={launch_name}，"
                                f"但 ui/config 的 .url 里没有这个键（桌面图标会点不开）")

    # ui 下的静态资源：图片建议随包带上
    images = [n for n in inner.names if n.startswith("ui/images/") and n.lower().endswith(".png")]
    if not images:
        report.soft("ui/images/ 下没有 PNG 图标（桌面图标会退化为纯色块）")
    else:
        report.good(f"ui/images/ 下有 {len(images)} 个图标资源")


def summary(report: Report, strict: bool) -> int:
    errs, warns = report.errors, report.warnings
    failed = bool(errs) or (strict and bool(warns))
    print()
    color = "31" if failed else ("33" if warns else "32")
    head = "校验失败" if failed else ("校验通过（有警告）" if warns else "校验通过")
    print(_c(f"== {head}：{len(errs)} 个错误，{len(warns)} 个警告 ==", f"1;{color}"))
    if errs:
        print("  错误清单：")
        for e in errs:
            print(f"    - {e}")
    return 1 if failed else 0


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(
        description="校验 fnOS 应用包（.fpk）结构：manifest / 图标 / cmd / config / app.tgz",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="示例：\n  python3 build/verify-fpk.py dist/hermes-agent-1.0.0.fpk\n"
               "  python3 build/verify-fpk.py --strict dist/*.fpk",
    )
    ap.add_argument("fpk", nargs="+", help="一个或多个 .fpk 文件")
    ap.add_argument("--strict", action="store_true", help="警告也视为失败")
    ap.add_argument("--list", dest="list_only", action="store_true",
                    help="只打印包内文件清单，不做校验")
    args = ap.parse_args(argv)

    rc = 0
    for i, path in enumerate(args.fpk):
        if i:
            print()
        try:
            rc |= verify(path, strict=args.strict, list_only=args.list_only)
        except KeyboardInterrupt:
            return 130
        except Exception as e:  # noqa: BLE001 —— 兜底：任何一个包炸掉都不影响别的包
            print(bad(f"校验过程出现意外错误：{type(e).__name__}: {e}"))
            rc |= 1
    return 1 if rc else 0


if __name__ == "__main__":
    sys.exit(main())
