import { normalizeObjectSchema } from '@modelcontextprotocol/sdk/server/zod-compat.js';
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import { logger } from './logger.js';

export interface ToolMetaEntry {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

let toolsMeta: ToolMetaEntry[] = [];
const toolEmbeddings = new Map<string, number[]>();
let embeddingsBuildPromise: Promise<void> | null = null;
let embeddingsBuilt = false;

/**
 * A JSON Schema without the boilerplate every client can do without
 * (`$schema`, `additionalProperties: false`): ~100 characters per tool.
 */
export function compactSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const { $schema: _dialect, additionalProperties, ...rest } = schema;
  return additionalProperties === undefined || additionalProperties === false ? rest : { ...rest, additionalProperties };
}

/** The schema tools/list would show for a registered tool (same SDK conversion). */
function toInputSchema(raw: unknown): Record<string, unknown> {
  try {
    const obj = normalizeObjectSchema(raw as Parameters<typeof normalizeObjectSchema>[0]);
    if (!obj) return { type: 'object' };
    return compactSchema(toJsonSchemaCompat(obj, { strictUnions: true, pipeStrategy: 'input' }) as Record<string, unknown>);
  } catch (err) {
    logger.debug('tool schema conversion failed', { error: err instanceof Error ? err.message : String(err) });
    return { type: 'object' };
  }
}

/** Tokens (~4 chars each) one tool adds to tools/list. */
export function manifestTokens(name: string): number | undefined {
  const t = toolsMeta.find((x) => x.name === name);
  return t ? Math.ceil(JSON.stringify(t).length / 4) : undefined;
}

/**
 * Snapshot tool metadata from a freshly-registered McpServer instance.
 * Reads the SDK's internal `_registeredTools` map. Idempotent — once tools
 * have been captured, subsequent calls are a no-op (the registry shape is
 * deterministic across server instances, so re-running would just discard
 * the embeddings cache for no benefit).
 */
export function snapshotTools(server: unknown): void {
  if (toolsMeta.length > 0) return;
  try {
    const reg = (server as { _registeredTools?: Record<string, unknown> })._registeredTools ?? {};
    const list: ToolMetaEntry[] = [];
    for (const [name, raw] of Object.entries(reg)) {
      const tool = raw as { description?: string; inputSchema?: unknown };
      const description = tool.description ?? '';
      list.push({ name, description, inputSchema: toInputSchema(tool.inputSchema) });
    }
    toolsMeta = list;
    logger.info('Tool registry snapshotted', { count: list.length });
  } catch (err) {
    logger.warn('snapshotTools failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export function getToolsMeta(): ReadonlyArray<ToolMetaEntry> {
  return toolsMeta;
}

export function isToolEmbeddingsBuilt(): boolean {
  return embeddingsBuilt;
}

export function getToolEmbedding(name: string): number[] | undefined {
  return toolEmbeddings.get(name);
}

/**
 * Build embeddings for all tool descriptions. Cached after first call.
 * Idempotent: concurrent callers share a single in-flight promise.
 * Silent no-op if embeddings aren't ready.
 */
export async function buildToolEmbeddings(): Promise<void> {
  if (embeddingsBuilt) return;
  if (embeddingsBuildPromise) return embeddingsBuildPromise;

  embeddingsBuildPromise = (async () => {
    try {
      const { isEmbeddingsReady, embedText } = await import('./embeddings.js');
      if (!isEmbeddingsReady()) return;
      for (const t of toolsMeta) {
        try {
          const text = `${t.name} ${t.description}`.slice(0, 1024);
          const vec = await embedText(text);
          toolEmbeddings.set(t.name, vec);
        } catch {
          /* skip individual failures */
        }
      }
      embeddingsBuilt = true;
      logger.info('Tool embeddings built', { count: toolEmbeddings.size });
    } catch (err) {
      logger.warn('buildToolEmbeddings failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      embeddingsBuildPromise = null;
    }
  })();

  return embeddingsBuildPromise;
}
