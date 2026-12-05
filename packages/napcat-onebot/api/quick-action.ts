import type {
  NapCatOneBot11Adapter,
  OB11Message,
  OB11MessageAt,
  OB11MessageData,
  OB11MessageReply,
  QuickAction,
  QuickActionEvent,
  QuickActionFriendRequest,
  QuickActionGroupMessage,
  QuickActionGroupRequest,
} from '@/napcat-onebot/index';
import { ChatType, NTGroupRequestOperateTypes, type NapCatCore, type Peer } from 'napcat-core';
import type { OB11FriendRequestEvent } from '@/napcat-onebot/event/request/OB11FriendRequest';
import type { OB11GroupRequestEvent } from '@/napcat-onebot/event/request/OB11GroupRequest';

import { ContextMode, createContext, normalize } from '@/napcat-onebot/action/msg/SendMsg';
import { isNull } from 'napcat-common/src/helper';
import { MessageUnique } from 'napcat-common/src/message-unique';
import { assertNativeSuccess } from '@/napcat-onebot/action/contract';
import DeleteMsg from '@/napcat-onebot/action/msg/DeleteMsg';
import SetGroupKick from '@/napcat-onebot/action/group/SetGroupKick';
import SetGroupBan from '@/napcat-onebot/action/group/SetGroupBan';

export class OneBotQuickActionApi {
  obContext: NapCatOneBot11Adapter;
  core: NapCatCore;
  constructor (obContext: NapCatOneBot11Adapter, core: NapCatCore) {
    this.obContext = obContext;
    this.core = core;
  }

  async handleQuickOperation (eventContext: QuickActionEvent, quickAction: QuickAction) {
    if (eventContext.post_type === 'message') {
      await this.handleMsg(eventContext as OB11Message, quickAction);
    }
    if (eventContext.post_type === 'request') {
      const friendRequest = eventContext as unknown as OB11FriendRequestEvent;
      const groupRequest = eventContext as unknown as OB11GroupRequestEvent;
      if ((friendRequest).request_type === 'friend') {
        await this.handleFriendRequest(friendRequest, quickAction);
      } else if (groupRequest.request_type === 'group') {
        await this.handleGroupRequest(groupRequest, quickAction);
      }
    }
  }

  async handleMsg (msg: OB11Message, quickAction: QuickAction) {
    const reply = quickAction.reply;
    const groupAction = quickAction as QuickActionGroupMessage;
    const duration = groupAction.ban_duration ?? 1800;
    if (msg.message_type === 'group' && groupAction.ban) {
      if (!Number.isSafeInteger(duration) || duration < 0) throw new Error('ban_duration must be a nonnegative integer');
      if (msg.anonymous) throw new Error('Anonymous group bans are not supported');
    }

    if (reply) {
      const peerContextMode = msg.message_type === 'private' ? ContextMode.Private : ContextMode.Group;
      const peer: Peer = await createContext(this.core, {
        group_id: msg.group_id?.toString(),
        user_id: msg.user_id?.toString(),
      }, peerContextMode);

      // let group: Group | undefined;
      let replyMessage: OB11MessageData[] = [];

      if (msg.message_type === 'group') {
        // group = await core.apis.GroupApi.getGroup(msg.group_id!.toString());
        replyMessage.push({
          type: 'reply',
          data: {
            id: msg.message_id.toString(),
          },
        } as OB11MessageReply);
        if (groupAction.at_sender !== false && !msg.anonymous) {
          replyMessage.push({
            type: 'at',
            data: {
              qq: msg.user_id.toString(),
            },
          } as OB11MessageAt);
        }
      }
      replyMessage = replyMessage.concat(normalize(reply, quickAction.auto_escape));
      const {
        sendElements,
        deleteAfterSentFiles,
      } = await this.obContext.apis.MsgApi.createSendElements(replyMessage, peer);
      await this.obContext.apis.MsgApi.sendMsgWithOb11UniqueId(peer, sendElements, deleteAfterSentFiles);
    }

    if (msg.message_type === 'group') {
      const group_id = msg.group_id?.toString();
      if (!group_id) throw new Error('Missing group_id');
      const user_id = msg.user_id.toString();
      if (groupAction.delete) {
        const target = MessageUnique.getMsgIdAndPeerByShortId(msg.message_id);
        if (!target || target.Peer.chatType !== ChatType.KCHATTYPEGROUP || target.Peer.peerUid !== group_id) {
          throw new Error('Message does not belong to the quick operation group');
        }
        await new DeleteMsg(this.obContext, this.core)._handle({ message_id: msg.message_id });
      }
      // Ban before kick so a combined operation still targets an existing member.
      if (groupAction.ban) {
        await new SetGroupBan(this.obContext, this.core)._handle({ group_id, user_id, duration });
      }
      if (groupAction.kick && !msg.anonymous) {
        await new SetGroupKick(this.obContext, this.core)._handle({ group_id, user_id, reject_add_request: false });
      }
    }
  }

  async findNotify (flag: string) {
    let notify = (await this.core.apis.GroupApi.getSingleScreenNotifies(false, 100)).find(e => e.seq === flag);
    if (!notify) {
      notify = (await this.core.apis.GroupApi.getSingleScreenNotifies(true, 100)).find(e => e.seq === flag);
      return { doubt: true, notify };
    }
    return { doubt: false, notify };
  }

  async handleGroupRequest (request: OB11GroupRequestEvent, quickAction: QuickActionGroupRequest) {
    if (isNull(quickAction.approve)) return;
    const invite_notify = this.obContext.apis.MsgApi.notifyGroupInvite.get(request.flag);
    const { doubt, notify } = invite_notify ? { doubt: false, notify: invite_notify } : await this.findNotify(request.flag);

    if (!notify) throw new Error('No such group request');
    assertNativeSuccess(await this.core.apis.GroupApi.handleGroupRequest(
      doubt,
      notify,
      quickAction.approve ? NTGroupRequestOperateTypes.KAGREE : NTGroupRequestOperateTypes.KREFUSE,
      quickAction.reason
    ), 'handleGroupRequest');
  }

  async handleFriendRequest (request: OB11FriendRequestEvent, quickAction: QuickActionFriendRequest) {
    if (isNull(quickAction.approve)) return;
    const notify = (await this.core.apis.FriendApi.getBuddyReq()).buddyReqs.find(e => e.reqTime === request.flag.toString());
    if (!notify) throw new Error('No such friend request');
    assertNativeSuccess(await this.core.apis.FriendApi.handleFriendRequest(notify, !!quickAction.approve), 'handleFriendRequest');
    if (quickAction.approve && quickAction.remark !== undefined) {
      assertNativeSuccess(await this.core.apis.FriendApi.setBuddyRemark(notify.friendUid, quickAction.remark), 'setBuddyRemark');
    }
  }
}
