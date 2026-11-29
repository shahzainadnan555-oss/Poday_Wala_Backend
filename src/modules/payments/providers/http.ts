/**
 * HTTP transport for provider APIs.
 *
 * Adapters never call fetch directly: they receive an {@link HttpTransport}. Production uses
 * {@link fetchTransport} (TLS verification always on, no redirects followed, hard timeout). The dev
 * simulator plugs in an in-process transport that emulates the provider APIs (see ../simulator/), so the
 * real request-signing and response-verification code runs in development and tests.
 *
 * A timeout / network error / non-JSON body is an UNKNOWN outcome - never a payment failure.
 */
export interface HttpRequest {
  method: 'GET' | 'POST';
  url: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs: number;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  text: string;
}

/** Performs one HTTP exchange. */
export type HttpTransport = (request: HttpRequest) => Promise<HttpResponse>;

/** The provider did not answer in time (outcome unknown). */
export class ProviderTimeoutError extends Error {
  constructor(message = 'Payment provider timed out') {
    super(message);
    this.name = 'ProviderTimeoutError';
  }
}

/** Network failure before a response arrived (outcome unknown). */
export class ProviderNetworkError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ProviderNetworkError';
  }
}

/** Real network transport (Node fetch / undici). */
export const fetchTransport: HttpTransport = async (request) => {
  try {
    const response = await fetch(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.method === 'POST' ? request.body : undefined,
      redirect: 'manual',
      signal: AbortSignal.timeout(request.timeoutMs),
    });
    const text = await response.text();
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    return { status: response.status, headers, text };
  } catch (error) {
    const name = error instanceof Error ? error.name : '';
    if (name === 'TimeoutError' || name === 'AbortError') throw new ProviderTimeoutError();
    throw new ProviderNetworkError('Could not reach the payment provider', { cause: error });
  }
};

/** Parses a JSON body defensively (providers sometimes send JSON as text/html, or HTML error pages with 200). */
export function parseJsonBody(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return null;
  }
}

/** True for errors that mean "we don't know what happened" (inquire later). */
export function isUnknownOutcomeError(error: unknown): boolean {
  return error instanceof ProviderTimeoutError || error instanceof ProviderNetworkError;
}
