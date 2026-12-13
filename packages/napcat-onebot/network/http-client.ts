import { OB11EmitEventContent, OB11NetworkReloadType } from '@/napcat-onebot/network/index';
import { createHmac } from 'crypto';
import { QuickAction, QuickActionEvent } from '@/napcat-onebot/types';
import { RequestUtil } from 'napcat-common/src/request';
import { HttpClientConfig } from '@/napcat-onebot/config/config';
import { IOB11NetworkAdapter } from '@/napcat-onebot/network/adapter';
import json5 from 'json5';

export class OB11HttpClientAdapter extends IOB11NetworkAdapter<HttpClientConfig> {
  private readonly pendingRequests = new Set<AbortController>();
  private generation = 0;

  async onEvent<T extends OB11EmitEventContent> (event: T) {
    this.emitEventAsync(event).catch(e => this.logger.logError('[OneBot] [Http Client] 新消息事件HTTP上报返回快速操作失败', e));
  }

  async emitEventAsync<T extends OB11EmitEventContent> (event: T) {
    if (!this.isEnable) return;
    const generation = this.generation;
    const controller = new AbortController();
    this.pendingRequests.add(controller);
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'x-self-id': this.core.selfInfo.uin,
      };
      const msgStr = JSON.stringify(event);
      if (this.config.token) {
        const hmac = createHmac('sha1', this.config.token);
        hmac.update(msgStr);
        headers['x-signature'] = 'sha1=' + hmac.digest('hex');
      }

      const data = await RequestUtil.HttpGetText(this.config.url, 'POST', msgStr, headers, {
        signal: controller.signal,
        timeoutMs: 30000,
        maxResponseBytes: 1024 * 1024,
        redirectPolicy: 'same-origin',
      });
      if (!this.isEnable || this.generation !== generation || controller.signal.aborted) return;
      const resJson: QuickAction = data ? json5.parse(data) : {};
      await this.obContext.apis.QuickActionApi.handleQuickOperation(event as QuickActionEvent, resJson);
    } catch (error) {
      // Closing/reloading deliberately cancels requests; genuine failures still
      // reach the caller (or onEvent's logger).
      if (!controller.signal.aborted) throw error;
    } finally {
      this.pendingRequests.delete(controller);
    }
  }

  open () {
    this.isEnable = true;
  }

  close () {
    this.isEnable = false;
    this.generation++;
    for (const controller of this.pendingRequests) controller.abort();
    this.pendingRequests.clear();
  }

  async reload (newConfig: HttpClientConfig) {
    const wasEnabled = this.isEnable;
    const endpointChanged = this.config.url !== newConfig.url || this.config.token !== newConfig.token;
    this.config = newConfig;

    if (!newConfig.enable) {
      this.close();
      return wasEnabled ? OB11NetworkReloadType.NetWorkClose : OB11NetworkReloadType.Normal;
    }
    if (endpointChanged) this.close();
    this.open();
    if (!wasEnabled) return OB11NetworkReloadType.NetWorkOpen;
    return endpointChanged ? OB11NetworkReloadType.NetWorkReload : OB11NetworkReloadType.Normal;
  }
}
