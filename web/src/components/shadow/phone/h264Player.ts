// ─── H264CanvasPlayer: WebCodecs-based live H.264 renderer ──────────────────
// Decodes the device-service's H.264 elementary stream (scrcpy media packets,
// one access unit per chunk) with the browser's native VideoDecoder and paints
// every frame onto a canvas. No MSE, no external muxer.
//
// The wire is Annex-B; WebCodecs gets the AVCC variant: the SPS/PPS pair is
// wrapped into an avcC description at configure time and every access unit is
// re-emitted with 4-byte length prefixes. A fresh SPS/PPS pair (after an
// encoder reset) transparently reconfigures the decoder.

export interface H264PlayerOptions {
  canvas: HTMLCanvasElement;
  onReady?: () => void;
  onError?: (message: string) => void;
  /** Frame interval in µs when the wire carries no usable pts (default ~12fps). */
  frameIntervalUs?: number;
}

interface NalUnit {
  type: number;
  /** NAL bytes WITHOUT the start code (includes the NAL header byte). */
  bytes: Uint8Array;
}

/** Split an Annex-B access unit into NAL units (start codes 00 00 01 / 00 00 00 01). */
function splitNals(data: Uint8Array): NalUnit[] {
  const units: NalUnit[] = [];
  const n = data.length;
  let i = 0;
  const starts: number[] = [];
  while (i < n - 2) {
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
      starts.push(i + 3);
      i += 3;
    } else {
      i++;
    }
  }
  for (let s = 0; s < starts.length; s++) {
    const from = starts[s];
    const to = s + 1 < starts.length ? starts[s + 1] - 3 : n;
    if (to <= from) continue;
    // Trim trailing zero padding that belongs to the NEXT start code (4-byte case).
    let end = to;
    while (end > from && data[end - 1] === 0) end--;
    units.push({ type: data[from] & 0x1f, bytes: data.slice(from, end) });
  }
  return units;
}

/** avcC (AVCDecoderConfigurationRecord) built from the raw SPS/PPS NAL bytes. */
function buildAvcC(sps: Uint8Array, pps: Uint8Array): Uint8Array {
  const out = new Uint8Array(11 + 2 + sps.length + 1 + 2 + pps.length);
  let o = 0;
  out[o++] = 1; // configurationVersion
  out[o++] = sps[1]; // AVCProfileIndication
  out[o++] = sps[2]; // profile_compatibility
  out[o++] = sps[3]; // AVCLevelIndication
  out[o++] = 0xff; // lengthSizeMinusOne = 3 (4-byte NAL lengths)
  out[o++] = 0xe1; // numOfSequenceParameterSets = 1
  out[o++] = (sps.length >> 8) & 0xff;
  out[o++] = sps.length & 0xff;
  out.set(sps, o);
  o += sps.length;
  out[o++] = 1; // numOfPictureParameterSets = 1
  out[o++] = (pps.length >> 8) & 0xff;
  out[o++] = pps.length & 0xff;
  out.set(pps, o);
  return out;
}

/** AVCC access unit: every NAL prefixed with a 4-byte big-endian length. */
function toAvcc(units: NalUnit[]): Uint8Array {
  let total = 0;
  for (const u of units) total += 4 + u.bytes.length;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  let o = 0;
  for (const u of units) {
    view.setUint32(o, u.bytes.length, false);
    o += 4;
    out.set(u.bytes, o);
    o += u.bytes.length;
  }
  return out;
}

const hex2 = (v: number): string => v.toString(16).padStart(2, "0");

export class H264CanvasPlayer {
  private canvas: HTMLCanvasElement;
  private decoder: VideoDecoder | null = null;
  private sps: Uint8Array | null = null;
  private pps: Uint8Array | null = null;
  private ts = 0;
  private frameIntervalUs: number;
  private onReady?: () => void;
  private onError?: (message: string) => void;
  decoded = 0;
  dropped = 0;
  lastCodec = "";
  seenKeyFrame = false;

  constructor(opts: H264PlayerOptions) {
    this.canvas = opts.canvas;
    this.onReady = opts.onReady;
    this.onError = opts.onError;
    this.frameIntervalUs = opts.frameIntervalUs ?? 83_333; // ~12 fps
    if (typeof VideoDecoder === "undefined") {
      this.onError?.("WebCodecs VideoDecoder unavailable in this browser");
    }
  }

  /** Consecutive decoder failures (a transient corrupt frame must resync from
   *  the next GOP, not kill the live view — only surface errors when they
   *  persist). */
  private failures = 0;

  private configureDecoder(): boolean {
    if (!this.sps || !this.pps) return false;
    this.lastCodec = `avc1.${hex2(this.sps[1])}${hex2(this.sps[2])}${hex2(this.sps[3])}`;
    try {
      this.decoder = new VideoDecoder({
        output: (frame: VideoFrame) => this.drawFrame(frame),
        error: (e: DOMException) => {
          // Self-heal: drop the decoder; the next SPS/PPS + IDR rebuilds it.
          this.failures += 1;
          try {
            this.decoder?.close();
          } catch {
            /* already closed */
          }
          this.decoder = null;
          this.seenKeyFrame = false;
          if (this.failures >= 3) {
            this.onError?.(e.message || "decoder error");
            this.failures = 0;
            this.liveRetrySignal?.();
          }
        },
      });
      this.decoder.configure({
        codec: this.lastCodec,
        description: buildAvcC(this.sps, this.pps),
        optimizeForLatency: true,
      });
      return true;
    } catch (err) {
      this.onError?.(err instanceof Error ? `${err.message} [codec=${this.lastCodec}]` : "decoder configure failed");
      this.decoder = null;
      return false;
    }
  }

  /** Called (at most) on persistent failure so the host can fall back to MJPEG. */
  liveRetrySignal: (() => void) | null = null;

  private drawFrame(frame: VideoFrame): void {
    this.decoded += 1;
    if (this.failures > 0) this.failures = 0;
    const w = frame.displayWidth;
    const h = frame.displayHeight;
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    const ctx = this.canvas.getContext("2d");
    if (ctx) {
      ctx.drawImage(frame, 0, 0, w, h);
    }
    frame.close();
    this.onReady?.();
  }

  /** Feed one media packet (a full Annex-B access unit; config packets too). */
  feed(payload: Uint8Array, keyFlag: boolean): void {
    if (typeof VideoDecoder === "undefined") return;
    const units = splitNals(payload);
    if (units.length === 0) return;
    const types = new Set(units.map((u) => u.type));
    const hasSps = types.has(7);
    const hasPps = types.has(8);
    const hasIdr = types.has(5);

    if (hasSps && hasPps) {
      const newSps = units.find((u) => u.type === 7)?.bytes ?? null;
      const newPps = units.find((u) => u.type === 8)?.bytes ?? null;
      const spsChanged = !this.sps || !newSps || this.sps.length !== newSps.length || this.sps.some((b, i) => b !== newSps[i]);
      this.sps = newSps;
      this.pps = newPps;
      if (spsChanged) {
        // New parameter sets → rebuild the decoder (also resets the GOP wait).
        try {
          this.decoder?.close();
        } catch {
          /* already closed */
        }
        this.decoder = null;
        this.seenKeyFrame = false;
      }
    }

    const isKey = hasIdr || keyFlag;
    if (isKey && this.sps && this.pps && !this.decoder) {
      if (!this.configureDecoder()) {
        this.dropped += 1;
        return;
      }
      this.seenKeyFrame = true;
    }

    if (!this.decoder || this.decoder.state !== "configured") {
      // Waiting for the first parameter sets + key frame — drop until then.
      this.dropped += 1;
      return;
    }

    if (!isKey && !this.seenKeyFrame) {
      this.dropped += 1;
      return;
    }

    // Backpressure: never queue more than ~2s of frames at 12fps.
    if (this.decoder.decodeQueueSize > 24) {
      this.dropped += 1;
      return;
    }

    this.ts += this.frameIntervalUs;
    try {
      this.decoder.decode(new EncodedVideoChunk({
        type: isKey ? "key" : "delta",
        timestamp: this.ts,
        data: toAvcc(units),
      }));
    } catch (err) {
      this.onError?.(err instanceof Error ? `decode: ${err.message}` : "decode failed");
    }
  }

  destroy(): void {
    try {
      this.decoder?.close();
    } catch {
      /* already closed */
    }
    this.decoder = null;
    this.sps = null;
    this.pps = null;
    this.seenKeyFrame = false;
  }
}
