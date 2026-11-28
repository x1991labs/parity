/** Opaque object storage. Values are always ciphertext produced by artifacts.ts. */
export interface BlobStore {
  readonly name: 'r2' | 'r2-binding' | 'postgres' | 'memory';
  put(key: string, data: Uint8Array): Promise<void>;
  /** null when the object does not exist. */
  get(key: string): Promise<Uint8Array | null>;
  /** Deleting a missing object is not an error. */
  delete(keys: string[]): Promise<void>;
}

/** The blob store could not be reached or rejected the request. */
export class BlobStoreError extends Error {
  readonly status: number | null;
  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = 'BlobStoreError';
    this.status = status;
  }
}
