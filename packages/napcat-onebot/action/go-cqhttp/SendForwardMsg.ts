import { OB11MessageMixType } from '@/napcat-onebot/types';
import { ContextMode, ReturnDataType, SendMsgBase, SendMsgPayload, SendMsgPayloadSchema } from '@/napcat-onebot/action/msg/SendMsg';
import { ActionName } from '@/napcat-onebot/action/router';
import { Type } from '@sinclair/typebox';
import { OB11MessageMixTypeSchema } from '@/napcat-onebot/types/message';

type GoCQHTTPSendForwardMsgPayload = SendMsgPayload & { messages?: OB11MessageMixType; };

export class GoCQHTTPSendForwardMsgBase extends SendMsgBase {
  override payloadSchema = Type.Union([
    SendMsgPayloadSchema,
    Type.Object({
      ...SendMsgPayloadSchema.properties,
      message: Type.Optional(OB11MessageMixTypeSchema),
      messages: OB11MessageMixTypeSchema,
    }),
  ]);

  protected override async check (payload: GoCQHTTPSendForwardMsgPayload) {
    if (payload?.messages !== undefined) payload.message = payload.messages;
    return super.check(payload);
  }
}
export class GoCQHTTPSendForwardMsg extends GoCQHTTPSendForwardMsgBase {
  override actionName = ActionName.GoCQHTTP_SendForwardMsg;
  override actionSummary = '发送合并转发消息';
  override actionDescription = '发送合并转发消息';
  override actionTags = ['Go-CQHTTP'];
  override payloadExample = {
    group_id: '123456789',
    messages: [],
  };

  override returnExample = {
    message_id: 123456,
  };
}
export class GoCQHTTPSendPrivateForwardMsg extends GoCQHTTPSendForwardMsgBase {
  override actionName = ActionName.GoCQHTTP_SendPrivateForwardMsg;
  override actionSummary = '发送私聊合并转发消息';
  override actionTags = ['Go-CQHTTP'];
  override payloadExample = {
    user_id: '123456789',
    messages: [],
  };

  override returnExample = {
    message_id: 123456,
  };

  override async _handle (payload: GoCQHTTPSendForwardMsgPayload): Promise<ReturnDataType> {
    return this.base_handle(payload, ContextMode.Private);
  }
}

export class GoCQHTTPSendGroupForwardMsg extends GoCQHTTPSendForwardMsgBase {
  override actionName = ActionName.GoCQHTTP_SendGroupForwardMsg;
  override actionSummary = '发送群合并转发消息';
  override actionTags = ['Go-CQHTTP'];
  override payloadExample = {
    group_id: '123456789',
    messages: [],
  };

  override returnExample = {
    message_id: 123456,
  };

  override async _handle (payload: GoCQHTTPSendForwardMsgPayload): Promise<ReturnDataType> {
    return this.base_handle(payload, ContextMode.Group);
  }
}
