// M08 audit probes: assertions describe intended behavior; known defects remain failures.
// Run only in the designated remote disposable container.
import '../napcat-onebot/action/stream/StreamBasic';
import { describe, expect, test, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OB11ConfigLoader, OneBotConfigSchema } from '../napcat-onebot/config';
import { loadConfig } from '../napcat-onebot/config/config';
import { loadConfig as loadWebUiConfig } from '../napcat-webui-backend/src/onebot/config';
import { OB11NetworkManager } from '../napcat-onebot/network';
import { NapCatOneBot11Adapter } from '../napcat-onebot';

const fixtures = vi.hoisted(() => {
  class Adapter {
    constructor (name, config) { this.name = name; this.config = config; this.isEnable = false; }
    open () { this.isEnable = true; }
    close () { this.isEnable = false; }
    async reload (config) { this.config = config; this.isEnable = config.enable; return config.enable ? 0 : 3; }
    get isActive () { return this.isEnable; }
  }
  return {
    Http: class Http extends Adapter {},
    Callback: class Callback extends Adapter {},
    Sse: class Sse extends Adapter {},
    Ws: class Ws extends Adapter {},
    Reverse: class Reverse extends Adapter {},
  };
});
vi.mock('../napcat-onebot/network/http-server', () => ({ OB11HttpServerAdapter: fixtures.Http }));
vi.mock('../napcat-onebot/network/http-client', () => ({ OB11HttpClientAdapter: fixtures.Callback }));
vi.mock('../napcat-onebot/network/http-server-sse', () => ({ OB11HttpSSEServerAdapter: fixtures.Sse }));
vi.mock('../napcat-onebot/network/websocket-server', () => ({ OB11WebSocketServerAdapter: fixtures.Ws }));
vi.mock('../napcat-onebot/network/websocket-client', () => ({ OB11WebSocketClientAdapter: fixtures.Reverse }));
vi.mock('../napcat-onebot/network/plugin-manger', () => ({ OB11PluginMangerAdapter: class {} }));
vi.mock('../napcat-webui-backend/index', () => ({ pendingTokenToSend: undefined }));
vi.mock('../napcat-webui-backend/src/helper/Data', () => ({
  WebUiDataRuntime: {
    getQQLoginCallback: () => () => {},
    setQQVersion: () => {},
    setQQLoginInfo: () => {},
    setQQLoginStatus: () => {},
    setOnOB11ConfigChanged: () => {},
  },
}));
vi.mock('../napcat-onebot/action', () => ({ createActionMap: vi.fn() }));
vi.mock('../napcat-onebot/api', () => ({
  OneBotFriendApi: class {},
  OneBotGroupApi: class {},
  OneBotMsgApi: class {},
  OneBotQuickActionApi: class {},
  OneBotUserApi: class {},
}));
vi.mock('../napcat-onebot/api/file', () => ({ OneBotFileApi: class {} }));

describe('M08 configuration validation', () => {
  test('C01 empty configuration supplies six disabled transport collections', () => {
    const config = loadConfig({});
    expect(Object.values(config.network)).toHaveLength(6);
    expect(Object.values(config.network).every(value => value.length === 0)).toBe(true);
  });

  for (const [suffix, parse] of [['core', loadConfig], ['webui', loadWebUiConfig]]) {
    test(`C02-${suffix} duplicate names across transport types are rejected`, () => {
      expect(() => parse({
        network: {
          httpServers: [{ name: 'same', enable: true, port: 3010 }],
          websocketServers: [{ name: 'same', enable: true, port: 3011 }],
        },
      })).toThrow();
    });
    test(`C03-${suffix} duplicate names within a transport type are rejected`, () => {
      expect(() => parse({
        network: {
          httpServers: [
            { name: 'same', enable: true, port: 3010 },
            { name: 'same', enable: true, port: 3011 },
          ],
        },
      })).toThrow();
    });
    for (const port of [-1, 65536, 3000.5]) {
      test(`C04-${suffix}-${port} invalid listening port is rejected before opening sockets`, () => {
        expect(() => parse({ network: { httpServers: [{ enable: true, port }] } })).toThrow();
      });
    }
  }

  test('C06 direct file loader rejects duplicate names before save and preserves prior data', () => {
    const directory = mkdtempSync(join(tmpdir(), 'm08-config-'));
    const core = { selfInfo: { uin: '42' }, context: { logger: { logDebug: vi.fn(), logError: vi.fn() } } };
    try {
      const loader = new OB11ConfigLoader(core, directory, OneBotConfigSchema);
      const before = readFileSync(loader.getConfigPath('42'), 'utf8');
      const invalid = { network: { httpServers: [{ name: 'duplicate' }, { name: 'duplicate' }] } };
      expect(() => loader.save(invalid)).toThrow(/重复/);
      expect(readFileSync(loader.getConfigPath('42'), 'utf8')).toBe(before);
      expect(loader.configData.network.httpServers).toEqual([]);
      writeFileSync(loader.getConfigPath('42'), JSON.stringify(invalid));
      loader.read();
      expect(core.context.logger.logError).toHaveBeenCalled();
      expect(loader.configData.network.httpServers).toEqual([]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  for (const [suffix, parse] of [['core', loadConfig], ['webui', loadWebUiConfig]]) {
    test('C07-' + suffix + ' validates all listening transports and preserves ephemeral port zero', () => {
      for (const type of ['httpServers', 'httpSseServers', 'websocketServers']) {
        for (const port of [-1, 65536, 3000.5]) {
          expect(() => parse({ network: { [type]: [{ port }] } })).toThrow();
        }
        expect(parse({ network: { [type]: [{ port: 0 }] } }).network[type][0].port).toBe(0);
      }
    });
    test('C08-' + suffix + ' rejects disabled duplicates and the internal manager name', () => {
      expect(() => parse({ network: { httpServers: [{ name: 'same' }, { name: 'same' }] } })).toThrow();
      expect(() => parse({ network: { httpServers: [{ name: 'plugin_manager' }] } })).toThrow(/保留/);
    });
  }

  test('C05 WebUI roundtrip preserves explicit reverse-WS certificate verification policy', () => {
    const direct = loadConfig({ network: { websocketClients: [{ enable: true, verifyCertificate: false }] } });
    expect(direct.network.websocketClients[0].verifyCertificate).toBe(false);
    const roundtrip = loadConfig(loadWebUiConfig(JSON.parse(JSON.stringify(direct))));
    expect(roundtrip.network.websocketClients[0].verifyCertificate).toBe(false);
  });
});

function harness () {
  const ob = Object.create(NapCatOneBot11Adapter.prototype);
  ob.networkManager = new OB11NetworkManager();
  ob.context = { logger: { log: vi.fn() } };
  ob.core = {};
  ob.actions = new Map();
  return ob;
}

describe('M08 configuration reload manager (transport stubs, real orchestration)', () => {
  test('R01 independent named adapters remain registered', () => {
    const manager = new OB11NetworkManager();
    manager.registerAdapter(new fixtures.Http('http', {}));
    manager.registerAdapter(new fixtures.Ws('ws', {}));
    expect(manager.adapters.size).toBe(2);
  });

  test('R02 registration refuses silently overwriting a live adapter with the same name', () => {
    const manager = new OB11NetworkManager();
    const old = new fixtures.Http('same', {});
    old.open();
    manager.registerAdapter(old);
    expect(() => manager.registerAdapter(new fixtures.Ws('same', {}))).toThrow();
  });

  for (const [id, from, to, Old, New] of [
    ['R03', 'httpServers', 'websocketServers', fixtures.Http, fixtures.Ws],
    ['R04', 'websocketServers', 'httpServers', fixtures.Ws, fixtures.Http],
  ]) {
    test(`${id} moving same name ${from} -> ${to} creates the requested transport`, async () => {
      const ob = harness();
      const prev = loadConfig({ network: { [from]: [{ name: 'move', enable: true, port: 3010 }] } });
      const now = loadConfig({ network: { [to]: [{ name: 'move', enable: true, port: 3011 }] } });
      const old = new Old('move', prev.network[from][0]);
      old.open();
      ob.networkManager.registerAdapter(old);
      await ob.reloadNetwork(prev, now);
      const current = ob.networkManager.findSomeAdapter('move');
      expect(current).toBeInstanceOf(New);
      expect(current.isActive).toBe(true);
      expect(old.isActive).toBe(false);
    });
  }

  test('R07 cross-type swap closes both old listeners before opening either replacement', async () => {
    const ob = harness();
    const prev = loadConfig({
      network: {
        httpServers: [{ name: 'first', enable: true, port: 3010 }],
        websocketServers: [{ name: 'second', enable: true, port: 3011 }],
      },
    });
    const now = loadConfig({
      network: {
        httpServers: [{ name: 'second', enable: true, port: 3011 }],
        websocketServers: [{ name: 'first', enable: true, port: 3010 }],
      },
    });
    const first = new fixtures.Http('first', prev.network.httpServers[0]);
    const second = new fixtures.Ws('second', prev.network.websocketServers[0]);
    first.open(); second.open();
    ob.networkManager.registerAdapter(first); ob.networkManager.registerAdapter(second);
    const register = vi.spyOn(ob.networkManager, 'registerAdapterAndOpen');
    register.mockImplementation(async (adapter) => {
      expect([first.isActive, second.isActive]).toEqual([false, false]);
      ob.networkManager.registerAdapter(adapter);
      await adapter.open();
    });
    await ob.reloadNetwork(prev, now);
    expect(ob.networkManager.findSomeAdapter('first')).toBeInstanceOf(fixtures.Ws);
    expect(ob.networkManager.findSomeAdapter('second')).toBeInstanceOf(fixtures.Http);
  });

  test('R08 failed open removes and closes the failed manager entry', async () => {
    const manager = new OB11NetworkManager();
    const adapter = new fixtures.Http('broken', {});
    adapter.open = vi.fn(async () => { throw new Error('bind failed'); });
    adapter.close = vi.fn();
    await expect(manager.registerAdapterAndOpen(adapter)).rejects.toThrow('bind failed');
    expect(manager.findSomeAdapter('broken')).toBeUndefined();
    expect(adapter.close).toHaveBeenCalledOnce();
  });

  test('R09 initial startup isolates a failing listener and keeps healthy transports available', async () => {
    const manager = new OB11NetworkManager();
    const broken = new fixtures.Http('broken', {});
    broken.open = vi.fn(async () => { throw new Error('occupied'); });
    broken.close = vi.fn();
    broken.logger = { logError: vi.fn() };
    const healthy = new fixtures.Ws('healthy', {});
    manager.registerAdapter(broken);
    manager.registerAdapter(healthy);
    await expect(manager.openAllAdapters()).resolves.toMatchObject([{ status: 'rejected' }, { status: 'fulfilled' }]);
    expect(manager.findSomeAdapter('broken')).toBeUndefined();
    expect(broken.close).toHaveBeenCalledOnce();
    expect(broken.logger.logError).toHaveBeenCalledOnce();
    expect(manager.findSomeAdapter('healthy')).toBe(healthy);
    expect(healthy.isActive).toBe(true);
    await manager.closeAllAdapters();
  });

  test('R05 disabling a transport removes its manager entry', async () => {
    const ob = harness();
    const prev = loadConfig({ network: { httpServers: [{ name: 'disable', enable: true }] } });
    const now = loadConfig({ network: { httpServers: [{ name: 'disable', enable: false }] } });
    const old = new fixtures.Http('disable', prev.network.httpServers[0]);
    old.open();
    ob.networkManager.registerAdapter(old);
    await ob.reloadNetwork(prev, now);
    expect(ob.networkManager.findSomeAdapter('disable')).toBeUndefined();
    expect(old.isActive).toBe(false);
  });

  test('R06 protocol close/init reload does not register native listeners twice', async () => {
    // Reproduce the OneBot wrapper used by NapCatAdapterManager.reloadAdapter:
    // close() delegates only to networkManager.closeAllAdapters(), then init() calls InitOneBot().
    // Native session registration is recorded; no QQ native runtime is loaded.
    const ob = harness();
    const addMsg = vi.fn();
    const addBuddy = vi.fn();
    const addGroup = vi.fn();
    const logger = { log: vi.fn(), logError: vi.fn(), logDebug: vi.fn(), setLogSelfInfo: vi.fn() };
    ob.context = {
      logger,
      pathWrapper: { pluginPath: '/m08-fixture-nonexistent-plugins' },
      basicInfoWrapper: { getFullQQVersion: () => 'fixture' },
      session: {
        getMsgService: () => ({ addKernelMsgListener: addMsg }),
        getBuddyService: () => ({ addKernelBuddyListener: addBuddy }),
        getGroupService: () => ({ addKernelGroupListener: addGroup }),
      },
    };
    ob.core = {
      selfInfo: { uid: 'fixture', uin: '42' },
      apis: {
        UserApi: { getUserDetailInfo: async () => ({ nick: 'fixture' }) },
      },
      context: ob.context,
    };
    ob.configLoader = { configData: loadConfig({}) };
    ob.apis = { GroupApi: { registerParseGroupReactEventByCore: vi.fn(async () => {}) } };
    await ob.InitOneBot();
    await ob.networkManager.closeAllAdapters();
    await ob.InitOneBot();
    expect([addMsg.mock.calls.length, addBuddy.mock.calls.length, addGroup.mock.calls.length]).toEqual([1, 1, 1]);
    expect(ob.apis.GroupApi.registerParseGroupReactEventByCore).toHaveBeenCalledOnce();
  });
});
