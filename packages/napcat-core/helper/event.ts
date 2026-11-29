import { NodeIQQNTWrapperSession } from '@/napcat-core/wrapper';
import { randomUUID } from 'crypto';
import { ListenerNamingMapping, ServiceNamingMapping } from '@/napcat-core/index';

interface InternalMapKey {
  func: (...arg: any[]) => any;
  checker: ((...args: any[]) => boolean) | undefined;
  reject: (error: unknown) => void;
}

type EnsureFunc<T> = T extends (...args: any) => any ? T : never;

type FuncKeys<T> = Extract<
  {
    [K in keyof T]: EnsureFunc<T[K]> extends never ? never : K;
  }[keyof T],
  string
>;

export type ListenerClassBase = Record<string, string>;

export class NTEventWrapper {
  private readonly WrapperSession: NodeIQQNTWrapperSession | undefined; // WrapperSession
  private readonly listenerManager: Map<string, ListenerClassBase> = new Map<string, ListenerClassBase>(); // ListenerName-Unique -> Listener实例
  private readonly EventTask = new Map<string, Map<string, Map<string, InternalMapKey>>>(); // ListenerMainName -> ListenerSubName -> uuid -> task

  constructor (
    wrapperSession: NodeIQQNTWrapperSession
  ) {
    this.WrapperSession = wrapperSession;
  }

  createProxyDispatch (ListenerMainName: string) {
    const dispatcherListenerFunc = this.dispatcherListener.bind(this);
    return new Proxy(
      {},
      {
        get (target: any, prop: any, receiver: any) {
          if (typeof target[prop] === 'undefined') {
            // 如果方法不存在，返回一个函数，这个函数调用existentMethod
            return (...args: any[]) => {
              dispatcherListenerFunc(ListenerMainName, prop, ...args).then();
            };
          }
          // 如果方法存在，正常返回
          return Reflect.get(target, prop, receiver);
        },
      }
    );
  }

  createEventFunction<
    Service extends keyof ServiceNamingMapping,
    ServiceMethod extends FuncKeys<ServiceNamingMapping[Service]>,
    T extends (...args: any) => any = EnsureFunc<ServiceNamingMapping[Service][ServiceMethod]>
  >(eventName: `${Service}/${ServiceMethod}`): T | undefined {
    const eventNameArr = eventName.split('/');
    type eventType = {
      [key: string]: () => { [key: string]: (...params: Parameters<T>) => Promise<ReturnType<T>>; };
    };
    if (eventNameArr.length > 1) {
      const serviceName = 'get' + (eventNameArr[0]?.replace('NodeIKernel', '') ?? '');
      const eventName = eventNameArr[1];
      const services = (this.WrapperSession as unknown as eventType)[serviceName]?.();
      if (!services || !eventName) {
        return undefined;
      }
      let event = services[eventName];

      // 重新绑定this
      event = event?.bind(services);
      if (event) {
        return event as T;
      }
      return undefined;
    }
    return undefined;
  }

  createListenerFunction<T> (listenerMainName: string, uniqueCode: string = ''): T {
    const existListener = this.listenerManager.get(listenerMainName + uniqueCode);
    if (!existListener) {
      const Listener = this.createProxyDispatch(listenerMainName);
      const ServiceSubName = /^NodeIKernel(.*?)Listener$/.exec(listenerMainName)![1];
      const Service = `NodeIKernel${ServiceSubName}Service/addKernel${ServiceSubName}Listener`;

      // @ts-ignore
      this.createEventFunction(Service)(Listener as T);
      this.listenerManager.set(listenerMainName + uniqueCode, Listener);
      return Listener as T;
    }
    return existListener as T;
  }

  // 统一回调清理事件
  async dispatcherListener (ListenerMainName: string, ListenerSubName: string, ...args: any[]) {
    const tasks = this.EventTask.get(ListenerMainName)?.get(ListenerSubName);
    // A callback may register another wait. That wait must not consume this event.
    for (const [id, task] of [...(tasks?.entries() ?? [])]) {
      if (tasks?.get(id) !== task) continue;
      try {
        if (!task.checker || task.checker(...args)) {
          task.func(...args);
        }
      } catch (error) {
        task.reject(error);
      }
    }
  }

  private waitForEvent<EventRet, ListenerArgs extends any[]> (
    listenerAndMethod: string,
    checkerListener: (...args: ListenerArgs) => boolean,
    waitTimes: number,
    timeout: number,
    invoke: () => EventRet | PromiseLike<EventRet>,
    checkerEvent: (result: EventRet) => boolean,
    description: string
  ): Promise<[EventRet, ...ListenerArgs]> {
    if (!Number.isInteger(waitTimes) || waitTimes < 1 || !Number.isFinite(timeout) || timeout < 0) {
      return Promise.reject(new RangeError('NTEvent requires a positive callback count and a non-negative finite timeout'));
    }
    const [main = '', sub = ''] = listenerAndMethod.split('/');
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      let settled = false;
      let complete = 0;
      let serviceReady = false;
      let result: EventRet;
      let listenerArgs: ListenerArgs;
      const detach = () => {
        const methods = this.EventTask.get(main);
        const tasks = methods?.get(sub);
        tasks?.delete(id);
        if (tasks?.size === 0) methods?.delete(sub);
        if (methods?.size === 0) this.EventTask.delete(main);
      };
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        detach();
        reject(error);
      };
      const finish = () => {
        if (settled || !serviceReady || complete < waitTimes) return;
        settled = true;
        clearTimeout(timer);
        detach();
        resolve([result, ...listenerArgs]);
      };
      const timer = setTimeout(() => fail(new Error(`Timeout: ${description} ListenerName:${listenerAndMethod} timeout (${complete}/${waitTimes} callbacks)`)), timeout);
      const task: InternalMapKey = {
        checker: checkerListener,
        reject: fail,
        func: (...args: ListenerArgs) => {
          if (settled || complete >= waitTimes) return;
          listenerArgs = args;
          complete++;
          if (complete >= waitTimes) detach();
          finish();
        },
      };
      if (!this.EventTask.has(main)) this.EventTask.set(main, new Map());
      if (!this.EventTask.get(main)!.has(sub)) this.EventTask.get(main)!.set(sub, new Map());
      this.EventTask.get(main)!.get(sub)!.set(id, task);
      try {
        this.createListenerFunction(main);
        if (settled) return;
        // Promise.resolve also handles native thenables and cross-realm promises.
        Promise.resolve(invoke()).then((value) => {
          if (settled) return;
          try {
            if (!checkerEvent(value)) throw new Error(`EventChecker Failed: ${description} ListenerName:${listenerAndMethod}`);
            result = value;
            serviceReady = true;
            finish();
          } catch (error) {
            fail(error);
          }
        }, fail);
      } catch (error) {
        fail(error);
      }
    });
  }

  async callNoListenerEvent<
    Service extends keyof ServiceNamingMapping,
    ServiceMethod extends FuncKeys<ServiceNamingMapping[Service]>,
    EventType extends (...args: any) => any = EnsureFunc<ServiceNamingMapping[Service][ServiceMethod]>
  >(
    serviceAndMethod: `${Service}/${ServiceMethod}`,
    ...args: Parameters<EventType>
  ): Promise<Awaited<ReturnType<EventType>>> {
    return (this.createEventFunction(serviceAndMethod))!(...args);
  }

  async registerListen<
    Listener extends keyof ListenerNamingMapping,
    ListenerMethod extends FuncKeys<ListenerNamingMapping[Listener]>,
    ListenerType extends (...args: any) => any = EnsureFunc<ListenerNamingMapping[Listener][ListenerMethod]>
  >(
    listenerAndMethod: `${Listener}/${ListenerMethod}`,
    checker: (...args: Parameters<ListenerType>) => boolean,
    waitTimes = 1,
    timeout = 5000
  ) {
    const [, ...args] = await this.waitForEvent<undefined, Parameters<ListenerType>>(
      listenerAndMethod, checker, waitTimes, timeout, () => undefined, () => true, 'NTEvent registerListen'
    );
    return args;
  }

  async callNormalEventV2<
    Service extends keyof ServiceNamingMapping,
    ServiceMethod extends FuncKeys<ServiceNamingMapping[Service]>,
    Listener extends keyof ListenerNamingMapping,
    ListenerMethod extends FuncKeys<ListenerNamingMapping[Listener]>,
    EventType extends (...args: any) => any = EnsureFunc<ServiceNamingMapping[Service][ServiceMethod]>,
    ListenerType extends (...args: any) => any = EnsureFunc<ListenerNamingMapping[Listener][ListenerMethod]>
  >(
    serviceAndMethod: `${Service}/${ServiceMethod}`,
    listenerAndMethod: `${Listener}/${ListenerMethod}`,
    args: Parameters<EventType>,
    checkerEvent: (ret: Awaited<ReturnType<EventType>>) => boolean = () => true,
    checkerListener: (...args: Parameters<ListenerType>) => boolean = () => true,
    callbackTimesToWait = 1,
    timeout = 5000
  ) {
    return this.waitForEvent<Awaited<ReturnType<EventType>>, Parameters<ListenerType>>(
      listenerAndMethod, checkerListener, callbackTimesToWait, timeout,
      () => {
        const event = this.createEventFunction<Service, ServiceMethod, EventType>(serviceAndMethod);
        if (!event) throw new Error(`NTEvent method unavailable: ${serviceAndMethod}`);
        return event(...args);
      },
      checkerEvent, `NTEvent serviceAndMethod:${serviceAndMethod}`
    );
  }
}
