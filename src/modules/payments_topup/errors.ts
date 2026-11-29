/** Raised for malformed top-up inputs (non-positive amount, missing ids, ...). */
export class InvalidTopupInputError extends Error {
  override readonly name = "InvalidTopupInputError";
}

/** Raised when a key or notification disagrees with the stored top-up (different payload). */
export class TopupMismatchError extends Error {
  override readonly name = "TopupMismatchError";
}

/** Raised when a verified notification refers to a top-up we do not know. */
export class TopupNotFoundError extends Error {
  override readonly name = "TopupNotFoundError";
}
