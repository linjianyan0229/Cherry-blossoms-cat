import * as os from 'os';
import offset from '@/napcat-core/external/napi2native.json';
import { InstanceContext, NapCatCore } from '@/napcat-core/index';
import { PacketClientSession } from '@/napcat-core/packet/clientSession';
import { napCatVersion } from 'napcat-common/src/version';
import { LogWrapper } from '../helper/log';
import { PROJECT_RELEASES_URL } from '@/napcat-common/src/project-repository';

interface OffsetType {
  [key: string]: {
    recv: string;
    send: string;
  };
}

const typedOffset: OffsetType = offset;

export class NTQQPacketApi {
  context: InstanceContext;
  core: NapCatCore;
  logger: LogWrapper;
  qqVersion: string | undefined;
  private session?: PacketClientSession;
  private initialization = 0;
  errStack: string[] = [];
  private healthy = false;

  constructor (context: InstanceContext, core: NapCatCore) {
    this.context = context;
    this.core = core;
    this.logger = core.context.logger;
  }

  async initApi () {
    await this.InitSendPacket();
  }

  /** 业务就绪：当前客户端已初始化，并已通过本轮健康检查。 */
  get available (): boolean {
    return this.healthy && this.sendAvailable;
  }

  get packetStatus (): boolean {
    return this.available;
  }

  /** 仅供只依赖原生客户端的操作使用，不代表业务健康检查通过。 */
  get sendAvailable (): boolean {
    return this.session?.available === true;
  }

  get pkt (): PacketClientSession {
    if (!this.session) throw new Error('PacketBackend 当前没有可用的客户端');
    return this.session;
  }

  get clientLogStack () {
    return [this.session?.clientLogStack, ...this.errStack].filter(Boolean).join('\n');
  }

  private pushError (error: unknown) {
    if (error instanceof Error) {
      this.errStack.push(error.stack || error.message);
      return;
    }
    this.errStack.push(String(error));
  }

  async InitSendPacket (version?: string): Promise<boolean> {
    const attempt = ++this.initialization;
    this.session = undefined;
    this.healthy = false;
    this.qqVersion = undefined;
    this.errStack.length = 0;
    try {
      const qqVer = version ?? this.context.basicInfoWrapper.getFullQQVersion();
      this.qqVersion = qqVer;
      const table = typedOffset[qqVer + '-' + os.arch()];
      if (!table) {
        const err = `[Core] [Packet] PacketBackend 不支持当前QQ版本架构：${qqVer}-${os.arch()}，
              请参照 ${PROJECT_RELEASES_URL}/tag/v${napCatVersion} 配置正确的QQ版本！`;
        this.logger.logError(err);
        this.errStack.push(err);
        return false;
      }
      if (this.core.configLoader.configData.packetBackend === 'disable') {
        const err = '[Core] [Packet] 已禁用PacketBackend，NapCat.Packet将不会加载！';
        this.logger.logError(err);
        this.errStack.push(err);
        return false;
      }
      const session = new PacketClientSession(this.core);
      await session.init(process.pid, table.recv, table.send);
      if (attempt !== this.initialization) return false;
      if (!session.available) {
        if (session.clientLogStack) this.errStack.push(session.clientLogStack);
        const err = '[Core] [Packet] NativePacketClient 初始化失败，PacketBackend 发包能力不可用！';
        this.logger.logError(err);
        this.errStack.push(err);
        return false;
      }
      this.session = session;
      await session.operation.FetchRkey(3000);
      if (attempt !== this.initialization) return false;
      this.healthy = true;
      return this.available;
    } catch (error) {
      if (attempt !== this.initialization) return false;
      this.logger.logError('PacketBackend 初始化或健康检查失败', error);
      this.pushError(error);
      return false;
    }
  }
}
