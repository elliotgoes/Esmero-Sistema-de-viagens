import path from 'node:path';
import { initializeServerApp } from './seed.ts';

// O exemplo usa um banco separado do caminho padrão da aplicação.
process.env.VOYAGE_ALLOW_DEMO_SEED = 'true';
const target = path.resolve('data', 'voyage-demo.db');
const { app, seeded } = initializeServerApp(target);
app.close();
console.log(seeded ? `Exemplos criados em ${target}` : `Banco de exemplos preservado em ${target}`);
