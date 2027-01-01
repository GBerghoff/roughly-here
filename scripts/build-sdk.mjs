import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { build } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const pkgDir = path.join(root, 'packages', 'roughlyhere');
const distDir = path.join(pkgDir, 'dist');
const probeIndexPath = path.resolve(root, 'src', 'probe', 'index.ts').replaceAll('\\', '/').toLowerCase();
const pkgJson = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
const BANNER = `/*! ${pkgJson.name} v${pkgJson.version} | MIT | https://github.com/GBerghoff/roughly-here */\n`;

/** Strips the web app's module-URL worker fallback so the SDK uses only its injected Blob worker. */
function stripModuleWorkerPlugin() {
  return {
    name: 'roughlyhere-strip-module-worker',
    enforce: 'pre',
    transform(code, id) {
      const cleanId = id.split('?')[0].replaceAll('\\', '/').toLowerCase();
      if (cleanId !== probeIndexPath) return null;
      const needle = "const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });";
      if (!code.includes(needle)) {
        throw new Error(`Expected module worker line not found in ${probeIndexPath}`);
      }
      return {
        code: code.replace(needle, 'return null;'),
        map: null,
      };
    },
  };
}

function getEmittedCode(output) {
  const outputs = Array.isArray(output) ? output : [output];
  for (const item of outputs) {
    const chunk = item.output?.find((o) => o.type === 'chunk');
    if (chunk) return chunk.code;
  }
  throw new Error('Vite worker build emitted no JS chunk');
}

function findFileRecursive(dir, suffix) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const hit = findFileRecursive(full, suffix);
      if (hit) return hit;
    } else if (full.replaceAll('\\', '/').endsWith(suffix)) {
      return full;
    }
  }
  return null;
}

function buildDeclarationBundle(tmpDir) {
  const outDir = path.join(tmpDir, 'dts');
  const tsconfigPath = path.join(tmpDir, 'tsconfig.dts.json');
  const tsconfig = {
    compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'bundler',
      lib: ['ES2022', 'DOM', 'DOM.Iterable'],
      strict: true,
      noUnusedLocals: true,
      noUnusedParameters: true,
      skipLibCheck: true,
      resolveJsonModule: true,
      isolatedModules: true,
      declaration: true,
      emitDeclarationOnly: true,
      rootDir: root,
      outDir,
      types: [],
    },
    files: [
      path.join(pkgDir, 'src', 'types.ts'),
      path.join(pkgDir, 'src', 'index.ts'),
    ],
  };
  fs.writeFileSync(tsconfigPath, JSON.stringify(tsconfig, null, 2), 'utf8');

  const tscJs = path.join(root, 'node_modules', 'typescript', 'bin', 'tsc');
  execFileSync(process.execPath, [tscJs, '--project', tsconfigPath], { stdio: 'inherit' });

  const typesDtsPath = findFileRecursive(outDir, 'packages/roughlyhere/src/types.d.ts');
  const indexDtsPath = findFileRecursive(outDir, 'packages/roughlyhere/src/index.d.ts');
  if (!typesDtsPath || !indexDtsPath) {
    throw new Error('Expected emitted types.d.ts and index.d.ts not found');
  }

  const typesDts = fs.readFileSync(typesDtsPath, 'utf8').replace(/\r?\n?export\s+\{\s*\};\s*$/g, '').trim();
  let indexDts = fs.readFileSync(indexDtsPath, 'utf8');
  // Remove local ./types import/re-export blocks now that types.d.ts is inlined above.
  indexDts = indexDts.replace(/import\s+(?:type\s+)?\{[\s\S]*?\}\s*from\s*['"]\.\/types(?:\.js)?['"];\s*/g, '');
  indexDts = indexDts.replace(/export\s+(?:type\s+)?\{[\s\S]*?\}\s*from\s*['"]\.\/types(?:\.js)?['"];\s*/g, '');
  indexDts = indexDts.replace(/export\s+\{\s*\};\s*$/g, '').trim();

  const bundled = `${typesDts}\n\n${indexDts}\n`;
  fs.writeFileSync(path.join(distDir, 'index.d.ts'), bundled, 'utf8');
  fs.writeFileSync(path.join(distDir, 'index.d.mts'), bundled, 'utf8');
  fs.writeFileSync(path.join(distDir, 'index.d.cts'), bundled, 'utf8');
}

function verifyOutputs() {
  const expected = ['index.mjs', 'index.cjs', 'index.d.ts', 'index.d.mts', 'index.d.cts'].sort();
  const actual = fs.readdirSync(distDir).sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`Unexpected dist contents: expected [${expected.join(', ')}], got [${actual.join(', ')}]`);
  }

  for (const name of ['index.mjs', 'index.cjs', 'index.d.ts', 'index.d.mts', 'index.d.cts']) {
    const content = fs.readFileSync(path.join(distDir, name), 'utf8');
    if (content.length === 0) throw new Error(`${name} is empty`);
    if (/['"]three['"]/.test(content)) {
      throw new Error(`${name} leaked a reference to "three"`);
    }
  }

  for (const name of ['index.mjs', 'index.cjs']) {
    const content = fs.readFileSync(path.join(distDir, name), 'utf8');
    for (const forbidden of ['ANCHOR_ROWS', 'simParams', 'Boardman', 'dynamodb.', 'oraclecloud.com', 'vultr.com', 'datapacket.com']) {
      if (content.includes(forbidden)) {
        throw new Error(`${name} leaked forbidden internal symbol/string: ${forbidden}`);
      }
    }
  }

  const cjsContent = fs.readFileSync(path.join(distDir, 'index.cjs'), 'utf8');
  if (cjsContent.includes('import.meta')) {
    throw new Error('index.cjs contains import.meta');
  }

  for (const dtsName of ['index.d.ts', 'index.d.mts', 'index.d.cts']) {
    const dtsContent = fs.readFileSync(path.join(distDir, dtsName), 'utf8');
    if (/(?:from|import\()\s*['"]\.\.?\/?/.test(dtsContent)) {
      throw new Error(`${dtsName} contains unbundled relative import`);
    }
    if (/^export\s+\{\s*\};\s*$/m.test(dtsContent)) {
      throw new Error(`${dtsName} contains stray empty export {};`);
    }
  }

  console.log('Built packages/roughlyhere/dist:');
  for (const name of expected) {
    const buf = fs.readFileSync(path.join(distDir, name));
    const gz = zlib.gzipSync(buf).length;
    console.log(`  ${name.padEnd(14)} ${(buf.length / 1024).toFixed(1).padStart(6)} kB  (gzip ${(gz / 1024).toFixed(1).padStart(5)} kB)`);
  }
}

async function main() {
  const workerOut = await build({
    configFile: false,
    root,
    logLevel: 'warn',
    build: {
      write: false,
      minify: true,
      emptyOutDir: false,
      target: 'es2022',
      lib: {
        entry: path.join(root, 'src', 'probe', 'worker.ts'),
        formats: ['iife'],
        name: 'RoughlyHereWorker',
        fileName: () => 'worker.js',
      },
    },
  });
  const workerCode = getEmittedCode(workerOut).trim();

  await build({
    configFile: false,
    root: pkgDir,
    logLevel: 'warn',
    plugins: [stripModuleWorkerPlugin()],
    define: {
      __ROUGHLYHERE_WORKER_SOURCE__: JSON.stringify(workerCode),
    },
    build: {
      outDir: distDir,
      emptyOutDir: true,
      minify: false,
      target: 'es2022',
      lib: {
        entry: path.join(pkgDir, 'src', 'index.ts'),
        formats: ['es', 'cjs'],
        fileName: (fmt) => (fmt === 'es' ? 'index.mjs' : 'index.cjs'),
      },
    },
  });

  for (const file of ['index.mjs', 'index.cjs']) {
    const full = path.join(distDir, file);
    const body = fs.readFileSync(full, 'utf8');
    if (!body.startsWith('/*!')) {
      fs.writeFileSync(full, BANNER + body, 'utf8');
    }
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'roughlyhere-dts-'));
  try {
    buildDeclarationBundle(tmpDir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  verifyOutputs();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
