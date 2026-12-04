/**
 * @jest-environment node
 */

export {};

jest.mock('@llamaindex/liteparse-wasm', () => ({}), { virtual: true });

import type LlamaCloud from '@llamaindex/llama-cloud';
import { getFile } from '../lib/business/liteparse';

const realFetch = global.fetch;
const mockFetch = jest.fn();

function fakeClient(url: string): LlamaCloud {
  return {
    files: {
      content: jest.fn().mockResolvedValue({ url }),
    },
  } as unknown as LlamaCloud;
}

beforeEach(() => {
  mockFetch.mockReset();
  global.fetch = mockFetch as unknown as typeof fetch;
});

afterAll(() => {
  global.fetch = realFetch;
});

describe('liteparse getFile bounds', () => {
  it('returns file bytes within maxBytes and passes an AbortSignal timeout', async () => {
    mockFetch.mockResolvedValue(
      new Response('hello', {
        status: 200,
        headers: { 'content-length': '5' },
      })
    );

    const buf = await getFile(
      fakeClient('https://s3.example/doc.pdf'),
      'f1',
      10,
      1000
    );

    expect(buf.toString()).toBe('hello');
    const init = mockFetch.mock.calls[0]?.[1] as { signal?: AbortSignal };
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('rejects oversized Content-Length before buffering the body', async () => {
    let pulled = false;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull() {
          pulled = true;
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 }
    );
    mockFetch.mockResolvedValue(
      new Response(body, {
        status: 200,
        headers: { 'content-length': '1024' },
      })
    );

    await expect(
      getFile(fakeClient('https://s3.example/big.pdf'), 'f1', 16, 1000)
    ).rejects.toThrow(/exceeds maximum supported size/);
    expect(pulled).toBe(false);
    expect(cancelled).toBe(true);
  });

  it('aborts oversized chunked streams without Content-Length', async () => {
    let cancelled = false;
    let chunksEmitted = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          chunksEmitted += 1;
          controller.enqueue(new Uint8Array(8));
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 }
    );
    mockFetch.mockResolvedValue(new Response(body, { status: 200 }));

    await expect(
      getFile(fakeClient('https://s3.example/stream.pdf'), 'f1', 12, 1000)
    ).rejects.toThrow(/exceeds maximum supported size/);
    expect(cancelled).toBe(true);
    expect(chunksEmitted).toBe(2);
  });

  it('cancels non-2xx error bodies without buffering or reflecting upstream text', async () => {
    let pulled = false;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulled = true;
          controller.enqueue(
            new TextEncoder().encode(
              '<Error><Code>AccessDenied</Code><Message>secret-bucket-details</Message></Error>'
            )
          );
          controller.close();
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 }
    );
    mockFetch.mockResolvedValue(new Response(body, { status: 403 }));

    let caught: Error | undefined;
    try {
      await getFile(
        fakeClient('https://s3.example/private.pdf'),
        'f1',
        1024,
        1000
      );
    } catch (err) {
      caught = err as Error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect(caught?.message).toBe(
      'Could not fetch the file associated with the provided ID (HTTP 403).'
    );
    expect(caught?.message).not.toContain('AccessDenied');
    expect(caught?.message).not.toContain('secret-bucket-details');
    expect(pulled).toBe(false);
    expect(cancelled).toBe(true);
  });

  it('rejects when fetch exceeds the timeout', async () => {
    mockFetch.mockImplementation(
      (_url: string, init?: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(init.signal?.reason);
          });
        })
    );

    await expect(
      getFile(fakeClient('https://s3.example/slow.pdf'), 'f1', 1024, 30)
    ).rejects.toMatchObject({ name: 'TimeoutError' });
  });
});
