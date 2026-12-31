#!/usr/bin/env bash
# Build the ShadowOS v1 production ROM overlay from the AetherOS v4 ROM zip.
# Usage: scripts/build-shadowos-rom.sh [source-rom.zip] [output-dir]
set -euo pipefail

SRC="${1:-/opt/vcloud-serverless-telegram/AetherOS-ROM-v4.zip}"
OUT_DIR="${2:-/opt/shadow-apk-gateway/roms}"
WORK="$(mktemp -d /tmp/shadow-rom-build.XXXXXX)"
trap 'rm -rf "$WORK"' EXIT

if [ ! -f "$SRC" ]; then
  echo "Source ROM not found: $SRC" >&2
  exit 1
fi

mkdir -p "$WORK/src" "$WORK/modules" "$OUT_DIR"
unzip -q "$SRC" -d "$WORK/src"

for src_zip in "$WORK"/src/modules/vcloud-*.zip; do
  [ -f "$src_zip" ] || continue
  base="$(basename "$src_zip" .zip)"
  new_base="${base/vcloud-/shadow-}"
  mod_dir="$WORK/mod_$new_base"
  mkdir -p "$mod_dir"
  unzip -q "$src_zip" -d "$mod_dir"
  if [ -f "$mod_dir/module.prop" ]; then
    sed -i 's/^id=vcloud-/id=shadow-/; s/^name=vcloud /name=ShadowOS /; s/^name=vcloud/name=ShadowOS/; s/^version=4.0/version=1.0/; s/^versionCode=40/versionCode=10/; s/^author=Morzand/author=Shadow APK Gateway/; s/vcloud/ShadowOS/g' "$mod_dir/module.prop"
  fi
  if [ -f "$mod_dir/service.sh" ]; then
    sed -i 's/vcloud/shadow-aether/g' "$mod_dir/service.sh"
  fi
  if [ -f "$mod_dir/system.prop" ]; then
    sed -i 's/vcloud/shadow-aether/g' "$mod_dir/system.prop"
  fi
  if [ -d "$mod_dir/service.d" ]; then
    for f in "$mod_dir"/service.d/*; do
      [ -f "$f" ] || continue
      sed -i 's/vcloud/shadow-aether/g' "$f"
      mv "$f" "${f/vcloud_/shadow_}"
    done
  fi
  (cd "$mod_dir" && zip -q -r -X "$WORK/modules/$new_base.zip" .)
  rm -rf "$mod_dir"
done

cd "$WORK/src"
sed -i 's/vcloud AVD/ShadowOS AVD/g; s/vcloud/ShadowOS/g' install.sh setup-guest.sh install.bat
sed -i 's/VMOS Cloud "vcloud" ROM Clone/ShadowOS Cloud ROM Clone/; s/vcloud/ShadowOS/g; s/AetherOS/ShadowOS/g' README.md
rm -rf modules
mkdir -p modules
cp "$WORK"/modules/*.zip modules/

cat > README_SHADOW.md <<'EOF'
# ShadowOS v1 Production Cloud ROM

ShadowOS v1 is a rebranded, ADB-ready clone of the Aether AI Phone cloud ROM
(AetherOS v4 Production) built for the Shadow APK Gateway dynamic UI probing
pipeline. It preserves the vivo V2247 (vivo Y22) identity, Android 13 / API 33
userspace, and the Magisk module overlay structure while rebranding module IDs,
service scripts, and documentation to ShadowOS.

## Modules
- shadow-identity: vivo V2247 identity spoof + ShadowOS device name
- shadow-userflip: user build final flip (ro.debuggable=0)
- shadow-bootfix: durable 3-button navigation + timezone + boot hardening
- shadow-unstub: removes LicenseChecker stub and gestural nav overlay

## Install
Flash the zip as a Magisk module or extract modules/*.zip into the guest
/data/adb/modules directory. The companion cloud phone container is
shadow-aether-phone (ADB serial 127.0.0.1:17356).
EOF

rm -f "$OUT_DIR/ShadowOS-ROM-v1.zip"
zip -q -r -X "$OUT_DIR/ShadowOS-ROM-v1.zip" install.bat install.sh setup-guest.sh modules README.md README_SHADOW.md extras
SHA="$(sha256sum "$OUT_DIR/ShadowOS-ROM-v1.zip" | awk '{print $1}')"
SIZE="$(stat -c %s "$OUT_DIR/ShadowOS-ROM-v1.zip")"
cat > "$OUT_DIR/shadow-os-v1-prod.json" <<EOF
{
  "rom_id": "shadow-os-v1-prod",
  "name": "ShadowOS v1 Production Cloud ROM",
  "version": "1.0.0-PROD",
  "device": "vivo V2247 (vivo Y22)",
  "build_id": "TP1A.220624.014.compiler11151757",
  "android_version": "13",
  "api_level": 33,
  "kernel": "4.19.191-android12-9-00001-g3a9486c",
  "fingerprint": "vivo/V2247_RU/V2247:13/TP1A.220624.014/compiler11151757:user/release-keys",
  "sha256": "$SHA",
  "size_bytes": $SIZE,
  "download_url": "/api/rom/download/shadow-os-v1-prod",
  "status": "VERIFIED_PRODUCTION",
  "source_rom": "aether-os-v4-prod",
  "clone_of": "Aether AI Phone (vcloud-phone)",
  "adb_serial": "127.0.0.1:17356",
  "container": "shadow-aether-phone"
}
EOF
echo "ROM built: $OUT_DIR/ShadowOS-ROM-v1.zip ($SIZE bytes, sha256 $SHA)"
