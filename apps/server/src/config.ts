import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface AppConfig {
  host: string;
  port: number;
  dataDir: string;
  publicOrigin: string;
  webDistDir: string;
  deepseekApiKey: string;
  deepseekBaseUrl: string;
  parentModel: string;
  childModel: string;
  childProModel: string;
  e2bApiKey: string;
  e2bTemplateId: string;
  e2bTemplateName: string;
  sandboxTimeoutMs: number;
  sandboxIdleTimeoutMs: number;
}

function parseDotEnvFile(filePath: string): Record<string, string> {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, 'utf8');
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

export function loadConfig(): AppConfig {
  const cwdEnv = parseDotEnvFile(path.resolve(process.cwd(), '.env'));
  const rootEnv = parseDotEnvFile(path.resolve(process.cwd(), '../../.env'));
  const hostSecrets = parseDotEnvFile(path.join(os.homedir(), '.config', 'manus-next', 'secrets.env'));

  const get = (key: string, fallback = ''): string =>
    process.env[key] ?? cwdEnv[key] ?? rootEnv[key] ?? hostSecrets[key] ?? fallback;

  let e2bApiKey = get('E2B_API_KEY');
  if (!e2bApiKey) {
    const e2bKeyFile = path.join(os.homedir(), '.e2b', '.api_key');
    if (fs.existsSync(e2bKeyFile)) {
      e2bApiKey = fs.readFileSync(e2bKeyFile, 'utf8').trim();
    }
  }

  const dataDir = path.resolve(get('DATA_DIR', path.resolve(process.cwd(), 'data')));
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dataDir, 0o700); } catch { /* Non-fatal on filesystems without POSIX modes. */ }

  const candidateWebDist = [
    path.resolve(process.cwd(), '../web/dist'),
    path.resolve(process.cwd(), 'apps/web/dist')
  ];
  const webDistDir = candidateWebDist.find((p) => fs.existsSync(p)) ?? candidateWebDist[0];

  const idle = Number(get('SANDBOX_IDLE_TIMEOUT_MS'));
  return {
    host: get('HOST', '127.0.0.1'),
    port: Number(get('PORT', '3900')) || 3900,
    dataDir,
    publicOrigin: get('PUBLIC_ORIGIN', 'http://localhost:3900'),
    webDistDir,
    deepseekApiKey: get('DEEPSEEK_API_KEY'),
    deepseekBaseUrl: get('DEEPSEEK_BASE_URL', 'https://api.deepseek.com/v1').replace(/\/+$/, ''),
    parentModel: get('PARENT_MODEL', 'deepseek-flash'),
    childModel: get('CHILD_MODEL', 'deepseek-flash'),
    childProModel: get('CHILD_PRO_MODEL', 'deepseek-v4-pro'),
    e2bApiKey,
    e2bTemplateId: get('E2B_TEMPLATE_ID', '1m877plubp9cscbsejcd'),
    e2bTemplateName: get('E2B_TEMPLATE_NAME', 'manus-lab-desktop-037237'),
    sandboxTimeoutMs: Number(get('SANDBOX_TIMEOUT_MS', '3600000')) || 3600000,
    sandboxIdleTimeoutMs: Number.isSafeInteger(idle) && idle > 0 && idle <= 2_147_483_647 ? idle : 600_000
  };
}
