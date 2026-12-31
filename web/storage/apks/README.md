# APK catalog

Place APK files here to make them available in the Real Phone install catalog.
The device-service serves every `*.apk` in this directory via `/apk-catalog`
and installs them with real `adb install` when you pick one in the Phone view.

APK binaries are intentionally gitignored — copy the APKs you want to test here.
