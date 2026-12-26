import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

type DesktopSecrets = { jwt_secret: string; encryption_key: string };

export function loadServerSecrets(file: string): DesktopSecrets {
  const absolutePath = path.resolve(file);
  fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
  if (!fs.existsSync(absolutePath)) {
    const secrets: DesktopSecrets = {
      jwt_secret: randomBytes(32).toString('hex'),
      encryption_key: randomBytes(32).toString('hex'),
    };
    try {
      fs.writeFileSync(absolutePath, JSON.stringify(secrets) + '\n', {
        flag: 'wx',
        mode: 0o600,
        flush: true,
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  try {
    const stored = JSON.parse(fs.readFileSync(absolutePath, 'utf8')) as Partial<DesktopSecrets> | null;
    if (
      stored &&
      typeof stored.jwt_secret === 'string' && /^[a-f0-9]{64}$/i.test(stored.jwt_secret) &&
      typeof stored.encryption_key === 'string' && /^[a-f0-9]{64}$/i.test(stored.encryption_key)
    ) {
      return { jwt_secret: stored.jwt_secret, encryption_key: stored.encryption_key };
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  throw new Error('Arquivo de chaves inválido. Restaure data/.agency-secrets.json a partir da cópia original.');
}
