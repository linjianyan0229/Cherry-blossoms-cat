import crypto from 'crypto';
import { Peer } from './types';
export class LimitedHashTable<K, V> {
  private readonly keyToValue: Map<K, V> = new Map();
  private readonly valueToKey: Map<V, K> = new Map();
  private maxSize: number;

  constructor (maxSize: number) {
    this.validateSize(maxSize);
    this.maxSize = maxSize;
  }

  resize (count: number) {
    this.validateSize(count);
    this.maxSize = count;
    this.evict();
  }

  private validateSize (count: number) {
    if (!Number.isSafeInteger(count) || count < 0) throw new RangeError('Invalid message cache size');
  }

  set (key: K, value: V): void {
    // Remove both old associations before updating this one-to-one mapping.
    this.deleteByKey(key);
    this.deleteByValue(value);
    this.keyToValue.set(key, value);
    this.valueToKey.set(value, key);
    this.evict();
  }

  private evict () {
    while (this.keyToValue.size > this.maxSize) {
      const oldest = this.keyToValue.keys().next();
      if (oldest.done) break;
      this.deleteByKey(oldest.value);
    }
  }

  getValue (key: K): V | undefined {
    return this.keyToValue.get(key);
  }

  getKey (value: V): K | undefined {
    return this.valueToKey.get(value);
  }

  deleteByValue (value: V): void {
    const key = this.valueToKey.get(value);
    if (this.valueToKey.has(value)) {
      this.keyToValue.delete(key as K);
      this.valueToKey.delete(value);
    }
  }

  deleteByKey (key: K): void {
    const value = this.keyToValue.get(key);
    if (this.keyToValue.has(key)) {
      this.keyToValue.delete(key);
      this.valueToKey.delete(value as V);
    }
  }

  getKeyList (): K[] {
    return Array.from(this.keyToValue.keys());
  }

  // 获取最近刚写入的几个值
  getHeads (size: number): { key: K; value: V; }[] | undefined {
    if (!Number.isFinite(size) || size <= 0) return [];
    const keyList = this.getKeyList();
    if (keyList.length === 0) {
      return undefined;
    }
    const result: { key: K; value: V; }[] = [];
    const listSize = Math.min(Math.floor(size), keyList.length);
    for (let i = 0; i < listSize; i++) {
      const key = keyList[keyList.length - 1 - i];
      if (key !== undefined) {
        result.push({ key, value: this.keyToValue.get(key)! });
      }
    }
    return result;
  }
}

export class MessageUniqueWrapper {
  private readonly msgDataMap: LimitedHashTable<string, number>;

  constructor (maxMap: number = 5000) {
    this.msgDataMap = new LimitedHashTable<string, number>(maxMap);
  }

  getRecentMsgIds (Peer: Peer, size: number): string[] {
    if (!Number.isFinite(size) || size <= 0) return [];
    const heads = this.msgDataMap.getHeads(this.msgDataMap.getKeyList().length) ?? [];
    const data = heads.map((t) => this.getMsgIdAndPeerByShortId(t.value));
    const ret = data.filter((t) => t?.Peer.chatType === Peer.chatType && t?.Peer.peerUid === Peer.peerUid);
    return ret.slice(0, Math.floor(size)).map((t) => t!.MsgId);
  }

  createUniqueMsgId (peer: Peer, msgId: string) {
    const key = `${msgId}|${peer.chatType}|${peer.peerUid}`;
    const existing = this.msgDataMap.getValue(key);
    if (existing !== undefined) {
      this.msgDataMap.set(key, existing);
      return existing;
    }
    const hash = crypto.createHash('md5').update(key).digest();
    // Preserve existing hashes unless occupied; zero is reserved by API callers.
    const first = (hash.readUInt32BE(0) & 0x7fffffff) || 1;
    let shortId = first;
    while (this.msgDataMap.getKey(shortId) !== undefined) {
      shortId = shortId === 0x7fffffff ? 1 : shortId + 1;
      if (shortId === first) throw new Error('Message ID space exhausted');
    }
    this.msgDataMap.set(key, shortId);
    return shortId;
  }

  getMsgIdAndPeerByShortId (shortId: number): { MsgId: string; Peer: Peer; } | undefined {
    const data = this.msgDataMap.getKey(shortId);
    if (data) {
      const [msgId, chatTypeStr, peerUid] = data.split('|');
      const peer: Peer = {
        chatType: parseInt(chatTypeStr ?? '0'),
        peerUid: peerUid ?? '',
        guildId: '',
      };
      return { MsgId: msgId ?? '0', Peer: peer };
    }
    return undefined;
  }

  getShortIdByMsgId (msgId: string): number | undefined {
    // A raw ID without its peer must never resolve to a different conversation.
    // Use the bounded canonical map so updates/evictions cannot leave stale aliases.
    const matches = this.msgDataMap.getKeyList().filter(key => key.startsWith(`${msgId}|`));
    return matches.length === 1 ? this.msgDataMap.getValue(matches[0]!) : undefined;
  }

  getPeerByMsgId (msgId: string) {
    const shortId = this.getShortIdByMsgId(msgId);
    if (shortId === undefined) return undefined;
    return this.getMsgIdAndPeerByShortId(shortId);
  }

  resize (maxSize: number): void {
    this.msgDataMap.resize(maxSize);
  }

  isShortId (message_id: string): boolean {
    const num = Number(message_id);
    // 判断是否是整数并且在 INT32 的范围内
    return Number.isInteger(num) && num >= -2147483648 && num <= 2147483647;
  }
}

export const MessageUnique: MessageUniqueWrapper = new MessageUniqueWrapper();
