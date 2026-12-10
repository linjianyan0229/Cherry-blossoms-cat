import type { NapCatCore } from 'napcat-core';

export function getOneBotStatus (core: NapCatCore) {
  return { online: core.selfInfo.online === true, good: true };
}
