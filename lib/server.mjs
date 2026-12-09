/**
 * Dev-server lifecycle for probe runs.
 *
 * Rule: only clean up what we created. If a server is already answering on the
 * target URL we use it and leave it running - killing the developer's own dev
 * server mid-session because a gate finished is unacceptable. If we started
 * one, we own it and must tear it down, including on Ctrl-C.
 */
import { spawn } from 'node:child_process';

/** Does something already answer here? */
export async function isUp(url, timeoutMs = 2500) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    // A redirect is a perfectly good sign of life (a localised site 307s the
    // unprefixed root), so any response at all counts, not just 200.
    await fetch(url, { signal: ac.signal, redirect: 'manual' });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(t);
  }
}

export async function ensureServer(cfg, { log = () => {} } = {}) {
  if (await isUp(cfg.baseUrl)) {
    log(`using the server already on ${cfg.baseUrl}`);
    return { started: false, stop: async () => {} };
  }

  log(`starting: ${cfg.startCommand}`);
  const child = spawn(cfg.startCommand, {
    cwd: cfg.__root,
    shell: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    // Own process group, so stopping it takes the whole tree with it. A dev
    // command is usually a shell wrapping a bundler wrapping a server, and
    // killing only the shell orphans the process holding the port.
    detached: true,
  });

  let output = '';
  child.stdout?.on('data', (d) => { output += d; });
  child.stderr?.on('data', (d) => { output += d; });

  let exited = null;
  child.on('exit', (code) => { exited = code; });

  const stop = async () => {
    if (child.pid && exited === null) {
      try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already gone */ }
      // Give it a moment to close the port, then insist.
      await new Promise((r) => setTimeout(r, 600));
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* fine */ }
    }
  };

  // Tear down even if the run is interrupted or throws.
  const onSignal = () => { stop().finally(() => process.exit(130)); };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  const deadline = Date.now() + cfg.startTimeout * 1000;
  while (Date.now() < deadline) {
    if (exited !== null) {
      await stop();
      throw new Error(
        `"${cfg.startCommand}" exited with code ${exited} before serving.\n` +
        output.split('\n').slice(-15).join('\n'),
      );
    }
    if (await isUp(cfg.baseUrl)) {
      log(`server ready on ${cfg.baseUrl}`);
      // A dev server answers the port before it has compiled the first route.
      // Probing immediately measures a compile screen, so take the first hit.
      await fetch(cfg.baseUrl, { redirect: 'follow' }).catch(() => {});
      return { started: true, stop };
    }
    await new Promise((r) => setTimeout(r, 500));
  }

  await stop();
  throw new Error(
    `server did not answer on ${cfg.baseUrl} within ${cfg.startTimeout}s.\n` +
    output.split('\n').slice(-15).join('\n'),
  );
}
