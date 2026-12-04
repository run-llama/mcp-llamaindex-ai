/**
 * @jest-environment node
 */
import { EventEmitter } from 'node:events';
import http, {
  type ClientRequest,
  type IncomingMessage,
  type RequestOptions,
} from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

jest.mock('@llamaindex/liteparse-wasm', () => ({}), { virtual: true });

import { registerUploadFileByUrlTool } from '../lib/mcp/tools/tools';

const realFetch = global.fetch;
let httpRequestSpy: jest.SpyInstance;
let httpsRequestSpy: jest.SpyInstance;

function stubHttpsResponse(statusCode: number, body: string) {
  let responseStream: IncomingMessage | undefined;
  httpsRequestSpy.mockImplementation(
    (
      _options: RequestOptions,
      onResponse?: (res: IncomingMessage) => void
    ): ClientRequest => {
      const req = new EventEmitter() as unknown as ClientRequest;
      const res = new Readable({
        read() {
          this.push(Buffer.from(body));
          this.push(null);
        },
      }) as unknown as IncomingMessage;
      res.statusCode = statusCode;
      res.statusMessage = '';
      res.headers = {};
      responseStream = res;
      (req as unknown as { end: jest.Mock }).end = jest.fn(() => {
        queueMicrotask(() => onResponse?.(res));
      });
      return req;
    }
  );
  return () => responseStream;
}

async function connect() {
  const server = new McpServer({ name: 'test', version: '0.0.0' });
  registerUploadFileByUrlTool(server);

  const client = new Client({ name: 'test-client', version: '0.0.0' });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();

  const send = clientTransport.send.bind(clientTransport);
  clientTransport.send = (message, options) =>
    send(message, {
      ...options,
      authInfo: {
        token: 'test-token',
        clientId: 'test-client',
        scopes: [],
        extra: {
          user: { id: 'test-user' },
          claims: {},
          rateLimit: undefined,
        },
      },
    });

  await Promise.all([
    client.connect(clientTransport),
    server.connect(serverTransport),
  ]);
  return client;
}

function textOf(result: unknown): string {
  const content = (result as { content: { text: string }[] }).content;
  return content.map((c) => c.text).join('\n');
}

beforeEach(() => {
  httpRequestSpy = jest.spyOn(http, 'request');
  httpsRequestSpy = jest.spyOn(https, 'request');
  global.fetch = jest
    .fn()
    .mockResolvedValue(
      new Response('{}', { status: 200 })
    ) as unknown as typeof fetch;
});

afterEach(() => {
  httpRequestSpy.mockRestore();
  httpsRequestSpy.mockRestore();
});

afterAll(() => {
  global.fetch = realFetch;
});

describe('uploadFileByUrl', () => {
  it('does not return the upstream body and cancels the stream when the download fails', async () => {
    const secret = 'AKIAIOSFODNN7EXAMPLE internal-only contents';
    const getStream = stubHttpsResponse(403, secret);
    const client = await connect();

    const result = await client.callTool({
      name: 'uploadFileByUrl',
      arguments: { url: 'https://93.184.216.34/doc.pdf', fileName: 'doc.pdf' },
    });

    const text = textOf(result);
    expect(text).not.toContain(secret);
    expect(text).not.toContain('AKIA');
    expect(text).toContain('403');
    expect(getStream()?.destroyed).toBe(true);
  });

  it.each([
    ['file:///etc/passwd'],
    ['gopher://internal/'],
    ['data:text/plain;base64,aGk='],
  ])('refuses the scheme %s without fetching it', async (url) => {
    const client = await connect();

    const result = await client.callTool({
      name: 'uploadFileByUrl',
      arguments: { url, fileName: 'doc.pdf' },
    });

    expect(textOf(result)).toContain('Only http and https');
    expect(httpRequestSpy).not.toHaveBeenCalled();
    expect(httpsRequestSpy).not.toHaveBeenCalled();
  });

  it('refuses a string that is not a URL at all', async () => {
    const client = await connect();

    const result = await client.callTool({
      name: 'uploadFileByUrl',
      arguments: { url: 'not a url at all', fileName: 'doc.pdf' },
    });

    expect((result as { isError?: boolean }).isError).toBe(true);
    expect(httpRequestSpy).not.toHaveBeenCalled();
    expect(httpsRequestSpy).not.toHaveBeenCalled();
  });

  it('still downloads an ordinary https URL', async () => {
    stubHttpsResponse(200, 'bytes');
    const client = await connect();

    await client.callTool({
      name: 'uploadFileByUrl',
      arguments: { url: 'https://93.184.216.34/doc.pdf', fileName: 'doc.pdf' },
    });

    const firstOpts = httpsRequestSpy.mock.calls[0]?.[0] as RequestOptions;
    expect(firstOpts.protocol).toBe('https:');
    expect(firstOpts.hostname).toBe('93.184.216.34');
    expect(firstOpts.path).toBe('/doc.pdf');
    expect(httpRequestSpy).not.toHaveBeenCalled();
  });
});
