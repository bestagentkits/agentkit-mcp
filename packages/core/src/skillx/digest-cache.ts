/**
 * A bounded in-memory LRU of verified file bytes keyed by their manifest sha256. Entries are stored
 * and returned as copies, so no caller can alter cached content after verification.
 */
export class DigestCache {
  private readonly blobs = new Map<string, Uint8Array>();
  private bytes = 0;

  constructor(
    private readonly maxBytes: number,
    private readonly maxEntries = 1024,
  ) {
    if (!(maxBytes >= 0) || !(maxEntries >= 0)) throw new RangeError('cache bounds must be non-negative');
  }

  get(sha256: string): Uint8Array | undefined {
    const blob = this.blobs.get(sha256);
    if (!blob) return undefined;
    this.blobs.delete(sha256);
    this.blobs.set(sha256, blob);
    return blob.slice();
  }

  /** Store verified bytes; a blob larger than the whole cache is not stored. */
  set(sha256: string, bytes: Uint8Array): void {
    if (bytes.length > this.maxBytes || this.maxEntries === 0) return;
    const prior = this.blobs.get(sha256);
    if (prior) {
      this.blobs.delete(sha256);
      this.bytes -= prior.length;
    }
    this.blobs.set(sha256, bytes.slice());
    this.bytes += bytes.length;
    for (const [key, blob] of this.blobs) {
      if (this.bytes <= this.maxBytes && this.blobs.size <= this.maxEntries) break;
      if (key === sha256) continue;
      this.blobs.delete(key);
      this.bytes -= blob.length;
    }
  }

  get size(): { entries: number; bytes: number } {
    return { entries: this.blobs.size, bytes: this.bytes };
  }
}
