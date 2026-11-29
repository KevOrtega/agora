export type BusinessDirectoryErrorCode =
  | "invalid_input"
  | "not_found"
  | "duplicate_phone"
  | "invalid_transition";

/** Base class for every domain error raised by the business directory. */
export class BusinessDirectoryError extends Error {
  constructor(
    readonly code: BusinessDirectoryErrorCode,
    message: string,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export class InvalidBusinessInputError extends BusinessDirectoryError {
  constructor(message: string) {
    super("invalid_input", message);
  }
}

export class BusinessNotFoundError extends BusinessDirectoryError {
  constructor(readonly businessId: string) {
    super("not_found", `business ${businessId} not found`);
  }
}

export class DuplicateBusinessPhoneError extends BusinessDirectoryError {
  constructor() {
    super("duplicate_phone", "a business with this WhatsApp number already exists");
  }
}

/** The requested status change is not allowed from the current state. Nothing was written. */
export class InvalidStatusTransitionError extends BusinessDirectoryError {
  constructor(message: string) {
    super("invalid_transition", message);
  }
}
