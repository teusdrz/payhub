import { createDatabase } from '../infra/database/client.js';
import { MerchantService } from '../modules/merchants/merchant.service.js';
import { systemClock } from '../shared/clock.js';

async function run(): Promise<void> {
  const name = process.argv.slice(2).join(' ').trim() || 'Loja Demo';
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');

  const database = createDatabase({ url, poolMax: 1 });
  try {
    const { merchant, apiKey } = await new MerchantService(database.db, systemClock).create(name);
    console.info(`Merchant: ${merchant.name} (${merchant.id})`);
    console.info(`API key : ${apiKey}`);
    console.info('Store the API key now, it cannot be recovered later.');
  } finally {
    await database.close();
  }
}

run().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
