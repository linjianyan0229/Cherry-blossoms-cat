import { OB11EmitEventContent, OB11NetworkReloadType } from './index';
import express, { NextFunction, Request, Response } from 'express';
import http, { IncomingMessage } from 'http';
import { OB11Response } from '@/napcat-onebot/action/OneBotAction';
import cors from 'cors';
import { HttpServerConfig } from '@/napcat-onebot/config/config';
import { IOB11NetworkAdapter } from '@/napcat-onebot/network/adapter';
import json5 from 'json5';
import type { Socket } from 'node:net';
import typeis from 'type-is';
import { WebSocket, WebSocketServer, RawData } from 'ws';
import { URLSearchParams } from 'url';
import { ActionName } from '@/napcat-onebot/action/router';
import { OB11HeartbeatEvent } from '@/napcat-onebot/event/meta/OB11HeartbeatEvent';
import { OB11LifeCycleEvent, LifeCycleSubType } from '@/napcat-onebot/event/meta/OB11LifeCycleEvent';
import { QzonePublicAction } from '@/napcat-onebot/action/extends/qzone-public/common';
import { decodeQzonePublicHttpParameters } from '@/napcat-onebot/action/extends/qzone-public/http-params';

export class OB11HttpServerAdapter extends IOB11NetworkAdapter<HttpServerConfig> {
  private server: http.Server | undefined;
  private wsServer?: WebSocketServer;
  private wsClients: WebSocket[] = [];
  private heartbeatIntervalId: NodeJS.Timeout | null = null;
  private wsClientWithEvent: WebSocket[] = [];
  private readonly sockets = new Set<Socket>();
  private startPromise?: Promise<void>;
  private cancelStart?: () => void;
  private listenController?: AbortController;
  private generation = 0;
  // Allow base64 media while bounding each authorized request's memory use.
  private static readonly maxBodyBytes = 64 * 1024 * 1024;

  override get isActive (): boolean {
    return this.isEnable && this.wsClientWithEvent.length > 0;
  }

  override async onEvent<T extends OB11EmitEventContent> (event: T) {
    // http server is passive, no need to emit event
    const promises = this.wsClientWithEvent.map((wsClient) => {
      return new Promise<void>((resolve, reject) => {
        if (wsClient.readyState === WebSocket.OPEN) {
          wsClient.send(JSON.stringify(event));
          resolve();
        } else {
          reject(new Error('WebSocket is not open'));
        }
      });
    });
    await Promise.allSettled(promises);
  }

  open (): Promise<void> {
    if (this.startPromise) return this.startPromise;
    if (this.isEnable) return Promise.resolve();
    try {
      this.initializeServer();
      const server = this.server!;
      const controller = new AbortController();
      this.listenController = controller;
      const started = new Promise<void>((resolve, reject) => {
        const finish = (error?: unknown) => {
          server.off('error', failed);
          server.off('listening', ready);
          if (this.server === server) this.cancelStart = undefined;
          if (error !== undefined) reject(error);
          else resolve();
        };
        const failed = (error: Error) => { finish(error); };
        const ready = () => {
          if (this.server === server && !controller.signal.aborted) {
            this.isEnable = true;
            this.core.context.logger.log(`[OneBot] [HTTP Server Adapter] Start On ${this.config.host}:${this.config.port}`);
          }
          finish();
        };
        this.cancelStart = () => finish();
        server.once('error', failed);
        server.once('listening', ready);
        try {
          server.listen({ port: this.config.port, host: this.config.host, signal: controller.signal });
        } catch (error) {
          this.core.context.logger.logError('[OneBot] [HTTP Server Adapter] Boot Error:', error);
          finish(error);
        }
      });
      const pending = started.finally(() => {
        if (this.startPromise === pending) this.startPromise = undefined;
      });
      this.startPromise = pending;
      return pending;
    } catch (error) {
      this.core.context.logger.logError('[OneBot] [HTTP Server Adapter] Boot Error:', error);
      return Promise.reject(error);
    }
  }

  async close () {
    this.isEnable = false;
    this.generation++;
    this.cancelStart?.();
    this.cancelStart = undefined;
    this.startPromise = undefined;
    this.listenController?.abort();
    this.listenController = undefined;
    const server = this.server;
    this.server = undefined;
    this.stopHeartbeat();
    this.wsServer?.clients.forEach((wsClient) => wsClient.terminate());
    this.wsClients = [];
    this.wsClientWithEvent = [];
    this.wsServer?.close();
    this.wsServer = undefined;
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    if (server) await new Promise<void>((resolve) => { server.close(() => resolve()); });
  }

  private initializeServer () {
    const app = express();
    const server = http.createServer(app);
    this.server = server;
    server.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.once('close', () => this.sockets.delete(socket));
    });
    server.on('error', (error) => {
      if (this.server === server) this.isEnable = false;
      this.core.context.logger.logError('[OneBot] [HTTP Server Adapter] Server Error:', error);
    });
    if (this.config.enableWebsocket) {
      this.wsServer = new WebSocketServer({ server });
      this.createWSServer(this.wsServer);
    }

    const corsMiddleware = cors();
    app.use((req, res, next) => this.config.enableCors ? corsMiddleware(req, res, next) : next());
    app.use((req, res, next) => this.authorize(this.config.token, req, res, next));
    app.use((req, res, next) => {
      if (!this.isEnable || this.server !== server) {
        res.status(503).json(OB11Response.error('Server is closed', 200));
        return;
      }
      if (Number(req.headers['content-length']) > OB11HttpServerAdapter.maxBodyBytes) {
        res.setHeader('Connection', 'close');
        res.status(413).send('Request body too large');
        return;
      }
      next();
    });
    app.use(express.urlencoded({ extended: true, limit: OB11HttpServerAdapter.maxBodyBytes, inflate: false }));
    app.use((req, res, next) => {
      if (req.body !== undefined || !typeis.hasBody(req)) {
        next();
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      let complete = false;
      const cleanup = () => {
        req.off('data', onData);
        req.off('end', onEnd);
        req.off('aborted', onAborted);
        res.off('close', onAborted);
        chunks.length = 0;
      };
      const fail = (status: number, message: string) => {
        if (complete) return;
        complete = true;
        cleanup();
        if (!res.destroyed && !res.writableEnded) {
          res.setHeader('Connection', 'close');
          res.status(status).send(message);
        }
      };
      const onAborted = () => { complete = true; cleanup(); };
      const onData = (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > OB11HttpServerAdapter.maxBodyBytes) {
          fail(413, 'Request body too large');
          return;
        }
        chunks.push(chunk);
      };
      const onEnd = () => {
        if (complete) return;
        try {
          req.body = json5.parse(Buffer.concat(chunks, bytes).toString('utf8') || '{}');
        } catch {
          fail(400, 'Invalid JSON');
          return;
        }
        complete = true;
        cleanup();
        next();
      };
      req.on('data', onData);
      req.once('end', onEnd);
      req.once('aborted', onAborted);
      req.on('error', () => fail(400, 'Invalid JSON'));
      res.once('close', onAborted);
    });
    app.use(async (req, res) => {
      // Old requests must not be dispatched after close/open creates a new server.
      if (this.server !== server) {
        res.status(503).json(OB11Response.error('Server is closed', 200));
        return;
      }
      await this.handleRequest(req, res);
    });
  }

  private authorize (token: string | undefined, req: Request, res: Response, next: NextFunction) {
    if (!token || token.length === 0) return next();// 客户端未设置密钥
    const HeaderClientToken = req.headers.authorization?.split('Bearer ').pop() || '';
    const QueryClientToken = req.query['access_token'];
    const ClientToken = typeof (QueryClientToken) === 'string' && QueryClientToken !== '' ? QueryClientToken : HeaderClientToken;
    if (ClientToken === token) {
      return next();
    } else {
      res.setHeader('Connection', 'close');
      return res.status(403).send(JSON.stringify({ message: 'token verify failed!' }));
    }
  }

  createWSServer (newServer: WebSocketServer) {
    newServer.on('connection', (wsClient, wsReq) => {
      wsClient.on('error', (err) => this.logger.log('[OneBot] [HTTP WebSocket] Client Error:', err.message));
      if (!this.isEnable) {
        wsClient.close();
        return;
      }
      if (!this.authorizeWS(this.config.token, wsClient, wsReq)) {
        return;
      }
      const paramUrl = wsReq.url?.indexOf('?') !== -1 ? wsReq.url?.substring(0, wsReq.url?.indexOf('?')) : wsReq.url;
      const isApiConnect = paramUrl === '/api' || paramUrl === '/api/';
      if (!isApiConnect) {
        this.connectEvent(this.core, wsClient);
      }

      wsClient.on('message', (message) => {
        this.handleWSMessage(wsClient, message).then().catch(e => this.logger.logError(e));
      });
      wsClient.on('pong', () => {
        // this.logger.logDebug('[OneBot] [HTTP WebSocket] Pong received');
      });
      wsClient.once('close', () => {
        const NormolIndex = this.wsClients.indexOf(wsClient);
        if (NormolIndex !== -1) {
          this.wsClients.splice(NormolIndex, 1);
        }
        const EventIndex = this.wsClientWithEvent.indexOf(wsClient);
        if (EventIndex !== -1) {
          this.wsClientWithEvent.splice(EventIndex, 1);
        }
        if (this.wsClientWithEvent.length === 0) {
          this.stopHeartbeat();
        }
      });
      if (!isApiConnect) {
        this.wsClientWithEvent.push(wsClient);
      }
      this.wsClients.push(wsClient);
      if (this.wsClientWithEvent.length > 0) {
        this.startHeartbeat();
      }
    }).on('error', (err) => this.logger.log('[OneBot] [HTTP WebSocket] Server Error:', err.message));
  }

  connectEvent (core: any, wsClient: WebSocket) {
    try {
      this.checkStateAndReply<unknown>(new OB11LifeCycleEvent(core, LifeCycleSubType.CONNECT), wsClient).catch(e => this.logger.logError('[OneBot] [HTTP WebSocket] 发送生命周期失败', e));
    } catch (e) {
      this.logger.logError('[OneBot] [HTTP WebSocket] 发送生命周期失败', e);
    }
  }

  private startHeartbeat () {
    if (this.heartbeatIntervalId) return;
    this.heartbeatIntervalId = setInterval(() => {
      this.wsClientWithEvent.forEach((wsClient) => {
        if (wsClient.readyState === WebSocket.OPEN) {
          wsClient.send(JSON.stringify(new OB11HeartbeatEvent(this.core, 30000)));
        }
      });
    }, 30000);
  }

  private stopHeartbeat () {
    if (this.heartbeatIntervalId) {
      clearInterval(this.heartbeatIntervalId);
      this.heartbeatIntervalId = null;
    }
  }

  private authorizeWS (token: string | undefined, wsClient: WebSocket, wsReq: IncomingMessage) {
    if (!token || token.length === 0) return true;
    const target = wsReq.url || '';
    const query = target.includes('?') ? target.slice(target.indexOf('?') + 1) : '';
    const QueryClientToken = new URLSearchParams(query).get('access_token');
    const HeaderClientToken = wsReq.headers.authorization?.split('Bearer ').pop() || '';
    const ClientToken = typeof (QueryClientToken) === 'string' && QueryClientToken !== '' ? QueryClientToken : HeaderClientToken;
    if (ClientToken === token) {
      return true;
    }
    wsClient.send(JSON.stringify(OB11Response.res(null, 'failed', 1403, 'token验证失败')));
    wsClient.close();
    return false;
  }

  private async checkStateAndReply<T> (data: T, wsClient: WebSocket) {
    return await new Promise<void>((resolve, reject) => {
      if (wsClient.readyState === WebSocket.OPEN) {
        wsClient.send(JSON.stringify(data));
        resolve();
      } else {
        reject(new Error('WebSocket is not open'));
      }
    });
  }

  private async handleWSMessage (wsClient: WebSocket, message: RawData) {
    let receiveData: { action: typeof ActionName[keyof typeof ActionName], params?: any, echo?: any; } = { action: ActionName.Unknown, params: {} };
    let echo;
    try {
      receiveData = json5.parse(message.toString());
      if (!receiveData || typeof receiveData !== 'object' || Array.isArray(receiveData)) throw new Error('Expected an action object');
      echo = receiveData.echo;
      if (typeof receiveData.action !== 'string' || (receiveData.params !== undefined && (!receiveData.params || typeof receiveData.params !== 'object' || Array.isArray(receiveData.params)))) throw new Error('Invalid action or params');
    } catch {
      await this.checkStateAndReply<unknown>(OB11Response.error('json解析失败,请检查数据格式', 1400, echo), wsClient);
      return;
    }
    receiveData.params = (receiveData?.params) ? receiveData.params : {};

    const action = this.actions.get(receiveData.action as any);
    if (!action) {
      this.logger.logError('[OneBot] [HTTP WebSocket] 发生错误', '不支持的API ' + receiveData.action);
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

  async httpApiRequest (req: Request, res: Response, request_sse: boolean = false) {
    const generation = this.generation;
    let payload = req.body;
    if (req.method === 'GET') {
      payload = req.query;
    } else if (req.query) {
      payload = { ...req.body, ...req.query };
    }
    if (req.path === '' || req.path === '/') {
      const hello = OB11Response.ok({});
      hello.message = 'NapCat4 Is Running';
      return res.json(hello);
    }
    const actionName = req.path.split('/')[1];
    const action = this.actions.get(actionName as any);
    if (action instanceof QzonePublicAction) {
      const query = decodeQzonePublicHttpParameters(req.query);
      const body = req.is('application/x-www-form-urlencoded') ? decodeQzonePublicHttpParameters(req.body) : req.body;
      payload = req.method === 'GET' ? query : { ...body, ...query };
    }
    payload ??= {};
    const real_echo = Object.prototype.hasOwnProperty.call(payload, 'echo') ? payload['echo'] : Math.random().toString(36).substring(2, 15);

    if (action) {
      const useStream = action.useStream;
      try {
        const result = await action.handle(payload, this.name, this.config, {
          send: request_sse
            ? async (data: object) => {
              if (this.isEnable && this.generation === generation) {
                await this.onEvent({ ...OB11Response.ok(data, real_echo, true) } as unknown as OB11EmitEventContent);
              }
            }
            : async (data: object) => {
              const newPromise = new Promise<void>((resolve, _reject) => {
                res.write(JSON.stringify({ ...OB11Response.ok(data, real_echo, true) }) + '\r\n\r\n', () => {
                  resolve();
                });
              });
              return newPromise;
            },
        }, real_echo);
        if (useStream) {
          res.write(JSON.stringify({ ...result }) + '\r\n\r\n');
          return res.end();
        }
        return res.json(result);
      } catch (error: unknown) {
        return res.json(OB11Response.error((error as Error)?.stack?.toString() || (error as Error)?.message || 'Error Handle', 200, real_echo));
      }
    } else {
      return res.status(404).json(OB11Response.error('不支持的Api ' + actionName, 1404, real_echo));
    }
  }

  async handleRequest (req: Request, res: Response) {
    if (!this.isEnable) {
      this.core.context.logger.log('[OneBot] [HTTP Server Adapter] Server is closed');
      res.json(OB11Response.error('Server is closed', 200));
      return;
    }
    await this.httpApiRequest(req, res);
  }

  async reload (newConfig: HttpServerConfig) {
    const wasEnabled = this.isEnable;
    const wasStarting = this.startPromise !== undefined;
    const endpointChanged = this.config.port !== newConfig.port || this.config.host !== newConfig.host ||
      this.config.enableWebsocket !== newConfig.enableWebsocket || this.config.token !== newConfig.token;
    this.config = newConfig;

    if (!newConfig.enable) {
      await this.close();
      return wasEnabled || wasStarting ? OB11NetworkReloadType.NetWorkClose : OB11NetworkReloadType.Normal;
    }
    if (endpointChanged) await this.close();
    if (!wasEnabled || endpointChanged) await this.open();
    if (!wasEnabled) return OB11NetworkReloadType.NetWorkOpen;
    return endpointChanged ? OB11NetworkReloadType.NetWorkReload : OB11NetworkReloadType.Normal;
  }
}
