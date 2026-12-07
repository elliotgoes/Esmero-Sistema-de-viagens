import { randomBytes } from 'node:crypto';
import { createApp, type VoyageApp } from '../../src/app.ts';

export const TEST_DEMO_PASSWORD = 'Teste1-' + randomBytes(24).toString('base64url');

export function createTestApp(
  dbPath = ':memory:',
  options?: Parameters<typeof createApp>[1],
): VoyageApp {
  const app = createApp(dbPath, options);
  try {
    app.auth.setupFirstAdmin({
      name: 'Administrador Geral',
      email: 'admin@voyagecore.local',
      password: TEST_DEMO_PASSWORD,
    });
    return app;
  } catch (error) {
    app.close();
    throw error;
  }
}
