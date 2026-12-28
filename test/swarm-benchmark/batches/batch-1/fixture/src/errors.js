/** A request that cannot be fulfilled; `status` is the HTTP status the caller sees. */
export class LibraryError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
