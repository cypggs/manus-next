export * from './protocol.js';
import skillsCatalogJson from './manus-skills-catalog.json' with { type: 'json' };
import type { SkillSummary } from './protocol.js';

export const DEFAULT_MANUS_SKILLS: SkillSummary[] = skillsCatalogJson as SkillSummary[];
