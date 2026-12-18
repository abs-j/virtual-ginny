export class LlmError extends Error {
  constructor(message: string, public status = 500, public code?: string) { super(message); }
}
