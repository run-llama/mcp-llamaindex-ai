import { createClient } from 'redis';
import { Mutex } from 'async-mutex';
import { z } from 'zod';

/**
 * Builds a connection URI from the discrete variables a Helm deployment
 * supplies. The chart emits REDIS_SCHEME/HOST/PORT/DB/USERNAME/PASSWORD as
 * separate Secret keys and never a URI, and a chart cannot assemble one itself
 * because the values may come from a Secret it only references by name.
 *
 * Credentials are encoded: a password containing `@` or `/` would otherwise
 * change which host the URI points at.
 */
export function redisUriFromParts(): string | undefined {
  // Trimmed because a value rendered from a Secret or a here-doc often carries
  // a trailing newline, which would make the URI unparseable.
  const host = process.env.REDIS_HOST?.trim();
  if (!host) return undefined;

  const scheme = process.env.REDIS_SCHEME?.trim() || 'redis';
  const port = process.env.REDIS_PORT?.trim() || '6379';
  const db = process.env.REDIS_DB;
  const user = process.env.REDIS_USERNAME;
  const password = process.env.REDIS_PASSWORD;

  let credentials = '';
  if (user || password) {
    const encodedUser = encodeURIComponent(user ?? '');
    // `user:@` is not "no password" — node-redis sends AUTH with an empty
    // string and the server rejects it.
    credentials = password
      ? `${encodedUser}:${encodeURIComponent(password)}@`
      : `${encodedUser}@`;
  }

  // A bare IPv6 address makes the port delimiter ambiguous: redis://::1:6379
  // does not parse. An already-bracketed value is left alone — bracketing it
  // again produces `[[::1]]`, which does not parse either.
  const bracketed = host.startsWith('[') && host.endsWith(']');
  const authority = !bracketed && host.includes(':') ? `[${host}]` : host;

  return `${scheme}://${credentials}${authority}:${port}${db ? `/${db}` : ''}`;
}

export const UPLOAD_TOKEN_PATTERN = /^[A-Za-z0-9_-]{64}$/;

export function isValidUploadToken(token: string): boolean {
  return UPLOAD_TOKEN_PATTERN.test(token);
}

const uploadTokenPayloadSchema = z.object({
  accessToken: z.string().min(1),
  purpose: z.string().min(1),
  projectId: z.string().min(1).optional(),
});

export type UploadTokenPayload = z.infer<typeof uploadTokenPayloadSchema>;

class KVStore {
  private client: ReturnType<typeof createClient> | undefined = undefined;
  private uri: string;
  private mu: Mutex;

  constructor() {
    const uri = process.env.REDIS_URI?.trim() || redisUriFromParts();
    if (uri) {
      this.uri = uri;
      this.mu = new Mutex();
    } else {
      throw new Error(
        'Cannot initialize Redis client: set REDIS_URI, or REDIS_HOST with the optional REDIS_SCHEME, REDIS_PORT, REDIS_DB, REDIS_USERNAME and REDIS_PASSWORD'
      );
    }
  }

  private async getClient() {
    const client = await this.mu.runExclusive(async () => {
      if (this.client) {
        return this.client;
      }
      this.client = await createClient({ url: this.uri }).connect();
      return this.client;
    });
    return client;
  }

  private uploadTokenKey(token: string): string {
    if (!isValidUploadToken(token)) {
      throw new Error('Invalid upload token format');
    }
    return `upload_token:${token}`;
  }

  private fileIdKey(token: string): string {
    if (!isValidUploadToken(token)) {
      throw new Error('Invalid upload token format');
    }
    return `file_id:${token}`;
  }

  async setUploadToken(token: string, payload: UploadTokenPayload) {
    const key = this.uploadTokenKey(token);
    const validated = uploadTokenPayloadSchema.parse(payload);
    const client = await this.getClient();
    await client.set(key, JSON.stringify(validated), {
      expiration: {
        type: 'EX',
        value: 600,
      },
    });
  }

  async hasUploadToken(token: string): Promise<boolean> {
    const key = this.uploadTokenKey(token);
    const client = await this.getClient();
    return (await client.exists(key)) > 0;
  }

  async consumeUploadToken(token: string): Promise<UploadTokenPayload | null> {
    const key = this.uploadTokenKey(token);
    const client = await this.getClient();
    const raw = await client.getDel(key);
    if (!raw) {
      return null;
    }
    try {
      const result = uploadTokenPayloadSchema.safeParse(JSON.parse(raw));
      return result.success ? result.data : null;
    } catch {
      return null;
    }
  }

  async setFileId(token: string, fileId: string) {
    const key = this.fileIdKey(token);
    const client = await this.getClient();
    await client.set(key, fileId, {
      expiration: {
        type: 'EX',
        value: 3600,
      },
    });
  }

  async getFileId(token: string) {
    const key = this.fileIdKey(token);
    const client = await this.getClient();
    return await client.get(key);
  }
}

let kvStore: KVStore | undefined = undefined;

export function getKVStore() {
  if (kvStore) {
    return kvStore;
  }
  kvStore = new KVStore();
  return kvStore;
}
