import { ConfigBase } from 'napcat-core/helper/config-base';
import type { NapCatCore } from 'napcat-core';
import { OneBotConfig } from './config';
import { TSchema } from '@sinclair/typebox';
import { validateOneBotNetworkNames } from 'napcat-common/src/network-config';

export * from './config';

export class OB11ConfigLoader extends ConfigBase<OneBotConfig> {
  protected override validateConfig (data: OneBotConfig): void {
    validateOneBotNetworkNames(data);
  }

  constructor (core: NapCatCore, configPath: string, schema: TSchema) {
    super('onebot11', core, configPath, schema);
  }
}
