#!/usr/bin/env node
// Checks the package exactly as npm would publish it.
//
// The unit suite imports dist/ from inside this repo, where every
// devDependency is installed and nothing depends on the "files" or "exports"
// fields of package.json. A release can therefore pass its tests and still be
// broken for the people who install it: a build output that is missing, an
// entry point that is not in the tarball, or an import of something only this
// repo has installed. This packs the tarball, checks what is in it, then
// installs it into an empty project and uses it the way a consumer would.
//
// Usage (after `npm run build`):
//   node scripts/verify-package.mjs
//
// Exits non-zero if any check fails. CI runs it on every push and pull
// request, and the publish workflow runs it before a release.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const Manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

// Everything else in the tarball has to be build output under dist/.
const ROOT_FILES = ['package.json', 'README.md', 'LICENSE'];
// One source file becomes these four build outputs. The first two are what a
// consumer loads, so those must be there; the maps are allowed, not required.
const BUILD_SUFFIXES = ['.js', '.d.ts', '.js.map', '.d.ts.map'];
const REQUIRED_SUFFIXES = ['.js', '.d.ts'];

const Problems = [];

function Run(command, args, cwd, stdout = 'pipe') {
  return execFileSync(command, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', stdout, 'inherit'],
    timeout: 120_000,
    // npm is a .cmd shim on Windows, which only a shell can start.
    shell: process.platform === 'win32' && command === 'npm',
  });
}

// Source modules as paths relative to src/, without the extension.
function SourceModules(dir, prefix = '') {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) {
      return SourceModules(path.join(dir, entry.name), `${prefix}${entry.name}/`);
    }
    const IsSource = entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts');
    return IsSource ? [prefix + entry.name.slice(0, -'.ts'.length)] : [];
  });
}

// Every file path named by "main", "types" and the "exports" map.
function EntryPoints(manifest) {
  const Found = [];
  const Collect = (value) => {
    if (typeof value === 'string') Found.push(path.posix.normalize(value));
    else if (value && typeof value === 'object') Object.values(value).forEach(Collect);
  };
  Collect([manifest.main, manifest.types, manifest.exports]);
  return [...new Set(Found)];
}

const Workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-package-'));

try {
  // --- 1. What is in the tarball ---------------------------------------------

  const [Packed] = JSON.parse(
    Run('npm', ['pack', '--json', '--pack-destination', Workspace], ROOT)
  );
  const Files = Packed.files.map((file) => file.path);
  const Modules = SourceModules(path.join(ROOT, 'src'));

  for (const Name of ROOT_FILES) {
    if (!Files.includes(Name)) Problems.push(`missing from the package: ${Name}`);
  }

  if (Modules.length === 0) Problems.push('found no source files under src/');
  for (const Module of Modules) {
    for (const Suffix of REQUIRED_SUFFIXES) {
      const Built = `dist/${Module}${Suffix}`;
      if (!Files.includes(Built)) {
        Problems.push(`missing from the package: ${Built} (run "npm run build" first)`);
      }
    }
  }

  for (const File of Files) {
    if (ROOT_FILES.includes(File)) continue;
    const Suffix = BUILD_SUFFIXES.find((candidate) => File.endsWith(candidate));
    const IsBuildOutput =
      Suffix !== undefined &&
      File.startsWith('dist/') &&
      Modules.includes(File.slice('dist/'.length, -Suffix.length));
    if (!IsBuildOutput) Problems.push(`should not be in the package: ${File}`);
  }

  for (const Entry of EntryPoints(Manifest)) {
    if (!Files.includes(Entry)) {
      Problems.push(`package.json points at ${Entry}, which is not in the package`);
    }
  }

  // --- 2. A consumer can install and use it ----------------------------------

  // Only worth doing with a sound tarball. It needs the npm registry, for the
  // package's own dependencies.
  if (Problems.length === 0) {
    const Tarball = fs.readdirSync(Workspace).find((name) => name.endsWith('.tgz'));
    const Consumer = path.join(Workspace, 'consumer');
    fs.mkdirSync(Consumer);
    fs.writeFileSync(
      path.join(Consumer, 'package.json'),
      JSON.stringify({ name: 'consumer', private: true, type: 'module' })
    );
    // Each step prints its own output; a failure is recorded and reported with
    // the rest at the end.
    const Attempt = (problem, command, args) => {
      try {
        Run(command, args, Consumer, 'inherit');
        return true;
      } catch {
        Problems.push(`${problem} (output above)`);
        return false;
      }
    };

    const Installed = Attempt('the package could not be installed into an empty project', 'npm', [
      'install',
      '--no-audit',
      '--no-fund',
      `../${Tarball}`,
    ]);

    if (Installed) {
      // Plain JavaScript first: the "import" side of the exports map, and
      // every runtime dependency, with nothing but the tarball installed.
      fs.writeFileSync(
        path.join(Consumer, 'usage.js'),
        [
          `import { ShowTrakControlClient } from '${Manifest.name}';`,
          'const State = new ShowTrakControlClient().getState();',
          "if (State !== 'disconnected') throw new Error(`unexpected state: ${State}`);",
          '',
        ].join('\n')
      );
      Attempt('the installed package could not be imported and used', process.execPath, [
        'usage.js',
      ]);

      // Then TypeScript: the "types" side. The compiler is this repo's, but it
      // resolves the package from the consumer project like any other install.
      // Library checking is left on, so a declaration file of ours that needs
      // something a consumer would not have installed is an error here.
      fs.writeFileSync(
        path.join(Consumer, 'usage.ts'),
        [
          `import { ShowTrakControlClient, type ConnectionState } from '${Manifest.name}';`,
          'export const State: ConnectionState = new ShowTrakControlClient().getState();',
          '',
        ].join('\n')
      );
      const Tsc = path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
      const Options = ['--noEmit', '--strict', '--target', 'es2022', '--module', 'nodenext'];
      Attempt('the installed package does not type-check for a consumer', process.execPath, [
        Tsc,
        ...Options,
        'usage.ts',
      ]);
    }
  }

  if (Problems.length > 0) {
    console.error(`\n${Manifest.name}@${Manifest.version} is not fit to publish:`);
    for (const Problem of Problems) console.error(`  - ${Problem}`);
    process.exitCode = 1;
  } else {
    console.log(
      `${Manifest.name}@${Manifest.version}: ${Files.length} files in the package, ` +
        `all ${Modules.length} source files built, every entry point present, ` +
        'and it installs, imports and type-checks in an empty project.'
    );
  }
} finally {
  fs.rmSync(Workspace, { recursive: true, force: true });
}
