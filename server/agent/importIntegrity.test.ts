import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { getLiveAiClient } from './geminiLiveClient.ts';

const PROJECT_ROOT = path.resolve(import.meta.dirname, '..', '..');
const IGNORE_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  '.git',
  '.playwright-cli',
  '.aistudio',
  'coverage',
]);
const CODE_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else {
      out.push(full);
    }
  }
  return out;
}

function resolveRelativeTarget(fromFile: string, specifier: string): string | null {
  const direct = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [
    direct,
    `${direct}.ts`,
    `${direct}.tsx`,
    `${direct}.js`,
    `${direct}.jsx`,
    `${direct}.mjs`,
    `${direct}.cjs`,
    `${direct}.json`,
    `${direct}.css`,
    path.join(direct, 'index.ts'),
    path.join(direct, 'index.tsx'),
    path.join(direct, 'index.js'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      const siblingNames = fs.readdirSync(path.dirname(candidate));
      if (siblingNames.includes(path.basename(candidate))) {
        return candidate;
      }
    }
  }
  return null;
}

describe('geminiLiveClient and repository import integrity', () => {
  it('exports getLiveAiClient, validates API key, caches by key, and exposes live.connect', () => {
    assert.throws(
      () => getLiveAiClient(''),
      /GEMINI_API_KEY is missing/
    );
    assert.throws(
      () => getLiveAiClient('MY_GEMINI_API_KEY'),
      /GEMINI_API_KEY is missing/
    );

    const clientA1 = getLiveAiClient('test-key-alpha');
    const clientA2 = getLiveAiClient('test-key-alpha');
    const clientB = getLiveAiClient('test-key-beta');

    assert.equal(clientA1, clientA2, 'same API key should reuse cached GoogleGenAI client');
    assert.notEqual(clientA1, clientB, 'changing API key should create a new GoogleGenAI client');
    assert.equal(typeof clientA1.live?.connect, 'function', 'client must expose live.connect');
  });

  it('every relative import across the entire repo resolves to an existing file (exact case)', () => {
    const codeFiles = walkFiles(PROJECT_ROOT).filter((f) =>
      CODE_EXTS.has(path.extname(f))
    );
    assert.ok(codeFiles.length > 0, 'expected source files in repository');

    const importPattern =
      /(?:(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?|import\s*\(\s*|require\s*\(\s*)['"](\.[^'"]+)['"]/g;

    const missing: string[] = [];
    const missingServerExt: string[] = [];

    for (const file of codeFiles) {
      const relFile = path.relative(PROJECT_ROOT, file);
      const isServerRuntime =
        (relFile === 'server.ts' ||
          relFile.startsWith('server/') ||
          relFile.startsWith('shared/')) &&
        !relFile.endsWith('.test.ts');

      const src = fs.readFileSync(file, 'utf8');
      importPattern.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = importPattern.exec(src)) !== null) {
        const spec = match[1];
        const resolved = resolveRelativeTarget(file, spec);
        if (!resolved) {
          missing.push(`${relFile} -> ${spec}`);
        } else if (isServerRuntime && !path.extname(spec)) {
          missingServerExt.push(`${relFile} -> ${spec}`);
        }
      }
    }

    assert.deepEqual(missing, [], `Missing relative import targets: ${missing.join(', ')}`);
    assert.deepEqual(
      missingServerExt,
      [],
      `Server runtime relative imports missing explicit extension: ${missingServerExt.join(', ')}`
    );
  });
});
