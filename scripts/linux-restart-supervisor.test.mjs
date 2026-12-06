import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const supervisor = path.join(root, 'packages/napcat-shell-loader/linux-restart-supervisor.cjs');
const fixture = `
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const marker = process.env.FIXTURE_MARKER;
const round = fs.existsSync(marker) ? Number(fs.readFileSync(marker, 'utf8')) + 1 : 1;
fs.writeFileSync(marker, String(round));
const report = () => console.log(JSON.stringify({ round, pid: process.pid, supervised: process.env.NAPCAT_RESTART_SUPERVISED, skip: process.env.NAPCAT_SKIP_AUTO_LOGIN, display: process.env.DISPLAY, key: createHash('sha256').update(process.env.NAPCAT_WEBUI_JWT_SECRET_KEY || '').digest('hex') }));
if (process.env.FIXTURE_MODE === 'children' && round === 1) {
  const child = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{});console.log('ready');setInterval(()=>{},1000)"], { stdio: ['ignore', 'pipe', 'inherit'] });
  child.stdout.once('data', () => { fs.writeFileSync(marker + '.child', String(child.pid)); report(); setTimeout(() => process.exit(75), 30); });
} else {
  report();
  if (process.env.FIXTURE_MODE === 'signal') process.kill(process.pid, 'SIGKILL');
  else if (process.env.FIXTURE_MODE === 'hang') { process.on('SIGTERM', () => {}); process.on('SIGINT', () => {}); setInterval(() => {}, 1000); }
  else setTimeout(() => process.exit(process.env.FIXTURE_MODE === 'crash' ? 19 : (round === 1 ? 75 : 0)), 30);
}
`;

async function withFixture (fn) {
  const parent = path.resolve(process.env.CHERRY_LAUNCHER_TEST_TMPDIR ?? os.tmpdir());
  const directory = fs.mkdtempSync(path.join(parent, 'cherry-restart-'));
  const script = path.join(directory, 'fake QQ.cjs');
  const marker = path.join(directory, 'round');
  fs.writeFileSync(script, fixture);
  const processes = [];
  const launch = (mode, extraEnv = {}) => {
    const child = spawn(process.execPath, [supervisor, process.execPath, script], {
      env: { ...process.env, FIXTURE_MARKER: marker, FIXTURE_MODE: mode, NAPCAT_SKIP_AUTO_LOGIN: '', DISPLAY: ':fixture', ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    processes.push(child);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const done = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
    });
    return { child, done, output: () => stdout };
  };
  try { await fn({ launch, marker, directory }); } finally {
    for (const child of processes) {
      if (child.exitCode === null && child.signalCode === null) {
        const closed = new Promise(resolve => child.once('close', resolve));
        child.kill('SIGTERM');
        await closed;
      }
    }
    assert.equal(path.dirname(directory), parent);
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

const options = { skip: process.platform !== 'linux', timeout: 15000 };
const rows = result => result.stdout.trim().split('\n').map(line => JSON.parse(line));

test('explicit restart replaces the child once, preserves auth/display and skips automatic login', options, () => withFixture(async ({ launch }) => {
  const result = await launch('restart').done;
  assert.equal(result.code, 0, result.stderr);
  const [first, second, extra] = rows(result);
  assert.equal(extra, undefined);
  assert.notEqual(first.pid, second.pid);
  assert.equal(first.supervised, '1');
  assert.equal(second.supervised, '1');
  assert.equal(first.skip, '');
  assert.equal(second.skip, '1');
  assert.equal(first.key, second.key);
  assert.equal(first.display, second.display);
}));

test('a configured WebUI signing key survives restart', options, () => withFixture(async ({ launch }) => {
  const result = await launch('restart', { NAPCAT_WEBUI_JWT_SECRET_KEY: 'fixture-secret' }).done;
  const { createHash } = await import('node:crypto');
  assert.ok(rows(result).every(row => row.key === createHash('sha256').update('fixture-secret').digest('hex')));
}));

test('ordinary failure is returned without a restart loop', options, () => withFixture(async ({ launch }) => {
  const result = await launch('crash').done;
  assert.equal(result.code, 19, result.stderr);
  assert.equal(rows(result).length, 1);
}));

test('unexpected signal death retains its exit status and does not restart', options, () => withFixture(async ({ launch }) => {
  const result = await launch('signal').done;
  assert.equal(result.code, 137, result.stderr);
  assert.equal(rows(result).length, 1);
}));

for (const [signal, code] of [['SIGTERM', 143], ['SIGINT', 130]]) {
  test(`${signal} shuts down a stubborn child without respawning`, options, () => withFixture(async ({ launch }) => {
    const run = launch('hang');
    const deadline = Date.now() + 5000;
    while (!run.output().includes('\n')) {
      assert.ok(Date.now() < deadline, 'fixture did not start');
      await delay(20);
    }
    run.child.kill(signal);
    const result = await run.done;
    assert.equal(result.code, code, result.stderr);
    assert.equal(rows(result).length, 1);
  }));
}

test('restart removes old auxiliary children before starting the replacement', options, () => withFixture(async ({ launch, marker }) => {
  const result = await launch('children').done;
  assert.equal(result.code, 0, result.stderr);
  assert.equal(rows(result).length, 2);
  const pid = Number(fs.readFileSync(marker + '.child', 'utf8'));
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    assert.ok(['Z', 'X'].includes(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0]));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}));

test('missing child executable fails instead of reporting restart success', options, () => withFixture(async ({ directory }) => {
  const child = spawn(process.execPath, [supervisor, path.join(directory, 'missing')], { stdio: 'ignore' });
  const code = await new Promise(resolve => child.once('exit', resolve));
  assert.equal(code, 1);
}));

for (const mode of ['system', 'xvfb']) {
  test(`launcher ${mode} preserves its lock and display across a requested restart`, options, () => withFixture(async ({ directory, marker }) => {
    const source = path.join(directory, 'QQ source');
    const shell = path.join(directory, 'Shell');
    const work = path.join(directory, 'work');
    const write = (name, content, mode = 0o600) => {
      fs.mkdirSync(path.dirname(name), { recursive: true });
      fs.writeFileSync(name, content, { mode });
    };
    write(path.join(source, 'resources/app/package.json'), JSON.stringify({ version: '3.2.35-54395', buildVersion: '54395', platform: 'linux', eleArch: process.arch, main: './index.js' }));
    write(path.join(source, 'resources/app/wrapper.node'), 'fixture');
    write(path.join(source, 'qq'), '#!/usr/bin/env node\n' + fixture.replace(
      "else setTimeout(() => process.exit(process.env.FIXTURE_MODE === 'crash' ? 19 : (round === 1 ? 75 : 0)), 30);",
      'else if (round === 1) setTimeout(() => process.exit(75), 30); else setInterval(() => {}, 1000);'
    ), 0o700);
    write(path.join(shell, 'napcat.mjs'), 'throw new Error("not used by fixture");');
    write(path.join(shell, 'config/napcat.json'), '{}');
    write(path.join(shell, 'native/packet', `MoeHoo.linux.${process.arch}.node`), 'fixture');
    write(path.join(shell, 'native/napi2native', `napi2native.linux.${process.arch}.node`), 'fixture');
    const bin = path.join(directory, 'bin');
    write(path.join(bin, 'xvfb-run'), '#!/bin/sh\nshift\nexport DISPLAY=:fixture-xvfb\nexec "$@"\n', 0o700);
    write(path.join(bin, 'xauth'), '#!/bin/sh\nexit 0\n', 0o700);
    const launcher = path.join(root, 'packages/napcat-shell-loader/launcher-linux.sh');
    const args = [launcher, '--qq', source, '--shell', shell, '--workdir', work, '--display', mode];
    const env = { ...process.env, PATH: bin + ':' + process.env.PATH, DISPLAY: ':fixture-system', FIXTURE_MARKER: marker, FIXTURE_MODE: 'restart' };
    const child = spawn('bash', args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let errors = '';
    child.stdout.on('data', data => { output += data; });
    child.stderr.on('data', data => { errors += data; });
    const exited = new Promise(resolve => child.once('close', resolve));
    try {
      const deadline = Date.now() + 6000;
      while (!output.includes('"round":2')) {
        assert.ok(Date.now() < deadline && child.exitCode === null, errors || output);
        await delay(20);
      }
      const [first, second] = output.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
      assert.equal(first.display, second.display);
      assert.equal(second.display, ':fixture-' + mode);
      assert.equal(second.skip, '1');
      const concurrent = spawnSync('bash', [...args, '--prepare-only'], { env, encoding: 'utf8' });
      assert.notEqual(concurrent.status, 0);
      assert.match(concurrent.stderr, /正在准备或运行/);
    } finally {
      child.kill('SIGTERM');
      await exited;
    }
    const afterStop = spawnSync('bash', [...args, '--prepare-only'], { env, encoding: 'utf8' });
    assert.equal(afterStop.status, 0, afterStop.stderr);
  }));
}
