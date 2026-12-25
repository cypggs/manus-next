import { DEFAULT_MANUS_SKILLS, type SkillSummary } from '@manus-next/shared';
import type { SandboxService } from '../contracts.js';

export const SANDBOX_SKILLS_DIR = '/home/user/skills';
const MARK = '@@MANUS_NEXT_SKILL@@';

function parseFrontmatter(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const m = text.match(/^---\s*\n([\s\S]*?)\n---/);
  if (!m) return out;
  for (const line of m[1].split('\n')) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    const k = line.slice(0, i).trim();
    const v = line.slice(i + 1).trim().replace(/^["']|["']$/g, '');
    if (k && v) out[k] = v;
  }
  return out;
}

/** Parse the output of the sandbox scan script into SkillSummary records. Exported for tests. */
export function parseSkillScan(output: string): SkillSummary[] {
  const skills: SkillSummary[] = [];
  for (const block of output.split(MARK).slice(1)) {
    const nl = block.indexOf('\n');
    const slug = (nl >= 0 ? block.slice(0, nl) : block).trim();
    if (!slug || !/^[\w.-]+$/.test(slug)) continue;
    const body = nl >= 0 ? block.slice(nl + 1) : '';
    const fm = parseFrontmatter(body);
    const firstPara = body
      .replace(/^---[\s\S]*?---/, '')
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('#'));
    skills.push({
      slug,
      name: fm.name || slug,
      category: 'local',
      description: fm.description || firstPara || `Sandbox skill ${slug}`,
      sandboxPath: `${SANDBOX_SKILLS_DIR}/${slug}`,
      triggers: []
    });
  }
  return skills;
}

/**
 * Skills = frozen DEFAULT_MANUS_SKILLS catalog merged with a live scan of /home/user/skills on the
 * shared sandbox. The scan never boots the sandbox (only runs when it is already `ready`) and is cached.
 */
export class SkillsRegistry {
  private cache: { at: number; skills: SkillSummary[] } | null = null;

  constructor(
    private readonly sandbox: SandboxService,
    private readonly ttlMs = 60_000
  ) {}

  catalog(): SkillSummary[] {
    return DEFAULT_MANUS_SKILLS;
  }

  async list(): Promise<SkillSummary[]> {
    const base = DEFAULT_MANUS_SKILLS;
    if (this.sandbox.getInfo().status !== 'ready') return base;
    let scanned: SkillSummary[] = [];
    if (this.cache && Date.now() - this.cache.at < this.ttlMs) {
      scanned = this.cache.skills;
    } else {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const script = `for d in ${SANDBOX_SKILLS_DIR}/*/; do [ -d "$d" ] || continue; s=$(basename "$d"); printf '${MARK}%s\\n' "$s"; head -c 2000 "$d/SKILL.md" 2>/dev/null; printf '\\n'; done`;
        const r = await Promise.race([
          this.sandbox.execCommand(script, { timeoutMs: 8000, passive: true }),
          new Promise<never>((_, rej) => {
            timer = setTimeout(() => rej(new Error('skills scan timeout')), 9000);
            timer.unref?.();
          })
        ]);
        scanned = r.exitCode === 0 ? parseSkillScan(r.stdout) : [];
        this.cache = { at: Date.now(), skills: scanned };
      } catch {
        scanned = [];
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    const bySlug = new Map<string, SkillSummary>();
    for (const s of base) bySlug.set(s.slug, s);
    for (const s of scanned) if (!bySlug.has(s.slug)) bySlug.set(s.slug, s);
    return [...bySlug.values()];
  }

  /** Pick catalog skills whose triggers/name appear in the goal text (for the executor prompt). */
  match(text: string, limit = 8): SkillSummary[] {
    const t = text.toLowerCase();
    const scored = DEFAULT_MANUS_SKILLS.map((s) => {
      let score = 0;
      for (const trig of s.triggers ?? []) if (trig && t.includes(trig.toLowerCase())) score += 2;
      if (t.includes(s.slug.toLowerCase())) score += 3;
      return { s, score };
    })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score);
    return scored.slice(0, limit).map((x) => x.s);
  }
}
