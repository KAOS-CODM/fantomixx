import dotenv from 'dotenv';
import PocketBase from 'pocketbase';

dotenv.config();

const pocketBaseUrl = process.env.PB_URL || 'http://127.0.0.1:8090';

export function createPocketBaseClient() {
  return new PocketBase(pocketBaseUrl);
}

// Public/shared backend operations use this client. Individual authentication
// flows and role-management requests use separate clients.
export const pb = createPocketBaseClient();
pb.autoCancellation(false);