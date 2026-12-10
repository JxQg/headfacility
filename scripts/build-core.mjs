import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const targets = new Map([
  ['x86_64-pc-windows-msvc', ['windows', 'amd64']],
  ['aarch64-pc-windows-msvc', ['windows', 'arm64']],
  ['x86_64-apple-darwin', ['darwin', 'amd64']],
  ['aarch64-apple-darwin', ['darwin', 'arm64']],
  ['x86_64-unknown-linux-gnu', ['linux', 'amd64']],
  ['aarch64-unknown-linux-gnu', ['linux', 'arm64']],
]);

function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') {
    console.log(`Usage: node scripts/build-core.mjs [--target <${[...targets.keys()].join('|')}>]`);
    return;
  }
  if (args.length && (args[0] !== '--target' || args.length !== 2 || !args[1])) {
    throw new Error('Usage: node scripts/build-core.mjs [--target <triple>]');
  }
  const platform = process.platform === 'win32' ? 'windows' : process.platform;
  const arch = process.arch === 'x64' ? 'amd64' : process.arch;
  const envTriple = process.env.TAURI_ENV_TARGET_TRIPLE || process.env.TARGET_TRIPLE;
  const triple = args[1] ?? (envTriple || [...targets].find(([, [os, cpu]]) => os === platform && cpu === arch)?.[0]);
  const target = targets.get(triple);
  if (!target) throw new Error(`Unsupported target: ${triple ?? `${process.platform}/${process.arch}`}`);
  const [GOOS, GOARCH] = target;
  const root = fileURLToPath(new URL('../', import.meta.url));
  const binaries = join(root, 'src-tauri', 'binaries');
  mkdirSync(binaries, { recursive: true });
  const name = `headfacility-core-${triple}${GOOS === 'windows' ? '.exe' : ''}`;
  // Keep node credentials out of upstream on-disk logs and own the session lifecycle.
  const result = spawnSync('go', ['build', '-trimpath', '-tags=ts_omit_desktop_sessions,ts_omit_logtail', '-ldflags=-s -w', '-o', join(binaries, name), './cmd/headfacility-core'], {
    cwd: join(root, 'core'), env: { ...process.env, GOOS, GOARCH, CGO_ENABLED: '0' }, stdio: 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
  console.log(`Built src-tauri/binaries/${name}`);
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
