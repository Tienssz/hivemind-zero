#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RELEASES_DIR="${HIVEMIND_RELEASES_DIR:-/srv/hivemind/data/releases}"
ANDROID_OUT="${RELEASES_DIR}/android"
GRADLE_CACHE="${RELEASES_DIR}/gradle-cache"
KEYSTORE_PATH="${RELEASES_DIR}/hivemind-android.jks"
KEYSTORE_ENV="${RELEASES_DIR}/keystore.env"
BUILDER_IMAGE="hivemind-android-builder:local"

mkdir -p "$ANDROID_OUT" "$GRADLE_CACHE"

BUMP=0
for arg in "$@"; do
  if [ "$arg" = "--bump" ]; then BUMP=1; fi
done

# Auto-generate persistent release keystore once (outside git)
if [ ! -f "$KEYSTORE_PATH" ] || [ ! -f "$KEYSTORE_ENV" ]; then
  PASS="$(python3 -c 'import secrets; print(secrets.token_urlsafe(24))')"
  cat > "$KEYSTORE_ENV" <<EOF
HIVEMIND_KEY_ALIAS=hivemind
HIVEMIND_STORE_PASS=${PASS}
HIVEMIND_KEY_PASS=${PASS}
EOF
  chmod 600 "$KEYSTORE_ENV"
  docker run --rm --user "$(id -u):$(id -g)" \
    -v "${RELEASES_DIR}:/keys" \
    "$BUILDER_IMAGE" \
    keytool -genkeypair -v \
      -keystore /keys/hivemind-android.jks \
      -alias hivemind \
      -keyalg RSA -keysize 2048 -validity 10000 \
      -storepass "$PASS" -keypass "$PASS" \
      -dname "CN=Hivemind Sovereign, O=Hivemind, L=Home, C=NL"
  chmod 600 "$KEYSTORE_PATH"
fi

# shellcheck disable=SC1090
source "$KEYSTORE_ENV"

# Compute version_code / version_name from latest.json
LATEST_JSON="${ANDROID_OUT}/latest.json"
CUR_CODE=0
if [ -f "$LATEST_JSON" ]; then
  CUR_CODE="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("version_code", 0))' "$LATEST_JSON" 2>/dev/null || echo 0)"
fi
if [ "$BUMP" = "1" ] || [ "$CUR_CODE" -lt 1 ]; then
  NEXT_CODE=$((CUR_CODE + 1))
else
  NEXT_CODE="$CUR_CODE"
fi
NEXT_NAME="1.0.$((NEXT_CODE - 1))"
DEFAULT_URL="${HIVEMIND_DEFAULT_URL:-http://192.168.1.100:8000}"

echo "Building Hivemind Android v${NEXT_NAME} (code ${NEXT_CODE})..."

docker run --rm --user "$(id -u):$(id -g)" \
  -e HOME=/gradle-cache \
  -e ANDROID_USER_HOME=/gradle-cache/.android \
  -e GRADLE_USER_HOME=/gradle-cache \
  -e HIVEMIND_VERSION_CODE="$NEXT_CODE" \
  -e HIVEMIND_VERSION_NAME="$NEXT_NAME" \
  -e HIVEMIND_DEFAULT_URL="$DEFAULT_URL" \
  -e HIVEMIND_KEYSTORE=/keys/hivemind-android.jks \
  -e HIVEMIND_KEY_ALIAS="$HIVEMIND_KEY_ALIAS" \
  -e HIVEMIND_STORE_PASS="$HIVEMIND_STORE_PASS" \
  -e HIVEMIND_KEY_PASS="$HIVEMIND_KEY_PASS" \
  -v "${SCRIPT_DIR}:/workspace" \
  -v "${RELEASES_DIR}:/keys:ro" \
  -v "${GRADLE_CACHE}:/gradle-cache" \
  "$BUILDER_IMAGE" \
  gradle --no-daemon assembleRelease

APK_BUILT="${SCRIPT_DIR}/app/build/outputs/apk/release/app-release.apk"
if [ ! -f "$APK_BUILT" ]; then
  echo "ERROR: APK output missing at $APK_BUILT" >&2
  exit 1
fi

docker run --rm --user "$(id -u):$(id -g)" \
  -v "${SCRIPT_DIR}:/workspace:ro" \
  "$BUILDER_IMAGE" \
  apksigner verify --print-certs /workspace/app/build/outputs/apk/release/app-release.apk

TMP_APK="${ANDROID_OUT}/.hivemind-latest.apk.tmp"
cp "$APK_BUILT" "$TMP_APK"
mv "$TMP_APK" "${ANDROID_OUT}/hivemind-latest.apk"

SHA256="$(sha256sum "${ANDROID_OUT}/hivemind-latest.apk" | awk '{print $1}')"
SIZE_BYTES="$(stat -c%s "${ANDROID_OUT}/hivemind-latest.apk")"
BUILT_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
GIT_REV="$(git -C "$SCRIPT_DIR" rev-parse --short HEAD 2>/dev/null || echo 'local')"

cat > "${ANDROID_OUT}/.latest.json.tmp" <<EOF
{
  "app": "Hivemind Android",
  "package": "dev.hivemind.app",
  "version_code": ${NEXT_CODE},
  "version_name": "${NEXT_NAME}",
  "sha256": "${SHA256}",
  "size_bytes": ${SIZE_BYTES},
  "built_at": "${BUILT_AT}",
  "git_commit": "${GIT_REV}",
  "download_path": "/app/hivemind-latest.apk"
}
EOF
mv "${ANDROID_OUT}/.latest.json.tmp" "$LATEST_JSON"
echo "Published ${ANDROID_OUT}/hivemind-latest.apk (v${NEXT_NAME}, ${SIZE_BYTES} bytes, sha256=${SHA256:0:12}...)"
