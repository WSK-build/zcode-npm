#!/usr/bin/env sh
# 安装本仓库构建的 ZCode 命令行版（第三方非官方构建）。
# 与上游 install.sh 的区别：适配 GitHub Release 的平铺资产布局，并校验 sha256。
set -eu

BASE_URL="${ZCODE_DIST_BASE_URL:-{{BASE_URL}}}"
INSTALL_DIR="${ZCODE_DIST_HOME:-$HOME/.zcode/runtime}"
BIN_DIR="${ZCODE_DIST_BIN_DIR:-$HOME/.local/bin}"

need_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "zcode install requires $1" >&2
    exit 1
  fi
}

need_cmd node
need_cmd curl
need_cmd tar

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | cut -d' ' -f1
  else
    echo "zcode install requires sha256sum or shasum" >&2
    exit 1
  fi
}

read_json() {
  printf '%s' "$LATEST_JSON" | node -e "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>process.stdout.write(String(JSON.parse(d)['$1'])))"
}

LATEST_JSON="$(curl -fsSL "${BASE_URL%/}/latest.json")"
VERSION="$(read_json version)"
TARBALL="$(read_json tarball)"
EXPECTED="$(read_json sha256)"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
ARCHIVE="$TMP_DIR/$TARBALL"
curl -fL "${BASE_URL%/}/$TARBALL" -o "$ARCHIVE"

ACTUAL="$(sha256_of "$ARCHIVE")"
if [ "$ACTUAL" != "$EXPECTED" ]; then
  echo "sha256 mismatch: expected $EXPECTED, got $ACTUAL" >&2
  exit 1
fi

mkdir -p "$INSTALL_DIR/releases" "$BIN_DIR"
TARGET="$INSTALL_DIR/releases/$VERSION"
rm -rf "$TARGET.new"
mkdir -p "$TARGET.new"
tar -xzf "$ARCHIVE" -C "$TARGET.new" --strip-components=1
rm -rf "$TARGET"
mv "$TARGET.new" "$TARGET"
ln -sfn "$TARGET" "$INSTALL_DIR/current"

cat > "$BIN_DIR/zcode" <<SH
#!/usr/bin/env sh
exec node "$INSTALL_DIR/current/bin/zcode.mjs" "\$@"
SH
chmod +x "$BIN_DIR/zcode"

echo "ZCode $VERSION installed (unofficial build)."
echo "Run: zcode (TUI) or zcode --web (Web)"
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) echo "Note: $BIN_DIR is not in PATH." ;;
esac
