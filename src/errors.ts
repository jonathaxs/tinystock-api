// Erro esperado, com status HTTP e codigo que o app consegue tratar (ex: "invalid_credentials").
// O errorHandler transforma em { error: { code, message } }.
export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}
