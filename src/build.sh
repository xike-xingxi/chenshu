#!/data/data/com.dsh.android/files/termux/usr/bin/bash
# 沉书 APK 构建脚本
# 依赖：aapt2 / d8 / apksigner / javac / zip  （termux pkg install 齐活）
# 用法：bash build.sh

set -e
cd "$(dirname "$0")"

SDK=${SDK:-/data/data/com.dsh.android/files/sdk}
AJAR="$SDK/platforms/android-33/android.jar"
OUT=build
PKG=com.xike.yushu
MIN_SDK=21
TARGET_SDK=33
# 改版本号要同步五处：1) app/AndroidManifest.xml 2) 这里 VERSION_NAME/VERSION_CODE
# 3) app/assets/web/app.js 的 APP_VER 4) app/assets/web/engine.js 的 MD.ua
# 5) app/java/com/xike/yushu/MainActivity.java 的 MD_UA（后两处 UA 必须与版本号一致）
VERSION_NAME=1.0.32
VERSION_CODE=132

echo "▶ 清理"
rm -rf "$OUT"
mkdir -p "$OUT/gen" "$OUT/classes" "$OUT/dex"

# ▶ 0/6 预置榜单：把 6 个榜单抓下来写进 rank-seed.js，跟着 APK 一起装进手机。
#   这样进 APP 立刻有内容，不用干等网络。抓不到就沿用上一次的旧文件（绝不阻断构建）。
if command -v node >/dev/null 2>&1; then
  echo "▶ 0/6 更新预置榜单"
  node tools/fetch-rank-seed.js || echo "  （抓取失败，沿用已有的 rank-seed.js）"
  # 漫画同理：把各分类首页抓下来写进 comic-seed.js。
  # 这一步比较慢（40 多个格子，每个都要打一次网络），
  # 失败也不阻断构建，沿用上一次的旧文件。
  echo "▶ 0/6 更新漫画预置数据"
  node tools/make-comic-seed.js || echo "  （抓取失败，沿用已有的 comic-seed.js）"
fi

echo "▶ 1/6 编译资源"
aapt2 compile --dir app/res -o "$OUT/res.zip"

# ⚠️ .bak 备份文件不能打进包：aapt2 -A 会把整个目录原样塞进 assets，
# 每次备份都留在里面，包白白大几十 KB，用户手机里也装着这些垃圾。
# 先复制一份到临时目录、剔掉备份文件，再用它打包。
FILTERED="$OUT/assets"
rm -rf "$FILTERED"; mkdir -p "$FILTERED"
cp -r app/assets/. "$FILTERED"/
find "$FILTERED" \( -name '*.bak' -o -name '*.bak[0-9]*' -o -name '*.bak-*' \) -type f -delete

echo "▶ 2/6 链接资源 + manifest"
aapt2 link -o "$OUT/base.apk" \
  -I "$AJAR" \
  --manifest app/AndroidManifest.xml \
  -R "$OUT/res.zip" \
  --java "$OUT/gen" \
  --min-sdk-version $MIN_SDK \
  --target-sdk-version $TARGET_SDK \
  --version-code $VERSION_CODE \
  --version-name "$VERSION_NAME" \
  --auto-add-overlay \
  -A "$OUT/assets"

echo "▶ 3/6 编译 Java"
find app/java "$OUT/gen" -name '*.java' > "$OUT/srcs.txt"
javac -source 8 -target 8 \
  -bootclasspath "$AJAR" \
  -classpath "$AJAR" \
  -d "$OUT/classes" \
  @"$OUT/srcs.txt" 2>&1 | grep -vE 'obsolete|Xlint|^Note:|warning' || true

echo "▶ 4/6 dex"
find "$OUT/classes" -name '*.class' > "$OUT/cls.txt"
d8 --lib "$AJAR" --min-api $MIN_SDK --output "$OUT/dex" @"$OUT/cls.txt"

echo "▶ 5/6 打包"
cp "$OUT/base.apk" "$OUT/unsigned.apk"
(cd "$OUT/dex" && zip -q "../unsigned.apk" classes.dex)

echo "▶ 6/6 签名"
# 签名口令不写进脚本 —— 这个仓库是公开的。
# 口令放在 src/.signing（已在 .gitignore 里），没有就退回环境变量。
if [ -f .signing ]; then
  . ./.signing
fi
: "${STORE_PASS:?缺少签名口令：新建 src/.signing 写 STORE_PASS=xxx（或在环境变量里给）}"
: "${KEY_PASS:=${STORE_PASS}}"

if [ ! -f keystore.jks ]; then
  keytool -genkeypair -keystore keystore.jks -alias yushu \
    -keyalg RSA -keysize 2048 -validity 10950 \
    -storepass "$STORE_PASS" -keypass "$KEY_PASS" \
    -dname "CN=YuShu, OU=Xike, O=Xike, L=CN, ST=CN, C=CN" >/dev/null 2>&1
  echo "  已生成 keystore.jks（请妥善保存，升级要用同一个）"
fi

apksigner sign \
  --ks keystore.jks --ks-pass "pass:$STORE_PASS" --key-pass "pass:$KEY_PASS" \
  --min-sdk-version $MIN_SDK \
  --out "$OUT/沉书-$VERSION_NAME.apk" \
  "$OUT/unsigned.apk"

echo "▶ 校验"
apksigner verify -v "$OUT/沉书-$VERSION_NAME.apk" | head -5

# 只留最新一个包：清掉 build/ 里其它版本的沉书 APK，
# 免得手机上越堆越多（星稀 2026-11-18 要求）。
for f in "$OUT"/沉书-*.apk; do
  case "$f" in
    *"沉书-$VERSION_NAME.apk") ;;
    *) [ -f "$f" ] && rm -f "$f" && echo "  清理旧包：$f" ;;
  esac
done
# Download 目录同样只留最新
if [ -d /storage/emulated/0/Download ]; then
  for f in /storage/emulated/0/Download/沉书-*.apk; do
    case "$f" in
      *"沉书-$VERSION_NAME.apk") ;;
      *) [ -f "$f" ] && rm -f "$f" && echo "  清理旧包：$f" ;;
    esac
  done
fi

SIZE=$(stat -c%s "$OUT/沉书-$VERSION_NAME.apk" 2>/dev/null || echo 0)

# ⚠️ 只留一份：把打好的包挪到项目根目录当唯一本体，
# build/ 里不留 APK 副本（下次清 build 也不会丢）。
# 之前这里的包 + 根目录 cp 的一份 + Download cp 的一份，同一份躺了三处。
ROOT="$(cd .. && pwd)"
if [ -f "$OUT/沉书-$VERSION_NAME.apk" ]; then
  rm -f "$ROOT"/沉书-*.apk
  mv -f "$OUT/沉书-$VERSION_NAME.apk" "$ROOT/沉书-$VERSION_NAME.apk"
  rm -f "$OUT/沉书-$VERSION_NAME.apk.idsig"
  # Download 里同前缀的也清掉，避免又多出一份
  rm -f /storage/emulated/0/Download/沉书-*.apk /storage/emulated/0/Download/沉书.apk 2>/dev/null
fi

echo ""
echo "✅ 完成：$ROOT/沉书-$VERSION_NAME.apk  ($((SIZE/1024)) KB)"
echo "   （已归位到项目根目录，build/ 和 Download/ 都不留副本）"
