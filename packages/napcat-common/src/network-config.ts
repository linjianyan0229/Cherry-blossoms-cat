export interface NamedNetworkConfig {
  network: Record<string, { name: string }[]>;
}

// Names are manager keys across every transport collection, including disabled entries.
export function validateOneBotNetworkNames (config: NamedNetworkConfig): void {
  const names = new Set<string>();
  for (const entries of Object.values(config.network)) {
    for (const { name } of entries) {
      if (name === 'plugin_manager') {
        throw new Error('网络配置名称 plugin_manager 为内置插件管理器保留');
      }
      if (names.has(name)) {
        throw new Error('网络配置名称重复: ' + name);
      }
      names.add(name);
    }
  }
}
