#!/usr/bin/env bash
set -u

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR" || exit 1

PY_CMD=""
CANDIDATES=(
  "/opt/homebrew/bin/python3"
  "/usr/local/bin/python3"
  "/Library/Frameworks/Python.framework/Versions/Current/bin/python3"
)

if command -v python3 >/dev/null 2>&1; then
  CANDIDATES+=("$(command -v python3)")
fi
CANDIDATES+=("/usr/bin/python3")

for cand in "${CANDIDATES[@]}"; do
  if [ -x "$cand" ]; then
    if "$cand" -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 7) else 1)" >/dev/null 2>&1; then
      PY_CMD="$cand"
      break
    fi
  fi
done

if [ -z "$PY_CMD" ]; then
  echo "========================================================"
  echo "  未检测到可用的 Python 3 运行环境"
  echo "========================================================"
  echo ""
  echo "请先安装 Python 3（任选一种方式）："
  echo "  1. 官网下载安装包：https://www.python.org/downloads/"
  echo "  2. 如已安装 Homebrew，可在终端执行：brew install python"
  echo ""
  echo "安装完成后，重新双击本脚本即可启动「马原刷题单机版」。"
  echo "========================================================"
  read -r -n 1 -p "按任意键关闭此窗口..."
  echo ""
  exit 1
fi

"$PY_CMD" "server.py" "$@"
EXIT_CODE=$?
if [ "$EXIT_CODE" -ne 0 ]; then
  echo ""
  echo "服务异常退出（错误码：$EXIT_CODE）。"
  read -r -n 1 -p "按任意键关闭此窗口..."
  echo ""
fi
exit "$EXIT_CODE"
