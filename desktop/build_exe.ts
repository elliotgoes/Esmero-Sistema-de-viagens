import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateIcon } from './generate_icon.ts';

const desktop = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(desktop);
if (process.platform !== 'win32' || process.arch !== 'x64' || !process.version.startsWith('v24.')) {
  throw new Error('O build do VoyageCore exige Windows x64 e Node.js 24 x64.');
}

const windows = process.env.WINDIR ?? 'C:\\Windows';
const candidates = [
  process.env.CSC_PATH,
  path.join(windows, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
  path.join(windows, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ...(process.env.PATH ?? '').split(path.delimiter).filter(Boolean)
    .map((directory) => path.join(directory.replace(/^"|"$/g, ''), 'csc.exe')),
];
const compiler = candidates.find((candidate) => candidate && fs.existsSync(candidate));
if (!compiler) throw new Error('Compilador csc.exe não encontrado. Defina CSC_PATH com o caminho do compilador.');

const buildEnv = { ...process.env, npm_config_offline: 'true', npm_config_update_notifier: 'false' };
if (process.env.npm_execpath) {
  execFileSync(process.execPath, [process.env.npm_execpath, 'run', 'build:web'], {
    cwd: root, stdio: 'inherit', env: buildEnv,
  });
} else {
  execFileSync('cmd.exe', ['/d', '/c', 'npm.cmd run build:web'], {
    cwd: root, stdio: 'inherit', env: buildEnv,
  });
}
const icon = generateIcon();

const release = path.join(root, 'release');
const destination = path.join(release, 'VoyageCore-win-x64');
const launcher = 'VoyageCore.exe';
fs.mkdirSync(release, { recursive: true });
const staging = fs.mkdtempSync(path.join(release, '.voyage-build-'));
const incoming = path.join(staging, 'incoming');
const previous = path.join(staging, 'previous');
const entries = [launcher, 'runtime', 'app', 'README-WINDOWS.txt'];
const saved: string[] = [];
const installed: string[] = [];
let keepStaging = false;
try {
  fs.mkdirSync(path.join(incoming, 'app'), { recursive: true });
  fs.mkdirSync(path.join(incoming, 'runtime'));
  fs.mkdirSync(previous);
  const executable = path.join(incoming, launcher);
  execFileSync(compiler, [
    '/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/utf8output', '/codepage:65001',
    '/win32icon:' + icon, '/out:' + executable,
    '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll', '/r:System.Web.Extensions.dll',
    path.join(desktop, 'VoyageCoreLauncher.cs'),
  ], { cwd: root, stdio: 'inherit' });
  fs.copyFileSync(process.execPath, path.join(incoming, 'runtime', 'node.exe'));
  const toolsOnly = new Set(['seed.ts', 'demo_seed_cli.ts', 'cli.ts', 'db_verify.ts']);
  for (const directory of ['src', 'public']) {
    fs.cpSync(path.join(root, directory), path.join(incoming, 'app', directory), {
      recursive: true,
      filter: (source) => directory !== 'src' || !toolsOnly.has(path.basename(source)),
    });
  }
  const { name, version, type } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  fs.writeFileSync(path.join(incoming, 'app', 'package.json'), JSON.stringify({ name, version, type, private: true }) + '\n');
  fs.writeFileSync(path.join(incoming, 'README-WINDOWS.txt'), [
    'Extraia a pasta inteira e abra VoyageCore.exe.',
    'No primeiro acesso, informe os dados da agência e crie a conta do administrador.',
    'O sistema abre direto em uma janela própria. Use o ícone da bandeja para fazer backup ou sair.',
    'O banco e os backups ficam na pasta data, ao lado do executável.',
  ].join('\r\n'));

  fs.mkdirSync(destination, { recursive: true });
  try {
    for (const entry of entries) {
      const current = path.join(destination, entry);
      if (!fs.existsSync(current)) continue;
      fs.renameSync(current, path.join(previous, entry));
      saved.push(entry);
    }
    for (const entry of entries) {
      fs.renameSync(path.join(incoming, entry), path.join(destination, entry));
      installed.push(entry);
    }
  } catch (error) {
    try {
      for (const entry of installed.reverse())
        fs.renameSync(path.join(destination, entry), path.join(incoming, entry));
      for (const entry of saved.reverse())
        fs.renameSync(path.join(previous, entry), path.join(destination, entry));
    } catch (rollbackError) {
      keepStaging = true;
      // eslint-disable-next-line preserve-caught-error -- AggregateError.errors preserva as duas falhas.
      throw new AggregateError([error, rollbackError], 'Restauração do build pendente em ' + staging);
    }
    throw error;
  }
  retirePreviousBuild();
  console.log('Pacote Windows x64: ' + path.join(destination, launcher));
} finally {
  if (!keepStaging && path.dirname(fs.realpathSync(staging)) === fs.realpathSync(release)) {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

function retirePreviousBuild(): void {
  const previousName = 'Esmero-System-Demo-win-x64';
  const previousPath = path.join(release, previousName);
  if (!fs.existsSync(previousPath)) return;
  const resolved = fs.realpathSync(previousPath);
  if (!fs.lstatSync(previousPath).isDirectory() || path.dirname(resolved) !== fs.realpathSync(release)) {
    throw new Error('O pacote antigo possui um caminho inesperado.');
  }
  const generated = new Set(['Esmero System Demo.exe', 'README-WINDOWS.txt', 'runtime', 'app']);
  if (fs.readdirSync(resolved).some((entry) => !generated.has(entry))) {
    const preserved = fs.mkdtempSync(path.join(root, '.voyage-release-anterior-'));
    fs.renameSync(resolved, path.join(preserved, previousName));
    console.log('Pacote anterior preservado em ' + preserved);
  } else {
    fs.rmSync(resolved, { recursive: true });
  }
}
