import { ActionName, BaseCheckResult } from './router';
import { TypeCompiler, TypeCheck } from '@sinclair/typebox/compiler';
import { Value } from '@sinclair/typebox/value';
import { NapCatCore } from 'napcat-core';
import { NapCatOneBot11Adapter, OB11Return } from '@/napcat-onebot/index';
import { NetworkAdapterConfig } from '../config/config';
import { TSchema } from '@sinclair/typebox';
import { StreamPacket, StreamPacketBasic, StreamStatus } from './stream/StreamBasic';
import { actionErrorMessage, checkIntegerInputs } from './contract';
export const ActionExamples = {
  Common: {
    errors: [
      { code: 1400, description: '请求参数错误或业务逻辑执行失败' },
      { code: 1401, description: '权限不足' },
      { code: 1404, description: '资源不存在' },
    ],
  },
};

export class OB11Response {
  private static createResponse<T> (data: T, status: string, retcode: number, message: string = '', echo: unknown = null, useStream: boolean = false): OB11Return<T> {
    return {
      status,
      retcode,
      data,
      message,
      wording: message,
      echo,
      stream: useStream ? 'stream-action' : 'normal-action',
    };
  }

  static res<T> (data: T, status: string, retcode: number, message: string = '', echo: unknown = null, useStream: boolean = false): OB11Return<T> {
    return this.createResponse(data, status, retcode, message, echo, useStream);
  }

  static ok<T> (data: T, echo: unknown = null, useStream: boolean = false): OB11Return<T> {
    return this.createResponse(data, 'ok', 0, '', echo, useStream);
  }

  static error (err: string, retcode: number, echo: unknown = null, useStream: boolean = false): OB11Return<null | StreamPacketBasic> {
    return this.createResponse(useStream ? { type: StreamStatus.Error, data_type: 'error' } : null, 'failed', retcode, err, echo, useStream);
  }
}
export abstract class OneBotRequestToolkit {
  abstract send<T> (packet: StreamPacket<T>): Promise<void>;
}
export abstract class OneBotAction<PayloadType, ReturnDataType> {
  actionName: typeof ActionName[keyof typeof ActionName] = ActionName.Unknown;
  core: NapCatCore;
  private validate?: TypeCheck<TSchema> = undefined;
  payloadSchema?: TSchema = undefined;
  returnSchema?: TSchema = undefined;
  payloadExample?: unknown = undefined;
  returnExample?: unknown = undefined;
  actionSummary: string = '';
  actionDescription: string = '';
  actionTags: string[] = [];
  obContext: NapCatOneBot11Adapter;
  useStream: boolean = false;
  dispatch?: (task: () => Promise<void>) => void;
  errorExamples: Array<{ code: number, description: string; }> = ActionExamples.Common.errors;

  constructor (obContext: NapCatOneBot11Adapter, core: NapCatCore) {
    this.obContext = obContext;
    this.core = core;
  }

  protected async check (payload: PayloadType): Promise<BaseCheckResult> {
    if (!this.payloadSchema) return { valid: true };
    const inputError = checkIntegerInputs(this.payloadSchema, payload);
    if (inputError) return { valid: false, message: inputError };
    try {
      this.validate = TypeCompiler.Compile(this.payloadSchema);
      let data = payload;
      data = Value.Parse(this.payloadSchema, data) as PayloadType;
      if (typeof payload === 'object' && payload !== null && data !== null) {
        Object.assign(payload, data);
      }
    } catch (e: any) {
      return { valid: false, message: `Schema compilation error: ${e.message}` };
    }
    if (this.validate && !this.validate.Check(payload)) {
      const errors = [...this.validate.Errors(payload)];
      const errorMessages = errors.map(e => `Key: ${e.path.split('/').slice(1).join('.')}, Message: ${e.message}`);
      return {
        valid: false,
        message: errorMessages.length > 0 ? errorMessages.join('\n') : '未知错误',
      };
    }
    return { valid: true };
  }

  public async handle (payload: PayloadType, adaptername: string, config: NetworkAdapterConfig, req: OneBotRequestToolkit = { send: async () => { } }, echo?: unknown): Promise<OB11Return<ReturnDataType | StreamPacketBasic | null>> {
    return this.invoke(payload, echo, adaptername, config, req, 400, 200);
  }

  public async websocketHandle (payload: PayloadType, echo: unknown, adaptername: string, config: NetworkAdapterConfig, req: OneBotRequestToolkit = { send: async () => { } }): Promise<OB11Return<ReturnDataType | StreamPacketBasic | null>> {
    return this.invoke(payload, echo, adaptername, config, req, 1400, 1200);
  }

  private async invoke (payload: PayloadType, echo: unknown, adaptername: string, config: NetworkAdapterConfig, req: OneBotRequestToolkit, invalidCode: number, errorCode: number): Promise<OB11Return<ReturnDataType | StreamPacketBasic | null>> {
    try {
      const result = await this.check(payload);
      if (!result.valid) return OB11Response.error(result.message, invalidCode, echo, this.useStream);
      if (this.dispatch) {
        const snapshot = structuredClone(payload);
        this.dispatch(async () => {
          try {
            // Deferred calls have only an acknowledgement, including stream aliases.
            await this._handle(snapshot, adaptername, config, { send: async () => { } });
          } catch (error) {
            this.core.context.logger.logError(`异步动作 ${this.actionName} 失败`, actionErrorMessage(error));
          }
        });
        return OB11Response.res(null, 'async', 1, '', echo);
      }
      const resData = await this._handle(payload, adaptername, config, req);
      return OB11Response.ok(resData === undefined ? null : resData, echo, this.useStream);
    } catch (e: unknown) {
      this.core.context.logger.logError('发生错误', e);
      return OB11Response.error(actionErrorMessage(e), errorCode, echo, this.useStream);
    }
  }

  abstract _handle (payload: PayloadType, adaptername: string, config: NetworkAdapterConfig, req: OneBotRequestToolkit): Promise<ReturnDataType>;
}
