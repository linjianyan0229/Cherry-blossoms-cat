import { OB11EmitEventContent } from './index';
import { Request, Response } from 'express';
import { OB11HttpServerAdapter } from './http-server';

export class OB11HttpSSEServerAdapter extends OB11HttpServerAdapter {
  private sseClients: Response[] = [];

  override get isActive (): boolean {
    return this.isEnable && (this.sseClients.length > 0 || super.isActive);
  }

  override async close () {
    this.isEnable = false;
    for (const response of this.sseClients) response.end();
    this.sseClients = [];
    await super.close();
  }

  override async handleRequest (req: Request, res: Response) {
    if (!this.isEnable) {
      await super.handleRequest(req, res);
      return;
    }
    if (req.path === '/_events') {
      this.createSseSupport(req, res);
    } else {
      await super.httpApiRequest(req, res, true);
    }
  }

  private createSseSupport (_req: Request, res: Response) {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    this.sseClients.push(res);
    res.once('close', () => {
      this.sseClients = this.sseClients.filter((client) => client !== res);
    });
  }

  override async onEvent<T extends OB11EmitEventContent> (event: T) {
    if (!this.isEnable) return;
    const promises: Promise<unknown>[] = [super.onEvent(event)];
    this.sseClients.forEach((res) => {
      if (res.destroyed || res.writableEnded) return;
      promises.push(new Promise<void>((resolve, reject) => {
        res.write(`data: ${JSON.stringify(event)}

`, (err) => {
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        });
      }));
    });
    await Promise.allSettled(promises);
  }
}
