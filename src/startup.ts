import { createApp, type VoyageApp } from './app.ts';
import { assertProductionSecurityConfig } from './security.ts';

export function openServerApp(dbPath: string): VoyageApp {
  assertProductionSecurityConfig();
  const app = createApp(dbPath, { demoAdmin: false });
  try {
    const email = process.env.VOYAGE_BOOTSTRAP_ADMIN_EMAIL;
    const password = process.env.VOYAGE_BOOTSTRAP_ADMIN_PASSWORD;
    const name = process.env.VOYAGE_BOOTSTRAP_ADMIN_NAME;
    if ((email || password || name) && app.auth.getAuthConfig().needs_setup) {
      app.auth.setupFirstAdmin({ email, password, name: name || 'Administrador' });
    }
    return app;
  } catch (error) {
    app.close();
    throw error;
  }
}
