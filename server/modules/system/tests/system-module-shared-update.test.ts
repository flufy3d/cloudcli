import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * The update that replaces a build from before every installation got its own
 * job file: its updater waits for the restarted server to record the outcome in
 * the shared file.
 */

test('the restarted server finishes the shared-file update of its own build only', async (context) => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'system-module-'));
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, pm_id: process.env.pm_id, name: process.env.name };
  context.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(base, { recursive: true, force: true });
  });
  // The module resolves its state paths from the home directory when it loads.
  Object.assign(process.env, { HOME: base, USERPROFILE: base, pm_id: '0', name: 'test-app' });
  const { createSystemModule } = await import('../system.module.js');

  const appRoot = path.join(base, 'app');
  mkdirSync(path.join(appRoot, 'dist'), { recursive: true });
  writeFileSync(path.join(appRoot, 'dist', 'build-info.json'), JSON.stringify({ commit: 'aaaa' }));
  const cloudcliHome = path.join(base, '.cloudcli');
  const sharedStatePath = path.join(cloudcliHome, 'update-state.json');
  const updatesPath = path.join(cloudcliHome, 'updates');
  mkdirSync(cloudcliHome);
  writeFileSync(path.join(cloudcliHome, 'update.log'), 'restart issued\n');
  const start = (job: object) => {
    writeFileSync(sharedStatePath, JSON.stringify(job));
    createSystemModule({ appRoot, installMode: 'git', isPlatform: false });
    return JSON.parse(readFileSync(sharedStatePath, 'utf8')) as { id: string; state: string };
  };

  assert.equal(start({ id: '1', state: 'restarting', targetCommit: 'bbbb' }).state, 'restarting');
  assert.equal(start({ id: '1', state: 'failed', targetCommit: 'aaaa' }).state, 'failed');
  assert.equal(existsSync(updatesPath), false);

  assert.equal(start({ id: '2', state: 'restarting', targetCommit: 'aaaa' }).state, 'succeeded');
  const [directory] = readdirSync(updatesPath);
  const own = JSON.parse(readFileSync(path.join(updatesPath, directory, 'state.json'), 'utf8')) as { id: string; state: string };
  assert.deepEqual([own.id, own.state], ['2', 'succeeded'], 'the page that started the update finds its job');
  assert.match(readFileSync(path.join(updatesPath, directory, 'update.log'), 'utf8'), /restart issued/);
});
