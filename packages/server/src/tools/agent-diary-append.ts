import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { appendJournalEntry } from '../lib/journal.js';
import { wrapToolHandler } from '../lib/tool-wrapper.js';
import { sanitizeContent } from '../lib/sanitize.js';
import { trimWords, DIARY_WORD_LIMIT, DIARY_WORD_LIMIT_TOPIC } from './diary-trim.js';

export function register(server: McpServer): void {
  server.tool(
    'agent_diary_append',
    `Append ONE line to the agent diary (Ops/Agent Diaries/<agentName>/YYYY-MM-DD.md): ≤60 words (≤120 for PreCompact handoffs), outcome → open threads → files touched; newlines become " / ". The server appends " · [[Projects/<project>]] @ [[Machines/<machine>]]". Facts only, no secrets.`,
    {
      agentName: z
        .string()
        .describe('e.g. "Claude Code (<hostname>)"; same value as in memory_wakeup'),
      entry: z
        .string()
        .describe('One line, with [[wiki-links]]'),
      topic: z
        .string()
        .optional()
        .describe('Bold prefix'),
      tags: z
        .array(z.string())
        .optional(),
      silent: z
        .boolean()
        .optional()
        .describe('true = unattended hook write'),
      source: z
        .string()
        .optional()
        .describe('e.g. "hook:Stop"'),
      project: z
        .string()
        .optional()
        .describe('Repo slug'),
      machine: z
        .string()
        .optional()
        .describe('Hostname; defaults to the "(host)" in agentName'),
    },
    wrapToolHandler('agent_diary_append', async (params) => {
      const agentName = (params.agentName as string).trim();
      if (!agentName) {
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify({ error: 'agentName is required' }),
            },
          ],
          isError: true,
        };
      }

      const topic = params.topic as string | undefined;
      // ≤60 words for a Stop recap, ≤120 for a PreCompact handoff (topic set):
      // every diary line is re-read by memory_wakeup on each session start.
      const trimmed = trimWords(
        sanitizeContent(params.entry as string, 5000),
        topic ? DIARY_WORD_LIMIT_TOPIC : DIARY_WORD_LIMIT,
      );
      const rawEntry = trimmed.text;
      const userTags = (params.tags as string[] | undefined) ?? [];
      const silent = (params.silent as boolean | undefined) ?? false;
      const source = params.source as string | undefined;
      const project = params.project as string | undefined;
      const machine = params.machine as string | undefined;

      const normalizeTag = (t: string): string => (t.startsWith('#') ? t : `#${t}`);

      let text: string;
      if (silent) {
        const tagSet = new Set<string>(['#hook', ...userTags.map(normalizeTag)]);
        const hashtags = Array.from(tagSet).join(' ');
        const body = topic ? `**${topic}** — ${rawEntry}` : rawEntry;
        text = `_(silent)_ ${body} ${hashtags}`.trimEnd();
        if (source) {
          text = `${text} _via ${source}_`;
        }
      } else {
        const body = topic ? `**[${topic}]** ${rawEntry}` : rawEntry;
        if (userTags.length > 0) {
          const hashtags = userTags.map(normalizeTag).join(' ');
          text = `${body} ${hashtags}`;
        } else {
          text = body;
        }
      }

      const result = await appendJournalEntry(text, undefined, agentName, { project, machine });

      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({
              path: result.path,
              lineRef: result.lineRef,
              agentName,
              silent,
              ...(project ? { project } : {}),
              ...(machine ? { machine } : {}),
              ...(trimmed.truncated ? { truncated: true, words: trimmed.words, limit: trimmed.limit } : {}),
            }),
          },
        ],
      };
    }),
  );
}
