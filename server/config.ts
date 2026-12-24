import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

export interface AppConfig {
  port: number;
  host: string;
  databaseUrl: string;
  secretKey: Buffer;
  searchBaseUrl: string;
  keenableApiKey: string;
  keenableBaseUrl: string;
  keenableEnabled: boolean;
  aisaApiKey: string;
  aisaBaseUrl: string;
  dataForSeoLogin: string;
  dataForSeoPassword: string;
  apolloApiKey: string;
  prospeoApiKey: string;
  hunterApiKey: string;
  icypeasApiKey: string;
  fullEnrichApiKey: string;
  bounceBanApiKey: string;
  millionVerifierApiKey: string;
  modelBaseUrl: string;
  modelApiKey: string;
  modelName: string;
  enableRadarScheduler: boolean;
  enableAutoSourceSync: boolean;
  browserRenderMode: 'auto' | 'true' | 'false';
  cloakBrowserLicenseKey: string;
  browserCdpUrl: string;
  browserProxyUrl: string;
  browserHeadless: boolean;
  browserTimeoutMs: number;
  browserIdleTtlMs: number;
}

export const DEFAULT_DEV_SECRET_KEY = 'botein-dev-local-master-key-change-in-production';

function deriveSecretKey(raw: string | undefined): Buffer {
  const seed = (raw && raw.trim()) || DEFAULT_DEV_SECRET_KEY;
  if (/^[0-9a-f]{64}$/i.test(seed)) {
    return Buffer.from(seed, 'hex');
  }
  return createHash('sha256').update(seed, 'utf8').digest();
}

export function validateProductionConfig(env: NodeJS.ProcessEnv = process.env): void {
  const isProd = String(env.NODE_ENV || '').trim().toLowerCase() === 'production';
  if (!isProd) return;

  const rawKey = (env.BOTEIN_SECRET_KEY || env.KMS_MASTER_KEY || '').trim();
  if (!rawKey || rawKey === DEFAULT_DEV_SECRET_KEY || rawKey.length < 32) {
    throw new Error(
      '生产环境 (NODE_ENV=production) 必须配置强密钥 BOTEIN_SECRET_KEY（至少 32 位，推荐 `openssl rand -hex 32` 生成），不可使用默认开发密钥',
    );
  }
  const dbUrl = (env.DATABASE_URL || '').trim();
  if (!dbUrl) {
    throw new Error('生产环境必须显式配置 DATABASE_URL');
  }
  if (dbUrl.includes('botein_dev_password')) {
    console.warn('[botein-v2] WARNING: DATABASE_URL 仍在使用默认开发密码，建议尽快替换为强密码');
  }
}

export function getConfig(): AppConfig {
  return {
    port: Number(process.env.PORT || 3187),
    host: process.env.HOST || '127.0.0.1',
    databaseUrl: process.env.DATABASE_URL || 'postgres://botein:botein_dev_password@127.0.0.1:5439/botein',
    secretKey: deriveSecretKey(process.env.BOTEIN_SECRET_KEY || process.env.KMS_MASTER_KEY),
    searchBaseUrl: (process.env.SEARCH_BASE_URL || 'http://127.0.0.1:8888').replace(/\/+$/, ''),
    keenableApiKey: (process.env.KEENABLE_API_KEY || '').trim(),
    keenableBaseUrl: (process.env.KEENABLE_BASE_URL || 'https://api.keenable.ai').trim().replace(/\/+$/, ''),
    keenableEnabled: String(process.env.KEENABLE_ENABLED ?? 'true').trim().toLowerCase() !== 'false',
    aisaApiKey: (process.env.AISA_API_KEY || '').trim(),
    aisaBaseUrl: (process.env.AISA_BASE_URL || 'https://api.aisa.one/apis/v1/dataforseo').trim().replace(/\/+$/, ''),
    dataForSeoLogin: (process.env.DATAFORSEO_LOGIN || '').trim(),
    dataForSeoPassword: (process.env.DATAFORSEO_PASSWORD || '').trim(),
    apolloApiKey: (process.env.APOLLO_API_KEY || '').trim(),
    prospeoApiKey: (process.env.PROSPEO_API_KEY || '').trim(),
    hunterApiKey: (process.env.HUNTER_API_KEY || '').trim(),
    icypeasApiKey: (process.env.ICYPEAS_API_KEY || '').trim(),
    fullEnrichApiKey: (process.env.FULLENRICH_API_KEY || '').trim(),
    bounceBanApiKey: (process.env.BOUNCEBAN_API_KEY || '').trim(),
    millionVerifierApiKey: (process.env.MILLIONVERIFIER_API_KEY || '').trim(),
    modelBaseUrl: (process.env.MODEL_BASE_URL || process.env.ANTHROPIC_BASE_URL || '').trim().replace(/\/+$/, ''),
    modelApiKey: (process.env.MODEL_API_KEY || process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || '').trim(),
    modelName: (process.env.MODEL_NAME || process.env.ANTHROPIC_DEFAULT_SONNET_MODEL || 'claude-3-5-sonnet-latest').trim(),
    enableRadarScheduler: String(process.env.ENABLE_RADAR_SCHEDULER ?? 'true').toLowerCase() !== 'false',
    enableAutoSourceSync: String(process.env.ENABLE_AUTO_SOURCE_SYNC ?? 'false').toLowerCase() === 'true',
    browserRenderMode: (() => {
      const raw = String(process.env.BROWSER_RENDER_ENABLED ?? 'auto').trim().toLowerCase();
      if (raw === 'true' || raw === '1') return 'true';
      if (raw === 'false' || raw === '0') return 'false';
      return 'auto';
    })(),
    cloakBrowserLicenseKey: (process.env.CLOAKBROWSER_LICENSE_KEY || '').trim(),
    browserCdpUrl: (process.env.BROWSER_CDP_URL || '').trim().replace(/\/+$/, ''),
    browserProxyUrl: (process.env.BROWSER_PROXY_URL || '').trim(),
    browserHeadless: String(process.env.BROWSER_HEADLESS ?? 'true').toLowerCase() !== 'false',
    browserTimeoutMs: Math.max(5_000, Math.min(45_000, Number(process.env.BROWSER_TIMEOUT_MS || 18_000) || 18_000)),
    browserIdleTtlMs: Math.max(30_000, Number(process.env.BROWSER_IDLE_TTL_MS || 300_000) || 300_000),
  };
}

export function sealSecret(plaintext: string): string {
  if (!plaintext) return '';
  const key = getConfig().secretKey;
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v2:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

export function unsealSecret(sealed: string | null | undefined): string {
  if (!sealed) return '';
  if (!sealed.startsWith('v2:')) return '';
  const parts = sealed.split(':');
  if (parts.length !== 4) return '';
  try {
    const key = getConfig().secretKey;
    const iv = Buffer.from(parts[1], 'base64');
    const tag = Buffer.from(parts[2], 'base64');
    const ciphertext = Buffer.from(parts[3], 'base64');
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

export const SUPPORTED_CATEGORIES = [
  'LAUNDRY_PODS',
  'DISHWASHER_TABLETS',
  'SCENT_BOOSTERS',
  'LAUNDRY_SHEETS',
] as const;

export type ProductCategory = (typeof SUPPORTED_CATEGORIES)[number];

export const CATEGORY_LABELS: Record<ProductCategory, { zh: string; en: string }> = {
  LAUNDRY_PODS: { zh: '洗衣凝珠', en: 'Laundry Detergent Pods' },
  DISHWASHER_TABLETS: { zh: '洗碗凝珠/块', en: 'Dishwasher Detergent Tablets & Pacs' },
  SCENT_BOOSTERS: { zh: '留香珠', en: 'In-Wash Scent Booster Beads' },
  LAUNDRY_SHEETS: { zh: '洗衣片', en: 'Laundry Detergent Sheets' },
};
