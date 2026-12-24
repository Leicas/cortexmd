import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { hybridSearch, type SearchResult } from '../lib/search.js';
import { readNote } from '../lib/vault.js';
import { parseFrontmatterLenient } from '../lib/frontmatter.js';
import { wrapToolHandler } from '../lib/tool-wrapper.js';
import { sanitizeQuery, sanitizePath, validateDateString } from '../lib/sanitize.js';
import { recordSearchQuery, recordSearchScoreBreakdown, recordSearchTypeBreakdown, recordArmBreakdown } from '../lib/metrics.js';

const IMPORTANCE_ORDER = ['low', 'medium', 'high', 'critical'];

/** Hits past the tenth are paid for and almost never read. */
const DEFAULT_LIMIT = 10;

/** What an agent needs from a hit. Per-arm scores live in the dashboard's Recall Lab. */
function compactHit(r: SearchResult): { path: string; title?: string; snippet: string; score: number } {
  const stem = r.path.split('/').pop()?.replace(/\.md$/, '');
  return { path: r.path, ...(r.title && r.title !== stem ? { title: r.title } : {}), snippet: r.snippet, score: Math.round(r.score * 1000) / 1000 };
}

export function register(server: McpServer): void {
  server.tool(
    "notes_search",
    "Search all vault notes (memory_recall ranks memories better). Search before writing a note, to update or [[wiki-link]] an existing one.",
    {
      query: z.string(),
      scopePaths: z.array(z.string()).optional().describe("Only under these paths"),
      tags: z.array(z.string()).optional(),
      dateFrom: z.string().optional().describe("YYYY-MM-DD"),
      dateTo: z.string().optional().describe("YYYY-MM-DD"),
      limit: z.number().optional().describe("Default 10"),
      type: z.string().optional().describe("Frontmatter type"),
      category: z.string().optional().describe("Frontmatter category"),
      temperature: z
        .enum(['hot', 'warm', 'cold'])
        .optional(),
      minHeatScore: z.number().optional(),
      importance: z
        .enum(['low', 'medium', 'high', 'critical'])
        .optional()
        .describe("Minimum"),
      excludeArchived: z
        .boolean()
        .optional()
        .describe("Leave out cold and archived notes"),
      collections: z
        .array(z.string())
        .optional()
        .describe("e.g. memories, crm, daily-notes, projects, ops, archive, general"),
    },
    wrapToolHandler("notes_search", async (params) => {
      const query = sanitizeQuery(params.query as string);
      const scopePaths = (params.scopePaths as string[] | undefined)?.map((p) => sanitizePath(p));

      const dateFrom = params.dateFrom as string | undefined;
      const dateTo = params.dateTo as string | undefined;

      if (dateFrom && !validateDateString(dateFrom)) {
        throw new Error(`Invalid dateFrom format: ${dateFrom}. Expected YYYY-MM-DD.`);
      }
      if (dateTo && !validateDateString(dateTo)) {
        throw new Error(`Invalid dateTo format: ${dateTo}. Expected YYYY-MM-DD.`);
      }

      const filterType = params.type as string | undefined;
      const filterCategory = params.category as string | undefined;
      const filterTemperature = params.temperature as string | undefined;
      const minHeatScore = params.minHeatScore as number | undefined;
      const filterImportance = params.importance as string | undefined;
      const excludeArchived = params.excludeArchived as boolean | undefined;

      const needsFrontmatterFilter =
        filterType || filterCategory || filterTemperature ||
        minHeatScore !== undefined || filterImportance || excludeArchived;

      // Over-fetch if we need to post-filter by frontmatter
      const requestLimit = needsFrontmatterFilter
        ? (params.limit as number | undefined ?? DEFAULT_LIMIT) * 3
        : params.limit as number | undefined ?? DEFAULT_LIMIT;

      const searchStart = Date.now();
      const searchResults = await hybridSearch(query, {
        scopePaths,
        tags: params.tags as string[] | undefined,
        dateFrom,
        dateTo,
        limit: requestLimit,
        collections: params.collections as string[] | undefined,
      });

      const searchDurationMs = Date.now() - searchStart;

      if (!needsFrontmatterFilter) {
        const results = searchResults.slice(0, params.limit as number | undefined ?? DEFAULT_LIMIT);
        recordSearchQuery(query, results.length, searchDurationMs);
        recordSearchScoreBreakdown(query, results);
        recordSearchTypeBreakdown(results);
        recordArmBreakdown(query, results);
        const detailStr = `q="${query}" → ${results.length} results` +
          (results.length > 0 ? ` (top: ${results[0].path.split('/').pop()?.replace(/\.md$/, '')})` : '');
        return {
          _detail: detailStr,
          content: [{ type: "text", text: JSON.stringify({ results: results.map(compactHit) }) }],
        };
      }

      // Post-filter by frontmatter fields
      const minImportanceIdx = filterImportance ? IMPORTANCE_ORDER.indexOf(filterImportance) : -1;
      const finalLimit = params.limit as number | undefined ?? DEFAULT_LIMIT;
      const filtered: typeof searchResults = [];

      for (const result of searchResults) {
        if (filtered.length >= finalLimit) break;
        try {
          const { content } = await readNote(result.path);
          const { data } = parseFrontmatterLenient(content);

          if (filterType && data.type !== filterType) continue;
          if (filterCategory && data.category !== filterCategory) continue;
          if (filterTemperature && data.temperature !== filterTemperature) continue;
          if (minHeatScore !== undefined && (typeof data.heat_score !== 'number' || data.heat_score < minHeatScore)) continue;
          if (minImportanceIdx >= 0) {
            const noteIdx = IMPORTANCE_ORDER.indexOf(data.importance as string ?? 'medium');
            if (noteIdx < minImportanceIdx) continue;
          }
          if (excludeArchived) {
            if (data.temperature === 'cold' || data.type === 'archive') continue;
          }

          filtered.push(result);
        } catch {
          // skip unreadable notes
        }
      }

      recordSearchQuery(query, filtered.length, searchDurationMs);
      recordSearchScoreBreakdown(query, filtered);
      recordSearchTypeBreakdown(filtered);
      recordArmBreakdown(query, filtered);
      const detailStr = `q="${query}" → ${filtered.length} results` +
        (filtered.length > 0 ? ` (top: ${filtered[0].path.split('/').pop()?.replace(/\.md$/, '')})` : '');
      return {
        _detail: detailStr,
        content: [{ type: "text", text: JSON.stringify({ results: filtered.map(compactHit) }) }],
      };
    })
  );
}
