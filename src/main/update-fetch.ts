import type { ClientRequest, IncomingMessage, Session } from 'electron';
import type { FetchLike } from './updater.ts';

export interface SessionRequestOptions {
  url: string;
  method: string;
  session: Session;
  redirect: 'follow' | 'error' | 'manual';
  cache: 'no-store';
  bypassCustomProtocolHandlers: true;
}

export type RequestFactory = (options: SessionRequestOptions) => ClientRequest;

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

function toHeaders(raw: Record<string, string | string[]> | undefined): Headers {
  const headers = new Headers();
  if (!raw) return headers;
  for (const [name, value] of Object.entries(raw)) {
    const values = Array.isArray(value) ? value : [value];
    for (const item of values) {
      if (typeof item !== 'string') continue;
      try {
        headers.append(name, item);
      } catch {
        // Ignore malformed upstream headers rather than aborting a valid response.
      }
    }
  }
  return headers;
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
}

function attachUrl(response: Response, url: string): Response {
  try {
    Object.defineProperty(response, 'url', { value: url, configurable: true });
  } catch {
    // Best-effort only; callers treat empty response.url as unchanged.
  }
  return response;
}

/**
 * Session-scoped FetchLike built on Electron's `net.request` so `redirect: 'manual'`
 * returns the 3xx response + `Location` header instead of cancelling with ERR_ABORTED
 * (which `session.fetch` does when given `redirect: 'manual'`).
 */
export function createSessionFetch(getSession: () => Session, createRequest: RequestFactory): FetchLike {
  return (url: string, init?: RequestInit): Promise<Response> => new Promise((resolve, reject) => {
    const signal = init?.signal ?? undefined;
    if (signal?.aborted) {
      reject(abortError(signal));
      return;
    }

    const redirect = init?.redirect ?? 'follow';
    const request = createRequest({
      url,
      method: (init?.method ?? 'GET').toUpperCase(),
      session: getSession(),
      redirect,
      cache: 'no-store',
      bypassCustomProtocolHandlers: true,
    });

    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => {
        try {
          request.setHeader(key, value);
        } catch {
          // Ignore disallowed headers.
        }
      });
    }

    let settled = false;
    const cleanupSignal = () => {
      if (signal) signal.removeEventListener('abort', onAbortBeforeResponse);
    };
    const settleResolve = (response: Response) => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      resolve(response);
    };
    const settleReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      reject(err);
    };
    const onAbortBeforeResponse = () => {
      const err = signal ? abortError(signal) : new DOMException('The operation was aborted.', 'AbortError');
      settleReject(err);
      try { request.abort(); } catch { /* ignore */ }
    };
    if (signal) signal.addEventListener('abort', onAbortBeforeResponse, { once: true });

    request.once('login', (_info, callback) => {
      try { callback(); } catch { /* ignore */ }
      settleReject(new Error('HTTP authentication required'));
      try { request.abort(); } catch { /* ignore */ }
    });

    if (redirect === 'manual' || redirect === 'error') {
      request.on('redirect', (statusCode, _method, redirectUrl, responseHeaders) => {
        if (settled) return;
        if (redirect === 'error') {
          settleReject(new TypeError('Unexpected redirect'));
          try { request.abort(); } catch { /* ignore */ }
          return;
        }
        const status = statusCode >= 300 && statusCode <= 399 ? statusCode : 302;
        const headers = toHeaders(responseHeaders);
        if (redirectUrl) headers.set('location', redirectUrl);
        settleResolve(attachUrl(new Response(null, { status, headers }), url));
        try { request.abort(); } catch { /* ignore */ }
      });
    }

    request.on('error', (error) => {
      settleReject(error);
    });

    request.once('response', (incoming: IncomingMessage) => {
      if (settled) return;
      const status = incoming.statusCode;
      const headers = toHeaders(incoming.headers);
      if (NULL_BODY_STATUSES.has(status) || status < 200) {
        settleResolve(attachUrl(new Response(null, { status, statusText: incoming.statusMessage, headers }), url));
        return;
      }

      let streamClosed = false;
      let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
      const onAbortDuringStream = () => {
        if (!streamClosed) {
          streamClosed = true;
          try { streamController?.error(signal ? abortError(signal) : new DOMException('The operation was aborted.', 'AbortError')); } catch { /* ignore */ }
        }
        try { request.abort(); } catch { /* ignore */ }
      };
      const detachStreamAbort = () => {
        if (signal) signal.removeEventListener('abort', onAbortDuringStream);
      };

      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          if (signal?.aborted) {
            onAbortDuringStream();
            return;
          }
          if (signal) signal.addEventListener('abort', onAbortDuringStream, { once: true });

          incoming.on('data', (chunk: Buffer) => {
            if (streamClosed) return;
            try {
              controller.enqueue(new Uint8Array(chunk));
            } catch {
              streamClosed = true;
              detachStreamAbort();
              try { request.abort(); } catch { /* ignore */ }
            }
          });
          incoming.once('end', () => {
            if (streamClosed) return;
            streamClosed = true;
            detachStreamAbort();
            try { controller.close(); } catch { /* ignore */ }
          });
          incoming.on('error', (err: Error) => {
            if (streamClosed) return;
            streamClosed = true;
            detachStreamAbort();
            try { controller.error(err); } catch { /* ignore */ }
          });
          incoming.once('aborted', () => {
            if (streamClosed) return;
            streamClosed = true;
            detachStreamAbort();
            try { controller.error(new Error('Response aborted')); } catch { /* ignore */ }
          });
        },
        cancel() {
          streamClosed = true;
          detachStreamAbort();
          try { request.abort(); } catch { /* ignore */ }
        },
      });

      settleResolve(attachUrl(new Response(body, { status, statusText: incoming.statusMessage, headers }), url));
    });

    request.end();
  });
}
