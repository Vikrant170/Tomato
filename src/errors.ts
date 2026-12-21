export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details: Record<string, unknown>;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    details: Record<string, unknown> = {}
  ) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    this.name = 'AppError';
  }
}

export function formatErrorResponse(
  code: string,
  message: string,
  details: Record<string, unknown> = {}
) {
  return {
    error: {
      code,
      message,
      details,
    },
  };
}

