/** 需要外部模型（API Key）的功能在未配置时的统一降级话术 */

export function apiKeyMissingNotice(feature: string, engine = '本地规则引擎'): string {
  return `当前未配置模型 API Key：${feature}已降级为兜底模式（${engine}），结果仅供参考；前往「模型配置」绑定模型后可启用真实 AI 能力。`;
}

export function backendOfflineNotice(feature: string, engine = '本地规则引擎'): string {
  return `后端服务未连接：${feature}已降级为兜底模式（${engine}），结果仅供参考；恢复后端连接并配置模型 API Key 后可启用真实 AI 能力。`;
}

export function demoModeNotice(feature: string, engine = '本地规则引擎'): string {
  return `当前为示例模式：${feature}由${engine}兜底演示，不调用外部模型；点击顶栏指纹切到使用模式并配置模型 API Key 后可启用真实 AI 能力。`;
}

export function degradedFeatureNotice(feature: string, engine: string, demoMode: boolean): string {
  return demoMode ? demoModeNotice(feature, engine) : apiKeyMissingNotice(feature, engine);
}
