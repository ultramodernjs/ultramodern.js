export class HttpError extends Error {
  public status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// API handlers and the server plugin may load separate ESM and CJS copies.
const validationError = Symbol.for('@modern-js/bff-core/ValidationError');

export class ValidationError extends HttpError {
  readonly [validationError] = true;
  readonly code = 'VALIDATION_ERROR';

  static is(error: unknown): error is ValidationError {
    return (
      error instanceof Error &&
      validationError in error &&
      error[validationError] === true
    );
  }
}
