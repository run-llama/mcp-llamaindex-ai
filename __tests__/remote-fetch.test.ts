/**
 * @jest-environment node
 */

export {};

import { EventEmitter } from 'node:events';
import http, {
  createServer,
  type ClientRequest,
  type IncomingMessage,
  type RequestOptions,
  type Server,
} from 'node:http';
import https from 'node:https';
import net, { type AddressInfo, type LookupFunction } from 'node:net';
import { Readable } from 'node:stream';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';

const mockLookup = jest.fn();
jest.mock('node:dns/promises', () => ({
  lookup: (...args: unknown[]) => mockLookup(...args),
}));

import {
  BlockedUrlError,
  fetchRemoteFile,
  isBlockedAddress,
} from '../lib/business/remote-fetch';

type CapturedCall = {
  options: RequestOptions & { servername?: string; lookup?: LookupFunction };
  req: ClientRequest;
};

const capturedCalls: CapturedCall[] = [];

function resolvesTo(...addresses: string[]) {
  mockLookup.mockResolvedValue(
    addresses.map((address) => ({
      address,
      family: address.includes(':') ? 6 : 4,
    }))
  );
}

function makeIncomingMessage(
  statusCode: number,
  body: string | null = 'file bytes',
  headers: Record<string, string> = {}
): IncomingMessage {
  const stream = new Readable({
    read() {
      if (body !== null) {
        this.push(Buffer.from(body));
      }
      this.push(null);
    },
  }) as unknown as IncomingMessage;
  stream.statusCode = statusCode;
  stream.statusMessage = statusCode === 200 ? 'OK' : '';
  stream.headers = headers;
  return stream;
}

function makeRequestHandler(
  respond: () => IncomingMessage,
  hooks?: {
    remoteAddress?: string;
    stallHeaders?: boolean;
  }
) {
  return (
    options: RequestOptions & { servername?: string; lookup?: LookupFunction },
    onResponse?: (res: IncomingMessage) => void
  ): ClientRequest => {
    const req = new EventEmitter() as unknown as ClientRequest;
    const socket = new EventEmitter() as EventEmitter & {
      remoteAddress?: string;
      destroy: jest.Mock;
    };
    socket.remoteAddress = hooks?.remoteAddress;
    socket.destroy = jest.fn((err?: Error) => {
      if (err) {
        req.emit('error', err);
      }
    });

    (req as unknown as { end: jest.Mock }).end = jest.fn(() => {
      const signal = options.signal as AbortSignal | undefined;
      if (signal) {
        const onAbort = () => {
          req.emit('error', new Error('aborted'));
        };
        if (signal.aborted) {
          queueMicrotask(onAbort);
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      queueMicrotask(() => {
        req.emit('socket', socket);
        socket.emit('connect');
        if (socket.destroy.mock.calls.length > 0) {
          return;
        }
        if (hooks?.stallHeaders) {
          return;
        }
        onResponse?.(respond());
      });
    });

    capturedCalls.push({ options, req });
    return req;
  };
}

function invokeLookupAll(
  fn: LookupFunction,
  hostname: string
): Promise<Array<{ address: string; family: number }>> {
  return new Promise((resolve, reject) => {
    fn(hostname, { all: true }, (err, result) => {
      if (err) reject(err);
      else resolve(result as Array<{ address: string; family: number }>);
    });
  });
}

function invokeLookupSingle(
  fn: LookupFunction,
  hostname: string
): Promise<{ address: string; family: number | undefined }> {
  return new Promise((resolve, reject) => {
    fn(hostname, {}, (err, address, family) => {
      if (err) reject(err);
      else resolve({ address: address as string, family });
    });
  });
}

beforeEach(() => {
  mockLookup.mockReset();
  capturedCalls.length = 0;
  delete process.env.ALLOW_PRIVATE_UPLOAD_HOSTS;
});

describe('isBlockedAddress', () => {
  it.each([
    ['169.254.169.254', 'cloud metadata'],
    ['127.0.0.1', 'loopback'],
    ['10.1.2.3', 'RFC1918'],
    ['172.16.0.1', 'RFC1918'],
    ['172.31.255.255', 'RFC1918 upper bound'],
    ['192.0.2.1', 'RFC5737 TEST-NET-1'],
    ['192.168.1.1', 'RFC1918'],
    ['198.51.100.1', 'RFC5737 TEST-NET-2'],
    ['203.0.113.1', 'RFC5737 TEST-NET-3'],
    ['100.64.0.1', 'carrier-grade NAT'],
    ['0.0.0.0', 'this network'],
    ['255.255.255.255', 'broadcast'],
    ['::1', 'IPv6 loopback'],
    ['fd00::1', 'IPv6 unique-local'],
    ['fe80::1', 'IPv6 link-local'],
    ['fec0::1', 'IPv6 site-local'],
    ['::ffff:169.254.169.254', 'IPv4-mapped metadata'],
    ['::ffff:a9fe:a9fe', 'IPv4-mapped metadata, hex groups'],
    ['0:0:0:0:0:ffff:169.254.169.254', 'IPv4-mapped metadata, uncompressed'],
    ['::ffff:7f00:1', 'IPv4-mapped loopback, hex groups'],
    ['::ffff:0:127.0.0.1', 'IPv4-translated loopback'],
    ['::169.254.169.254', 'IPv4-compatible metadata'],
    ['64:ff9b::169.254.169.254', 'NAT64 metadata'],
    ['64:ff9b:1::1', 'local-use NAT64'],
    ['100::1', 'discard-only IPv6'],
    ['2001::1', 'Teredo / IETF protocol assignments'],
    ['2001:2::1', 'IPv6 benchmarking'],
    ['2001:1ff::1', '2001::/23 upper bound'],
    ['2001:db8::1', 'IPv6 documentation'],
    ['2002:a9fe:a9fe::1', '6to4 via link-local gateway'],
    ['3fff::1', 'RFC9637 documentation'],
    ['3fff:fff::1', '3fff::/20 upper bound'],
    ['5f00::1', 'RFC9602 SRv6 internal SID'],
    ['0:0:0:0:0:0:0:1', 'IPv6 loopback, uncompressed'],
    ['::', 'unspecified'],
    ['ff02::1', 'multicast'],
  ])('blocks %s (%s)', (address) => {
    expect(isBlockedAddress(address)).toBe(true);
  });

  it.each([
    ['8.8.8.8'],
    ['172.32.0.1'],
    ['100.128.0.1'],
    ['2001:200::1'],
    ['2606:4700::1111'],
    ['3fff:1000::1'],
    ['fc::1'],
    ['::ffff:8.8.8.8'],
    ['2002:0808:0808::1'],
  ])('allows the public address %s', (address) => {
    expect(isBlockedAddress(address)).toBe(false);
  });
});

describe('fetchRemoteFile', () => {
  let httpRequestSpy: jest.SpyInstance;
  let httpsRequestSpy: jest.SpyInstance;

  beforeEach(() => {
    httpRequestSpy = jest.spyOn(http, 'request');
    httpsRequestSpy = jest.spyOn(https, 'request');
  });

  afterEach(() => {
    httpRequestSpy.mockRestore();
    httpsRequestSpy.mockRestore();
  });

  it('fetches a URL pinned to the validated public address with SNI and default headers', async () => {
    resolvesTo('93.184.216.34');
    httpsRequestSpy.mockImplementation(
      makeRequestHandler(() => makeIncomingMessage(200, 'file bytes'))
    );

    const response = await fetchRemoteFile('https://example.com./doc.pdf?a=1');

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('file bytes');
    expect(httpsRequestSpy).toHaveBeenCalledTimes(1);
    const opts = capturedCalls[0]!.options;
    expect(opts.agent).toBe(false);
    expect(opts.servername).toBe('example.com');
    expect(opts.headers).toEqual({
      'User-Agent': 'LlamaCloud-MCP/1.0',
      Accept: '*/*',
      'Accept-Encoding': 'gzip, deflate, br',
      Host: 'example.com.',
    });
    expect(opts.path).toBe('/doc.pdf?a=1');
    expect(opts.lookup).toBeDefined();
    expect(await invokeLookupAll(opts.lookup!, 'example.com.')).toEqual([
      { address: '93.184.216.34', family: 4 },
    ]);
    expect(await invokeLookupSingle(opts.lookup!, 'example.com.')).toEqual({
      address: '93.184.216.34',
      family: 4,
    });
  });

  it('pins the single resolution at connect time so DNS rebinding cannot reach a private IP', async () => {
    mockLookup
      .mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])
      .mockResolvedValueOnce([{ address: '169.254.169.254', family: 4 }]);
    httpsRequestSpy.mockImplementation(
      makeRequestHandler(() => makeIncomingMessage(200, 'public bytes'))
    );

    const response = await fetchRemoteFile('https://rebind.test/doc.pdf');

    expect(response.status).toBe(200);
    expect(mockLookup).toHaveBeenCalledTimes(1);
    const opts = capturedCalls[0]!.options;
    expect(await invokeLookupAll(opts.lookup!, 'rebind.test')).toEqual([
      { address: '93.184.216.34', family: 4 },
    ]);
    expect(await invokeLookupSingle(opts.lookup!, 'rebind.test')).toEqual({
      address: '93.184.216.34',
      family: 4,
    });
    expect(mockLookup).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['169.254.169.254', 4],
    ['::ffff:127.0.0.1', 6],
  ])(
    'rejects a redirect hop when DNS rebounds to %s',
    async (reboundIp, family) => {
      mockLookup
        .mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])
        .mockResolvedValueOnce([{ address: reboundIp, family }]);
      httpsRequestSpy.mockImplementationOnce(
        makeRequestHandler(() =>
          makeIncomingMessage(302, null, {
            location: 'https://rebind.test/secret',
          })
        )
      );

      await expect(
        fetchRemoteFile('https://rebind.test/start')
      ).rejects.toThrow(BlockedUrlError);
      expect(httpsRequestSpy).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['169.254.169.254', '::ffff:127.0.0.1'])(
    'destroys the socket if connect reports blocked remoteAddress %s',
    async (remoteAddress) => {
      resolvesTo('93.184.216.34');
      httpsRequestSpy.mockImplementation(
        makeRequestHandler(() => makeIncomingMessage(200, 'secret'), {
          remoteAddress,
        })
      );

      await expect(
        fetchRemoteFile('https://example.com/doc.pdf')
      ).rejects.toThrow(BlockedUrlError);
    }
  );

  it('refuses a hostname that resolves to an internal address', async () => {
    resolvesTo('169.254.169.254');

    await expect(fetchRemoteFile('https://evil.test/doc.pdf')).rejects.toThrow(
      BlockedUrlError
    );
    expect(httpRequestSpy).not.toHaveBeenCalled();
    expect(httpsRequestSpy).not.toHaveBeenCalled();
  });

  it('refuses a name that answers with one public and one private address', async () => {
    resolvesTo('93.184.216.34', '10.0.0.5');

    await expect(fetchRemoteFile('https://split.test/doc.pdf')).rejects.toThrow(
      BlockedUrlError
    );
    expect(httpRequestSpy).not.toHaveBeenCalled();
    expect(httpsRequestSpy).not.toHaveBeenCalled();
  });

  it.each([
    'http://169.254.169.254/latest/meta-data/',
    'http://127.0.0.1/admin',
    'http://[::ffff:169.254.169.254]/latest/meta-data/',
    'http://[::ffff:127.0.0.1]/admin',
    'http://100.64.0.1/internal',
  ])(
    'refuses literal internal address %s without resolving it',
    async (url) => {
      await expect(fetchRemoteFile(url)).rejects.toThrow(BlockedUrlError);
      expect(mockLookup).not.toHaveBeenCalled();
      expect(httpRequestSpy).not.toHaveBeenCalled();
      expect(httpsRequestSpy).not.toHaveBeenCalled();
    }
  );

  it('allows a public IP literal without setting TLS SNI servername', async () => {
    httpsRequestSpy.mockImplementation(
      makeRequestHandler(() => makeIncomingMessage(200, 'ok'))
    );

    const response = await fetchRemoteFile('https://93.184.216.34/doc.pdf');

    expect(response.status).toBe(200);
    expect(mockLookup).not.toHaveBeenCalled();
    expect(capturedCalls[0]!.options.servername).toBeUndefined();
  });

  it('refuses a scheme that is not http or https', async () => {
    await expect(fetchRemoteFile('file:///etc/passwd')).rejects.toThrow(
      /Only http and https/
    );
    expect(httpRequestSpy).not.toHaveBeenCalled();
    expect(httpsRequestSpy).not.toHaveBeenCalled();
  });

  it('re-checks the destination on a redirect', async () => {
    resolvesTo('93.184.216.34');
    httpsRequestSpy.mockImplementationOnce(
      makeRequestHandler(() =>
        makeIncomingMessage(302, null, {
          location: 'http://169.254.169.254/latest/meta-data/',
        })
      )
    );

    await expect(
      fetchRemoteFile('https://public.test/doc.pdf')
    ).rejects.toThrow(BlockedUrlError);
    expect(httpsRequestSpy).toHaveBeenCalledTimes(1);
    expect(httpRequestSpy).not.toHaveBeenCalled();
  });

  it('follows a redirect that stays public', async () => {
    resolvesTo('93.184.216.34');
    httpsRequestSpy
      .mockImplementationOnce(
        makeRequestHandler(() =>
          makeIncomingMessage(302, null, {
            location: 'https://cdn.example.com/doc.pdf',
          })
        )
      )
      .mockImplementationOnce(
        makeRequestHandler(() => makeIncomingMessage(200, 'file bytes'))
      );

    const response = await fetchRemoteFile('https://example.com/doc.pdf');

    expect(response.status).toBe(200);
    expect(httpsRequestSpy).toHaveBeenCalledTimes(2);
  });

  it('gives up on a redirect loop', async () => {
    resolvesTo('93.184.216.34');
    httpsRequestSpy.mockImplementation(
      makeRequestHandler(() =>
        makeIncomingMessage(302, null, {
          location: 'https://example.com/again',
        })
      )
    );

    await expect(
      fetchRemoteFile('https://example.com/doc.pdf')
    ).rejects.toThrow(/Gave up after/);
  });

  it('rejects out-of-range HTTP statuses cleanly', async () => {
    resolvesTo('93.184.216.34');
    httpsRequestSpy.mockImplementation(
      makeRequestHandler(() => makeIncomingMessage(101, null))
    );

    await expect(
      fetchRemoteFile('https://example.com/upgrade')
    ).rejects.toThrow(BlockedUrlError);
  });

  it('aborts with a TimeoutError when headers exceed the deadline', async () => {
    resolvesTo('93.184.216.34');
    httpsRequestSpy.mockImplementation(
      makeRequestHandler(() => makeIncomingMessage(200), { stallHeaders: true })
    );

    await expect(
      fetchRemoteFile('https://example.com/slow-headers', 50, 50)
    ).rejects.toMatchObject({ name: 'TimeoutError' });
  });

  it('lets an operator opt in to internal hosts', async () => {
    process.env.ALLOW_PRIVATE_UPLOAD_HOSTS = 'true';
    httpRequestSpy.mockImplementation(
      makeRequestHandler(() => makeIncomingMessage(200, 'internal bytes'))
    );

    const response = await fetchRemoteFile('http://files.internal/doc.pdf');

    expect(response.status).toBe(200);
    expect(mockLookup).not.toHaveBeenCalled();
    expect(capturedCalls[0]!.options.lookup).toBeUndefined();
  });

  it('does not treat any other value as opting in', async () => {
    process.env.ALLOW_PRIVATE_UPLOAD_HOSTS = 'yes';
    resolvesTo('10.0.0.5');

    await expect(
      fetchRemoteFile('http://files.internal/doc.pdf')
    ).rejects.toThrow(BlockedUrlError);
  });

  it('tells a caller nothing about which internal names exist', async () => {
    mockLookup.mockRejectedValueOnce(new Error('ENOTFOUND'));
    const missing = await fetchRemoteFile('https://nope.internal/x').then(
      () => '',
      (e: Error) => e.message
    );

    resolvesTo('10.0.0.5');
    const internal = await fetchRemoteFile('https://wiki.internal/x').then(
      () => '',
      (e: Error) => e.message
    );

    expect(missing).toBe(
      '"nope.internal" could not be fetched. Provide a publicly reachable URL.'
    );
    expect(internal).toBe(
      '"wiki.internal" could not be fetched. Provide a publicly reachable URL.'
    );
    expect(missing.replace('nope', 'wiki')).toBe(internal);
  });

  it('follows a longer redirect chain than three hops', async () => {
    resolvesTo('93.184.216.34');
    for (let i = 0; i < 5; i++) {
      httpsRequestSpy.mockImplementationOnce(
        makeRequestHandler(() =>
          makeIncomingMessage(302, null, {
            location: `https://example.com/hop${i}`,
          })
        )
      );
    }
    httpsRequestSpy.mockImplementationOnce(
      makeRequestHandler(() => makeIncomingMessage(200, 'ok'))
    );

    const response = await fetchRemoteFile('https://example.com/doc.pdf');

    expect(response.status).toBe(200);
  });
});

describe('fetchRemoteFile real HTTP transport', () => {
  let server: Server;
  let port: number;
  let lastRequestHeaders: http.IncomingHttpHeaders = {};
  let redirectSocketClosed: Promise<void>;
  let resolveRedirectSocketClosed: (() => void) | undefined;

  beforeAll(async () => {
    server = createServer((req, res) => {
      lastRequestHeaders = req.headers;
      if (req.url === '/redirect-with-body') {
        req.socket.once('close', () => resolveRedirectSocketClosed?.());
        res.writeHead(302, {
          Location: `http://127.0.0.1:${port}/final`,
          'Content-Type': 'text/plain',
        });
        res.write('redirect body chunk');
        return;
      }
      if (req.url === '/final') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('final body');
        return;
      }
      if (req.url === '/gzip') {
        const payload = gzipSync(Buffer.from('compressed gzip payload'));
        res.writeHead(200, {
          'Content-Type': 'text/plain',
          'Content-Encoding': 'gzip',
          'Content-Length': String(payload.length),
        });
        res.end(payload);
        return;
      }
      if (req.url === '/deflate') {
        const payload = deflateSync(Buffer.from('compressed deflate payload'));
        res.writeHead(200, {
          'Content-Type': 'text/plain',
          'Content-Encoding': 'deflate',
          'Content-Length': String(payload.length),
        });
        res.end(payload);
        return;
      }
      if (req.url === '/br') {
        const payload = brotliCompressSync(
          Buffer.from('compressed brotli payload')
        );
        res.writeHead(200, {
          'Content-Type': 'text/plain',
          'Content-Encoding': 'br',
          'Content-Length': String(payload.length),
        });
        res.end(payload);
        return;
      }
      if (req.url === '/empty') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.url === '/stall-headers') {
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  });

  beforeEach(() => {
    process.env.ALLOW_PRIVATE_UPLOAD_HOSTS = 'true';
    lastRequestHeaders = {};
    redirectSocketClosed = new Promise<void>((resolve) => {
      resolveRedirectSocketClosed = resolve;
    });
  });

  it('sends Fetch-compatible default headers and destroys redirect sockets', async () => {
    const response = await fetchRemoteFile(
      `http://127.0.0.1:${port}/redirect-with-body`
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('final body');
    expect(lastRequestHeaders['user-agent']).toBe('LlamaCloud-MCP/1.0');
    expect(lastRequestHeaders['accept']).toBe('*/*');
    expect(lastRequestHeaders['accept-encoding']).toBe('gzip, deflate, br');
    await expect(
      Promise.race([
        redirectSocketClosed,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('redirect socket leaked')), 1000)
        ),
      ])
    ).resolves.toBeUndefined();
  });

  it.each([
    ['/gzip', 'compressed gzip payload'],
    ['/deflate', 'compressed deflate payload'],
    ['/br', 'compressed brotli payload'],
  ])(
    'decompresses %s responses and strips encoding headers',
    async (path, expected) => {
      const response = await fetchRemoteFile(`http://127.0.0.1:${port}${path}`);

      expect(response.status).toBe(200);
      expect(response.headers.get('content-encoding')).toBeNull();
      expect(response.headers.get('content-length')).toBeNull();
      expect(await response.text()).toBe(expected);
    }
  );

  it('handles real 204 responses without a body', async () => {
    const response = await fetchRemoteFile(`http://127.0.0.1:${port}/empty`);

    expect(response.status).toBe(204);
    expect(response.body).toBeNull();
  });

  it('aborts with TimeoutError against a real server that never sends headers', async () => {
    await expect(
      fetchRemoteFile(`http://127.0.0.1:${port}/stall-headers`, 150, 150)
    ).rejects.toMatchObject({ name: 'TimeoutError' });
  });

  it('rejects 101 Switching Protocols without hanging', async () => {
    const rawServer = net.createServer((socket) => {
      socket.once('data', () => {
        socket.write(
          'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'
        );
      });
    });
    await new Promise<void>((resolve) =>
      rawServer.listen(0, '127.0.0.1', resolve)
    );
    const rawPort = (rawServer.address() as AddressInfo).port;
    try {
      await expect(
        fetchRemoteFile(`http://127.0.0.1:${rawPort}/ws`, 1000, 1000)
      ).rejects.toThrow(BlockedUrlError);
    } finally {
      await new Promise<void>((resolve) => rawServer.close(() => resolve()));
    }
  });

  it('rejects promptly when the peer closes before sending headers', async () => {
    const rawServer = net.createServer((socket) => {
      socket.once('data', () => socket.end());
    });
    await new Promise<void>((resolve) =>
      rawServer.listen(0, '127.0.0.1', resolve)
    );
    const rawPort = (rawServer.address() as AddressInfo).port;
    try {
      await expect(
        fetchRemoteFile(`http://127.0.0.1:${rawPort}/drop`, 1000, 1000)
      ).rejects.toThrow();
    } finally {
      await new Promise<void>((resolve) => rawServer.close(() => resolve()));
    }
  });

  it('invokes pinned lookup on real net.Socket and destroys socket if peer is private', async () => {
    delete process.env.ALLOW_PRIVATE_UPLOAD_HOSTS;
    mockLookup
      .mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])
      .mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }]);
    const realHttpRequest = http.request.bind(http);
    const observedPinned: string[] = [];
    const spy = jest.spyOn(http, 'request').mockImplementation(((
      options: RequestOptions & { lookup?: LookupFunction },
      cb?: (res: IncomingMessage) => void
    ) => {
      const originalLookup = options.lookup!;
      const wrappedLookup: LookupFunction = (hostname, opts, callback) => {
        originalLookup(hostname, opts, (err, addr) => {
          if (err) {
            callback(err, '', 4);
            return;
          }
          if (Array.isArray(addr)) {
            observedPinned.push(...addr.map((entry) => entry.address));
            callback(null, [{ address: '127.0.0.1', family: 4 }]);
          } else {
            observedPinned.push(addr);
            callback(null, '127.0.0.1', 4);
          }
        });
      };
      return realHttpRequest({ ...options, lookup: wrappedLookup }, cb);
    }) as typeof http.request);

    try {
      await expect(
        fetchRemoteFile(`http://rebind.test:${port}/final`, 1000, 1000)
      ).rejects.toThrow(BlockedUrlError);
      expect(mockLookup).toHaveBeenCalledTimes(1);
      expect(observedPinned).toEqual(['93.184.216.34']);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('the spelling the URL parser produces', () => {
  function hostnameOf(url: string): string {
    return new URL(url).hostname.replace(/^\[|\]$/g, '');
  }

  it.each([
    [
      'http://[0:0:0:0:0:ffff:169.254.169.254]/',
      'uncompressed mapped metadata',
    ],
    ['http://[::ffff:169.254.169.254]/', 'dotted mapped metadata'],
    ['http://[::ffff:a9fe:a9fe]/', 'hex mapped metadata'],
    ['http://[::ffff:7f00:1]/', 'hex mapped loopback'],
    ['http://[0:0:0:0:0:0:0:1]/', 'uncompressed loopback'],
    ['http://[::169.254.169.254]/', 'IPv4-compatible metadata'],
    ['http://[64:ff9b::169.254.169.254]/', 'NAT64 metadata'],
    ['http://[2002:a9fe:a9fe::1]/', '6to4 carrying a link-local gateway'],
    ['http://[ff02::1]/', 'multicast'],
    ['http://2852039166/', 'decimal IPv4'],
    ['http://0251.0376.0251.0376/', 'octal IPv4'],
    ['http://169.254.169.254./', 'trailing dot'],
  ])('blocks %s (%s)', (url) => {
    expect(isBlockedAddress(hostnameOf(url))).toBe(true);
  });

  it.each([
    ['http://[2606:4700::1111]/', 'public IPv6'],
    ['http://[fc::1]/', 'global unicast'],
    ['http://[::ffff:8.8.8.8]/', 'mapped public address'],
    ['http://8.8.8.8/', 'public IPv4'],
  ])('allows %s (%s)', (url) => {
    expect(isBlockedAddress(hostnameOf(url))).toBe(false);
  });
});
