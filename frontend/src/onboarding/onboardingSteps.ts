import { NavTab } from '../types';

export interface OnboardingStep {
  id: string;
  /** 目标所在 Tab；与当前 Tab 不一致时会先切换过去 */
  tab?: NavTab;
  /** 目标选择器；缺省或找不到时展示居中的纯文字卡片 */
  target?: string;
  title: string;
  body: string;
  /** 悬浮卡相对目标的方向偏好 */
  placement?: 'top' | 'bottom' | 'left' | 'right';
  /** 在目标旁额外渲染指向箭头（目前用于分割线调宽） */
  annotate?: 'splitter';
  final?: boolean;
}

/**
 * 新手引导步骤：保持短小，每步只讲一个动作，避免用户中途失去耐心。
 * 运行在示例模式下（数据更完整），结束时再切回使用模式开始真实编辑。
 */
export const ONBOARDING_STEPS: OnboardingStep[] = [
  {
    id: 'welcome',
    title: '欢迎使用 Vernier',
    body: '花一分钟走完从简历到面试的主链路。当前是示例模式，数据可以放心点；随时可以右上角跳过。',
    final: false,
  },
  {
    id: 'persona',
    tab: 'resume',
    target: '[data-tour="persona"]',
    placement: 'bottom',
    title: '先立好求职画像',
    body: '在这里设置目标岗位与实习阶段。后续的简历诊断和模拟面试都会按这份画像对齐。',
  },
  {
    id: 'resume-library',
    tab: 'resume',
    target: '[data-tour="resume-library"]',
    placement: 'right',
    title: '左侧是简历库',
    body: '圆环里可以并存多份简历，按岗位分别维护；现在是示例数据，切到使用模式后就是你的简历。',
  },
  {
    id: 'resume-canvas',
    tab: 'resume',
    target: '[data-tour="resume-canvas"]',
    placement: 'top',
    title: '编辑 · 预览 · 诊断三栏联动',
    body: '左边结构化修改，中间实时看到排版效果，右边逐条查看诊断建议，改完立刻能核对。',
  },
  {
    id: 'canvas-resize',
    tab: 'resume',
    target: '[data-tour="canvas-splitter"]',
    placement: 'top',
    annotate: 'splitter',
    title: '三栏宽窄，按手感来',
    body: '拖动高亮的分割线即可调整三栏比例，双击它一键均分；不常看的模块也可以先收起，把空间留给正在改的部分。',
  },
  {
    id: 'resume-style',
    tab: 'resume',
    target: '[data-tour="resume-style"]',
    placement: 'bottom',
    title: '模板与纸面，随手切换',
    body: '预览栏右上角的模板按钮内置 5 套版式（大厂 ATS、国内校招、现代网格等）；再配合「标准/紧凑」密度与「白纸 A4」纸面，投递前切到白纸更接近打印效果。',
  },
  {
    id: 'analyze',
    tab: 'resume',
    target: '[data-tour="analyze"]',
    placement: 'bottom',
    title: '选定目标就一键分析',
    body: '选中目标 JD 后点「重新分析」，系统会按岗位要求给出可采纳的逐条修改建议。',
  },
  {
    id: 'copilot',
    tab: 'resume',
    target: '[data-tour="copilot"]',
    placement: 'left',
    title: '随时呼出的 AI 助手',
    body: '右侧能量舱里的伴学助手能帮你改简历、查知识、串流程，也能在这里重温本引导。',
  },
  {
    id: 'knowledge',
    tab: 'knowledge',
    target: '[data-tour="knowledge-tabs"]',
    placement: 'bottom',
    title: '知识资产是弹药库',
    body: '这里集中管理模范简历、面经策略、八股切片与目标 JD，简历分析和模拟面试都从这里取材。',
  },
  {
    id: 'interview',
    tab: 'interview',
    target: '[data-tour="interview-modes"]',
    placement: 'bottom',
    title: '简历就绪就来模拟面试',
    body: '实战模式还原真实考场；练习模式允许逐步提示，适合第一次完整走一遍。',
  },
  {
    id: 'review',
    tab: 'evaluation',
    target: '[data-tour="review"]',
    placement: 'bottom',
    title: '交卷后逐题复盘批改',
    body: '每道题都会给分并溯源到原题与知识点，错因一眼看清，不用自己猜哪里扣了分。',
  },
  {
    id: 'mistakes',
    tab: 'mistakes',
    target: '[data-tour="mistakes"]',
    placement: 'bottom',
    title: '错题本自动沉淀薄弱项',
    body: '复盘时勾选的题目会落到这里，用「待攻克」筛出来重点复习，直到标记掌握。',
  },
  {
    id: 'fingerprint',
    tab: 'resume',
    target: '[data-tour="fingerprint"]',
    placement: 'bottom',
    title: '示例与真实记录一键切换',
    body: '右上角这枚指纹就是数据面开关：此刻是示例模式（暗态），点一下切到你的使用记录；亮起后再点一次回到示例，两边互不干扰。',
  },
  {
    id: 'finish',
    title: '指引完成',
    body: '你已经完成指引，开始配置模型，编辑你的第一份简历吧。',
    final: true,
  },
];
