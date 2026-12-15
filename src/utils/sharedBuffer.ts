/**
 * SharedArrayBuffer & Cross-Origin Isolation utilities for zero-copy audio/video staging.
 * Uses SharedArrayBuffer (plus Atomics when coordinating ring buffers) whenever
 * `crossOriginIsolated` and `SharedArrayBuffer` are available (Vercel COOP/COEP/CORP & Vite dev),
 * and transparently falls back to standard ArrayBuffer in non-isolated embed contexts.
 */

export interface SharedMemoryDiagnostics {
  sharedArrayBufferAvailable: boolean;
  crossOriginIsolated: boolean;
  atomicsAvailable: boolean;
  modeLabel: string;
}

export function isSharedArrayBufferAvailable(): boolean {
  return typeof SharedArrayBuffer !== 'undefined';
}

export function isCrossOriginIsolatedEnv(): boolean {
  return (
    typeof globalThis !== 'undefined' &&
    'crossOriginIsolated' in globalThis &&
    Boolean((globalThis as {crossOriginIsolated?: boolean}).crossOriginIsolated)
  );
}

export function getSharedMemoryDiagnostics(): SharedMemoryDiagnostics {
  const sab = isSharedArrayBufferAvailable();
  const coi = isCrossOriginIsolatedEnv();
  const atomics = typeof Atomics !== 'undefined';
  return {
    sharedArrayBufferAvailable: sab,
    crossOriginIsolated: coi,
    atomicsAvailable: atomics,
    modeLabel:
      sab && coi
        ? 'SharedArrayBuffer Ready (Cross-Origin Isolated)'
        : sab
          ? 'SharedArrayBuffer Ready'
          : 'Standard Memory Mode',
  };
}

/**
 * Allocates a Uint8Array backed by SharedArrayBuffer when available, falling back to ArrayBuffer.
 */
export function allocSharedBytes(byteLength: number): Uint8Array {
  const safeLen = Math.max(0, Math.floor(byteLength));
  if (safeLen > 0 && isSharedArrayBufferAvailable()) {
    try {
      const sab = new SharedArrayBuffer(safeLen);
      return new Uint8Array(sab);
    } catch {
      // Fallback to standard ArrayBuffer if SharedArrayBuffer allocation is restricted
    }
  }
  return new Uint8Array(safeLen);
}

/**
 * Copies source bytes into a SharedArrayBuffer-backed Uint8Array when supported.
 */
export function copyToSharedBytes(source: Uint8Array): Uint8Array {
  const out = allocSharedBytes(source.byteLength);
  out.set(source);
  return out;
}

/**
 * Lock-free SharedArrayBuffer-backed byte ring buffer for staging elementary PES / PCM chunks
 * without repeated heap reallocations during continuous streaming.
 */
export class SharedStagingRingBuffer {
  public readonly capacity: number;
  public readonly isShared: boolean;
  private readonly buffer: ArrayBuffer | SharedArrayBuffer;
  private readonly data: Uint8Array;
  private readonly state: Int32Array; // [0] = readPos, [1] = writePos, [2] = availableBytes

  constructor(capacityBytes = 4 * 1024 * 1024) {
    this.capacity = Math.max(65536, capacityBytes);
    let buf: ArrayBuffer | SharedArrayBuffer;
    let ctrl: ArrayBuffer | SharedArrayBuffer;
    let shared = false;
    if (isSharedArrayBufferAvailable()) {
      try {
        buf = new SharedArrayBuffer(this.capacity);
        ctrl = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 4);
        shared = true;
      } catch {
        buf = new ArrayBuffer(this.capacity);
        ctrl = new ArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 4);
      }
    } else {
      buf = new ArrayBuffer(this.capacity);
      ctrl = new ArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 4);
    }
    this.isShared = shared;
    this.buffer = buf;
    this.data = new Uint8Array(this.buffer);
    this.state = new Int32Array(ctrl);
  }

  public get availableBytes(): number {
    return this.isShared && typeof Atomics !== 'undefined'
      ? Atomics.load(this.state, 2)
      : this.state[2];
  }

  public write(chunk: Uint8Array): number {
    const len = Math.min(chunk.byteLength, this.capacity - this.availableBytes);
    if (len <= 0) return 0;

    const writePos =
      this.isShared && typeof Atomics !== 'undefined'
        ? Atomics.load(this.state, 1)
        : this.state[1];
    const firstPart = Math.min(len, this.capacity - writePos);
    this.data.set(chunk.subarray(0, firstPart), writePos);
    if (firstPart < len) {
      this.data.set(chunk.subarray(firstPart, len), 0);
    }

    const nextWrite = (writePos + len) % this.capacity;
    if (this.isShared && typeof Atomics !== 'undefined') {
      Atomics.store(this.state, 1, nextWrite);
      Atomics.add(this.state, 2, len);
    } else {
      this.state[1] = nextWrite;
      this.state[2] += len;
    }
    return len;
  }

  public read(byteCount: number): Uint8Array {
    const avail = this.availableBytes;
    const len = Math.min(avail, Math.max(0, byteCount));
    if (len <= 0) return new Uint8Array(0);

    const out = new Uint8Array(len);
    const readPos =
      this.isShared && typeof Atomics !== 'undefined'
        ? Atomics.load(this.state, 0)
        : this.state[0];
    const firstPart = Math.min(len, this.capacity - readPos);
    out.set(this.data.subarray(readPos, readPos + firstPart), 0);
    if (firstPart < len) {
      out.set(this.data.subarray(0, len - firstPart), firstPart);
    }

    const nextRead = (readPos + len) % this.capacity;
    if (this.isShared && typeof Atomics !== 'undefined') {
      Atomics.store(this.state, 0, nextRead);
      Atomics.sub(this.state, 2, len);
    } else {
      this.state[0] = nextRead;
      this.state[2] -= len;
    }
    return out;
  }

  public clear(): void {
    if (this.isShared && typeof Atomics !== 'undefined') {
      Atomics.store(this.state, 0, 0);
      Atomics.store(this.state, 1, 0);
      Atomics.store(this.state, 2, 0);
    } else {
      this.state[0] = 0;
      this.state[1] = 0;
      this.state[2] = 0;
    }
  }
}
