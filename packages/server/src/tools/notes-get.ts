import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { readNote } from '../lib/vault.js';
import { parseFrontmatterLenient } from '../lib/frontmatter.js';
import { extractWikilinks } from '../lib/markdown.js';
import { wrapToolHandler } from '../lib/tool-wrapper.js';
import { sanitizePath } from '../lib/sanitize.js';
import { promoteOnAccess } from '../lib/memory.js';

/**
 * Characters returned by default (~10k tokens). About 1 note in 75 is
 * longer, up to several MB: returned whole, one read fills a session's context.
 */
const DEFAULT_CHARS = 40_000;

/** The page of `content` starting at `offset`, cut at a line end when one is near. */
function page(content: string, offset: number, limit: number): { text: string; end: number } {
  let end = Math.min(content.length, offset + limit);
  if (end < content.length) {
    const nl = content.lastIndexOf('\n', end - 1);
    if (nl + 1 > offset + limit * 0.9) end = nl + 1;
  }
  return { text: content.slice(offset, end), end };
}

export function register(server: McpServer): void {
  server.tool(
    "notes_get",
    "Read a note: { path, etag, content } (frontmatter and [[wiki-links]] are in content). Pass etag as notes_upsert ifMatch. A long note comes in pages: { partial: { offset, end, total } }, no etag.",
    {
      path: z.string().describe("Vault-relative path to the note"),
      offset: z.number().int().min(0).optional().describe("Start character (previous partial.end)"),
      limit: z.number().int().min(1).optional().describe("Max characters (default 40000)"),
      parsed: z.boolean().optional().describe("Also return frontmatter as JSON and the linksOut array"),
    },
    wrapToolHandler("notes_get", async (params) => {
      const notePath = sanitizePath(params.path as string);
      const { content, etag } = await readNote(notePath);
      const { data: frontmatter, body } = parseFrontmatterLenient(content);
      const linksOut = [...new Set(extractWikilinks(content))];

      // Fire-and-forget temperature promotion (with daily cap & diminishing returns)
      // Only promote structured notes that already have temperature tracking
      if (typeof frontmatter.heat_score === 'number' || frontmatter.temperature) {
        promoteOnAccess(notePath).catch(() => {
          // fire-and-forget — don't block the response
        });
      }

      const offset = Math.min((params.offset as number | undefined) ?? 0, content.length);
      const { text, end } = page(content, offset, (params.limit as number | undefined) ?? DEFAULT_CHARS);
      const whole = offset === 0 && end === content.length;

      const title = (frontmatter.title as string) || notePath.split('/').pop()?.replace(/\.md$/, '') || notePath;
      const detailStr = `${notePath} ("${title}")` + (linksOut.length ? ` [${linksOut.length} links]` : '');

      return {
        _detail: detailStr,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              path: notePath,
              // No etag on a page: it must not pass for the note in a replace.
              ...(whole ? { etag } : { partial: { offset, end, total: content.length } }),
              content: text,
              ...(params.parsed ? { frontmatter, linksOut } : {}),
            }),
          },
        ],
      };
    })
  );
}
