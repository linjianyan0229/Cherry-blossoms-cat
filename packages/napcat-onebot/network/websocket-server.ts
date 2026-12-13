import { OB11EmitEventContent, OB11NetworkReloadType } from './index';
import { URLSearchParams } from 'url';
import { RawData, WebSocket, WebSocketServer } from 'ws';
import { OB11Response } from '@/napcat-onebot/action/OneBotAction';
import { ActionName } from '@/napcat-onebot/action/router';
import { NapCatCore } from 'napcat-core';
import { OB11HeartbeatEvent } from '@/napcat-onebot/event/meta/OB11HeartbeatEvent';
import { IncomingMessage } from 'http';
import { LifeCycleSubType, OB11LifeCycleEvent } from '@/napcat-onebot/event/meta/OB11LifeCycleEvent';
import { WebsocketServerConfig } from '@/napcat-onebot/config/config';
import { IOB11NetworkAdapter } from '@/napcat-onebot/network/adapter';
import json5 from 'json5';

export class OB11WebSocketServerAdapter extends IOB11NetworkAdapter<WebsocketServerConfig> {
  wsServer?: WebSocketServer;
  wsClients: WebSocket[] = [];
  private heartbeatIntervalId: NodeJS.Timeout | null = null;
  private opening: Promise<void> | null = null;
  private closing: Promise<void> | null = null;
  wsClientWithEvent: WebSocket[] = [];

  override get isActive (): boolean {
    return this.isEnable && this.wsClientWithEvent.length > 0;
  }

  createServer (newServer: WebSocketServer) {
    newServer.on('connection', (wsClient, wsReq) => {
      wsClient.on('error', err => this.logger.log('[OneBot] [WebSocket Server] Client Error:', err.message));
      if (!this.isEnable || this.wsServer !== newServer) {
        wsClient.close();
        return;
      }
      // Rejected sockets never receive an action listener. Host is not an authentication input.
      if (!this.authorize(this.config.token, wsClient, wsReq)) return;
      const path = wsReq.url?.split('?')[0];
      const isApiConnect = path === '/api' || path === '/api/';
      if (!isApiConnect) this.connectEvent(this.core, wsClient);

      wsClient.on('message', message => {
        if (!this.isEnable || this.wsServer !== newServer || wsClient.readyState !== WebSocket.OPEN) return;
        this.handleMessage(wsClient, message).catch(error => this.logger.logError(error));
      });
      wsClient.once('close', () => {
        const normalIndex = this.wsClients.indexOf(wsClient);
        if (normalIndex !== -1) this.wsClients.splice(normalIndex, 1);
        const eventIndex = this.wsClientWithEvent.indexOf(wsClient);
        if (eventIndex !== -1) this.wsClientWithEvent.splice(eventIndex, 1);
        if (this.wsClientWithEvent.length === 0) this.stopHeartbeat();
      });
      if (!isApiConnect) this.wsClientWithEvent.push(wsClient);
      this.wsClients.push(wsClient);
      if (this.wsClientWithEvent.length > 0) this.startHeartbeat();
    }).on('error', err => this.logger.log('[OneBot] [WebSocket Server] Server Error:', err.message));
  }

  connectEvent (core: NapCatCore, wsClient: WebSocket) {
    try {
      this.checkStateAndReply<unknown>(new OB11LifeCycleEvent(core, LifeCycleSubType.CONNECT), wsClient).catch(e => this.logger.logError('[OneBot] [WebSocket Server] 发送生命周期失败', e));
    } catch (e) {
      this.logger.logError('[OneBot] [WebSocket Server] 发送生命周期失败', e);
    }
  }

  async onEvent<T extends OB11EmitEventContent> (event: T) {
    if (!this.isEnable) return;
    await Promise.allSettled(this.wsClientWithEvent.map(wsClient => this.checkStateAndReply(event, wsClient)));
  }

  async open () {
    if (this.closing) await this.closing;
    if (this.opening) return this.opening;
    if (this.isEnable) return;
    const server = new WebSocketServer({
      port: this.config.port,
      host: this.config.host === '0.0.0.0' ? '' : this.config.host,
      maxPayload: 50 * 1024 * 1024, // 50 MB
    });
    this.wsServer = server;
    this.createServer(server);
    this.opening = new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.off('error', onError);
        if (this.wsServer === server) {
          this.isEnable = true;
          const address = server.address();
          this.logger.log('[OneBot] [WebSocket Server] Server Started', typeof address === 'string' ? address : `${address?.address}:${address?.port}`);
        }
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
    });
    try {
      await this.opening;
    } catch (error) {
      if (this.wsServer === server) {
        this.wsServer = undefined;
        this.isEnable = false;
        server.close();
      }
      throw error;
    } finally {
      this.opening = null;
    }
  }

  async close () {
    if (this.closing) return this.closing;
    this.isEnable = false;
    const server = this.wsServer;
    this.wsServer = undefined;
    this.stopHeartbeat();
    this.wsClients = [];
    this.wsClientWithEvent = [];
    if (!server) return;
    const opening = this.opening;
    this.closing = (async () => {
      await opening?.catch(() => {});
      // Explicit shutdown must also release unauthenticated or unresponsive peers.
      for (const client of server.clients) client.terminate();
      await new Promise<void>(resolve => server.close(() => resolve()));
      this.logger.log('[OneBot] [WebSocket Server] Server Closed');
    })();
    try {
      await this.closing;
    } finally {
      this.closing = null;
    }
  }

  private startHeartbeat () {
    if (this.heartbeatIntervalId || this.config.heartInterval <= 0) return;
    this.heartbeatIntervalId = setInterval(() => {
      this.wsClientWithEvent.forEach(wsClient => {
        if (wsClient.readyState === WebSocket.OPEN) {
          wsClient.send(JSON.stringify(new OB11HeartbeatEvent(this.core, this.config.heartInterval)));
        }
      });
    }, this.config.heartInterval);
  }

  private stopHeartbeat () {
    if (this.heartbeatIntervalId) clearInterval(this.heartbeatIntervalId);
    this.heartbeatIntervalId = null;
  }

  private authorize (token: string | undefined, wsClient: WebSocket, wsReq: IncomingMessage) {
    if (!token || token.length === 0) return true;
    const requestUrl = wsReq.url ?? '';
    const queryIndex = requestUrl.indexOf('?');
    const queryToken = new URLSearchParams(queryIndex < 0 ? '' : requestUrl.slice(queryIndex + 1)).get('access_token');
    const headerToken = wsReq.headers.authorization?.split('Bearer ').pop() || '';
    const clientToken = queryToken || headerToken;
    if (clientToken === token) return true;
    wsClient.send(JSON.stringify(OB11Response.res(null, 'failed', 1403, 'token验证失败')));
    wsClient.close();
    return false;
  }

  private async checkStateAndReply<T> (data: T, wsClient: WebSocket) {
    if (wsClient.readyState !== WebSocket.OPEN) return;
    wsClient.send(JSON.stringify(data));
  }

  private async handleMessage (wsClient: WebSocket, message: RawData) {
    let receiveData: { action: typeof ActionName[keyof typeof ActionName], params?: any, echo?: any; } = { action: ActionName.Unknown, params: {} };
    let echo;
    try {
      receiveData = json5.parse(message.toString());
      if (!receiveData || typeof receiveData !== 'object' || Array.isArray(receiveData)) throw new Error('Expected an action object');
      echo = receiveData.echo;
      if (typeof receiveData.action !== 'string' || (receiveData.params !== undefined && (!receiveData.params || typeof receiveData.params !== 'object' || Array.isArray(receiveData.params)))) throw new Error('Invalid action or params');
      // this.logger.logDebug('收到正向Websocket消息', receiveData);
    } catch {
      await this.checkStateAndReply<unknown>(OB11Response.error('json解析失败,请检查数据格式', 1400, echo), wsClient);
      return;
    }
    receiveData.params = (receiveData?.params) ? receiveData.params : {};// 兼容类型验证 不然类型校验爆炸

    const action = this.actions.get(receiveData.action as any);
    if (!action) {
      this.logger.logError('[OneBot] [WebSocket Client] 发生错误', '不支持的API ' + receiveData.action);
      await this.checkStateAndReply<unknown>(OB11Response.error('不支持的API ' + receiveData.action, 1404, echo), wsClient);
      return;
    }
    const retdata = await action.websocketHandle(receiveData.params, echo, this.name, this.config, {
      send: async (data: object) => {
        await this.checkStateAndReply<unknown>({ ...OB11Response.ok(data, echo, true) }, wsClient);
      },
    });
    await this.checkStateAndReply<unknown>({ ...retdata }, wsClient);
  }

  async reload (newConfig: WebsocketServerConfig) {
    const previous = this.config;
    const wasEnabled = this.isEnable;
    this.config = structuredClone(newConfig);

    if (!newConfig.enable) {
      await this.close();
      return wasEnabled ? OB11NetworkReloadType.NetWorkClose : OB11NetworkReloadType.Normal;
    }
    if (!wasEnabled) {
      await this.open();
      return OB11NetworkReloadType.NetWorkOpen;
    }
    if (previous.port !== newConfig.port || previous.host !== newConfig.host || previous.token !== newConfig.token) {
      await this.close();
      await this.open();
      return OB11NetworkReloadType.NetWorkReload;
    }
    if (previous.heartInterval !== newConfig.heartInterval) {
      this.stopHeartbeat();
      if (this.wsClientWithEvent.length > 0) this.startHeartbeat();
      return OB11NetworkReloadType.NetWorkReload;
    }
    return OB11NetworkReloadType.Normal;
  }
}
