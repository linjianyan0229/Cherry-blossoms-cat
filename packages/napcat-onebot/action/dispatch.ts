import type { OneBotAction } from './OneBotAction';

export function createRateLimitedDispatcher (getInterval: () => number) {
  let tail = Promise.resolve();
  let lastStarted: number | undefined;
  return (task: () => Promise<void>) => {
    tail = tail.then(async () => {
      const interval = getInterval();
      const delay = lastStarted === undefined ? 0 : Math.max(0, lastStarted + interval - Date.now());
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
      lastStarted = Date.now();
      await task();
    });
  };
}

export function deferredAction<T extends OneBotAction<any, any>> (action: T, dispatch: (task: () => Promise<void>) => void): T {
  // Inherit metadata and overrides without mutating the synchronous action.
  const alias: T = Object.create(action);
  alias.dispatch = dispatch;
  alias.useStream = false;
  return alias;
}
