import { OB11EmitEventContent, OB11NetworkReloadType } from '@/napcat-onebot/network/index';
import { RawData, WebSocket } from 'ws';
import { OB11HeartbeatEvent } from '@/napcat-onebot/event/meta/OB11HeartbeatEvent';
import { NapCatCore } from 'napcat-core';
import { ActionName } from '@/napcat-onebot/action/router';
import { OB11Response } from '@/napcat-onebot/action/OneBotAction';
import { LifeCycleSubType, OB11LifeCycleEvent } from '@/napcat-onebot/event/meta/OB11LifeCycleEvent';
import { WebsocketClientConfig } from '@/napcat-onebot/config/config';
import { IOB11NetworkAdapter } from '@/napcat-onebot/network/adapter';
import json5 from 'json5';

export class OB11WebSocketClientAdapter extends IOB11NetworkAdapter<WebsocketClientConfig> {
  private connection: WebSocket | null = null;
  private heartbeatRef: NodeJS.Timeout | null = null;
  private reconnectRef: NodeJS.Timeout | null = null;
  private generation = 0;

  override get isActive (): boolean {
    return this.isEnable && !!this.connection && this.connection.readyState === WebSocket.OPEN;
  }

  async onEvent<T extends OB11EmitEventContent> (event: T) {
    if (this.isActive) {
      this.connection!.send(JSON.stringify(event));
    }
  }

  async open () {
    if (this.isEnable) return;
    this.isEnable = true;
    this.startHeartbeat();
    await this.tryConnect();
  }

  close () {
    this.isEnable = false;
    this.generation++;
    this.stopHeartbeat();
    this.stopReconnect();
    const connection = this.connection;
    this.connection = null;
    // Invalidate ownership before error/close, including during a handshake.
    // Explicit shutdown must release the socket without waiting for the peer's close handshake.
    connection?.terminate();
  }

  private startHeartbeat () {
    if (this.heartbeatRef || this.config.heartInterval <= 0) return;
    this.heartbeatRef = setInterval(() => {
      if (this.isActive) {
        this.connection!.send(JSON.stringify(new OB11HeartbeatEvent(this.core, this.config.heartInterval)));
      }
    }, this.config.heartInterval);
  }

  private stopHeartbeat () {
    if (this.heartbeatRef) clearInterval(this.heartbeatRef);
    this.heartbeatRef = null;
  }

  private stopReconnect () {
    if (this.reconnectRef) clearTimeout(this.reconnectRef);
    this.reconnectRef = null;
  }

  private scheduleReconnect () {
    if (!this.isEnable || this.connection || this.reconnectRef) return;
    const generation = this.generation;
    this.logger.logError(`[OneBot] [WebSocket Client] 在 ${Math.floor(this.config.reconnectInterval / 1000)} 秒后尝试重新连接`);
    this.reconnectRef = setTimeout(() => {
      this.reconnectRef = null;
      if (this.isEnable && generation === this.generation) {
        this.tryConnect().catch(error => this.logger.logError('[OneBot] [WebSocket Client] 重连失败', error));
      }
    }, this.config.reconnectInterval);
  }

  private ownsConnection (connection: WebSocket, generation: number) {
    return this.isEnable && this.connection === connection && this.generation === generation;
  }

  private async checkStateAndReply<T> (data: T, connection: WebSocket | null, generation: number) {
    // Results belong to the socket that supplied the request. A late result is discarded;
    // it must never be delivered to a newly authenticated connection.
    if (!connection || this.connection !== connection || this.generation !== generation || connection.readyState !== WebSocket.OPEN) return;
    connection.send(JSON.stringify(data));
  }

  private async tryConnect () {
    if (this.connection || !this.isEnable) return;
    const generation = this.generation;
    const connectionUrl = this.config.url;
    const wsOptions: WebSocket.ClientOptions = {
      maxPayload: 50 * 1024 * 1024, // 50 MB
      handshakeTimeout: 2000,
      perMessageDeflate: false,
      headers: {
        'X-Self-ID': this.core.selfInfo.uin,
        Authorization: `Bearer ${this.config.token}`,
        'x-client-role': 'Universal', // 为koishi adapter适配
        'User-Agent': 'OneBot/11',
      },
      rejectUnauthorized: this.config.verifyCertificate ?? true,
    };

    let connection: WebSocket;
    try {
      connection = new WebSocket(connectionUrl, wsOptions);
    } catch (error) {
      this.logger.logError(`[OneBot] [WebSocket Client] 反向WebSocket (${connectionUrl}) 连接失败`, error);
      this.scheduleReconnect();
      return;
    }
    this.connection = connection;
    connection.on('open', () => {
      if (!this.ownsConnection(connection, generation)) {
        connection.close();
        return;
      }
      this.connectEvent(this.core, connection, generation).catch(error => this.logger.logError('[OneBot] [WebSocket Client] 发送连接生命周期失败', error));
    });
    connection.on('message', data => {
      if (!this.ownsConnection(connection, generation)) return;
      this.handleMessage(data, connection, generation).catch(error => this.logger.logError('[OneBot] [WebSocket Client] 处理请求失败', error));
    });
    connection.once('close', () => {
      if (!this.ownsConnection(connection, generation)) return;
      this.connection = null;
      this.logger.logError(`[OneBot] [WebSocket Client] 反向WebSocket (${connectionUrl}) 连接意外关闭`);
      this.scheduleReconnect();
    });
    connection.on('error', error => {
      if (!this.ownsConnection(connection, generation)) return;
      this.connection = null;
      this.logger.logError(`[OneBot] [WebSocket Client] 反向WebSocket (${connectionUrl}) 连接错误`, error);
      // Error can be followed by close; releasing ownership here schedules only one retry.
      connection.terminate();
      this.scheduleReconnect();
    });
  }

  async connectEvent (core: NapCatCore, connection = this.connection, generation = this.generation) {
    try {
      await this.checkStateAndReply<unknown>(new OB11LifeCycleEvent(core, LifeCycleSubType.CONNECT), connection, generation);
    } catch (e) {
      this.logger.logError('[OneBot] [WebSocket Client] 发送生命周期失败', e);
    }
  }

  private async handleMessage (message: RawData, connection = this.connection, generation = this.generation) {
    const config = this.config;
    let receiveData: { action: typeof ActionName[keyof typeof ActionName], params?: any, echo?: any; } = { action: ActionName.Unknown, params: {} };
    let echo;

    try {
      receiveData = json5.parse(message.toString());
      if (!receiveData || typeof receiveData !== 'object' || Array.isArray(receiveData)) throw new Error('Expected an action object');
      echo = receiveData.echo;
      if (typeof receiveData.action !== 'string' || (receiveData.params !== undefined && (!receiveData.params || typeof receiveData.params !== 'object' || Array.isArray(receiveData.params)))) throw new Error('Invalid action or params');
      this.logger.logDebug('[OneBot] [WebSocket Client] 收到反向Websocket消息', receiveData);
    } catch {
      await this.checkStateAndReply<unknown>(OB11Response.error('json解析失败,请检查数据格式', 1400, echo), connection, generation);
      return;
    }
    receiveData.params = receiveData.params ?? {};

    const action = this.actions.get(receiveData.action as any);
    if (!action) {
      this.logger.logError('[OneBot] [WebSocket Client] 发生错误', '不支持的Api ' + receiveData.action);
      await this.checkStateAndReply<unknown>(OB11Response.error('不支持的Api ' + receiveData.action, 1404, echo), connection, generation);
      return;
    }
    const retdata = await action.websocketHandle(receiveData.params, echo, this.name, config, {
      send: async (data: object) => {
        await this.checkStateAndReply<unknown>({ ...OB11Response.ok(data, echo, true) }, connection, generation);
      },
    });
    await this.checkStateAndReply<unknown>({ ...retdata }, connection, generation);
  }

  async reload (newConfig: WebsocketClientConfig) {
    const previous = this.config;
    const wasEnabled = this.isEnable;
    this.config = structuredClone(newConfig);

    if (!newConfig.enable) {
      this.close();
      return wasEnabled ? OB11NetworkReloadType.NetWorkClose : OB11NetworkReloadType.Normal;
    }
    if (!wasEnabled) {
      await this.open();
      return OB11NetworkReloadType.NetWorkOpen;
    }
    if (previous.url !== newConfig.url || previous.token !== newConfig.token ||
      (previous.verifyCertificate ?? true) !== (newConfig.verifyCertificate ?? true)) {
      this.close();
      await this.open();
      return OB11NetworkReloadType.NetWorkReload;
    }

    let reloaded = false;
    if (previous.heartInterval !== newConfig.heartInterval) {
      this.stopHeartbeat();
      this.startHeartbeat();
      reloaded = true;
    }
    if (previous.reconnectInterval !== newConfig.reconnectInterval && this.reconnectRef) {
      this.stopReconnect();
      this.scheduleReconnect();
      reloaded = true;
    }
    return reloaded ? OB11NetworkReloadType.NetWorkReload : OB11NetworkReloadType.Normal;
  }
}
