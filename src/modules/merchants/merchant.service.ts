import { eq } from 'drizzle-orm';
import { merchants, type MerchantRow } from '../../infra/database/schema.js';
import type { Database } from '../../infra/database/types.js';
import type { Clock } from '../../shared/clock.js';
import { randomToken, sha256Hex } from '../../shared/crypto.js';
import { AppError } from '../../shared/errors.js';

const API_KEY_PREFIX = 'phk_';
const API_KEY_PATTERN = /^phk_[A-Za-z0-9_-]{43}$/;

export interface IssuedCredentials {
  merchant: MerchantRow;
  apiKey: string;
}

function issueApiKey(): { apiKey: string; hash: string; prefix: string } {
  const apiKey = `${API_KEY_PREFIX}${randomToken(32)}`;
  return { apiKey, hash: sha256Hex(apiKey), prefix: apiKey.slice(0, 12) };
}

export class MerchantService {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  async create(name: string): Promise<IssuedCredentials> {
    const { apiKey, hash, prefix } = issueApiKey();
    const now = this.clock.now();
    const [merchant] = await this.db
      .insert(merchants)
      .values({ name, apiKeyHash: hash, apiKeyPrefix: prefix, createdAt: now, updatedAt: now })
      .returning();
    if (!merchant) throw new Error('Merchant insert returned no rows');
    return { merchant, apiKey };
  }

  async rotateApiKey(merchantId: string): Promise<IssuedCredentials> {
    const { apiKey, hash, prefix } = issueApiKey();
    const [merchant] = await this.db
      .update(merchants)
      .set({ apiKeyHash: hash, apiKeyPrefix: prefix, updatedAt: this.clock.now() })
      .where(eq(merchants.id, merchantId))
      .returning();
    if (!merchant) throw AppError.notFound('Merchant');
    return { merchant, apiKey };
  }

  async authenticate(apiKey: string): Promise<MerchantRow | null> {
    if (!API_KEY_PATTERN.test(apiKey)) return null;
    const [merchant] = await this.db
      .select()
      .from(merchants)
      .where(eq(merchants.apiKeyHash, sha256Hex(apiKey)))
      .limit(1);
    return merchant?.active ? merchant : null;
  }
}
