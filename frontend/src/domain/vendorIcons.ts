/**
 * 官方 AI / LLM 厂商矢量图标映射（来源：@lobehub/icons-static-svg）
 * 通过 Vite 静态资源导入打包进前端构建产物，部署到 Qoder Sites 时 100% 离线/本地静态加载，无外网图床裂图风险。
 */
import azureaiColor from '@lobehub/icons-static-svg/icons/azureai-color.svg';
import baiducloudColor from '@lobehub/icons-static-svg/icons/baiducloud-color.svg';
import bailianColor from '@lobehub/icons-static-svg/icons/bailian-color.svg';
import claudeColor from '@lobehub/icons-static-svg/icons/claude-color.svg';
import cohereColor from '@lobehub/icons-static-svg/icons/cohere-color.svg';
import deepseekColor from '@lobehub/icons-static-svg/icons/deepseek-color.svg';
import doubaoColor from '@lobehub/icons-static-svg/icons/doubao-color.svg';
import fireworksColor from '@lobehub/icons-static-svg/icons/fireworks-color.svg';
import geminiColor from '@lobehub/icons-static-svg/icons/gemini-color.svg';
import groqMono from '@lobehub/icons-static-svg/icons/groq.svg';
import hunyuanColor from '@lobehub/icons-static-svg/icons/hunyuan-color.svg';
import kimiColor from '@lobehub/icons-static-svg/icons/kimi-color.svg';
import lmstudioMono from '@lobehub/icons-static-svg/icons/lmstudio.svg';
import minimaxColor from '@lobehub/icons-static-svg/icons/minimax-color.svg';
import mistralColor from '@lobehub/icons-static-svg/icons/mistral-color.svg';
import modelscopeColor from '@lobehub/icons-static-svg/icons/modelscope-color.svg';
import nvidiaColor from '@lobehub/icons-static-svg/icons/nvidia-color.svg';
import ollamaMono from '@lobehub/icons-static-svg/icons/ollama.svg';
import openaiMono from '@lobehub/icons-static-svg/icons/openai.svg';
import openrouterColor from '@lobehub/icons-static-svg/icons/openrouter-color.svg';
import perplexityColor from '@lobehub/icons-static-svg/icons/perplexity-color.svg';
import qwenColor from '@lobehub/icons-static-svg/icons/qwen-color.svg';
import siliconcloudColor from '@lobehub/icons-static-svg/icons/siliconcloud-color.svg';
import stepfunColor from '@lobehub/icons-static-svg/icons/stepfun-color.svg';
import togetherColor from '@lobehub/icons-static-svg/icons/together-color.svg';
import vllmColor from '@lobehub/icons-static-svg/icons/vllm-color.svg';
import xaiMono from '@lobehub/icons-static-svg/icons/xai.svg';
import yiColor from '@lobehub/icons-static-svg/icons/yi-color.svg';
import zhipuColor from '@lobehub/icons-static-svg/icons/zhipu-color.svg';

export interface VendorIconAsset {
  src: string;
  /** 单色黑底 SVG 在深色主题下自动反白，保持高对比度 */
  mono?: boolean;
}

const EXACT_MAP: Record<string, VendorIconAsset> = {
  dashscope: { src: bailianColor },
  alibaba: { src: qwenColor },
  qwen: { src: qwenColor },
  deepseek: { src: deepseekColor },
  zhipu: { src: zhipuColor },
  zhipuai: { src: zhipuColor },
  moonshot: { src: kimiColor },
  moonshotai: { src: kimiColor },
  kimi: { src: kimiColor },
  ark: { src: doubaoColor },
  volcengine: { src: doubaoColor },
  doubao: { src: doubaoColor },
  hunyuan: { src: hunyuanColor },
  tencent: { src: hunyuanColor },
  qianfan: { src: baiducloudColor },
  baidu: { src: baiducloudColor },
  stepfun: { src: stepfunColor },
  minimax: { src: minimaxColor },
  lingyi: { src: yiColor },
  yi: { src: yiColor },
  siliconflow: { src: siliconcloudColor },
  siliconcloud: { src: siliconcloudColor },
  modelscope: { src: modelscopeColor },
  openai: { src: openaiMono, mono: true },
  openrouter: { src: openrouterColor },
  groq: { src: groqMono, mono: true },
  mistral: { src: mistralColor },
  xai: { src: xaiMono, mono: true },
  grok: { src: xaiMono, mono: true },
  azure: { src: azureaiColor },
  ollama: { src: ollamaMono, mono: true },
  lmstudio: { src: lmstudioMono, mono: true },
  vllm: { src: vllmColor },
  anthropic: { src: claudeColor },
  claude: { src: claudeColor },
  google: { src: geminiColor },
  gemini: { src: geminiColor },
  nvidia: { src: nvidiaColor },
  cohere: { src: cohereColor },
  perplexity: { src: perplexityColor },
  together: { src: togetherColor },
  togetherai: { src: togetherColor },
  fireworks: { src: fireworksColor },
};

export function resolveVendorIcon(vendorId: string, label = ''): VendorIconAsset | null {
  const key = vendorId.trim().toLowerCase();
  if (EXACT_MAP[key]) return EXACT_MAP[key];

  const hay = `${key} ${label.toLowerCase()}`;
  for (const [slug, asset] of Object.entries(EXACT_MAP)) {
    if (slug.length >= 3 && hay.includes(slug)) {
      return asset;
    }
  }
  return null;
}
