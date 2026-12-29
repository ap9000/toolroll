/** A refusal with a code a transport sends as is (the phone's RPC error `{code, message}`). */
export class EngineError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}
