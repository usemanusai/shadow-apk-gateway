# Aether AI Phone Parity and Live Capture Pipeline

This document records the parity work between the cloned Aether AI Phone
(`shadow-aether-phone`, ADB `127.0.0.1:17356`) and the live original
(`vcloud-phone`, ADB `127.0.0.1:5556`), and the wiring of the existing live
Aether APK Lab MCP capture stack into the Shadow APK Gateway upload pipeline.

## Clone parity

- **Root and Magisk** — Magisk Kitsune 31.0 is active; `su -c id` returns
  `uid=0(root)`. The clone rootfs carries the Magisk init files and SELinux
  xattrs required for `/system/etc/init/bootanim.rc` to start `magiskd` at boot.
- **Modules** — the clone has the same Magisk module set as the original:
  `aether-phone-controller`, `mimicry_module`, `vcloud-bootfix`,
  `vcloud-gapps`, `vcloud-identity`, `vcloud-unstub`, `vcloud-userflip`,
  `zn_magisk_compat`, `zygisk_lsposed`, `zygisk_vector`, `zygisksu`.
- **Zygisk, Vector and LSPosed** — Zygisk Next is active, Vector is active
  (`VectorZygiskBridge` logs), and LSPosed is disabled on both phones.
- **Persistent identity props** — the existing live script
  `/data/adb/spoof_vivo_v2247.sh` is wired into boot through
  `/data/adb/service.d/spoof_vivo_v2247.sh`. After reboot the clone matches the
  original for `ro.debuggable=0`, `ro.adb.secure=1`, the V2247 build
  fingerprint/description, `ro.hardware=mt6769`, and the Vodafone telephony
  props (`gsm.sim.state=READY,READY`, `gsm.operator.alpha=Vodafone,Vodafone`,
  `gsm.operator.numeric=20404,20404`, `gsm.network.type=LTE:14,LTE:14`,
  `gsm.version.baseband=MOLY.LR12A.R3.MP.V109.P10, 2022/10/24 16:32`).
- **Mimicry profile** — the clone uses the same
  `mimicry_module/config/profiles/active.json` as the original, and the
  existing `clock_interval.sh` watchdog is started at boot by the module's
  `service.sh`.
- **Frida** — `frida-server 17.7.3` is installed on the clone. The gateway
  capture stage checks `frida-ps` and restarts `frida-server` automatically
  when it is missing or unresponsive.

## Live capture stage

The gateway `uichat` and `both` profiles run a new `aether_capture` stage
before `ui_dynamic_probing`. It reuses the live 11-server, 223-tool Aether APK
Lab MCP daemon at `http://127.0.0.1:8793` instead of reimplementing device
capture.

The stage resolves the device serial from `device_serial`, `AETHER_DEVICE_SERIAL`,
`GATEWAY_RUNTIME_DEVICE`, or the first online ADB device, then runs:

1. `android-mcp/start_session` and `device_info`
2. Base APK plus any split APK staging under `/opt/vcloud-skill-artifacts/apk_lab/uploads`
3. Complete-set install (`android-mcp/app_install` for a single APK, `adb install-multiple` for splits) and explicit launcher activity start
4. `screen_record_start` / `screen_record_stop`
5. `app_current` and `apkmcp-adb/get_package_info`; the foreground package is compared with the uploaded package and the result is marked `attributed` or `unattributed` with a warning on mismatch
6. `android-mcp/ui_dump` with compressed `uiautomator` fallback
7. `android-mcp/screenshot`
8. `apkmcp-adb/get_logcat`
9. `apkmcp-static-analyzer/full_analysis`
10. `apkmcp-frida` spawn, resume, script load, message receive and detach
11. `yorishiro-proxy` start, flow query and stop (allocated port from `18891`–`18990`, unique proxy name)
12. `android-mcp/stop_session`

Optional capture failures are recorded as warnings and never abort UI probing or
skill compilation. `try/finally` cleanup stops an active screen recording and
session on early return or cancellation, and proxy cleanup only restores state
that the capture actually changed. Jobs targeting the same device serial are
serialized so concurrent uploads cannot interleave device state.

Artifacts are written under `<job output>/aether_capture/`:

- `aether_capture.json` — summary, steps, warnings, artifact paths
- `device_info.json`, `package_info.json`, `foreground.json`
- `ui_dump.xml`, `screenshot.png`, `screen_record.mp4`
- `logcat.txt`, `static_analysis.json`
- `frida_messages.json`, `proxy_flows.json` when present

The gateway exposes individual artifacts at
`GET /jobs/{job_id}/artifact/{file_path}`, and the console job DTO exposes
`aetherCapturePath`, `aetherCaptureOk`, and `aetherCapture` with
`artifact_relpaths` for direct links in the Pipeline view.

## Console input parity

- `PhoneFrame.tsx` maps pointer coordinates onto the object-contain video
  content rectangle using the device screen aspect ratio, so taps and swipes
  land on the intended device pixels instead of the letterboxed container.
- `/api/device/action` supports `clipboard_paste` (types host clipboard text
  into the focused field through the device service) and `clipboard_copy`
  (extracts focused or visible UI text from a fresh, non-cached `uiautomator`
  dump while preserving whitespace). Paste and type actions reject text longer
  than 4000 characters instead of silently truncating it.
- `PhoneView.tsx` exposes **Paste host clipboard** and **Copy focused text**
  buttons next to the keyboard sender, reports the real action result, and
  preserves host clipboard whitespace.
- `PhoneFrame.tsx` reports pointer debug coordinates relative to the
  object-contain content rectangle.

## Verification

- `pytest -q` in the service venv: 515 passed.
- `ruff check` on changed Python files: clean.
- `npm run typecheck` and `npm run build` in `web/`: clean.
- Live `uichat` job on `dev.zeroapi.openproxyai` completed with
  `aether_capture_ok=true` and produced `device_info`, `package_info`,
  `foreground`, `ui_dump`, `screenshot`, `logcat`, `static_analysis`,
  `screen_record`, and `frida_messages` artifacts. The test APK launches a
  Firefox custom tab, so the capture correctly reported `attributed=false`
  with a foreground-mismatch warning.
- Clone reboot verified root, `magiskd`, Zygisk/Vector logs, and all parity
  props persisted.
