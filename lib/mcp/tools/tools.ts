import { ensureUserAuthenticated, isApiKeyCaller } from '@/lib/auth/helpers';
import { publicBaseUrl } from '@/lib/urls';
import {
  classifyFile,
  createIndex,
  extract,
  extractTurbo,
  generateExtractSchema,
  getIndexStatus,
  getProjects,
  grepFileFromIndex,
  listIndexes,
  parseFile,
  readFileFromIndex,
  retrieveFromIndex,
  searchFilesFromIndex,
  splitFile,
  syncIndex,
  uploadFile,
  createExtractConfigFromSchema,
  wrapUntrustedDocumentText,
  UNTRUSTED_TOOL_RESULT_NOTE,
} from '@/lib/business/llamaparse';
import {
  getSchemaTemplate,
  listSchemaTemplateCategories,
  searchSchemaTemplates,
} from '@/lib/business/schema-templates';
import {
  addFilesToDirectory,
  createDirectory,
  listDirectories,
  listDirectory,
} from '@/lib/business/directories';
import { createProjectApiKey, MAX_EXPIRY_DAYS } from '@/lib/business/api-keys';
import { Category, SplitCategory } from '@/lib/business/types';
import {
  fileExtension,
  getLogger,
  redactFileId,
} from '@/lib/observability/logger';
import { createMcpHandler } from '@vercel/mcp-adapter';
import { trace, Span } from '@opentelemetry/api';
import { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import z from 'zod';
import { randomBytes } from 'node:crypto';
import { getKVStore } from '@/lib/business/kv';
import { BlockedUrlError, fetchRemoteFile } from '@/lib/business/remote-fetch';
import { isComplex, litParse } from '@/lib/business/liteparse';
import { assertValidConfigId } from '@/lib/mcp/config-id';

const tracer = trace.getTracer('mcp-tools');

export type McpServer = Parameters<Parameters<typeof createMcpHandler>[0]>[0];

// Shared helper: enforce auth + rate limit; returns a tool error response if rate
// limited (so the caller can short-circuit), or null to proceed.
type ToolErrorResponse = {
  content: { type: 'text'; text: string }[];
  isError: boolean;
};

function checkRateLimitedResponse(
  authInfo: AuthInfo | undefined,
  span: Span
): ToolErrorResponse | null {
  const logger = getLogger();
  if (authInfo && authInfo.extra) {
    if ('rateLimit' in authInfo.extra && authInfo.extra.rateLimit) {
      logger.error(authInfo.extra.rateLimit);
      span.setAttribute('ratelimit.error', true);
      span.end();
      return {
        content: [
          {
            type: 'text',
            text: authInfo.extra.rateLimit as string,
          },
        ],
        isError: true,
      };
    }
  }
  return null;
}

type ToolTextResponse = {
  content: { type: 'text'; text: string }[];
};

/**
 * Render a tool result as JSON.
 *
 * The write tools all emit identifiers that must round-trip verbatim into a
 * later call, so they return JSON rather than the prose format used by the
 * older read tools.
 */
function jsonResult(value: unknown): ToolTextResponse {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(value, null, 2),
      },
    ],
  };
}

// Clients gate on isError; a model reading the result needs the refusal first.
// The lead is its own block so the JSON one stays parseable for the identifiers.
function outcomeResult(value: {
  added: unknown[];
  failed: unknown[];
}): ToolTextResponse | ToolErrorResponse {
  const refused = value.failed.length;
  if (refused === 0) {
    return jsonResult(value);
  }
  const total = value.added.length + refused;
  const noneAdded = value.added.length === 0;

  let lead: string;
  if (!noneAdded) {
    lead = `${refused} of ${total} items were not added.`;
  } else if (total === 1) {
    lead = 'The item was not added.';
  } else {
    lead = `None of the ${total} items were added.`;
  }

  return {
    content: [
      { type: 'text', text: lead },
      { type: 'text', text: JSON.stringify(value, null, 2) },
    ],
    isError: noneAdded,
  };
}

// =====================
// Upload tools
// =====================

export function registerGetUploadUrlTool(server: McpServer) {
  server.tool(
    'getUploadUrl',
    'Get a pre-signed URL to upload a file to the LlamaParse S3 storage. Not available when authenticating with an API key — use uploadFileByUrl instead.',
    {
      purpose: z
        .string()
        .optional()
        .describe(
          "Expected downstream processing workload for the file to upload. Allowed values: 'user_data', 'parse', 'extract', 'split', 'classify', 'sheet', 'agent_app'. Defaults to 'parse' if not provided."
        ),
      projectId: z
        .string()
        .optional()
        .describe(
          'Project ID that the tool should use. Uses the default project if not provided.'
        ),
    },
    {
      title: 'Get Upload URL',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    async (args, extra) => {
      return tracer.startActiveSpan('tool.getUploadUrl', async (span) => {
        const logger = getLogger();
        const { authInfo } = extra;
        ensureUserAuthenticated(authInfo);
        const rl = checkRateLimitedResponse(authInfo, span);
        if (rl) return rl;
        // This tool parks the caller's own bearer in Redis for ten minutes so
        // the upload route can spend it. That is bounded for an OAuth token,
        // which expires; an API key does not, so the same write would leave a
        // standing credential at rest for anyone who reaches the store or the
        // URL. uploadFileByUrl needs no such handoff.
        if (isApiKeyCaller(authInfo)) {
          span.setAttribute('uploadUrl.refused', 'api_key');
          span.end();
          return {
            content: [
              {
                type: 'text',
                text:
                  'Uploading a local file is not available when authenticating with an API key. ' +
                  'Use uploadFileByUrl with a URL this server can reach, or connect with OAuth.',
              },
            ],
            isError: true,
          } as ToolErrorResponse;
        }
        // Resolved before the token is written and the span is closed: this
        // can now reject several malformed shapes, and throwing after the write
        // burns a token and records a successful span for a failed call.
        const prodUrl = publicBaseUrl();
        const token = randomBytes(48).toString('base64url');
        const kvStore = getKVStore();
        const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
        try {
          await kvStore.set(token, authInfo!.token);
          logger.debug('Token successfully generated');
        } catch (e) {
          const message = `An error occurred while generating the presigned url: ${e}`;
          logger.error(message);
          span.setAttribute('uploadUrl.error', message);
          span.end();
          return {
            content: [
              {
                type: 'text',
                text: message,
              },
            ],
            isError: true,
          } as ToolErrorResponse;
        }
        span.setAttribute('uploadUrl.success', true);
        span.end();
        const base = `${prodUrl}/api/upload/${token}`;
        const url = new URL(base);
        url.searchParams.set('purpose', args.purpose ?? 'parse');
        url.searchParams.set('expires_at', expiresAt);
        if (args.projectId) {
          url.searchParams.set('project_id', args.projectId);
        }
        const presignedUrl = url.toString();
        const urlUpload = new URL(`${prodUrl}/upload/${token}`);
        urlUpload.searchParams.set('expires_at', expiresAt);
        if (args.projectId) {
          url.searchParams.set('project_id', args.projectId);
        }
        return {
          content: [
            {
              type: 'text',
              text: `Send a POST request to this URL: ${presignedUrl} with a multipart form containing the file you want to upload under the 'file' key. You will receive the URL of the uploaded file.\n\nIf you can't use bash or your user prefers to upload the file manually, direct them to ${urlUpload}\n\nImportant note: The token is only valid until ${expiresAt} (time refers to UTC).`,
            },
          ],
        } as {
          content: { type: 'text'; text: string }[];
        };
      });
    }
  );
}

// The whole call — redirects and body read — shares one deadline, so a stall
// surfaces here rather than as a hung request.
const TIMEOUT_MESSAGE =
  'The file could not be downloaded in time. The URL may be slow, or the file too large to fetch within the time budget.';

function isTimeout(e: unknown): boolean {
  return (
    e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')
  );
}

export function registerUploadFileByUrlTool(server: McpServer) {
  server.tool(
    'uploadFileByUrl',
    'Upload a file to LLamaParse S3 storage providing a URL to download the file data. On upload completion, the file will be sent to LlamaParse S3 storage, so that it can be used for downstream processing tasks like parsing, classification or splitting.',
    {
      url: z.string().describe('URL of the file to upload'),
      fileName: z.string().describe('Basename of the original file'),
      fileType: z
        .string()
        .optional()
        .describe(
          'Mimetype of the file. Defaults to application/pdf if not provided. Highly recommended to always provide it'
        ),
      purpose: z
        .string()
        .optional()
        .describe(
          "Expected downstream processing workload. Allowed values: 'user_data', 'parse', 'extract', 'split', 'classify', 'sheet', 'agent_app'. Defaults to 'parse' if not provided."
        ),
      projectId: z
        .string()
        .optional()
        .describe(
          'Project ID that the tool should use. Uses the default project if not provided.'
        ),
    },
    {
      title: 'Upload File by URL',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    async (args, extra) => {
      return tracer.startActiveSpan('tool.uploadFileByUrl', async (span) => {
        span.setAttribute('tool.file_ext', fileExtension(args.fileName));
        if (args.fileType) span.setAttribute('tool.file_type', args.fileType);
        if (args.purpose) span.setAttribute('tool.purpose', args.purpose);
        const logger = getLogger();
        const { authInfo } = extra;
        ensureUserAuthenticated(authInfo);
        const rl = checkRateLimitedResponse(authInfo, span);
        if (rl) return rl;
        // Egress on behalf of a project the caller named happens before
        // anything resolves it, so the entitlement check comes first.
        if (args.projectId) {
          let projects: Awaited<ReturnType<typeof getProjects>>;
          try {
            projects = await getProjects(authInfo!.token);
          } catch (e) {
            logger.error(`Could not resolve the caller's projects: ${e}`);
            span.setAttribute('tool.error', true);
            span.end();
            throw e;
          }
          if (!projects.some((p) => p.projectId === args.projectId)) {
            logger.warn('Refused an upload for an inaccessible project');
            span.setAttribute('tool.error', true);
            span.end();
            return {
              content: [
                {
                  type: 'text',
                  text: 'That project is not accessible to this caller.',
                },
              ],
              isError: true,
            } as ToolErrorResponse;
          }
        }

        let response: Response;
        try {
          response = await fetchRemoteFile(args.url);
        } catch (e) {
          if (e instanceof BlockedUrlError) {
            logger.warn(`Refused to fetch a caller-supplied URL: ${e.message}`);
            span.setAttribute('tool.blocked_url', true);
            span.end();
            return {
              content: [{ type: 'text', text: e.message }],
              isError: true,
            } as ToolErrorResponse;
          }
          if (isTimeout(e)) {
            logger.warn(`Timed out downloading a caller-supplied URL`);
            span.setAttribute('tool.timeout', true);
            span.end();
            return {
              content: [{ type: 'text', text: TIMEOUT_MESSAGE }],
              isError: true,
            } as ToolErrorResponse;
          }
          logger.error(`An error occurred while downloading file by URL: ${e}`);
          span.setAttribute('tool.error', true);
          span.end();
          throw e;
        }
        logger.debug(`Downloading ${args.url}`);
        if (!response.ok) {
          // The body is deliberately neither returned nor logged. This server
          // fetched it from a URL the caller chose, so echoing it back hands
          // the caller whatever the server could reach, and logging it puts the
          // same content in our observability pipeline. The status is the part
          // that actually diagnoses a failed download.
          const message = `It was not possible to download the file. Response returned with status ${response.status}.`;
          logger.error(message);
          span.setAttribute('tool.error', true);
          span.end();
          return {
            content: [{ type: 'text', text: message }],
            isError: true,
          } as ToolErrorResponse;
        }
        try {
          const fileData = await response.arrayBuffer();
          const fileId = await uploadFile({
            authToken: authInfo!.token,
            fileData: new Uint8Array(fileData),
            fileName: args.fileName,
            fileType: args.fileType,
            purpose: args.purpose,
            projectId: args.projectId,
          });
          logger.info(
            `Produced file ID as a result of file upload by URL: ${redactFileId(fileId)}`
          );
          span.end();
          return {
            content: [
              {
                type: 'text',
                text: `ID for the uploaded file: ${fileId}`,
              },
            ],
          } as {
            content: { type: 'text'; text: string }[];
          };
        } catch (err) {
          if (isTimeout(err)) {
            logger.warn(`Timed out reading a caller-supplied URL`);
            span.setAttribute('tool.timeout', true);
            span.end();
            return {
              content: [{ type: 'text', text: TIMEOUT_MESSAGE }],
              isError: true,
            } as ToolErrorResponse;
          }
          logger.error(`An error occurred while uploading file by URL: ${err}`);
          span.setAttribute('tool.error', true);
          span.end();
          throw err;
        }
      });
    }
  );
}

// =====================
// Project tool
// =====================

export function registerGetUserProjectsTool(server: McpServer) {
  server.tool(
    'getUserProjects',
    'List the projects available to the user, with their names, so you can pass the right projectId to other tools. Use this whenever a tool needs a projectId and the correct project is not already known — pick by name, and ask the user if the name is ambiguous.',
    {},
    {
      title: 'List Projects',
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    async (_args, extra) => {
      return tracer.startActiveSpan('tool.getUserProjects', async (span) => {
        const { authInfo } = extra;
        ensureUserAuthenticated(authInfo);
        const logger = getLogger();
        const rl = checkRateLimitedResponse(authInfo, span);
        if (rl) return rl;
        try {
          const result = await getProjects(authInfo!.token);
          logger.info(
            `Successfully obtained ${result.length} projects for the user`
          );
          span.end();
          return jsonResult({ projects: result });
        } catch (err) {
          logger.error(`An error occurred while getting projects: ${err}`);
          span.setAttribute('tool.error', true);
          span.end();
          throw err;
        }
      });
    }
  );
}

// =====================
// Parse tool
// =====================

export function registerParseFileTool(server: McpServer) {
  server.tool(
    'parseFile',
    'Parse a file providing its file ID, retrieving markdown or plain text content of the file. Use with file IDs obtained with the getUploadUrl/uploadFileByUrl tool or that the user provided.' +
      UNTRUSTED_TOOL_RESULT_NOTE,
    {
      fileId: z
        .string()
        .describe(
          'ID of the file to parse, as returned by the file upload tool or provided by the user'
        ),
      tier: z
        .enum(['cost_effective', 'agentic', 'agentic_plus'])
        .optional()
        .describe(
          'Parsing mode to use. While agentic or agentic_plus are recommended, this parameter defaults to cost_effective if not specified.'
        ),
      version: z
        .union([z.literal('latest'), z.string()])
        .optional()
        .describe('API version to use. Defaults to `latest` if not specified.'),
      markdown: z
        .boolean()
        .optional()
        .describe(
          'Whether to extract markdown or plain text. Defaults to true (extract markdown).'
        ),
      pages: z
        .array(z.number())
        .optional()
        .describe('Specific pages to limit the parsing operation to'),
      projectId: z
        .string()
        .optional()
        .describe(
          'Project ID that the tool should use. Uses the default project if not provided.'
        ),
    },
    {
      title: 'Parse File',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    async (args, extra) => {
      return tracer.startActiveSpan('tool.parseFile', async (span) => {
        span.setAttribute('tool.file_id', redactFileId(args.fileId));
        if (args.tier) span.setAttribute('tool.tier', args.tier);
        if (args.version) span.setAttribute('tool.version', args.version);
        const { authInfo } = extra;
        ensureUserAuthenticated(authInfo);
        const logger = getLogger();
        const rl = checkRateLimitedResponse(authInfo, span);
        if (rl) return rl;
        try {
          const result = await parseFile({
            authToken: authInfo!.token,
            fileId: args.fileId,
            tier: args.tier,
            version: args.version,
            markdown: args.markdown,
            projectId: args.projectId,
            pages: args.pages,
          });
          logger.info(`Successfully parsed ${redactFileId(args.fileId)}`);
          span.end();
          const parsedText = result.markdown ?? result.text;
          return {
            content: [
              {
                type: 'text',
                text: parsedText
                  ? wrapUntrustedDocumentText(parsedText)
                  : 'No parsed text available',
              },
            ],
          } as {
            content: { type: 'text'; text: string }[];
          };
        } catch (err) {
          logger.error(`An error occurred while parsing: ${err}`);
          span.setAttribute('tool.error', true);
          span.end();
          throw err;
        }
      });
    }
  );
}

// =====================
// LiteParse tool
// =====================

export function registerLitParseTool(server: McpServer) {
  server.tool(
    'parseWithLiteParse',
    'Parse a PDF file with LiteParse, a fast, in-process parser that does not consume credits from the LlamaParse Platform. The tool needs a file ID obtained with the getUploadUrl/uploadFileByUrl tool or provided by the user. Only works with PDF files.' +
      UNTRUSTED_TOOL_RESULT_NOTE,
    {
      fileId: z.string().describe('ID of the file to parse.'),
      pages: z
        .array(z.number())
        .optional()
        .describe('Page numbers to limit the parsing operation to. 1-based.'),
      markdown: z
        .boolean()
        .optional()
        .describe(
          'Whether the output text should be markdown-formatted or plain text'
        ),
      includeJson: z
        .boolean()
        .optional()
        .describe(
          'Whether to include the JSON array of pages (with bboxes) in the parse result'
        ),
    },
    {
      title: 'Parse File with LiteParse',
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    async (args, extra) => {
      return tracer.startActiveSpan('tool.parseWithLiteParse', async (span) => {
        span.setAttribute('tool.file_id', redactFileId(args.fileId));
        if (typeof args.markdown !== 'undefined')
          span.setAttribute('tool.markdown', args.markdown);
        if (typeof args.includeJson !== 'undefined')
          span.setAttribute('tool.include_json', args.includeJson);
        if (args.pages) span.setAttribute('tool.page_count', args.pages.length);
        const { authInfo } = extra;
        ensureUserAuthenticated(authInfo);
        const logger = getLogger();
        const rl = checkRateLimitedResponse(authInfo, span);
        if (rl) return rl;
        try {
          const result = await litParse({
            authToken: authInfo!.token,
            fileId: args.fileId,
            markdown: args.markdown,
            pages: args.pages,
            includeJson: args.includeJson,
          });
          logger.info(
            `Successfully parsed ${redactFileId(args.fileId)} with LiteParse`
          );
          span.end();
          return {
            content: [
              {
                type: 'text',
                text: wrapUntrustedDocumentText(
                  JSON.stringify(result, undefined, 2)
                ),
              },
            ],
          } as {
            content: { type: 'text'; text: string }[];
          };
        } catch (err) {
          logger.error(
            `An error occurred while parsing with LiteParse: ${err}`
          );
          span.setAttribute('tool.error', true);
          span.end();
          throw err;
        }
      });
    }
  );
}

export function registerLitIsComplexTool(server: McpServer) {
  server.tool(
    'estimateFileComplexity',
    'Estimate the parsing complexity of a PDF file (providing its file ID) using LiteParse. Returns a JSON object mapping each page with the LlamaParse tier it should be parsed with (or if you should use LiteParse), based on the parsing complexity and the need for OCR. Use in combination with parseFile and parseWithLiteParse. The tool needs a file ID obtained with the getUploadUrl/uploadFileByUrl tool or provided by the user. Only works with PDF files.',
    {
      fileId: z
        .string()
        .describe(
          'ID of the file whose parsing complexity you want to estimate.'
        ),
      includeLayout: z
        .boolean()
        .optional()
        .describe(
          'Whether or not to include layout signals in the complexity estimation. Defaults to false.'
        ),
    },
    {
      title: 'Estimate File Complexity',
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    async (args, extra) => {
      return tracer.startActiveSpan(
        'tool.estimateFileComplexity',
        async (span) => {
          span.setAttribute('tool.file_id', redactFileId(args.fileId));
          const { authInfo } = extra;
          ensureUserAuthenticated(authInfo);
          const logger = getLogger();
          const rl = checkRateLimitedResponse(authInfo, span);
          if (rl) return rl;
          try {
            const result = await isComplex({
              authToken: authInfo!.token,
              fileId: args.fileId,
              includeLayout: args.includeLayout ?? false,
            });
            logger.info(
              `Successfully parsed ${redactFileId(args.fileId)} with LiteParse`
            );
            span.end();
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(result, undefined, 2),
                },
              ],
            } as {
              content: { type: 'text'; text: string }[];
            };
          } catch (err) {
            logger.error(
              `An error occurred while estimating the file complexity with LiteParse: ${err}`
            );
            span.setAttribute('tool.error', true);
            span.end();
            throw err;
          }
        }
      );
    }
  );
}

// =====================
// Classify tool
// =====================

export function registerClassifyFileTool(
  server: McpServer,
  fixedConfigurationId?: string
) {
  if (fixedConfigurationId !== undefined) {
    assertValidConfigId(fixedConfigurationId);
  }
  const schema: Record<string, z.ZodTypeAny> = {
    fileId: z
      .string()
      .describe(
        'ID of the file to classify, as returned by the file upload tool or provided by the user'
      ),
  };
  if (!fixedConfigurationId) {
    schema.mode = z
      .literal('FAST')
      .optional()
      .describe('Classification mode to use.');
    schema.categories = z
      .array(Category)
      .describe(
        'Array of categories for the file to be classfied as. Category types should be lowercase and use snake_case. Category descriptions should be exaustive but not longer than 500 characters'
      );
    schema.projectId = z
      .string()
      .optional()
      .describe(
        'Project ID that the tool should use. Uses the default project if not provided.'
      );
  } else {
    schema.projectId = z
      .string()
      .describe('Project ID that the tool should use.');
  }
  const description =
    (fixedConfigurationId
      ? `Classify a file using the saved classify configuration ${fixedConfigurationId}. Provide the file ID (as returned by the upload tool or supplied by the user); the categories are pulled from the saved configuration.`
      : 'Classify a file (based on specific categories) providing its file ID. Use with file IDs obtained with the getUploadUrl/uploadFileByUrl tool or that the user provided.') +
    UNTRUSTED_TOOL_RESULT_NOTE;
  server.tool(
    'classifyFile',
    description,
    schema,
    {
      title: 'Classify File',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    async (args, extra) => {
      return tracer.startActiveSpan('tool.classifyFile', async (span) => {
        span.setAttribute('tool.file_id', redactFileId(args.fileId as string));
        if (args.mode) span.setAttribute('tool.mode', args.mode as string);
        if (fixedConfigurationId)
          span.setAttribute(
            'tool.config_id',
            redactFileId(fixedConfigurationId)
          );
        const { authInfo } = extra;
        ensureUserAuthenticated(authInfo);
        const logger = getLogger();
        const rl = checkRateLimitedResponse(authInfo, span);
        if (rl) return rl;
        try {
          const result = await classifyFile({
            authToken: authInfo!.token,
            fileId: args.fileId as string,
            mode: args.mode as 'FAST' | undefined,
            categories: args.categories as never,
            projectId: args.projectId as string | undefined,
            configurationId: fixedConfigurationId,
          });
          logger.info(
            `Successfully classified ${redactFileId(args.fileId as string)}`
          );
          span.end();
          return {
            content: [
              {
                type: 'text',
                text: wrapUntrustedDocumentText(result.asString()),
              },
            ],
          } as {
            content: { type: 'text'; text: string }[];
          };
        } catch (err) {
          logger.error(`An error occurred while classifying: ${err}`);
          span.setAttribute('tool.error', true);
          span.end();
          throw err;
        }
      });
    }
  );
}

// =====================
// Split tool
// =====================

export function registerSplitFileTool(
  server: McpServer,
  fixedConfigurationId?: string
) {
  if (fixedConfigurationId !== undefined) {
    assertValidConfigId(fixedConfigurationId);
  }
  const schema: Record<string, z.ZodTypeAny> = {
    fileId: z
      .string()
      .describe(
        'ID of the file to split, as returned by the file upload tool or provided by the user'
      ),
  };
  if (!fixedConfigurationId) {
    schema.allowUncategorized = z
      .enum(['omit', 'include', 'forbid'])
      .optional()
      .describe(
        'Whether to omit, include or forbid uncategorized results. If you forbid uncategorized results, you force categorization even when the confidence is low. Defaults to `include`'
      );
    schema.categories = z
      .array(SplitCategory)
      .describe(
        'Array of categories for the file to be classfied as. Category names should be lowercase and use snake_case. Category descriptions should be exaustive but not longer than 500 characters'
      );
    schema.projectId = z
      .string()
      .optional()
      .describe(
        'Project ID that the tool should use. Uses the default project if not provided.'
      );
  } else {
    schema.projectId = z
      .string()
      .describe('Project ID that the tool should use.');
  }
  const description =
    (fixedConfigurationId
      ? `Split a file into category-based segments using the saved split configuration ${fixedConfigurationId}. Provide the file ID (as returned by the upload tool or supplied by the user); the categories and splitting strategy are pulled from the saved configuration.`
      : 'Split a file into category-based segments providing its file ID. Use with file IDs obtained with the getUploadUrl/uploadFileByUrl tool or that the user provided.') +
    UNTRUSTED_TOOL_RESULT_NOTE;
  server.tool(
    'splitFile',
    description,
    schema,
    {
      title: 'Split File',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    async (args, extra) => {
      return tracer.startActiveSpan('tool.splitFile', async (span) => {
        span.setAttribute('tool.file_id', redactFileId(args.fileId as string));
        if (args.allowUncategorized)
          span.setAttribute(
            'tool.allow_uncategorized',
            args.allowUncategorized as string
          );
        if (fixedConfigurationId)
          span.setAttribute(
            'tool.config_id',
            redactFileId(fixedConfigurationId)
          );
        const { authInfo } = extra;
        ensureUserAuthenticated(authInfo);
        const logger = getLogger();
        const rl = checkRateLimitedResponse(authInfo, span);
        if (rl) return rl;
        try {
          const result = await splitFile({
            authToken: authInfo!.token,
            fileId: args.fileId as string,
            allowUnacategorized: args.allowUncategorized as
              | 'omit'
              | 'include'
              | 'forbid'
              | undefined,
            categories: args.categories as never,
            projectId: args.projectId as string | undefined,
            configurationId: fixedConfigurationId,
          });
          logger.info(
            `Successfully split ${redactFileId(args.fileId as string)}`
          );
          span.end();
          return {
            content: [
              {
                type: 'text',
                text: wrapUntrustedDocumentText(result.asString()),
              },
            ],
          } as {
            content: { type: 'text'; text: string }[];
          };
        } catch (err) {
          logger.error(`An error occurred while splitting: ${err}`);
          span.setAttribute('tool.error', true);
          span.end();
          throw err;
        }
      });
    }
  );
}

// =====================
// Extract tools
// =====================

export function registerGenerateExtractionConfigTool(server: McpServer) {
  server.tool(
    'generateExtractionConfig',
    'Generate the configuration to extract structured data from a specific file using the Extract service from the LlamaParse Platform. Provide a prompt describing what the schema of the extracted data, the ID of the file to extract and, optionally, a project ID.' +
      UNTRUSTED_TOOL_RESULT_NOTE,
    {
      fileId: z
        .string()
        .describe(
          'ID of the file for which to generate the extraction config, as returned by the file upload tool or provided by the user'
        ),
      generationPrompt: z
        .string()
        .describe(
          'Prompt to generate the extraction configuration, describing the data schema to extract.'
        ),
      projectId: z
        .string()
        .optional()
        .describe(
          'Project ID that the tool should use. Uses the default project if not provided.'
        ),
    },
    {
      title: 'Generate Extraction Config',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    async (args, extra) => {
      return tracer.startActiveSpan(
        'tool.generateExtractionConfig',
        async (span) => {
          span.setAttribute('tool.file_id', redactFileId(args.fileId));
          span.setAttribute('tool.prompt_length', args.generationPrompt.length);
          const { authInfo } = extra;
          ensureUserAuthenticated(authInfo);
          const logger = getLogger();
          const rl = checkRateLimitedResponse(authInfo, span);
          if (rl) return rl;
          try {
            const result = await generateExtractSchema({
              token: authInfo!.token,
              fileId: args.fileId,
              generationPrompt: args.generationPrompt,
              projectId: args.projectId,
            });
            logger.info(
              `Successfully generated schema for ${redactFileId(args.fileId)}`
            );
            span.end();
            return {
              content: [
                {
                  type: 'text',
                  text: wrapUntrustedDocumentText(
                    `Generated JSON schema for extraction:\n\n\`\`\`json\n${result[0]}\n\`\`\`\n\nConfiguration ID: ${result[1]}.\nIf you are satisfied with the generated schema, use the configuration ID to call the 'extract' tool to actually extract the structured data`
                  ),
                },
              ],
            } as {
              content: { type: 'text'; text: string }[];
            };
          } catch (err) {
            logger.error(
              `An error occurred while generating JSON schema: ${err}`
            );
            span.setAttribute('tool.error', true);
            span.end();
            throw err;
          }
        }
      );
    }
  );
}

export function registerExtractFileTool(
  server: McpServer,
  fixedConfigurationId?: string
) {
  if (fixedConfigurationId !== undefined) {
    assertValidConfigId(fixedConfigurationId);
  }
  const schema: Record<string, z.ZodTypeAny> = {
    fileId: z
      .string()
      .describe(
        'ID of the file to extract, as returned by the file upload tool or provided by the user'
      ),
  };
  if (!fixedConfigurationId) {
    schema.configurationId = z
      .string()
      .describe(
        'ID of the configuration to use to extract data from the file, as provided by the `generateExtractionConfig` tool.'
      );
    schema.projectId = z
      .string()
      .optional()
      .describe(
        'Project ID that the tool should use. Uses the default project if not provided.'
      );
  } else {
    schema.projectId = z
      .string()
      .describe('Project ID that the tool should use.');
  }
  const description =
    (fixedConfigurationId
      ? `Extract structured data from a file using the saved extraction configuration ${fixedConfigurationId}. Returns the extracted structured data.`
      : 'Extract structured data from a file based on the configuration created with the `generateExtractionConfig` tool. Returns the extracted structured data.') +
    UNTRUSTED_TOOL_RESULT_NOTE;
  server.tool(
    'extractFile',
    description,
    schema,
    {
      title: 'Extract Structured Data',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    async (args, extra) => {
      return tracer.startActiveSpan('tool.extractFile', async (span) => {
        const configurationId =
          fixedConfigurationId ?? (args.configurationId as string);
        span.setAttribute('tool.file_id', redactFileId(args.fileId as string));
        span.setAttribute('tool.config_name', redactFileId(configurationId));
        const { authInfo } = extra;
        ensureUserAuthenticated(authInfo);
        const logger = getLogger();
        const rl = checkRateLimitedResponse(authInfo, span);
        if (rl) return rl;
        try {
          const result = await extract({
            token: authInfo!.token,
            fileId: args.fileId as string,
            projectId: args.projectId as string | undefined,
            configurationId,
          });
          logger.info(
            `Successfully extracted ${redactFileId(args.fileId as string)}`
          );
          span.end();
          return {
            content: [
              {
                type: 'text',
                text: wrapUntrustedDocumentText(result),
              },
            ],
          } as {
            content: { type: 'text'; text: string }[];
          };
        } catch (err) {
          logger.error(`An error occurred while extracting data: ${err}`);
          span.setAttribute('tool.error', true);
          span.end();
          throw err;
        }
      });
    }
  );
}

export function registerExtractFileTurboTool(server: McpServer) {
  server.tool(
    'extractFileTurbo',
    'Extract structured data from a file in real time using the Turbo tier: one call, schema supplied inline, structured JSON back in seconds — no saved configuration step. ' +
      'Supply either a `templateId` from `searchSchemaTemplates` or an explicit `dataSchema` JSON Schema, plus a `fileId` from the upload tools. ' +
      'Turbo constraints: accepts only PDF, JPG and PNG; returns one object per document; produces no parse output; bills 35 credits/page. ' +
      'Prefer this tool whenever response time is user-facing. For per_page or per_table_row extraction, other file types, or a reusable saved configuration, use `createExtractionConfigFromSchema` + `extractFile` instead.' +
      UNTRUSTED_TOOL_RESULT_NOTE,
    {
      fileId: z
        .string()
        .describe(
          'ID of the file to extract, as returned by the file upload tool or provided by the user. PDF, JPG and PNG only.'
        ),
      templateId: z
        .string()
        .optional()
        .describe(
          'ID of a starter template to use verbatim, as returned by `searchSchemaTemplates`. Provide this or `dataSchema`, not both.'
        ),
      dataSchema: z
        .record(z.string(), z.unknown())
        .optional()
        .describe(
          'An explicit JSON Schema object describing the fields to extract. Must be an object schema with a `properties` map. Provide this or `templateId`, not both.'
        ),
      projectId: z
        .string()
        .optional()
        .describe(
          'Project ID that the tool should use. Uses the default project if not provided.'
        ),
      maxPages: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          'Maximum number of pages to process, from the start of the document. Caps cost at 35 credits/page. Omit to process every page.'
        ),
    },
    {
      title: 'Extract Structured Data (Turbo)',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    async (args, extra) => {
      return tracer.startActiveSpan('tool.extractFileTurbo', async (span) => {
        const { authInfo } = extra;
        ensureUserAuthenticated(authInfo);
        const logger = getLogger();
        const rl = checkRateLimitedResponse(authInfo, span);
        if (rl) return rl;
        span.setAttribute('tool.file_id', redactFileId(args.fileId as string));

        const templateId = args.templateId as string | undefined;
        const explicitSchema = args.dataSchema as
          | Record<string, unknown>
          | undefined;
        if (!templateId && !explicitSchema) {
          span.setAttribute('tool.error', true);
          span.end();
          throw new Error(
            'Provide either templateId or dataSchema. Use searchSchemaTemplates to find a template id.'
          );
        }
        if (templateId && explicitSchema) {
          span.setAttribute('tool.error', true);
          span.end();
          throw new Error(
            'Provide only one of templateId or dataSchema. To adapt a template, fetch it with getSchemaTemplate, edit it, and pass the result as dataSchema.'
          );
        }

        let dataSchema: Record<string, unknown>;
        if (templateId) {
          const template = getSchemaTemplate(templateId);
          if (!template) {
            span.setAttribute('tool.error', true);
            span.end();
            throw new Error(
              `No schema template with id '${templateId}'. Use searchSchemaTemplates to list the available ids.`
            );
          }
          dataSchema = template.schema;
          span.setAttribute('tool.template_id', templateId);
        } else {
          dataSchema = explicitSchema!;
        }

        try {
          const result = await extractTurbo({
            token: authInfo!.token,
            fileId: args.fileId as string,
            projectId: args.projectId as string | undefined,
            dataSchema,
            maxPages: args.maxPages as number | undefined,
          });
          logger.info(
            `Turbo-extracted ${redactFileId(args.fileId as string)} in job ${result.jobId}`
          );
          span.end();
          return {
            content: [
              {
                type: 'text',
                text: wrapUntrustedDocumentText(
                  JSON.stringify(result, null, 2)
                ),
              },
            ],
          } as ToolTextResponse;
        } catch (err) {
          logger.error(
            `An error occurred while extracting data with turbo: ${err}`
          );
          span.setAttribute('tool.error', true);
          span.end();
          throw err;
        }
      });
    }
  );
}

// =====================
// Schema template tools
// =====================

export function registerSearchSchemaTemplatesTool(server: McpServer) {
  server.tool(
    'searchSchemaTemplates',
    'Search the built-in library of starter extraction schemas (invoice, contract, resume, 10-K, patient intake and more) by keyword or category. Returns matching templates with their top-level field names, but not the full JSON Schema — call `getSchemaTemplate` for that. Prefer this over `generateExtractionConfig` when the user wants a common document type: it is instant and needs no sample file.',
    {
      query: z
        .string()
        .optional()
        .describe(
          'Keywords to match against template names, descriptions, categories and field names, e.g. "invoice", "legal agreement", "line_items". Omit to list everything.'
        ),
      category: z
        .string()
        .optional()
        .describe(
          'Restrict to one category. Allowed values: business, legal, healthcare, finance_research, education.'
        ),
      limit: z
        .number()
        .int()
        .positive()
        .optional()
        .describe('Maximum number of templates to return. Defaults to 10.'),
    },
    {
      title: 'Search Schema Templates',
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
    async (args, extra) => {
      return tracer.startActiveSpan(
        'tool.searchSchemaTemplates',
        async (span) => {
          const { authInfo } = extra;
          ensureUserAuthenticated(authInfo);
          const results = searchSchemaTemplates({
            query: args.query as string | undefined,
            category: args.category as string | undefined,
            limit: args.limit as number | undefined,
          });
          span.setAttribute('tool.result_count', results.length);
          span.end();
          return jsonResult({
            templates: results,
            categories: listSchemaTemplateCategories(),
            next: 'Call getSchemaTemplate with a template id to retrieve its full JSON Schema.',
          });
        }
      );
    }
  );
}

export function registerGetSchemaTemplateTool(server: McpServer) {
  server.tool(
    'getSchemaTemplate',
    'Retrieve the full JSON Schema for one starter extraction template, by id, as returned by `searchSchemaTemplates`. Pass the schema to `createExtractionConfigFromSchema` — edit it first if the user needs extra or fewer fields.',
    {
      templateId: z
        .string()
        .describe(
          'ID of the template, as returned by `searchSchemaTemplates`, e.g. "invoice" or "ten_k".'
        ),
    },
    {
      title: 'Get Schema Template',
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
    async (args, extra) => {
      return tracer.startActiveSpan('tool.getSchemaTemplate', async (span) => {
        const { authInfo } = extra;
        ensureUserAuthenticated(authInfo);
        const templateId = args.templateId as string;
        span.setAttribute('tool.template_id', templateId);
        const template = getSchemaTemplate(templateId);
        if (!template) {
          const known = searchSchemaTemplates({ limit: 100 }).map((t) => t.id);
          span.setAttribute('tool.error', true);
          span.end();
          throw new Error(
            `No schema template with id '${templateId}'. Known ids: ${known.join(', ')}.`
          );
        }
        span.end();
        return jsonResult(template);
      });
    }
  );
}

export function registerCreateExtractionConfigFromSchemaTool(
  server: McpServer
) {
  server.tool(
    'createExtractionConfigFromSchema',
    'Create an extraction configuration from a JSON Schema you already have, and return its configuration id for use with `extractFile`. Supply either a `templateId` from `searchSchemaTemplates` (the server loads the schema for you) or an explicit `dataSchema` — a schema you wrote, or a template schema you edited. Unlike `generateExtractionConfig`, this needs no sample file and involves no LLM step.',
    {
      templateId: z
        .string()
        .optional()
        .describe(
          'ID of a starter template to use verbatim, as returned by `searchSchemaTemplates`. Provide this or `dataSchema`, not both.'
        ),
      dataSchema: z
        .record(z.string(), z.unknown())
        .optional()
        .describe(
          'An explicit JSON Schema object describing the fields to extract. Must be an object schema with a `properties` map. Provide this or `templateId`, not both.'
        ),
      name: z
        .string()
        .optional()
        .describe(
          'Human-readable name for the configuration. Defaults to the template title, or "extraction-config" for an explicit schema.'
        ),
      projectId: z
        .string()
        .optional()
        .describe(
          'Project ID that the tool should use. Uses the default project if not provided.'
        ),
      tier: z
        .enum(['cost_effective', 'agentic', 'agentic_plus', 'turbo'])
        .optional()
        .describe(
          'Extraction quality tier. Defaults to cost_effective (5 credits/page); agentic (15) handles complex or ambiguous documents and agentic_plus (50) is the most capable. turbo (35) is the speed tier: it returns in seconds on short documents, but it produces no parse output, accepts only PDF, JPG and PNG, and supports extractionTarget per_doc only. Turbo bills more per page than agentic — it pays for latency, not for savings, so pick it only when response time is user-facing.'
        ),
      extractionTarget: z
        .enum(['per_doc', 'per_page', 'per_table_row'])
        .optional()
        .describe(
          'Whether to produce one object per document (default), per page, or per table row. Turbo supports per_doc only.'
        ),
    },
    {
      title: 'Create Extraction Config From Schema',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    async (args, extra) => {
      return tracer.startActiveSpan(
        'tool.createExtractionConfigFromSchema',
        async (span) => {
          const { authInfo } = extra;
          ensureUserAuthenticated(authInfo);
          const logger = getLogger();
          const rl = checkRateLimitedResponse(authInfo, span);
          if (rl) return rl;

          const templateId = args.templateId as string | undefined;
          const explicitSchema = args.dataSchema as
            | Record<string, unknown>
            | undefined;
          if (!templateId && !explicitSchema) {
            span.setAttribute('tool.error', true);
            span.end();
            throw new Error(
              'Provide either templateId or dataSchema. Use searchSchemaTemplates to find a template id.'
            );
          }
          if (templateId && explicitSchema) {
            span.setAttribute('tool.error', true);
            span.end();
            throw new Error(
              'Provide only one of templateId or dataSchema. To adapt a template, fetch it with getSchemaTemplate, edit it, and pass the result as dataSchema.'
            );
          }

          if (
            args.tier === 'turbo' &&
            args.extractionTarget &&
            args.extractionTarget !== 'per_doc'
          ) {
            span.setAttribute('tool.error', true);
            span.end();
            throw new Error(
              `Turbo runs per document: extractionTarget '${args.extractionTarget}' is rejected. Use per_doc, or choose another tier.`
            );
          }

          let dataSchema: Record<string, unknown>;
          let defaultName: string;
          if (templateId) {
            const template = getSchemaTemplate(templateId);
            if (!template) {
              span.setAttribute('tool.error', true);
              span.end();
              throw new Error(
                `No schema template with id '${templateId}'. Use searchSchemaTemplates to list the available ids.`
              );
            }
            dataSchema = template.schema;
            defaultName = template.title;
            span.setAttribute('tool.template_id', templateId);
          } else {
            dataSchema = explicitSchema!;
            defaultName = 'extraction-config';
          }

          try {
            const configurationId = await createExtractConfigFromSchema({
              token: authInfo!.token,
              projectId: args.projectId as string | undefined,
              name: (args.name as string | undefined) ?? defaultName,
              dataSchema,
              tier: args.tier,
              extractionTarget: args.extractionTarget as
                | undefined
                | 'per_doc'
                | 'per_page'
                | 'per_table_row',
            });
            logger.info(
              `Created extraction configuration from ${templateId ? `template ${templateId}` : 'an explicit schema'}`
            );
            span.end();
            return jsonResult({
              configurationId,
              next: 'Pass this configurationId to extractFile along with a fileId.',
            });
          } catch (err) {
            logger.error(
              `An error occurred while creating an extraction config: ${err}`
            );
            span.setAttribute('tool.error', true);
            span.end();
            throw err;
          }
        }
      );
    }
  );
}

// =====================
// Index tools
// =====================

export function registerListIndexesTool(server: McpServer) {
  server.tool(
    'listIndexes',
    'List all the available indexes on the LlamaParse Platform. Indexes are vector-indexed directories with the possibility of searching/reading/grepping files and performing retrieval.',
    {
      projectId: z
        .string()
        .optional()
        .describe(
          'Project ID that the tool should use. Uses the default project if not provided.'
        ),
    },
    {
      title: 'List Indexes',
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    async (args, extra) => {
      return tracer.startActiveSpan('tool.listIndexes', async (span) => {
        const { authInfo } = extra;
        ensureUserAuthenticated(authInfo);
        const logger = getLogger();
        const rl = checkRateLimitedResponse(authInfo, span);
        if (rl) return rl;
        try {
          const result = await listIndexes({
            authToken: authInfo!.token,
            projectId: args.projectId ?? null,
          });
          logger.info(`Successfully listed indexes`);
          span.end();
          return {
            content: [
              {
                type: 'text',
                text: result,
              },
            ],
          } as {
            content: { type: 'text'; text: string }[];
          };
        } catch (err) {
          logger.error(`An error occurred while listing indexes: ${err}`);
          span.setAttribute('tool.error', true);
          span.end();
          throw err;
        }
      });
    }
  );
}

export function registerFindFilesInIndexTool(server: McpServer) {
  const schema: Record<string, z.ZodTypeAny> = {
    fileName: z
      .string()
      .optional()
      .describe('Extact match for the file name to search for'),
    fileNameContains: z
      .string()
      .optional()
      .describe(
        'Substring contained in the file name to search for (recommended using over fileName)'
      ),
  };
  schema.indexId = z
    .string()
    .describe('Index ID, as provided by the listIndexes tool');
  schema.projectId = z
    .string()
    .optional()
    .describe(
      'Project ID that the tool should use. Uses the default project if not provided.'
    );
  server.tool(
    'findFilesInIndex',
    'Search files within an index. Optionally provide the file name to filter for or a substring that should be contained in the file name',
    schema,
    {
      title: 'Find Files in Index',
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    async (args, extra) => {
      return tracer.startActiveSpan(
        'tool.searchFilesFromIndex',
        async (span) => {
          const { authInfo } = extra;
          ensureUserAuthenticated(authInfo);
          const indexId = args.indexId as string;
          const projectId = (args.projectId as string | undefined) ?? null;
          span.setAttribute('tool.index_id', redactFileId(indexId));
          const logger = getLogger();
          const rl = checkRateLimitedResponse(authInfo, span);
          if (rl) return rl;
          try {
            const result = await searchFilesFromIndex({
              authToken: authInfo!.token,
              projectId,
              indexId,
              fileName: (args.fileName as string | undefined) ?? null,
              fileNameContains:
                (args.fileNameContains as string | undefined) ?? null,
            });
            logger.info(`Successfully searched files`);
            span.end();
            return {
              content: [
                {
                  type: 'text',
                  text: result,
                },
              ],
            } as {
              content: { type: 'text'; text: string }[];
            };
          } catch (err) {
            logger.error(`An error occurred while searching for files: ${err}`);
            span.setAttribute('tool.error', true);
            span.end();
            throw err;
          }
        }
      );
    }
  );
}

export function registerReadFileFromIndexTool(server: McpServer) {
  const schema: Record<string, z.ZodTypeAny> = {
    fileId: z
      .string()
      .describe(
        'ID of the file to read, as obtained by the searchFilesFromIndex tool'
      ),
    offset: z
      .number()
      .optional()
      .describe('Offset (in characters) from which to read the file from'),
    maxLength: z
      .number()
      .optional()
      .describe(
        'Maximum length (in characters) to read starting from the offset.'
      ),
  };
  schema.indexId = z
    .string()
    .describe('Index ID, as provided by the listIndexes tool');
  schema.projectId = z
    .string()
    .optional()
    .describe(
      'Project ID that the tool should use. Uses the default project if not provided.'
    );
  server.tool(
    'readFileFromIndex',
    'Read the content of a file from an index, providing its file ID and, optionally, an offset and a maximum length (in characters) to read.' +
      UNTRUSTED_TOOL_RESULT_NOTE,
    schema,
    {
      title: 'Read File from Index',
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    async (args, extra) => {
      return tracer.startActiveSpan('tool.readFileFromIndex', async (span) => {
        const { authInfo } = extra;
        ensureUserAuthenticated(authInfo);
        const indexId = args.indexId as string;
        const projectId = (args.projectId as string | undefined) ?? null;
        span.setAttribute('tool.index_id', redactFileId(indexId));
        span.setAttribute('tool.file_id', redactFileId(args.fileId as string));
        const logger = getLogger();
        const rl = checkRateLimitedResponse(authInfo, span);
        if (rl) return rl;
        try {
          const result = await readFileFromIndex({
            authToken: authInfo!.token,
            projectId,
            indexId,
            fileId: args.fileId as string,
            offset: (args.offset as number | undefined) ?? null,
            maxLength: (args.maxLength as number | undefined) ?? null,
          });
          logger.info(`Successfully read file`);
          span.end();
          return {
            content: [
              {
                type: 'text',
                text: wrapUntrustedDocumentText(result),
              },
            ],
          } as {
            content: { type: 'text'; text: string }[];
          };
        } catch (err) {
          logger.error(`An error occurred while reading the file: ${err}`);
          span.setAttribute('tool.error', true);
          span.end();
          throw err;
        }
      });
    }
  );
}

export function registerGrepFileFromIndexTool(server: McpServer) {
  const schema: Record<string, z.ZodTypeAny> = {
    fileId: z
      .string()
      .describe(
        'ID of the file to read, as obtained by the searchFilesFromIndex tool'
      ),
    pattern: z.string().describe('Pattern to grep the file with'),
    contextChars: z
      .number()
      .optional()
      .describe(
        'Context (in characters) to retrieve along with the grep match'
      ),
    limit: z
      .number()
      .optional()
      .describe('Maximum number of grep matches to retrieve'),
  };
  schema.indexId = z
    .string()
    .describe('Index ID, as provided by the listIndexes tool');
  schema.projectId = z
    .string()
    .optional()
    .describe(
      'Project ID that the tool should use. Uses the default project if not provided.'
    );
  server.tool(
    'grepFileFromIndex',
    'Grep the content of a file from an index, providing its file ID, the pattern to grep for and, optionally, a number of context characters and a maximum number of grep matches to retrieve.' +
      UNTRUSTED_TOOL_RESULT_NOTE,
    schema,
    {
      title: 'Grep File in Index',
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    async (args, extra) => {
      return tracer.startActiveSpan('tool.grepFileFromIndex', async (span) => {
        const { authInfo } = extra;
        ensureUserAuthenticated(authInfo);
        const indexId = args.indexId as string;
        const projectId = (args.projectId as string | undefined) ?? null;
        span.setAttribute('tool.index_id', redactFileId(indexId));
        span.setAttribute('tool.file_id', redactFileId(args.fileId as string));
        span.setAttribute(
          'tool.grep_pattern_length',
          (args.pattern as string).length
        );
        const logger = getLogger();
        const rl = checkRateLimitedResponse(authInfo, span);
        if (rl) return rl;
        try {
          const result = await grepFileFromIndex({
            authToken: authInfo!.token,
            projectId,
            indexId,
            fileId: args.fileId as string,
            pattern: args.pattern as string,
            limit: (args.limit as number | undefined) ?? null,
            contextChars: (args.contextChars as number | undefined) ?? null,
          });
          logger.info(`Successfully grepped file`);
          span.end();
          return {
            content: [
              {
                type: 'text',
                text: wrapUntrustedDocumentText(result),
              },
            ],
          } as {
            content: { type: 'text'; text: string }[];
          };
        } catch (err) {
          logger.error(`An error occurred while grepping the file: ${err}`);
          span.setAttribute('tool.error', true);
          span.end();
          throw err;
        }
      });
    }
  );
}

export function registerRetrieveFromIndexTool(server: McpServer) {
  const schema: Record<string, z.ZodTypeAny> = {
    query: z.string().describe('Query to search for'),
    topK: z
      .number()
      .optional()
      .describe('Top K documents to retrieve. Defaults to 10.'),
    rerankTopN: z
      .number()
      .optional()
      .describe(
        'Top N documents to rerank. If not provided, reranking will be disabled.'
      ),
  };
  schema.indexId = z
    .string()
    .describe('Index ID, as provided by the listIndexes tool');
  schema.projectId = z
    .string()
    .optional()
    .describe(
      'Project ID that the tool should use. Uses the default project if not provided.'
    );
  server.tool(
    'retrieveFromIndex',
    'Perform hybrid search on the index, providing a query and, optionally, the top K documents to retrieve and the top N documents to rerank. Results carry provenance (file ID, page range) and, when the index stores them, references to per-page screenshots.' +
      UNTRUSTED_TOOL_RESULT_NOTE,
    schema,
    {
      title: 'Search Index',
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    async (args, extra) => {
      return tracer.startActiveSpan('tool.retrieveFromIndex', async (span) => {
        const { authInfo } = extra;
        ensureUserAuthenticated(authInfo);
        const indexId = args.indexId as string;
        const projectId = (args.projectId as string | undefined) ?? null;
        span.setAttribute('tool.index_id', redactFileId(indexId));
        span.setAttribute('tool.query_length', (args.query as string).length);
        const logger = getLogger();
        const rl = checkRateLimitedResponse(authInfo, span);
        if (rl) return rl;
        try {
          const result = await retrieveFromIndex({
            authToken: authInfo!.token,
            projectId,
            indexId,
            query: args.query as string,
            topK: (args.topK as number | undefined) ?? null,
            rerankTopN: (args.rerankTopN as number | undefined) ?? null,
          });
          logger.info(`Successfully retrieved from index`);
          span.end();
          return {
            content: [
              {
                type: 'text',
                text: result,
              },
            ],
          } as {
            content: { type: 'text'; text: string }[];
          };
        } catch (err) {
          logger.error(
            `An error occurred while retrieving from the index: ${err}`
          );
          span.setAttribute('tool.error', true);
          span.end();
          throw err;
        }
      });
    }
  );
}

// =====================
// Directory tools
// =====================

export function registerCreateDirectoryTool(server: McpServer) {
  server.tool(
    'createDirectory',
    'Create a directory (folder) to hold source documents. A directory is what an index is built over: upload files, add them to a directory with addFilesToDirectory, then call createIndex on it.',
    {
      name: z.string().min(1).describe('Name for the new directory'),
      projectId: z
        .string()
        .describe(
          'Project ID to create the directory in. Required — call getUserProjects to list the available projects and ask the user which one to use if it is not obvious.'
        ),
      description: z
        .string()
        .optional()
        .describe('Optional description for the directory'),
    },
    {
      title: 'Create Directory',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    async (args, extra) => {
      return tracer.startActiveSpan('tool.createDirectory', async (span) => {
        const { authInfo } = extra;
        ensureUserAuthenticated(authInfo);
        const logger = getLogger();
        const rl = checkRateLimitedResponse(authInfo, span);
        if (rl) return rl;
        try {
          const result = await createDirectory({
            authToken: authInfo!.token,
            name: args.name,
            projectId: args.projectId,
            description: args.description ?? null,
          });
          logger.info(`Created directory ${redactFileId(result.directoryId)}`);
          span.end();
          return jsonResult(result);
        } catch (err) {
          logger.error(`An error occurred while creating a directory: ${err}`);
          span.setAttribute('tool.error', true);
          span.end();
          throw err;
        }
      });
    }
  );
}

export function registerListDirectoriesTool(server: McpServer) {
  server.tool(
    'listDirectories',
    'List the directories in a project. Returns one page at a time — pass the returned nextPageToken to fetch more. By default only user directories are listed; indexes create their own internal output directories, which are not valid sources for a new index.',
    {
      name: z.string().optional().describe('Exact directory name to filter by'),
      type: z
        .enum(['user', 'index', 'ephemeral'])
        .optional()
        .describe(
          "Directory type to list. Defaults to 'user'. Only pass 'index' or 'ephemeral' if you specifically need internal directories."
        ),
      pageSize: z
        .number()
        .optional()
        .describe('Maximum number of directories to return per page'),
      pageToken: z
        .string()
        .optional()
        .describe('Token from a previous response to retrieve the next page'),
      projectId: z
        .string()
        .optional()
        .describe(
          'Project ID that the tool should use. Uses the default project if not provided.'
        ),
    },
    {
      title: 'List Directories',
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    async (args, extra) => {
      return tracer.startActiveSpan('tool.listDirectories', async (span) => {
        const { authInfo } = extra;
        ensureUserAuthenticated(authInfo);
        const logger = getLogger();
        const rl = checkRateLimitedResponse(authInfo, span);
        if (rl) return rl;
        try {
          const result = await listDirectories({
            authToken: authInfo!.token,
            projectId: args.projectId ?? null,
            name: args.name ?? null,
            type: args.type ?? 'user',
            pageSize: args.pageSize ?? null,
            pageToken: args.pageToken ?? null,
          });
          logger.info(`Listed ${result.directories.length} directories`);
          span.end();
          return jsonResult(result);
        } catch (err) {
          logger.error(`An error occurred while listing directories: ${err}`);
          span.setAttribute('tool.error', true);
          span.end();
          throw err;
        }
      });
    }
  );
}

export function registerListDirectoryTool(server: McpServer) {
  server.tool(
    'listDirectory',
    'List the files inside a directory, along with the directory itself. Returns one page at a time — pass the returned nextPageToken to fetch more. Use directoryFileId, not fileId, when referring to a file in later calls.',
    {
      directoryId: z
        .string()
        .describe(
          'ID of the directory to list, as returned by listDirectories'
        ),
      displayNameContains: z
        .string()
        .optional()
        .describe('Substring match on the file name (case-insensitive)'),
      pageSize: z
        .number()
        .optional()
        .describe('Maximum number of files to return per page'),
      pageToken: z
        .string()
        .optional()
        .describe('Token from a previous response to retrieve the next page'),
      includeDownloadUrls: z
        .boolean()
        .optional()
        .describe(
          'Include a temporary download URL for each file. Defaults to false; only enable it if you need to fetch the file contents.'
        ),
      projectId: z
        .string()
        .optional()
        .describe(
          'Project ID that the tool should use. Uses the default project if not provided.'
        ),
    },
    {
      title: 'List Directory Contents',
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    async (args, extra) => {
      return tracer.startActiveSpan('tool.listDirectory', async (span) => {
        const { authInfo } = extra;
        ensureUserAuthenticated(authInfo);
        span.setAttribute('tool.directory_id', redactFileId(args.directoryId));
        const logger = getLogger();
        const rl = checkRateLimitedResponse(authInfo, span);
        if (rl) return rl;
        try {
          const result = await listDirectory({
            authToken: authInfo!.token,
            directoryId: args.directoryId,
            projectId: args.projectId ?? null,
            displayNameContains: args.displayNameContains ?? null,
            pageSize: args.pageSize ?? null,
            pageToken: args.pageToken ?? null,
            includeDownloadUrls: args.includeDownloadUrls ?? false,
          });
          logger.info(`Listed ${result.files.length} directory files`);
          span.end();
          return jsonResult(result);
        } catch (err) {
          logger.error(`An error occurred while listing a directory: ${err}`);
          span.setAttribute('tool.error', true);
          span.end();
          throw err;
        }
      });
    }
  );
}

export function registerAddFilesToDirectoryTool(server: McpServer) {
  server.tool(
    'addFilesToDirectory',
    'Add already-uploaded files to a directory, so they can be indexed. Takes file IDs from getUploadUrl or uploadFileByUrl. Files are added one by one, so the response reports which succeeded and which failed — retry only the failed ones. If the directory already backs an index, call syncIndex afterwards to pull the new files in.',
    {
      directoryId: z
        .string()
        .describe('ID of the directory to add the files to'),
      fileIds: z
        .array(z.string())
        .min(1)
        .describe(
          'IDs of the files to add, as returned by getUploadUrl or uploadFileByUrl'
        ),
      projectId: z
        .string()
        .optional()
        .describe(
          'Project ID that the tool should use. Uses the default project if not provided.'
        ),
    },
    {
      title: 'Add Files to Directory',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    async (args, extra) => {
      return tracer.startActiveSpan(
        'tool.addFilesToDirectory',
        async (span) => {
          const { authInfo } = extra;
          ensureUserAuthenticated(authInfo);
          span.setAttribute(
            'tool.directory_id',
            redactFileId(args.directoryId)
          );
          span.setAttribute('tool.file_count', args.fileIds.length);
          const logger = getLogger();
          const rl = checkRateLimitedResponse(authInfo, span);
          if (rl) return rl;
          try {
            const result = await addFilesToDirectory({
              authToken: authInfo!.token,
              directoryId: args.directoryId,
              fileIds: args.fileIds,
              projectId: args.projectId ?? null,
            });
            logger.info(
              `Added ${result.added.length} files to directory, ${result.failed.length} failed`
            );
            if (result.failed.length > 0) {
              span.setAttribute('tool.partial_failure', true);
              if (result.added.length === 0) {
                span.setAttribute('tool.error', true);
              }
            }
            span.end();
            return outcomeResult(result);
          } catch (err) {
            logger.error(
              `An error occurred while adding files to a directory: ${err}`
            );
            span.setAttribute('tool.error', true);
            span.end();
            throw err;
          }
        }
      );
    }
  );
}

// =====================
// Index write tools
// =====================

export function registerCreateIndexTool(server: McpServer) {
  server.tool(
    'createIndex',
    'Create an index over a directory, making its documents searchable with retrieveFromIndex and the other index tools. The directory must already contain the files you want indexed — upload them and call addFilesToDirectory first. Indexing runs in the background: the returned index is not queryable until getIndexStatus reports it ready.',
    {
      sourceDirectoryId: z
        .string()
        .describe(
          'ID of the directory holding the documents to index, as returned by createDirectory or listDirectories'
        ),
      name: z
        .string()
        .optional()
        .describe(
          'Name for the index. Defaults to the source directory name if omitted.'
        ),
      description: z
        .string()
        .optional()
        .describe(
          'Description of what the index contains. Shown by listIndexes, so it is worth setting — it is how an agent later decides whether this index answers a question.'
        ),
      storeAttachments: z
        .array(z.enum(['screenshots', 'items']))
        .optional()
        .describe(
          "Extra artifacts to store per page. 'screenshots' keeps rendered page images; 'items' keeps structured items with bounding boxes. Defaults to ['screenshots']."
        ),
      parseConfigId: z
        .string()
        .optional()
        .describe(
          'Parse configuration to use. Omit to let the platform create a default one.'
        ),
      projectId: z
        .string()
        .optional()
        .describe(
          'Project ID that the tool should use. Uses the default project if not provided.'
        ),
    },
    {
      title: 'Create Index',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    async (args, extra) => {
      return tracer.startActiveSpan('tool.createIndex', async (span) => {
        const { authInfo } = extra;
        ensureUserAuthenticated(authInfo);
        span.setAttribute(
          'tool.source_directory_id',
          redactFileId(args.sourceDirectoryId)
        );
        const logger = getLogger();
        const rl = checkRateLimitedResponse(authInfo, span);
        if (rl) return rl;
        try {
          const result = await createIndex({
            authToken: authInfo!.token,
            sourceDirectoryId: args.sourceDirectoryId,
            projectId: args.projectId ?? null,
            name: args.name ?? null,
            description: args.description ?? null,
            storeAttachments: args.storeAttachments ?? ['screenshots'],
            parseConfigId: args.parseConfigId ?? null,
          });
          logger.info(`Created index ${redactFileId(result.indexId)}`);
          span.end();
          return jsonResult({
            ...result,
            message:
              'Initial sync started. Poll getIndexStatus until status is ready before querying the index.',
          });
        } catch (err) {
          logger.error(`An error occurred while creating an index: ${err}`);
          span.setAttribute('tool.error', true);
          span.end();
          throw err;
        }
      });
    }
  );
}

export function registerGetIndexStatusTool(server: McpServer) {
  server.tool(
    'getIndexStatus',
    "Check whether an index has finished building. Indexing is asynchronous, so an index created or synced moments ago will not return results yet. Poll this until status is 'ready'; 'failed' means the build did not complete. Querying an index that is not ready looks identical to an index with no matching documents.",
    {
      indexId: z
        .string()
        .describe('Index ID, as returned by createIndex or listIndexes'),
      projectId: z
        .string()
        .optional()
        .describe(
          'Project ID that the tool should use. Uses the default project if not provided.'
        ),
    },
    {
      title: 'Get Index Status',
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    async (args, extra) => {
      return tracer.startActiveSpan('tool.getIndexStatus', async (span) => {
        const { authInfo } = extra;
        ensureUserAuthenticated(authInfo);
        span.setAttribute('tool.index_id', redactFileId(args.indexId));
        const logger = getLogger();
        const rl = checkRateLimitedResponse(authInfo, span);
        if (rl) return rl;
        try {
          const result = await getIndexStatus({
            authToken: authInfo!.token,
            indexId: args.indexId,
            projectId: args.projectId ?? null,
          });
          logger.info(`Fetched index status`);
          span.end();
          return jsonResult(result);
        } catch (err) {
          logger.error(
            `An error occurred while getting the index status: ${err}`
          );
          span.setAttribute('tool.error', true);
          span.end();
          throw err;
        }
      });
    }
  );
}

export function registerSyncIndexTool(server: McpServer) {
  server.tool(
    'syncIndex',
    'Re-index a directory, picking up files added or changed since the last run. Indexes do not refresh on their own, so this is the only way an existing index sees new documents. Runs in the background — poll getIndexStatus until status is ready. If a sync is already running, this returns syncStarted=false (the underlying API responds 409 or 429): do not retry syncIndex, call getIndexStatus to check the running sync and wait until status is ready.',
    {
      indexId: z
        .string()
        .describe('Index ID, as returned by createIndex or listIndexes'),
      projectId: z
        .string()
        .optional()
        .describe(
          'Project ID that the tool should use. Uses the default project if not provided.'
        ),
    },
    {
      title: 'Sync Index',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    async (args, extra) => {
      return tracer.startActiveSpan('tool.syncIndex', async (span) => {
        const { authInfo } = extra;
        ensureUserAuthenticated(authInfo);
        span.setAttribute('tool.index_id', redactFileId(args.indexId));
        const logger = getLogger();
        const rl = checkRateLimitedResponse(authInfo, span);
        if (rl) return rl;
        try {
          const result = await syncIndex({
            authToken: authInfo!.token,
            indexId: args.indexId,
            projectId: args.projectId ?? null,
          });
          logger.info(`Sync requested: started=${result.syncStarted}`);
          span.end();
          return jsonResult(result);
        } catch (err) {
          logger.error(`An error occurred while syncing the index: ${err}`);
          span.setAttribute('tool.error', true);
          span.end();
          throw err;
        }
      });
    }
  );
}

// =====================
// Aggregate registration
// =====================

// The Index surface, as served at /index/mcp. The upload helpers are part of
// it because addFilesToDirectory takes file ids that only getUploadUrl or
// uploadFileByUrl can mint.
export function registerIndexTools(server: McpServer) {
  registerGetUserProjectsTool(server);
  registerGetUploadUrlTool(server);
  registerUploadFileByUrlTool(server);
  registerListIndexesTool(server);
  registerFindFilesInIndexTool(server);
  registerReadFileFromIndexTool(server);
  registerGrepFileFromIndexTool(server);
  registerRetrieveFromIndexTool(server);
  registerCreateDirectoryTool(server);
  registerListDirectoriesTool(server);
  registerListDirectoryTool(server);
  registerAddFilesToDirectoryTool(server);
  registerCreateIndexTool(server);
  registerGetIndexStatusTool(server);
  registerSyncIndexTool(server);
}

// Every tool, as served at /mcp.

export function registerCreateProjectApiKeyTool(server: McpServer) {
  server.tool(
    'createProjectApiKey',
    `Create a LlamaCloud API key scoped to one project, for handing to an application or a teammate. The key can only reach that project. The secret is returned once and cannot be retrieved again, so pass it straight to whoever needs it rather than planning to read it back. Keys expire; the longest this tool will mint is ${MAX_EXPIRY_DAYS} days.`,
    {
      projectId: z
        .string()
        .describe(
          'Project ID the key is scoped to. Required — call getUserProjects to list the available projects and ask the user which one to use if it is not obvious.'
        ),
      name: z
        .string()
        .optional()
        .describe(
          'Label for the key, shown in the LlamaCloud UI. Worth setting: it is how someone later works out what a key is for before revoking it.'
        ),
      expiryDays: z
        .number()
        .int()
        .min(1)
        .max(MAX_EXPIRY_DAYS)
        .optional()
        .describe(
          `Days until the key expires. Defaults to ${MAX_EXPIRY_DAYS}, which is also the maximum.`
        ),
    },
    {
      title: 'Create Project API Key',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    async (args, extra) => {
      return tracer.startActiveSpan(
        'tool.createProjectApiKey',
        async (span) => {
          const { authInfo } = extra;
          ensureUserAuthenticated(authInfo);
          // No span attribute carries the key, its name, or its id: this span is
          // the one place a credential could leak into telemetry.
          const logger = getLogger();
          const rl = checkRateLimitedResponse(authInfo, span);
          if (rl) return rl;
          try {
            const result = await createProjectApiKey({
              authToken: authInfo!.token,
              projectId: args.projectId,
              name: args.name ?? null,
              expiryDays: args.expiryDays ?? MAX_EXPIRY_DAYS,
            });
            logger.info('Created a project-scoped API key');
            span.end();
            return jsonResult({
              ...result,
              message:
                'This is the only time the secret is shown. Store it now; it cannot be read back, only revoked and replaced.',
            });
          } catch (err) {
            logger.error(`An error occurred while creating an API key: ${err}`);
            span.setAttribute('tool.error', true);
            span.end();
            throw err;
          }
        }
      );
    }
  );
}

export function registerLlamaParseTools(server: McpServer) {
  registerGetUploadUrlTool(server);
  registerUploadFileByUrlTool(server);
  registerGetUserProjectsTool(server);
  registerCreateProjectApiKeyTool(server);
  registerParseFileTool(server);
  registerClassifyFileTool(server);
  registerSplitFileTool(server);
  registerSearchSchemaTemplatesTool(server);
  registerGetSchemaTemplateTool(server);
  registerCreateExtractionConfigFromSchemaTool(server);
  registerGenerateExtractionConfigTool(server);
  registerExtractFileTool(server);
  registerExtractFileTurboTool(server);
  registerListIndexesTool(server);
  registerFindFilesInIndexTool(server);
  registerReadFileFromIndexTool(server);
  registerGrepFileFromIndexTool(server);
  registerRetrieveFromIndexTool(server);
  registerCreateDirectoryTool(server);
  registerListDirectoriesTool(server);
  registerListDirectoryTool(server);
  registerAddFilesToDirectoryTool(server);
  registerCreateIndexTool(server);
  registerGetIndexStatusTool(server);
  registerSyncIndexTool(server);
  registerLitParseTool(server);
  registerLitIsComplexTool(server);
}
