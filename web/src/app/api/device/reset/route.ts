// POST /api/device/reset — factory reset the REAL phone.
// Removes every third-party package from the actual device (adb uninstall),
// which is the honest reset for a real Android: the OS itself and its
// preinstalled AOSP apps remain, everything sideloaded through the console is
// removed. Returns the post-reset snapshot.

import { NextResponse } from "next/server";
import { getPhoneRuntime } from "@/lib/device/runtime";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST() {
  try {
    const rt = getPhoneRuntime();
    const res = await rt.factoryReset();
    return NextResponse.json({ ...res, snapshot: rt.snapshot() });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "reset failed" }, { status: 500 });
  }
}
