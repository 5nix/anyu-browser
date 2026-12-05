import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import type { ClientRequest, IncomingMessage, Session } from 'electron';
import { createSessionFetch, type SessionRequestOptions } from '../../src/main/update-fetch.ts';

class FakeClientRequest extends EventEmitter {
  headers = new Map<string, string>();
  aborted = false;
  ended = false;
  followRedirectCalled = false;

  setHeader(name: string, value: string): void {
    this.headers.set(name.toLowerCase(), value);
  }
  abort(): void {
    this.aborted = true;
  }
  followRedirect(): void {
    this.followRedirectCalled = true;
  }
  end(): void {
    this.ended = true;
  }
}

class FakeIncomingMessage extends EventEmitter {
  statusCode: number;
  statusMessage: string;
  headers: Record<string, string | string[]>;

  constructor(statusCode: number, headers: Record<string, string | string[]> = {}, statusMessage = 'OK') {
    super();
    this.statusCode = statusCode;
    this.statusMessage = statusMessage;
    this.headers = headers;
  }
}

describe('createSessionFetch', () => {
  const fakeSession = {} as Session;

  it('returns 3xx Response with Location on manual redirect without calling followRedirect', async () => {
    const requests: { opts: SessionRequestOptions; req: FakeClientRequest }[] = [];
    const sessionFetch = createSessionFetch(() => fakeSession, (opts) => {
      const req = new FakeClientRequest();
      requests.push({ opts, req });
      queueMicrotask(() => {
        req.emit('redirect', 302, 'GET', 'https://release-assets.githubusercontent.com/pkg.zip?sig=1', {
          location: ['https://release-assets.githubusercontent.com/pkg.zip?sig=1'],
        });
        // Electron emits an abort/cancelled error after an unfollowed manual redirect.
        req.emit('error', new Error('net::ERR_ABORTED'));
      });
      return req as unknown as ClientRequest;
    });

    const res = await sessionFetch('https://github.com/5nix/anyu-browser/releases/download/v0.7.3/SHA256SUMS.txt', {
      redirect: 'manual',
    });

    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), 'https://release-assets.githubusercontent.com/pkg.zip?sig=1');
    assert.equal(res.url, 'https://github.com/5nix/anyu-browser/releases/download/v0.7.3/SHA256SUMS.txt');
    assert.equal(requests[0].opts.session, fakeSession);
    assert.equal(requests[0].opts.redirect, 'manual');
    assert.equal(requests[0].req.followRedirectCalled, false);
    assert.equal(requests[0].req.aborted, true);
  });

  it('streams response chunks and aborts the underlying request when aborted mid-stream', async () => {
    let activeReq!: FakeClientRequest;
    let activeRes!: FakeIncomingMessage;
    const sessionFetch = createSessionFetch(() => fakeSession, () => {
      activeReq = new FakeClientRequest();
      activeRes = new FakeIncomingMessage(200, { 'content-length': '10', 'content-type': 'application/octet-stream' });
      queueMicrotask(() => {
        activeReq.emit('response', activeRes as unknown as IncomingMessage);
        activeRes.emit('data', Buffer.from('hello'));
        activeRes.emit('data', Buffer.from('world'));
        activeRes.emit('end');
      });
      return activeReq as unknown as ClientRequest;
    });

    const res = await sessionFetch('https://objects.githubusercontent.com/asset', {
      headers: { Accept: 'application/octet-stream' },
      redirect: 'manual',
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-length'), '10');
    assert.equal(activeReq.headers.get('accept'), 'application/octet-stream');
    assert.equal(await res.text(), 'helloworld');

    const controller = new AbortController();
    const abortingFetch = createSessionFetch(() => fakeSession, () => {
      activeReq = new FakeClientRequest();
      activeRes = new FakeIncomingMessage(200);
      queueMicrotask(() => {
        activeReq.emit('response', activeRes as unknown as IncomingMessage);
        activeRes.emit('data', Buffer.from('part'));
      });
      return activeReq as unknown as ClientRequest;
    });

    const streamRes = await abortingFetch('https://objects.githubusercontent.com/asset', { signal: controller.signal });
    const reader = streamRes.body!.getReader();
    const first = await reader.read();
    assert.equal(Buffer.from(first.value!).toString(), 'part');
    controller.abort(new Error('gate-closed'));
    await assert.rejects(reader.read(), /gate-closed/);
    assert.equal(activeReq.aborted, true);
  });
});
