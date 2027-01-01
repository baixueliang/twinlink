#!/usr/bin/env bash
# TwinLink 安卓伴侣 —— 无 Gradle 手工构建（aapt2 + kotlinc + d8 + apksigner）
# 常规开发请用 ./gradlew assembleDebug；此脚本用于无网络/CI 受限环境验证与出包。
# 需要环境变量：ANDROID_HOME（SDK）、JAVA_HOME（JDK17）、KOTLINC_HOME、ZXING_JAR
set -euo pipefail
cd "$(dirname "$0")/.."
: "${ANDROID_HOME:?请设置 ANDROID_HOME}" "${JAVA_HOME:?请设置 JAVA_HOME}"
: "${KOTLINC_HOME:?请设置 KOTLINC_HOME（Kotlin 编译器目录）}" "${ZXING_JAR:?请设置 ZXING_JAR}"
BT="$ANDROID_HOME/build-tools/34.0.0"
ANDROID_JAR="$ANDROID_HOME/platforms/android-34/android.jar"
OUT=app/build/manual; mkdir -p "$OUT/gen" "$OUT/classes"
export PATH="$JAVA_HOME/bin:$PATH"

echo "[1/6] aapt2 编译资源"
"$BT/aapt2" compile --dir app/src/main/res -o "$OUT/res.zip"
echo "[2/6] aapt2 链接（生成 R.java 与基础 APK）"
# AGP 会从 namespace 注入 package；手工 aapt2 需显式补上（不改仓库里的 manifest）
sed 's|<manifest |<manifest package="com.twinlink.companion" |' \
  app/src/main/AndroidManifest.xml > "$OUT/AndroidManifest.xml"
"$BT/aapt2" link -o "$OUT/base.apk" -I "$ANDROID_JAR" \
  --manifest "$OUT/AndroidManifest.xml" --java "$OUT/gen" \
  --min-sdk-version 26 --target-sdk-version 34 --version-code 5 --version-name 0.2.3 "$OUT/res.zip"
echo "[3/6] kotlinc 编译源码"
find app/src/main/java -name '*.kt' > "$OUT/sources.txt"
"$KOTLINC_HOME/bin/kotlinc" -cp "$ANDROID_JAR:$ZXING_JAR" -jvm-target 17 -Xmetadata-version=1.9 \
  -d "$OUT/classes" @"$OUT/sources.txt" "$OUT/gen/com/twinlink/companion/R.java"
echo "[4/6] d8 转 dex（含 kotlin-stdlib 与 zxing）"
"$BT/d8" --lib "$ANDROID_JAR" --min-api 26 --output "$OUT" \
  $(find "$OUT/classes" -name '*.class') "$KOTLINC_HOME/lib/kotlin-stdlib.jar" "$ZXING_JAR"
echo "[5/6] 打包 + zipalign"
cp "$OUT/base.apk" "$OUT/unsigned.apk"
(cd "$OUT" && zip -q unsigned.apk classes.dex)
"$BT/zipalign" -f 4 "$OUT/unsigned.apk" "$OUT/aligned.apk"
echo "[6/6] debug 签名（正式发布请换自己的 keystore，勿提交仓库）"
# 默认复用标准 debug keystore（与 Gradle assembleDebug 同一份，证书不随构建目录清理而变）；可用 DEBUG_KEYSTORE 覆盖
KS="${DEBUG_KEYSTORE:-$HOME/.android/debug.keystore}"
mkdir -p "$(dirname "$KS")"
[ -f "$KS" ] || keytool -genkeypair -keystore "$KS" -storepass android -keypass android \
  -alias androiddebugkey -keyalg RSA -keysize 2048 -validity 10000 \
  -dname "CN=Android Debug,O=TwinLink,C=CN" >/dev/null 2>&1
"$BT/apksigner" sign --ks "$KS" --ks-pass pass:android --key-pass pass:android \
  --out "$OUT/TwinLink-companion-debug.apk" "$OUT/aligned.apk"
"$BT/apksigner" verify --print-certs "$OUT/TwinLink-companion-debug.apk" | head -2
echo "APK: $OUT/TwinLink-companion-debug.apk"
