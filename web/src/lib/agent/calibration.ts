// ─── Coordinate calibration: pure math shared by server pilot + client UI ───
// Client-safe by design (no SDK / no device imports) so the browser debug
// hooks and the server-side VLM pilot share ONE authoritative matrix.

/** Spec baseline device constants — fallback only. The authoritative device
 *  geometry is the live-probed resolution (this AVD: 720×1520@280). */
export const ANDROID_WIDTH = 1080;
export const ANDROID_HEIGHT = 2400;
/** Web dashboard canvas constants (the phone viewport inside the console). */
export const WEB_CANVAS_WIDTH = 360;
export const WEB_CANVAS_HEIGHT = 740;

/**
 * General scaling matrix: map a point from SOURCE space (the screenshot the
 * VLM saw, or the web canvas) into device pixels, clamped to the screen.
 *   deviceX = round(sourceX * deviceW / sourceW)
 */
export function scaleToDevice(x: number, y: number, sourceW: number, sourceH: number, deviceW: number, deviceH: number): { x: number; y: number } {
  const sw = Math.max(1, sourceW);
  const sh = Math.max(1, sourceH);
  return {
    x: Math.min(Math.max(0, deviceW - 1), Math.max(0, Math.round((x / sw) * deviceW))),
    y: Math.min(Math.max(0, deviceH - 1), Math.max(0, Math.round((y / sh) * deviceH))),
  };
}

/**
 * Spec's calibrate matrix for the UI debug path: web-canvas point (in the
 * 360×740 canvas space) → physical device pixels using the REAL probed
 * dimensions passed by the caller.
 */
export function calibrateCanvasToDeviceSync(canvasX: number, canvasY: number, deviceW: number, deviceH: number): { deviceX: number; deviceY: number; canvasW: number; canvasH: number; deviceW: number; deviceH: number } {
  const p = scaleToDevice(canvasX, canvasY, WEB_CANVAS_WIDTH, WEB_CANVAS_HEIGHT, deviceW, deviceH);
  return { deviceX: p.x, deviceY: p.y, canvasW: WEB_CANVAS_WIDTH, canvasH: WEB_CANVAS_HEIGHT, deviceW, deviceH };
}
