import { OB11BaseMetaEvent } from './OB11BaseMetaEvent';
import { NapCatCore } from 'napcat-core';
import { getOneBotStatus } from '@/napcat-onebot/helper/status';

interface HeartbeatStatus {
  online: boolean,
  good: boolean
}

export class OB11HeartbeatEvent extends OB11BaseMetaEvent {
  meta_event_type = 'heartbeat';
  status: HeartbeatStatus;
  interval: number;

  public constructor (core: NapCatCore, interval: number, isOnline = getOneBotStatus(core).online, isGood = true) {
    super(core);
    this.interval = interval;
    this.status = {
      online: isOnline,
      good: isGood,
    };
  }
}
