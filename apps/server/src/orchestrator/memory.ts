import type { MemoryRecord } from '@manus-next/shared';
import type { LlmClient } from './llm.js';
import { MEMORY_EXTRACTION_PROMPT } from './prompts.js';
import type { OrchestratorStore } from './store.js';
import { errorMessage, safeJsonParse, truncateEnd } from './util.js';

export const MEMORY_CATEGORIES: ReadonlySet<MemoryRecord['category']> = new Set([
  'profile',
  'preference',
  'project',
  'fact',
  'instruction'
]);

export function isMemoryCategory(v: unknown): v is MemoryRecord['category'] {
  return typeof v === 'string' && MEMORY_CATEGORIES.has(v as MemoryRecord['category']);
}

/** Normalize for duplicate comparison: lowercase, drop punctuation & whitespace. */
export function normalizeMemoryText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .trim();
}

function charNgrams(text: string, n = 2): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i + n <= text.length; i++) out.add(text.slice(i, i + n));
  return out;
}

/** Conservative near-duplicate check for short memory statements (CJK + Latin). */
export function areMemoriesDuplicate(a: string, b: string): boolean {
  const na = normalizeMemoryText(a);
  const nb = normalizeMemoryText(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (na.includes(nb) || nb.includes(na)) {
    const ratio = Math.min(na.length, nb.length) / Math.max(na.length, nb.length);
    if (ratio >= 0.6 || Math.min(na.length, nb.length) >= 8) return true;
  }
  if (na.length < 6 || nb.length < 6) return false;
  const ga = charNgrams(na, 2);
  const gb = charNgrams(nb, 2);
  let inter = 0;
  for (const g of ga) if (gb.has(g)) inter += 1;
  const dice = (2 * inter) / (ga.size + gb.size);
  return dice >= 0.82;
}

export interface ExtractedMemoryCandidate {
  category: MemoryRecord['category'];
  content: string;
}

/** Parse model JSON output tolerantly (supports {memories:[...]}, bare [...] or fenced JSON). */
export function parseMemoryExtractionJson(raw: string): ExtractedMemoryCandidate[] {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();
  const tryParse = (s: string): unknown => {
    const direct = safeJsonParse<unknown>(s, undefined as unknown);
    if (direct !== undefined) return direct;
    const start = s.indexOf('{');
    const end = s.lastIndexOf('}');
    if (start >= 0 && end > start) return safeJsonParse<unknown>(s.slice(start, end + 1), undefined as unknown);
    const aStart = s.indexOf('[');
    const aEnd = s.lastIndexOf(']');
    if (aStart >= 0 && aEnd > aStart) return safeJsonParse<unknown>(s.slice(aStart, aEnd + 1), undefined as unknown);
    return undefined;
  };
  const parsed = tryParse(cleaned);
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { memories?: unknown }).memories)
      ? ((parsed as { memories: unknown[] }).memories ?? [])
      : [];
  const out: ExtractedMemoryCandidate[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const content = typeof o.content === 'string' ? o.content.trim() : '';
    if (content.length < 4 || content.length > 400) continue;
    const category = isMemoryCategory(o.category) ? o.category : 'fact';
    out.push({ category, content: content.slice(0, 300) });
    if (out.length >= 5) break;
  }
  return out;
}

export interface MemoryTranscript {
  userMessages: string[];
  goal: string;
  steers: string[];
  summary: string;
}

export interface ExtractMemoriesInput {
  llm: LlmClient;
  model: string;
  store: OrchestratorStore;
  sessionId: string;
  transcript: MemoryTranscript;
  signal?: AbortSignal;
}

/**
 * Lightweight post-task memory distiller. Never throws: any model/network/parse failure
 * simply returns [] so background memory extraction never impacts task delivery.
 */
export async function extractMemories(input: ExtractMemoriesInput): Promise<MemoryRecord[]> {
  const { llm, model, store, sessionId, transcript } = input;
  const userText = transcript.userMessages.map((s) => s.trim()).filter(Boolean).slice(-6).join('\n- ');
  if (!userText && !transcript.goal.trim()) return [];

  const existing = store.listMemories().slice(0, 60);
  const userPrompt = [
    '请从以下交互记录中提炼值得长期记住的用户信息（只输出 json）。',
    '',
    '【用户最近的发言】',
    userText ? `- ${userText}` : '（无）',
    '',
    '【本次执行任务目标】',
    truncateEnd(transcript.goal, 800),
    transcript.steers.length ? `\n【用户中途插话要求】\n${transcript.steers.map((s) => `- ${truncateEnd(s, 300)}`).join('\n')}` : '',
    '',
    '【任务交付结果摘要】',
    truncateEnd(transcript.summary, 1800),
    '',
    '【已存在的长期记忆（请勿重复提炼）】',
    existing.length ? existing.map((m) => `- ${m.content}`).join('\n') : '（暂无）'
  ]
    .filter((line) => line !== '')
    .join('\n');

  let raw = '';
  try {
    const res = await llm.complete(
      {
        model,
        messages: [
          { role: 'system', content: MEMORY_EXTRACTION_PROMPT },
          { role: 'user', content: userPrompt }
        ],
        maxTokens: 700,
        temperature: 0.1,
        jsonMode: true
      },
      { signal: input.signal, timeoutMs: 45_000 }
    );
    raw = res.content;
  } catch (err) {
    if (input.signal?.aborted) return [];
    // Retry once without response_format in case an OpenAI-compatible gateway rejects json_object.
    try {
      const res = await llm.complete(
        {
          model,
          messages: [
            { role: 'system', content: MEMORY_EXTRACTION_PROMPT },
            { role: 'user', content: userPrompt }
          ],
          maxTokens: 700,
          temperature: 0.1
        },
        { signal: input.signal, timeoutMs: 45_000 }
      );
      raw = res.content;
    } catch {
      return [];
    }
  }

  const candidates = parseMemoryExtractionJson(raw);
  const created: MemoryRecord[] = [];
  const baseline = [...existing];
  for (const c of candidates) {
    if (created.length >= 3) break;
    if (baseline.some((m) => areMemoriesDuplicate(m.content, c.content))) continue;
    const ftsHits = store.searchMemories(c.content, 5);
    if (ftsHits.some((m) => areMemoriesDuplicate(m.content, c.content))) continue;
    try {
      const rec = store.createMemory({
        category: c.category,
        content: c.content,
        sourceSessionId: sessionId
      });
      created.push(rec);
      baseline.push(rec);
    } catch (err) {
      console.warn('[orchestrator] failed to persist extracted memory:', errorMessage(err));
    }
  }
  return created;
}
