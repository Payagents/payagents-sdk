import { PayAgentsError, normalizeErrorCode } from './errors';

export const DEFAULT_BASE_URL = 'https://api.payagents.io';

export interface HttpClientOptions {
  apiKey: string;
  /**
   * Base URL of the PayAgents API. Falls back to the PAYAGENTS_API_URL env var,
   * then to the production default.
   */
  baseUrl?: string;
  /** Injectable fetch (for tests / non-global-fetch runtimes). */
  fetch?: typeof fetch;
}

function resolveBaseUrl(explicit?: string): string {
  if (explicit) return explicit.replace(/\/+$/, '');
  const env =
    typeof process !== 'undefined' && process.env
      ? process.env.PAYAGENTS_API_URL
      : undefined;
  if (env) return env.replace(/\/+$/, '');
  return DEFAULT_BASE_URL;
}

/**
 * A tiny typed HTTP client. Sets bearer auth + JSON headers and throws
 * `PayAgentsError` on any non-2xx response.
 */
export class HttpClient {
  readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: HttpClientOptions) {
    if (!opts || !opts.apiKey) {
      throw new PayAgentsError({
        status: 0,
        code: 'unauthorized',
        message: 'An apiKey is required to construct the PayAgents client.',
      });
    }
    this.apiKey = opts.apiKey;
    this.baseUrl = resolveBaseUrl(opts.baseUrl);
    const f = opts.fetch ?? (typeof fetch !== 'undefined' ? fetch : undefined);
    if (!f) {
      throw new PayAgentsError({
        status: 0,
        code: 'network_error',
        message:
          'No fetch implementation available. Pass one via the `fetch` option or run on Node 18+.',
      });
    }
    // Bind to preserve `this` for global fetch.
    this.fetchImpl = f.bind(globalThis);
  }

  get<T>(path: string): Promise<T> {
    return this.request<T>('GET', path);
  }

  post<T>(path: string, body?: unknown): Promise<T> {
    return this.request<T>('POST', path, body);
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const url = `${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method,
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (err) {
      throw new PayAgentsError({
        status: 0,
        code: 'network_error',
        message: `Network request to ${url} failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
        cause: err,
      });
    }

    const parsed = await readBody(res);

    if (!res.ok) {
      const rawCode =
        parsed && typeof parsed === 'object'
          ? (parsed as Record<string, unknown>).code ??
            (parsed as Record<string, unknown>).error ??
            // Charge endpoints discriminate errors via the `status` field
            // (e.g. 422 { status: 'invalid_payment', reason }).
            (parsed as Record<string, unknown>).status
          : undefined;
      const messageFromBody =
        parsed && typeof parsed === 'object'
          ? ((parsed as Record<string, unknown>).message as string | undefined)
          : typeof parsed === 'string'
            ? parsed
            : undefined;
      throw new PayAgentsError({
        status: res.status,
        code: normalizeErrorCode(res.status, rawCode),
        message:
          messageFromBody ?? `Request to ${path} failed with status ${res.status}`,
        body: parsed,
      });
    }

    return parsed as T;
  }
}

async function readBody(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text) return undefined;
  const contentType = res.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  // Attempt JSON anyway — many APIs omit the header — but fall back to text.
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
