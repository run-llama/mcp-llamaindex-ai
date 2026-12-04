/**
 * @jest-environment node
 */

export {};

import { randomBytes } from 'node:crypto';
import type { NextRequest } from 'next/server';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

jest.mock('@llamaindex/liteparse-wasm', () => ({}), { virtual: true });
jest.mock('@llamaindex/llama-cloud-admin', () => ({}), { virtual: true });

const store = new Map<string, string>();
const fakeRedisClient = {
  set: async (key: string, value: string) => {
    store.set(key, value);
    return 'OK';
  },
  get: async (key: string) => store.get(key) ?? null,
  exists: async (key: string) => (store.has(key) ? 1 : 0),
  getDel: async (key: string) => {
    const value = store.get(key) ?? null;
    store.delete(key);
    return value;
  },
  connect: async () => fakeRedisClient,
};

jest.mock('redis', () => ({
  createClient: jest.fn(() => fakeRedisClient),
}));

const mockFilesCreate = jest.fn();
const mockLlamaCloudCtor = jest.fn<unknown, [unknown]>(() => ({
  files: { create: mockFilesCreate },
}));

jest.mock('@llamaindex/llama-cloud', () => ({
  __esModule: true,
  default: function MockLlamaCloud(options: unknown) {
    return mockLlamaCloudCtor(options);
  },
}));

jest.mock('../lib/region', () => ({
  llamaCloudBaseUrl: () => 'https://api.cloud.llamaindex.ai',
  RegionConfigError: class RegionConfigError extends Error {},
}));

import { getKVStore, isValidUploadToken } from '../lib/business/kv';
import { POST } from '../app/api/upload/[token]/route';
import { registerGetUploadUrlTool } from '../lib/mcp/tools/tools';

function makeValidToken(): string {
  return randomBytes(48).toString('base64url');
}

function makeUploadRequest(
  token: string,
  options?: {
    query?: string;
    includeFile?: boolean;
    formDataImpl?: () => Promise<FormData>;
  }
): NextRequest {
  const query = options?.query ? `?${options.query}` : '';
  const url = new URL(`https://mcp.example.com/api/upload/${token}${query}`);
  const includeFile = options?.includeFile ?? true;
  const formData = new FormData();
  if (includeFile) {
    formData.append(
      'file',
      new File(['hello world'], 'doc.txt', { type: 'text/plain' })
    );
  }
  return {
    nextUrl: url,
    formData: options?.formDataImpl ?? (async () => formData),
  } as unknown as NextRequest;
}

const OAUTH_AUTH = {
  token: 'oauth-caller-token',
  clientId: 'test-client',
  scopes: [],
  extra: { user: { id: 'user_1' }, claims: {}, credential: 'oauth' },
};

type ToolResult = { isError?: boolean; content: { text: string }[] };

async function callGetUploadUrl(
  args: Record<string, unknown>
): Promise<ToolResult> {
  const server = new McpServer({ name: 'test', version: '0.0.0' });
  registerGetUploadUrlTool(server);
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const send = clientTransport.send.bind(clientTransport);
  clientTransport.send = (message: unknown, options?: object) =>
    send(message as never, { ...options, authInfo: OAUTH_AUTH } as never);
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  const result = (await client.callTool({
    name: 'getUploadUrl',
    arguments: args,
  })) as ToolResult;
  await client.close();
  return result;
}

const originalRedisUri = process.env.REDIS_URI;
const originalProductionUrl =
  process.env.NEXT_PUBLIC_VERCEL_PROJECT_PRODUCTION_URL;

beforeAll(() => {
  process.env.REDIS_URI = 'redis://127.0.0.1:6379';
  process.env.NEXT_PUBLIC_VERCEL_PROJECT_PRODUCTION_URL =
    'https://mcp.example.com';
});

afterAll(() => {
  if (originalRedisUri === undefined) {
    delete process.env.REDIS_URI;
  } else {
    process.env.REDIS_URI = originalRedisUri;
  }
  if (originalProductionUrl === undefined) {
    delete process.env.NEXT_PUBLIC_VERCEL_PROJECT_PRODUCTION_URL;
  } else {
    process.env.NEXT_PUBLIC_VERCEL_PROJECT_PRODUCTION_URL =
      originalProductionUrl;
  }
});

beforeEach(() => {
  store.clear();
  mockFilesCreate.mockReset();
  mockLlamaCloudCtor.mockClear();
});

describe('KVStore upload tokens', () => {
  it('namespaces upload tokens under upload_token:, checks existence, and consumes once', async () => {
    const token = makeValidToken();
    const kv = getKVStore();

    expect(await kv.hasUploadToken(token)).toBe(false);

    await kv.setUploadToken(token, {
      accessToken: 'oauth-access-token',
      projectId: 'proj-bound',
      purpose: 'extract',
    });

    expect(store.has(token)).toBe(false);
    expect(JSON.parse(store.get(`upload_token:${token}`) ?? '')).toEqual({
      accessToken: 'oauth-access-token',
      projectId: 'proj-bound',
      purpose: 'extract',
    });
    expect(await kv.hasUploadToken(token)).toBe(true);

    const first = await kv.consumeUploadToken(token);
    const second = await kv.consumeUploadToken(token);

    expect(first).toEqual({
      accessToken: 'oauth-access-token',
      projectId: 'proj-bound',
      purpose: 'extract',
    });
    expect(second).toBeNull();
    expect(store.has(`upload_token:${token}`)).toBe(false);
    expect(await kv.hasUploadToken(token)).toBe(false);
  });

  it('validates upload token payload on write and read via zod', async () => {
    const token = makeValidToken();
    const kv = getKVStore();

    await expect(
      kv.setUploadToken(token, {
        accessToken: '',
        purpose: 'parse',
      })
    ).rejects.toThrow();
    await expect(
      kv.setUploadToken(token, {
        accessToken: 'tok',
        purpose: '',
      })
    ).rejects.toThrow();
    await expect(
      kv.setUploadToken(token, {
        accessToken: 'tok',
        purpose: 'parse',
        projectId: '',
      })
    ).rejects.toThrow();
    expect(store.size).toBe(0);

    store.set(
      `upload_token:${token}`,
      JSON.stringify({ accessToken: 'tok', purpose: 'parse', projectId: '' })
    );
    expect(await kv.consumeUploadToken(token)).toBeNull();
  });

  it.each([
    '',
    'short-token',
    'file_id:abc123',
    'upload_token:' + 'a'.repeat(51),
    '../etc/passwd',
    '*',
    'a'.repeat(63) + ':',
  ])('rejects malformed token %j before touching Redis', async (badToken) => {
    expect(isValidUploadToken(badToken)).toBe(false);
    const kv = getKVStore();

    await expect(
      kv.setUploadToken(badToken, {
        accessToken: 'tok',
        purpose: 'parse',
      })
    ).rejects.toThrow(/Invalid upload token/);
    await expect(kv.hasUploadToken(badToken)).rejects.toThrow(
      /Invalid upload token/
    );
    await expect(kv.consumeUploadToken(badToken)).rejects.toThrow(
      /Invalid upload token/
    );
    await expect(kv.getFileId(badToken)).rejects.toThrow(
      /Invalid upload token/
    );
    expect(store.size).toBe(0);
  });
});

describe('POST /api/upload/[token]', () => {
  it('uses server-bound projectId and purpose, ignores query overrides, and sets security headers', async () => {
    const token = makeValidToken();
    await getKVStore().setUploadToken(token, {
      accessToken: 'oauth-secret-token',
      projectId: 'proj-bound-123',
      purpose: 'extract',
    });
    mockFilesCreate.mockResolvedValue({ id: 'file-created-1' });

    const req = makeUploadRequest(token, {
      query: 'project_id=victim-project-999&purpose=agent_app',
    });
    const res = await POST(req, { params: Promise.resolve({ token }) });

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(await res.json()).toEqual({ file_id: 'file-created-1' });
    expect(mockLlamaCloudCtor).toHaveBeenCalledWith({
      apiKey: 'oauth-secret-token',
      baseURL: 'https://api.cloud.llamaindex.ai',
    });
    expect(mockFilesCreate).toHaveBeenCalledTimes(1);
    expect(mockFilesCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        purpose: 'extract',
        project_id: 'proj-bound-123',
      })
    );
    expect(store.get(`file_id:${token}`)).toBe('file-created-1');
  });

  it('rejects nonexistent valid-format token with 404 before calling req.formData()', async () => {
    const token = makeValidToken();
    const formDataSpy = jest.fn(async () => {
      throw new Error('formData should not be called for unknown tokens');
    });

    const res = await POST(
      makeUploadRequest(token, { formDataImpl: formDataSpy }),
      { params: Promise.resolve({ token }) }
    );

    expect(res.status).toBe(404);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(formDataSpy).not.toHaveBeenCalled();
    expect(mockFilesCreate).not.toHaveBeenCalled();
  });

  it('returns 400 on malformed non-multipart body without consuming the token', async () => {
    const token = makeValidToken();
    await getKVStore().setUploadToken(token, {
      accessToken: 'oauth-secret-token',
      projectId: 'proj-1',
      purpose: 'parse',
    });

    const badRes = await POST(
      makeUploadRequest(token, {
        formDataImpl: async () => {
          throw new TypeError('Content-Type was not multipart/form-data');
        },
      }),
      { params: Promise.resolve({ token }) }
    );

    expect(badRes.status).toBe(400);
    expect(badRes.headers.get('cache-control')).toBe('no-store');
    expect(badRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(store.has(`upload_token:${token}`)).toBe(true);

    mockFilesCreate.mockResolvedValue({ id: 'file-after-malformed' });
    const goodRes = await POST(makeUploadRequest(token), {
      params: Promise.resolve({ token }),
    });
    expect(goodRes.status).toBe(200);
    expect(await goodRes.json()).toEqual({ file_id: 'file-after-malformed' });
  });

  it('allows only one request to succeed under concurrent replay', async () => {
    const token = makeValidToken();
    await getKVStore().setUploadToken(token, {
      accessToken: 'oauth-secret-token',
      projectId: 'proj-1',
      purpose: 'parse',
    });

    let releaseUpload!: (value: { id: string }) => void;
    mockFilesCreate.mockImplementation(
      () =>
        new Promise<{ id: string }>((resolve) => {
          releaseUpload = resolve;
        })
    );

    const firstPromise = POST(makeUploadRequest(token), {
      params: Promise.resolve({ token }),
    });
    const secondPromise = POST(makeUploadRequest(token), {
      params: Promise.resolve({ token }),
    });

    const secondRes = await secondPromise;
    expect(secondRes.status).toBe(404);
    expect(await secondRes.json()).toEqual({
      detail: 'Token is invalid or expired',
    });

    releaseUpload({ id: 'file-once' });
    const firstRes = await firstPromise;
    expect(firstRes.status).toBe(200);
    expect(await firstRes.json()).toEqual({ file_id: 'file-once' });
    expect(mockFilesCreate).toHaveBeenCalledTimes(1);
  });

  it.each(['file_id:other', 'not-valid', 'a'.repeat(63) + '!'])(
    'returns 400 on malformed token %j without touching Redis or LlamaCloud',
    async (badToken) => {
      store.set(badToken, 'arbitrary-redis-value');

      const res = await POST(makeUploadRequest(badToken), {
        params: Promise.resolve({ token: badToken }),
      });

      expect(res.status).toBe(400);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('referrer-policy')).toBe('no-referrer');
      expect(mockFilesCreate).not.toHaveBeenCalled();
      expect(store.get(badToken)).toBe('arbitrary-redis-value');
    }
  );

  it('does not burn the token when formData is missing file', async () => {
    const token = makeValidToken();
    await getKVStore().setUploadToken(token, {
      accessToken: 'oauth-secret-token',
      projectId: 'proj-1',
      purpose: 'parse',
    });

    const badRes = await POST(
      makeUploadRequest(token, { includeFile: false }),
      { params: Promise.resolve({ token }) }
    );
    expect(badRes.status).toBe(400);
    expect(store.has(`upload_token:${token}`)).toBe(true);

    mockFilesCreate.mockResolvedValue({ id: 'file-after-retry' });
    const goodRes = await POST(makeUploadRequest(token), {
      params: Promise.resolve({ token }),
    });
    expect(goodRes.status).toBe(200);
    expect(await goodRes.json()).toEqual({ file_id: 'file-after-retry' });
  });

  it('returns cached file_id idempotently after a completed upload', async () => {
    const token = makeValidToken();
    await getKVStore().setFileId(token, 'file-already-done');

    const res = await POST(makeUploadRequest(token), {
      params: Promise.resolve({ token }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(await res.json()).toEqual({ file_id: 'file-already-done' });
    expect(mockFilesCreate).not.toHaveBeenCalled();
  });
});

describe('registerGetUploadUrlTool', () => {
  it('mints URLs without project_id or purpose query params and binds scope in Redis', async () => {
    const result = await callGetUploadUrl({
      projectId: 'proj-scoped-1',
      purpose: 'extract',
    });

    expect(result.isError).toBeFalsy();
    const text = result.content[0].text;
    const apiMatch = text.match(
      /https:\/\/mcp\.example\.com\/api\/upload\/\S+/
    );
    const pageMatch = text.match(/https:\/\/mcp\.example\.com\/upload\/\S+/);
    expect(apiMatch).not.toBeNull();
    expect(pageMatch).not.toBeNull();

    const apiUrl = new URL(apiMatch![0]);
    const pageUrl = new URL(pageMatch![0]);
    expect(apiUrl.searchParams.has('project_id')).toBe(false);
    expect(apiUrl.searchParams.has('purpose')).toBe(false);
    expect(pageUrl.searchParams.has('project_id')).toBe(false);
    expect(pageUrl.searchParams.has('purpose')).toBe(false);

    const token = apiUrl.pathname.replace('/api/upload/', '');
    expect(isValidUploadToken(token)).toBe(true);
    expect(pageUrl.pathname).toBe(`/upload/${token}`);
    expect(JSON.parse(store.get(`upload_token:${token}`) ?? '')).toEqual({
      accessToken: 'oauth-caller-token',
      projectId: 'proj-scoped-1',
      purpose: 'extract',
    });
  });

  it('normalizes empty projectId to undefined when minting and consuming an upload token', async () => {
    const result = await callGetUploadUrl({
      projectId: '',
      purpose: 'parse',
    });

    expect(result.isError).toBeFalsy();
    const text = result.content[0].text;
    const apiMatch = text.match(
      /https:\/\/mcp\.example\.com\/api\/upload\/\S+/
    );
    expect(apiMatch).not.toBeNull();
    const token = new URL(apiMatch![0]).pathname.replace('/api/upload/', '');

    expect(JSON.parse(store.get(`upload_token:${token}`) ?? '')).toEqual({
      accessToken: 'oauth-caller-token',
      purpose: 'parse',
    });

    mockFilesCreate.mockResolvedValue({ id: 'file-no-project' });
    const res = await POST(makeUploadRequest(token), {
      params: Promise.resolve({ token }),
    });
    expect(res.status).toBe(200);
    expect(mockFilesCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        purpose: 'parse',
        project_id: undefined,
      })
    );
  });
});
