// Runs the real HTTP server as a child process on a temp port and database. Not a test file (no .test suffix).
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export function serverEnv(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const port = String(4400 + Math.floor(Math.random() * 500));
  return { dir, base: `http://127.0.0.1:${port}`, env: { PORT: port, DESK_DB: join(dir, 'desk.sqlite') } };
}

export async function startServer(env) {
  const server = spawn(process.execPath, [fileURLToPath(new URL('../src/server.mjs', import.meta.url))],
    { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((resolve, reject) => {
    server.stdout.on('data', d => { if (String(d).includes('Support desk')) resolve(); });
    server.on('exit', code => reject(new Error('server exited with ' + code)));
  });
  return server;
}

export async function stopServer(server) { server.kill(); await once(server, 'exit'); }
