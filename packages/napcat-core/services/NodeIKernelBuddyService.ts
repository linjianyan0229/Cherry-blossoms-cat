import { GeneralCallResult } from '@/napcat-core/services/common';
import { NodeIKernelBuddyListener } from '@/napcat-core/listeners';
import { BuddyListReqType } from '@/napcat-core/types/user';

export interface NodeIKernelBuddyService {
  // M02: corrected arities use unknown until field semantics are verified.
  // Evidence: compatibility/evidence/2026-11-29-m02-native-contracts.json.
  getBuddyListV2 (callFrom: string, reqType: BuddyListReqType): Promise<GeneralCallResult & {
    data: Array<{
      categoryId: number,
      categorySortId: number,
      categroyName: string,
      categroyMbCount: number,
      onlineCount: number,
      buddyUids: Array<string>;
    }>;
  }>;
  getBuddyListV2 (callFrom: string, isPullRefresh: boolean, reqType: BuddyListReqType): Promise<GeneralCallResult & {
    data: Array<{
      categoryId: number,
      categorySortId: number,
      categroyName: string,
      categroyMbCount: number,
      onlineCount: number,
      buddyUids: Array<string>;
    }>;
  }>;

  getBuddyListFromCache (arg1: unknown, arg2: unknown): Promise<Array<
    {
      categoryId: number, // 9999为特别关心
      categorySortId: number, // 排序方式
      categroyName: string, // 分类名
      categroyMbCount: number, // 不懂
      onlineCount: number, // 在线数目
      buddyUids: Array<string>;// Uids
    }>>;

  addKernelBuddyListener (listener: NodeIKernelBuddyListener): number;

  getAllBuddyCount (): number;

  removeKernelBuddyListener (listenerId: number): void;

  // getBuddyList(nocache: boolean): Promise<GeneralCallResult>;

  getBuddyNick (uid: number): string;

  getBuddyRemark (uid: number): string;

  setBuddyRemark (param: { uid: string, remark: string, signInfo?: unknown; }): void;

  getAvatarUrl (uid: number): string;

  isBuddy (uid: string): boolean;

  getCategoryNameWithUid (uid: number): string;

  getTargetBuddySetting (uid: number): unknown;

  getTargetBuddySettingByType (arg1: unknown, arg2: unknown, arg3: unknown): unknown;

  getBuddyReqUnreadCnt (): number;

  getBuddyReq (): Promise<GeneralCallResult>;

  delBuddyReq (uid: number): void;

  clearBuddyReqUnreadCnt (): Promise<GeneralCallResult>;

  reqToAddFriends (request: unknown): void;

  setSpacePermission (request: unknown): void;

  approvalFriendRequest (arg: {
    friendUid: string;
    reqTime: string;
    accept: boolean;
  }): Promise<void>;

  delBuddy (param: {
    friendUid: string;
    tempBlock: boolean;
    tempBothDel: boolean;
  }): Promise<unknown>;

  delBatchBuddy (uids: number[]): void;

  getSmartInfos (uid: number): unknown;

  setBuddyCategory (uid: number, category: number): void;

  setBatchBuddyCategory (uids: number[], category: number): void;

  addCategory (category: string): void;

  delCategory (category: string): void;

  renameCategory (oldCategory: string, newCategory: string): void;

  resortCategory (categorys: string[]): void;

  pullCategory (): void;

  setTop (uid: number, isTop: boolean): void;

  SetSpecialCare (uid: number, isSpecialCare: boolean): void;

  setMsgNotify (uid: number, isNotify: boolean): void;

  hasBuddyList (): boolean;

  setBlock (uid: number, isBlock: boolean): void;

  isBlocked (uid: number): boolean;

  modifyAddMeSetting (arg1: unknown, arg2: unknown): void;

  getAddMeSetting (): unknown;

  getDoubtBuddyReq (reqId: string, num: number, uk: string): Promise<GeneralCallResult>;

  getDoubtBuddyUnreadNum (): number;

  approvalDoubtBuddyReq (uid: string, str1: string, str2: string): void;

  delDoubtBuddyReq (uid: number): void;

  delAllDoubtBuddyReq (): Promise<GeneralCallResult>;

  reportDoubtBuddyReqUnread (): void;

  getBuddyRecommendContactArkJson (uid: string, phoneNumber: string): Promise<GeneralCallResult & { arkMsg: string; }>;

  checkIsBuddyAsync (uid: string): Promise<unknown>;

  areBuddies (callFrom: string, uids: string[]): unknown;

  getCategoryById (id: number): unknown;

  addCategoryV2 (name: string, buddyUids?: unknown): Promise<unknown>;

  isNull (): boolean;

  getAddFriendBlockedList (arg1: unknown, arg2: unknown): unknown;

  getAddFriendBlockedRedPoint (arg1: unknown, arg2: unknown): unknown;

  reportAddFriendBlocked (arg1: unknown, arg2: unknown, arg3: unknown): unknown;

  setWXMsgNotify (arg1: unknown, arg2: unknown, arg3: unknown): unknown;
}
