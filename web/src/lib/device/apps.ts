// ─── Real device catalog: APKs available for installation ───────────────────
// The catalog is the on-disk APK store (storage/apks) surfaced through the
// device-service, joined with known real-package metadata. `DOCK_APPS` /
// `HOME_GRID` are gone — the launcher you see in the console is the REAL
// Android home screen streamed from the device.

export interface CatalogApk {
  file: string;
  bytes: number;
  mtime: number;
  label: string;
  pkg?: string;
  blurb?: string;
}

/** Metadata for APKs we ship into storage/apks (matched by filename). */
const APK_META: Record<string, { label: string; pkg?: string; blurb?: string }> = {
  "termux.apk": { label: "Termux", pkg: "com.termux", blurb: "Real terminal + Python/curl on-device — powers shell & AI-relay templates" },
  "connectbot.apk": { label: "ConnectBot", pkg: "org.connectbot", blurb: "Open-source SSH client — real secure-shell sessions from the phone" },
  "fdroid.apk": { label: "F-Droid", pkg: "org.fdroid.fdroid", blurb: "The FOSS app store — install thousands of real APKs on the device" },
  "markor.apk": { label: "Markor", pkg: "net.gsantner.markor", blurb: "Markdown/text editor — real on-device document workflows" },
  "k9mail.apk": { label: "K-9 Mail", pkg: "com.fsck.k9", blurb: "Real mail client for the email-watchdog template" },
};

/** Merge the on-disk APK store with metadata (device-service is the source). */
export function decorateCatalog(apks: Array<{ file: string; bytes: number; mtime: number }>): CatalogApk[] {
  return apks.map((a) => {
    const key = a.file.toLowerCase();
    const meta = APK_META[key] ?? APK_META[key.replace(/[-_\s]?\d+(\.\d+)*\.apk$/, ".apk")];
    return {
      ...a,
      label: meta?.label ?? a.file.replace(/\.apk$/i, "").replace(/[-_]+/g, " "),
      pkg: meta?.pkg,
      blurb: meta?.blurb,
    };
  });
}

/** Grid position for the installed-packages panel (display ordering only). */
export function packageGridOrder(pkg: string): number {
  const priority = ["com.termux", "org.fdroid.fdroid", "org.connectbot", "net.gsantner.markor", "com.fsck.k9"];
  const idx = priority.indexOf(pkg);
  return idx === -1 ? 100 : idx;
}
