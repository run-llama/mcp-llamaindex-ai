import 'server-only';
import { lookup } from 'node:dns/promises';
import http, {
  type IncomingHttpHeaders,
  type IncomingMessage,
} from 'node:http';
import https from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { pipeline, Readable, type Transform } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { getLogger } from '../observability/logger';

export class BlockedUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BlockedUrlError';
  }
}

// Opt-in only; never inferred from deployment or auth mode.
function privateHostsAllowed(): boolean {
  return process.env.ALLOW_PRIVATE_UPLOAD_HOSTS?.trim() === 'true';
}

// Followed manually so every redirect hop is re-validated.
const MAX_REDIRECTS = 10;
const HEADERS_BUDGET_MS = 30_000;
const BODY_IDLE_MS = 30_000;

const DEFAULT_REQUEST_HEADERS = {
  'User-Agent': 'LlamaCloud-MCP/1.0',
  Accept: '*/*',
  'Accept-Encoding': 'gzip, deflate, br',
} as const;

function idleBounded(response: Response, idleMs: number): Response {
  if (!response.body) {
    return response;
  }
  const reader = response.body.getReader();
  const stalled = () =>
    new DOMException(
      `The response body stalled for ${idleMs}ms.`,
      'TimeoutError'
    );

  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const chunk = await Promise.race([
            reader.read(),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(stalled()), idleMs);
            }),
          ]);
          if (chunk.done) {
            controller.close();
          } else {
            controller.enqueue(chunk.value);
          }
        } catch (error) {
          await reader.cancel(error).catch(() => {});
          controller.error(error);
        } finally {
          clearTimeout(timer);
        }
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    }),
    {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    }
  );
}

function ipv4ToInt(address: string): number | undefined {
  const parts = address.split('.');
  if (parts.length !== 4) return undefined;
  let value = 0;
  for (const part of parts) {
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return undefined;
    value = value * 256 + octet;
  }
  return value;
}

const BLOCKED_V4: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

function isBlockedV4(address: string): boolean {
  const value = ipv4ToInt(address);
  if (value === undefined) return true;
  return BLOCKED_V4.some(([base, bits]) => {
    const baseValue = ipv4ToInt(base);
    if (baseValue === undefined) return false;
    const mask = bits === 0 ? 0 : (-1 << (32 - bits)) >>> 0;
    return (value & mask) >>> 0 === (baseValue & mask) >>> 0;
  });
}

// Expand to eight 16-bit groups so alternate IPv6 spellings match uniformly.
function expandV6(address: string): number[] | undefined {
  const value = address.toLowerCase().split('%')[0]!;
  const [head, tail, ...rest] = value.split('::');
  if (rest.length > 0) return undefined;

  const parse = (part: string): (number[] | undefined)[] => {
    if (part === '') return [[]];
    return part.split(':').map((group) => {
      if (group.includes('.')) {
        const quad = ipv4ToInt(group);
        return quad === undefined ? undefined : [quad >>> 16, quad & 0xffff];
      }
      if (!/^[0-9a-f]{1,4}$/.test(group)) return undefined;
      return [parseInt(group, 16)];
    });
  };

  const groups: number[] = [];
  for (const chunk of parse(head!)) {
    if (chunk === undefined) return undefined;
    groups.push(...chunk);
  }
  if (tail === undefined) return groups.length === 8 ? groups : undefined;

  const tailGroups: number[] = [];
  for (const chunk of parse(tail)) {
    if (chunk === undefined) return undefined;
    tailGroups.push(...chunk);
  }
  const gap = 8 - groups.length - tailGroups.length;
  if (gap < 1) return undefined;
  return [...groups, ...new Array<number>(gap).fill(0), ...tailGroups];
}

function embeddedV4(groups: number[]): string {
  const high = groups[6]!;
  const low = groups[7]!;
  return [high >>> 8, high & 0xff, low >>> 8, low & 0xff].join('.');
}

function isBlockedV6(address: string): boolean {
  const groups = expandV6(address);
  if (groups === undefined) return true;

  const [a, b, c, d, e, f] = groups as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const topSixZero = a === 0 && b === 0 && c === 0 && d === 0 && e === 0;

  // Unwrap IPv4-mapped, IPv4-compatible, IPv4-translated, and NAT64 prefixes.
  if (topSixZero && (f === 0xffff || f === 0))
    return isBlockedV4(embeddedV4(groups));
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0xffff && f === 0) {
    return isBlockedV4(embeddedV4(groups));
  }
  if (
    a === 0x0064 &&
    b === 0xff9b &&
    c === 0 &&
    d === 0 &&
    e === 0 &&
    f === 0
  ) {
    return isBlockedV4(embeddedV4(groups));
  }
  if (a === 0x0064 && b === 0xff9b && c === 0x0001) return true;
  if (a === 0x0100 && b === 0 && c === 0 && d === 0) return true;
  if (a === 0x2001 && (b & 0xfe00) === 0x0000) return true;
  if (a === 0x2001 && b === 0x0db8) return true;
  // 2002::/16 6to4 embeds its gateway IPv4 address in the second and third groups.
  if (a === 0x2002) {
    return isBlockedV4([b >>> 8, b & 0xff, c >>> 8, c & 0xff].join('.'));
  }
  if (a === 0x3fff && (b & 0xf000) === 0x0000) return true;
  if (a === 0x5f00) return true;

  if ((a & 0xfe00) === 0xfc00) return true;
  if ((a & 0xffc0) === 0xfe80) return true;
  if ((a & 0xffc0) === 0xfec0) return true;
  if ((a & 0xff00) === 0xff00) return true;
  return false;
}

export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return isBlockedV4(address);
  if (family === 6) return isBlockedV6(address);
  return true;
}

type ResolvedAddress = {
  address: string;
  family: 4 | 6;
};

const NULL_BODY_STATUSES = new Set([204, 205, 304]);

function unreachable(url: URL): BlockedUrlError {
  return new BlockedUrlError(
    `"${url.hostname}" could not be fetched. Provide a publicly reachable URL.`
  );
}

async function resolvePublicAddresses(
  url: URL
): Promise<ResolvedAddress[] | undefined> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new BlockedUrlError(
      `Only http and https URLs can be fetched, not "${url.protocol}".`
    );
  }
  if (privateHostsAllowed()) {
    return undefined;
  }

  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  let resolved: ResolvedAddress[];
  const ipFamily = isIP(hostname);
  if (ipFamily === 4 || ipFamily === 6) {
    resolved = [{ address: hostname, family: ipFamily }];
  } else {
    try {
      resolved = (await lookup(hostname, { all: true })).map((entry) => ({
        address: entry.address,
        family: entry.family as 4 | 6,
      }));
    } catch {
      getLogger().debug(`Upload URL host did not resolve: ${url.hostname}`);
      throw unreachable(url);
    }
  }

  if (
    resolved.length === 0 ||
    resolved.some((entry) => isBlockedAddress(entry.address))
  ) {
    getLogger().warn(
      `Upload URL host resolves into blocked space: ${url.hostname}`
    );
    throw unreachable(url);
  }
  return resolved;
}

function createPinnedLookup(
  url: URL,
  addresses: readonly ResolvedAddress[]
): LookupFunction {
  return (_hostname, options, callback) => {
    const family = typeof options === 'number' ? options : options.family;
    const all = typeof options === 'object' && Boolean(options.all);
    const filtered = family
      ? addresses.filter((entry) => entry.family === family)
      : [...addresses];

    if (
      filtered.length === 0 ||
      filtered.some((entry) => isBlockedAddress(entry.address))
    ) {
      if (all) {
        callback(unreachable(url), []);
      } else {
        callback(unreachable(url), '', 4);
      }
      return;
    }

    if (all) {
      callback(null, filtered);
      return;
    }
    callback(null, filtered[0]!.address, filtered[0]!.family);
  };
}

function toWebHeaders(rawHeaders: IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(key, item);
      }
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

function decodedStream(res: IncomingMessage, headers: Headers): Readable {
  const rawEncoding = headers.get('content-encoding')?.trim().toLowerCase();
  if (!rawEncoding || rawEncoding === 'identity') {
    return res;
  }
  const encodings = rawEncoding
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  const decoders: Transform[] = [];
  for (let i = encodings.length - 1; i >= 0; i--) {
    const encoding = encodings[i];
    if (encoding === 'gzip' || encoding === 'x-gzip') {
      decoders.push(createGunzip());
    } else if (encoding === 'deflate') {
      decoders.push(createInflate());
    } else if (encoding === 'br') {
      decoders.push(createBrotliDecompress());
    } else {
      return res;
    }
  }
  const out = decoders[decoders.length - 1];
  if (!out) {
    return res;
  }
  headers.delete('content-encoding');
  headers.delete('content-length');
  pipeline([res, ...decoders], () => {});
  return out;
}

function toWebResponse(res: IncomingMessage, url: URL): Response {
  const status = res.statusCode ?? 500;
  const statusText = res.statusMessage ?? '';
  if (status < 200 || status > 599) {
    res.on('error', () => {});
    res.destroy();
    throw unreachable(url);
  }
  const headers = toWebHeaders(res.headers);
  if (NULL_BODY_STATUSES.has(status)) {
    res.on('error', () => {});
    res.resume();
    return new Response(null, { status, statusText, headers });
  }
  const body = Readable.toWeb(
    decodedStream(res, headers)
  ) as ReadableStream<Uint8Array>;
  return new Response(body, { status, statusText, headers });
}

function requestHop(
  url: URL,
  pinnedAddresses: readonly ResolvedAddress[] | undefined,
  signal: AbortSignal
): Promise<IncomingMessage> {
  if (signal.aborted) {
    return Promise.reject(
      signal.reason ?? new DOMException('Aborted', 'AbortError')
    );
  }

  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const sniHost = hostname.replace(/\.$/, '');
  const isHttps = url.protocol === 'https:';
  const transport = isHttps ? https : http;
  const customLookup = pinnedAddresses
    ? createPinnedLookup(url, pinnedAddresses)
    : undefined;

  return new Promise<IncomingMessage>((resolve, reject) => {
    let settled = false;
    const finishResolve = (res: IncomingMessage) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(
        signal.aborted && signal.reason !== undefined ? signal.reason : err
      );
    };

    const req = transport.request(
      {
        protocol: url.protocol,
        hostname,
        port: url.port ? Number(url.port) : undefined,
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        headers: { ...DEFAULT_REQUEST_HEADERS, Host: url.host },
        // Strip trailing dot for RFC 6066 SNI while connecting to the pinned IP.
        servername: isHttps && sniHost && !isIP(sniHost) ? sniHost : undefined,
        agent: false,
        signal,
        lookup: customLookup,
      },
      (res) => {
        finishResolve(res);
      }
    );

    if (pinnedAddresses) {
      req.on('socket', (socket) => {
        socket.once('connect', () => {
          if (socket.remoteAddress && isBlockedAddress(socket.remoteAddress)) {
            socket.destroy(unreachable(url));
          }
        });
      });
    }

    req.on('upgrade', (_res, socket) => {
      socket.destroy();
      finishReject(unreachable(url));
    });
    req.on('close', () => {
      finishReject(new Error('Connection closed before response'));
    });
    req.on('error', finishReject);
    req.end();
  });
}

/** GET a caller-supplied URL, validating and pinning each redirect hop. */
export async function fetchRemoteFile(
  rawUrl: string,
  headersBudgetMs: number = HEADERS_BUDGET_MS,
  bodyIdleMs: number = BODY_IDLE_MS
): Promise<Response> {
  const controller = new AbortController();
  const headersTimer = setTimeout(
    () =>
      controller.abort(
        new DOMException(
          `No response headers within ${headersBudgetMs}ms.`,
          'TimeoutError'
        )
      ),
    headersBudgetMs
  );
  const signal = controller.signal;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    clearTimeout(headersTimer);
    throw new BlockedUrlError(`"${rawUrl}" is not a valid URL.`);
  }

  try {
    return await followRedirects(url, rawUrl, signal, bodyIdleMs);
  } finally {
    clearTimeout(headersTimer);
  }
}

async function followRedirects(
  url: URL,
  rawUrl: string,
  signal: AbortSignal,
  bodyIdleMs: number
): Promise<Response> {
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const pinnedAddresses = await resolvePublicAddresses(url);
    const incoming = await requestHop(url, pinnedAddresses, signal);
    const status = incoming.statusCode ?? 500;

    const isRedirect = status >= 300 && status < 400;
    const rawLocation = incoming.headers.location;
    const location = Array.isArray(rawLocation) ? rawLocation[0] : rawLocation;
    if (!isRedirect || !location) {
      return idleBounded(toWebResponse(incoming, url), bodyIdleMs);
    }

    incoming.on('error', () => {});
    incoming.destroy();
    let next: URL;
    try {
      next = new URL(location, url);
    } catch {
      throw new BlockedUrlError(`Invalid redirect location "${location}".`);
    }
    getLogger().debug(`Following redirect to ${next.hostname}`);
    url = next;
  }

  throw new BlockedUrlError(
    `Gave up after ${MAX_REDIRECTS} redirects fetching "${rawUrl}".`
  );
}
