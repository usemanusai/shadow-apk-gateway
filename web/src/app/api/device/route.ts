// GET /api/device — full real-device snapshot for the phone view.
// Hydrates the latest status from the device-service (which owns the real
// Android emulator) and returns device facts, real installed packages and the
// recent honest event tail.

import { NextResponse } from "next/server";
import { getPhoneRuntime } from "@/lib/device/runtime";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET() {
  const rt = getPhoneRuntime();
  try {
    await rt.hydrate();
    return NextResponse.json(rt.snapshot(), { headers: { "cache-control": "no-store" } });
  } catch (err) {
    // Device-service down or emulator absent — still return the honest snapshot.
    const snapshot = rt.snapshot();
    return NextResponse.json(
      {
        ...snapshot,
        error: err instanceof Error ? err.message : "device-service unreachable",
      },
      { status: 200, headers: { "cache-control": "no-store" } },
    );
  }
}
