import { getKVStore, isValidUploadToken } from '@/lib/business/kv';
import { NextRequest, NextResponse } from 'next/server';
import LlamaCloud from '@llamaindex/llama-cloud';
import { llamaCloudBaseUrl, RegionConfigError } from '@/lib/region';
import { getLogger } from '@/lib/observability/logger';

const UPLOAD_RESPONSE_HEADERS = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
};

function jsonResponse(body: unknown, status: number) {
  return NextResponse.json(body, { status, headers: UPLOAD_RESPONSE_HEADERS });
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ token: string }> }
) {
  const { token } = await params;
  if (!token || !isValidUploadToken(token)) {
    return jsonResponse({ detail: 'Invalid upload token' }, 400);
  }
  try {
    const kvStore = getKVStore();
    const fileId = await kvStore.getFileId(token);
    if (fileId) {
      return jsonResponse({ file_id: fileId }, 200);
    }
    // Reject unknown tokens before buffering multipart bodies into memory.
    const exists = await kvStore.hasUploadToken(token);
    if (!exists) {
      return jsonResponse({ detail: 'Token is invalid or expired' }, 404);
    }
    let formData: FormData;
    try {
      formData = await req.formData();
    } catch {
      return jsonResponse({ detail: 'Invalid multipart form data' }, 400);
    }
    const file = formData.get('file');
    if (!file || typeof file === 'string') {
      return jsonResponse(
        {
          detail:
            '`file` not found in form data or file is a string (which is not allowed)',
        },
        400
      );
    }
    // Atomically consume before uploading so concurrent callers cannot replay the OAuth token.
    const session = await kvStore.consumeUploadToken(token);
    if (!session) {
      return jsonResponse({ detail: 'Token is invalid or expired' }, 404);
    }

    const client = new LlamaCloud({
      apiKey: session.accessToken,
      baseURL: llamaCloudBaseUrl(),
    });
    const fileObj = await client.files.create({
      file,
      purpose: session.purpose,
      project_id: session.projectId,
    });
    try {
      await kvStore.setFileId(token, fileObj.id);
    } catch (e) {
      getLogger().error(`Upload succeeded but token bookkeeping failed: ${e}`);
    }
    return jsonResponse({ file_id: fileObj.id }, 200);
  } catch (e) {
    if (e instanceof RegionConfigError) {
      getLogger().error(`Upload blocked by a server configuration error: ${e}`);
      return jsonResponse(
        { detail: 'The server is misconfigured. Contact the administrator.' },
        500
      );
    }
    getLogger().error(`Upload failed: ${e}`);
    return jsonResponse(
      {
        detail:
          'File upload failed. Please request a new upload URL and try again.',
      },
      500
    );
  }
}
