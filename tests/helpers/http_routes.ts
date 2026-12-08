import fs from 'node:fs';

export function readRegisteredHttpOperations(): string[] {
  const routeDir = new URL('../../src/http_routes/', import.meta.url);
  const sourceFiles = [
    new URL('../../src/http.ts', import.meta.url),
    ...fs.readdirSync(routeDir)
      .filter((file) => file.endsWith('.ts'))
      .map((file) => new URL(file, routeDir)),
  ];
  return sourceFiles.flatMap((file) =>
    Array.from(fs.readFileSync(file, 'utf8').matchAll(/\badd\(\s*'([A-Z]+)',\s*'(\/api\/[^']+)'/g),
      ([, method, route]) => method!.toLowerCase() + ' ' + route!.replace(/:(\w+)/g, '{$1}')),
  ).sort();
}
