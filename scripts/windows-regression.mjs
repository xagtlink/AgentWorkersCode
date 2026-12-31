// Explicit Windows qualification. Maven may download plugins and dependencies.
// Keep the default node --test command offline and the caller's profile untouched.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Windows x64 required');
const cwd = fileURLToPath(new URL('../', import.meta.url));
const paths = process.env.PATH.split(delimiter).filter(isAbsolute);
const find = name => paths.map(path => join(path, name)).find(existsSync);
const root = mkdtempSync(join(tmpdir(), 'worker-windows-'));
try {
  const env = {
    PATH: [dirname(process.execPath), ...paths].join(delimiter),
    HOME: root, USERPROFILE: root, TEMP: root, TMP: root, APPDATA: root, LOCALAPPDATA: root,
  };
  for (const key of ['SystemRoot', 'windir', 'PATHEXT', 'ComSpec', 'JAVA_HOME', 'SDKROOT',
                     'INCLUDE', 'LIB', 'LIBPATH', 'CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  for (const [key, name] of Object.entries({
    NWF_TEST_CARGO: 'cargo.exe', NWF_TEST_JAVA: 'java.exe',
    NWF_TEST_JAVAC: 'javac.exe', NWF_TEST_MAVEN: 'mvn.cmd',
  })) {
    const path = process.env[key] || find(name);
    if (path) env[key] = path;
    else console.log('Missing tool:', name);
  }
  if (env.NWF_TEST_CARGO) {
    env.RUSTUP_HOME = process.env.RUSTUP_HOME || join(homedir(), '.rustup');
    env.CARGO_HOME = join(root, '.cargo');
    // Rust GNU includes its own linker even on machines without system gcc.
    const sysroot = execFileSync(find('rustc.exe') || 'rustc.exe', ['--print', 'sysroot'],
      { cwd, env, encoding: 'utf8', windowsHide: true }).trim();
    const linker = join(sysroot, 'lib', 'rustlib', 'x86_64-pc-windows-gnu', 'bin', 'rust-lld.exe');
    if (existsSync(linker)) env.CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER ??= linker;
  }
  if (find('swift.exe')) env.NWF_TEST_SWIFT = '1';
  else console.log('Missing tool: swift.exe');
  const child = spawnSync(process.execPath, [
    '--test', '--test-concurrency=3', '--test-timeout=300000',
    'cli-bridge/test/*.test.mjs', 'cli-bridge/turn-status.test.mjs',
    'command-runner/test/*.test.mjs', 'test/*.test.mjs',
  ], { cwd, env, stdio: 'inherit', windowsHide: true });
  if (child.error) throw child.error;
  process.exitCode = child.status ?? 1;
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 75 });
}
