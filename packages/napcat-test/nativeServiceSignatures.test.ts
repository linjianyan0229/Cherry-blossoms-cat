import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import ts from 'typescript';
import { NTQQWebApi } from '../napcat-core/apis/webapi';
import { NTQQSystemApi } from '../napcat-core/apis/system';

describe('M02 active service arguments', () => {
  it('deletes a single album media with all six native arguments', async () => {
    const deleteMedias = vi.fn().mockResolvedValue({ result: 0 });
    const api = new NTQQWebApi({ session: { getAlbumService: () => ({ deleteMedias }) } } as never, {} as never);
    await expect(api.deleteAlbumMediaByNTQQ('group', 'album', 'media')).resolves.toEqual({ result: 0 });
    expect(deleteMedias).toHaveBeenCalledExactlyOnceWith(expect.any(Number), 'group', 'album', ['media'], [], []);
  });

  it.each([undefined, ['--fixture']])('supplies mini app extra arguments: %s', async (extraArgs) => {
    const startNewMiniApp = vi.fn().mockReturnValue('started');
    const setMiniAppVersion = vi.fn().mockResolvedValue(undefined);
    const api = new NTQQSystemApi({ session: { getNodeMiscService: () => ({ startNewMiniApp, setMiniAppVersion }) } } as never, {} as never);
    await expect(api.bootMiniApp('fixture.app', 'params', extraArgs)).resolves.toBe('started');
    expect(startNewMiniApp).toHaveBeenCalledExactlyOnceWith('fixture.app', 'params', extraArgs ?? []);
    expect(setMiniAppVersion).toHaveBeenCalledExactlyOnceWith('2.16.4');
  });
});

// Run only with a matching QQ runtime in the designated isolated test container.
// Services are unbound: no login, deletion, mini app launch or other operation occurs.
it.skipIf(!process.env['NAPCAT_TEST_QQ_WRAPPER'])('matches Linux QQ native arities and converts active call fields', () => {
  const directory = fileURLToPath(new URL('../napcat-core/services/', import.meta.url));
  const declarations: Array<{ service: string; method: string; counts: number[] }> = [];
  for (const file of fs.readdirSync(directory).filter(name => name.endsWith('.ts'))) {
    const source = ts.createSourceFile(file, fs.readFileSync(path.join(directory, file), 'utf8'), ts.ScriptTarget.Latest, true);
    for (const declaration of source.statements) {
      if (!ts.isInterfaceDeclaration(declaration) || !declaration.name.text.startsWith('Node')) continue;
      for (const member of declaration.members) {
        if (!ts.isMethodSignature(member)) continue;
        const service = declaration.name.text;
        const method = member.name.getText(source);
        const existing = declarations.find(item => item.service === service && item.method === method);
        if (existing) existing.counts.push(member.parameters.length);
        else declarations.push({ service, method, counts: [member.parameters.length] });
      }
    }
  }
  const probeSource = `
    const fs = require('node:fs');
    const assert = require('node:assert/strict');
    const { wrapperPath, declarations } = JSON.parse(fs.readFileSync(0, 'utf8'));
    const native = { exports: {} };
    process.dlopen(native, wrapperPath);
    const services = new Map();
    const mismatches = [];
    let checked = 0;
    async function main () {
      for (const item of declarations) {
        if (typeof native.exports[item.service] !== 'function') continue;
        if (!services.has(item.service)) {
          try { services.set(item.service, new native.exports[item.service]()); }
          catch { services.set(item.service, null); }
        }
        const service = services.get(item.service);
        if (typeof service?.[item.method] !== 'function') continue;
        if (['get', 'create', 'constructor'].includes(item.method)) continue;
        try { await service[item.method](...Array(32).fill(undefined)); }
        catch (error) {
          const match = /needs (\\d+) arguments/.exec(error.message);
          if (!match) continue;
          checked++;
          if (!item.counts.includes(Number(match[1]))) mismatches.push({ ...item, native: Number(match[1]) });
        }
      }
      assert.ok(checked >= 1200, 'Insufficient native arity coverage: ' + checked);
      assert.deepEqual(mismatches, []);
      const album = services.get('NodeIKernelAlbumService');
      assert.throws(() => album.deleteMedias(1, 'group', 'album', ['media'], []), /needs 6 arguments/);
      const readFields = [];
      const selection = {};
      for (const [name, value] of Object.entries({ albumId: 'album', lloc: ['media'], batchid: [] })) {
        Object.defineProperty(selection, name, { get () { readFields.push(name); return value; } });
      }
      assert.throws(() => album.deleteMedias(1, 'group', 'album', ['media'], [], [selection]), /implementation of IKernelAlbumService is not valid/);
      assert.deepEqual(readFields, ['albumId', 'lloc', 'batchid']);
      const misc = services.get('NodeIKernelNodeMiscService');
      assert.throws(() => misc.startNewMiniApp('fixture.app', 'params'), /needs 3 arguments/);
      let extraRead = false;
      const extras = [];
      Object.defineProperty(extras, 0, { get () { extraRead = true; return '--fixture'; } });
      assert.throws(() => misc.startNewMiniApp('fixture.app', 'params', extras), /cpp_impl invalid|implementation .* is not valid/);
      assert.equal(extraRead, true);
      fs.writeSync(1, 'M02_NATIVE_SIGNATURES_OK ' + JSON.stringify({ checked, runtime: process.versions }) + '\\n');
      process.exit(0);
    }
    main().catch(error => { fs.writeSync(2, error.stack + '\\n'); process.exit(1); });
  `;
  const wrapperPath = path.resolve(process.env['NAPCAT_TEST_QQ_WRAPPER']!);
  const executable = process.env['NAPCAT_TEST_QQ_EXECUTABLE'];
  const args = executable
    ? [fileURLToPath(new URL('./fixtures/qq-native-probe.cjs', import.meta.url)), path.resolve(executable), probeSource]
    : ['-e', probeSource];
  const probe = spawnSync(process.execPath, args, {
    cwd: path.dirname(wrapperPath),
    input: JSON.stringify({ wrapperPath, declarations }),
    encoding: 'utf8',
    timeout: 40000,
    windowsHide: true,
  });
  expect(probe.error).toBeUndefined();
  expect(probe.status, probe.stderr || probe.stdout).toBe(0);
  expect(probe.stdout).toContain('M02_NATIVE_SIGNATURES_OK ');
}, 45000);
