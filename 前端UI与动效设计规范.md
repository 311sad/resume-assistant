# OfferSpec 前端 UI 与动效设计规范

> **设计定位**：精密全息工作台（Precision Holographic Workbench）  
> **主题基底**：Dusk 深色冷灰基底 + Periwinkle 靛紫 / Orchid 兰紫微光信号 + 极坐标同心几何语言  
> **核心理念**：克制发光、几何秩序、空间不挤压、让布局本身发挥解释作用。

---

## 一、 核心设计原则

1. **让布局与动效说话，拒绝冗余文案**：
   - 不在页面内堆砌“使用说明”“小贴士”“请点击这里”等辅助解释标签。
   - 用**空间关系、微光焦点、陀螺仪圆点、激光连线与即时反馈**表达状态与归属。
2. **主画布 `100%` 宽度神圣不可侵犯**：
   - 左右边缘高频工具（左侧多简历库、右侧 AI 伴学助手）一律采用**贴边半圆触发 + 悬浮玻璃舱展开**，默认状态下绝不挤压主画布宽度，避免切换工具导致三栏频繁重排抖动。
3. **几何同源性（圆弧配正圆，直角配平铺）**：
   - **禁止**把水平直角大卡片硬塞进大曲率圆弧容器内（会产生尖角切边与错位感）。
   - 圆弧轨道上只放各向同性的**正圆形节点**，长方形富信息卡片仅在悬停节点时在圆弧外侧以**激光连接束 + 切线扇出**浮现。
4. **发光克制与性能底线**：
   - 所有发光边框与环境微光透明度严格控制在 `0.10 ~ 0.38`（仅交互激活瞬间可达 `0.65+`），避免干扰长文本简历阅读。
   - 动效优先使用 `transform`、`opacity`、`stroke-dashoffset` 等合成层属性，禁止在高频滚动/拖拽中触发布局重排（Reflow）。
   - 所有动效必须纳入 `@media (prefers-reduced-motion: reduce)` 降级清零清单。

---

## 二、 色彩与材质令牌（Design Tokens）

所有视觉变量统一维护于 `frontend/src/styles/tokens.css`，**严禁在业务组件中散写硬编码 Hex 颜色**（除特殊 SVG 渐变外）。

### 1. 深色纸面层级（OKLCH 统一色相 `268`）

| Token | 值 | 适用场景 |
| --- | --- | --- |
| `--color-paper-deep` | `oklch(14.5% 0.014 268)` | 底层画布、顶栏底槽、仪表盘底座 |
| `--color-paper` | `oklch(17.5% 0.014 268)` | 标准编辑与分析面板底色（支持 `0.84` 半透明透出底层环境光） |
| `--color-paper-doc` | `oklch(19% 0.015 268)` | 简历正文预览纸面、模范文档阅读面 |
| `--color-paper-2` | `oklch(21% 0.016 268)` | 卡片表面、胶囊按钮、表单输入底 |
| `--color-paper-3` | `oklch(24.5% 0.017 268)` | 悬停态表面、高亮分段滑块 |

### 2. 语义信号色（Signal Colors）

| 语义角色 | 主色 Token | 用途规范 |
| --- | --- | --- |
| **主交互 / 简历工作台** | `--color-accent` (`oklch(77% 0.10 274)`) / `--color-accent-hi` | 左侧简历星轨、焦点陀螺仪、激光分割线、主按钮 |
| **AI 伴学 / 右侧能量舱** | Orchid 兰紫系 (`hue 304`) | 右侧镜像半圆触发器、悬浮 AI 舱边框、呼吸星芒核 |
| **成功 / 命中 / 采纳** | `--color-success` (`oklch(79% 0.095 160)`) | JD 覆盖高分圆环、采纳建议全息闪烁、新增 Diff |
| **警示 / 风险 / 考场锁** | `--color-accent-2` (`hue 62`) | 拷打高风险计数、缺失关键词、`[待补充真实数值]`、实战考场锁定态 |
| **危险 / 删除** | `--color-error` (`oklch(78% 0.10 22)`) | 删除操作悬停反馈、删除行 Diff |

### 3. 全局底层环境微光映射（Ambient Mesh Backdrop）

在 `.app-shell` 底层（`z-index: 0; pointer-events: none`）铺设两枚高斯模糊径向光球（`filter: blur(88px)`），随 `data-active-tab` 与 `data-strict-exam` 平滑迁移色温与位置（`760ms cubic-bezier(0.22, 1, 0.36, 1)`）：

| 页面 Tab | 主光球色相与方向 | 视觉氛围 |
| --- | --- | --- |
| `resume`（简历工作台） | 靛紫（`hue 274`）偏左中 | 与左侧星轨简历库呼应 |
| `knowledge`（知识资产） | 青蓝（`hue 214`）偏中上 | 冷静沉淀的知识档案库 |
| `interview`（模拟面试） | 琥珀金（`hue 74`）偏顶中；实战锁定态加深并叠加警示红 | 聚焦考场临场感 |
| `evaluation`（复盘批改） | 翠绿（`hue 162`）+ 靛蓝 | 理性复盘与成长闭环 |
| `mistakes`（错题本） | 玫紫（`hue 340`）偏中左 | 靶向查漏补缺 |

---

## 三、 排版与层级规范（Typography & Elevation）

### 1. 字体系统
- **标题 / 展示**：`--font-display`（`Wix Madefor Display` + 中文无衬线回退），字距 `--tracking-display: -0.022em`。
- **正文**：`--font-body`，正文字号 `--text-md` (`0.9375rem`)，行高 `1.55`。
- **数字 / 版本 / 指标**：统一使用 `--font-mono` 并开启 `font-variant-numeric: tabular-nums`（等宽数字防止分值更新时抖动）。

### 2. Z-Index 严格分层
禁止随意写 `z-index: 9999`，必须遵循 `tokens.css` 阶梯：
- `0`：`.ambient-mesh` 全局底层环境微光
- `--z-base (1)`：`.body-grid` 主工作区画布
- `--z-raised (10)`：画布磁吸激光分割线、面板内部全息扫描线
- `--z-dropdown (100)`：模块管理浮层、顶栏下拉菜单
- `--z-sticky (200)`：左侧三层同心星轨简历库、右侧镜像 AI 能量舱
- `--z-sticky-nav (300)`：顶部毛玻璃导航栏 `.topbar`
- `--z-modal (400)`：模型配置弹窗、多模态导入弹窗

---

## 四、 核心组件与交互规范（Component Patterns）

### 1. 左右镜像边缘半圆触发器（Edge Semicircle Triggers）
- **尺寸绝对镜像**：
  - 左侧简历库（`.arc-dock-trigger`）：`34px × 68px`，`border-radius: 0 68px 68px 0`，贴 `left: 0; top: 50%`。
  - 右侧 AI 助手（`.copilot-arc-trigger`）：`34px × 68px`，`border-radius: 68px 0 0 68px`，贴 `right: 0; top: 50%`。
- **交互规范**：
  - 悬停半圆时宽度由 `34px → 40px` 呼吸外探并展开主体；
  - 离开触发器或跨越间隙时必须提供 `130ms ~ 220ms` 延迟关闭容差，杜绝鼠标微微抖动导致抽屉闪退。
  - 若组件包含输入框（如重命名简历、AI 助手输入），输入框获得焦点时必须锁定抽屉常开。

### 2. 三层同心圆轨抽屉（Three-Ring Concentric Orbit）
用于需要“中心新建 + 周边快速切换多实例”的场景（当前落地于多简历库）：
- **几何原点统一**：底座半圆（`R = 204px`）、第三圈外轨（`R = 148px`）、第二圈卫星轨（`R = 88px`）与第一圈中心半圆（`R = 44px`）严格共享唯一圆心 `(x = 0, y = 210px)`。
- **三层职责**：
  1. **第一圈（圆心）**：纯粹右半圆 + 几何 `+`（无文字，无弹出卡片），悬停旋转 `90°` 并发射引力脉冲波。
  2. **第二圈（内轨 `R = 88px`）**：平时隐藏；仅悬停 `+` 时沿 `±28°` 对称弹出「新建」「导入」两颗直径 `46px` 卫星圆。
  3. **第三圈（外轨 `R = 148px`）**：极坐标排列所有条目正圆节点（间距 `26°`，超出 `±84°` 隐藏）。**平时保持正常亮度**，仅在悬停 `+`（进入第二圈操作态）时暗化至 `opacity: 0.22` 让位焦点。
- **悬停长方形详情卡**：仅在悬停第三圈具体条目圆时，以 `atan2` 动态计算倾斜角发射激光束（`.arc-laser-connector`），并在半圆外侧（`left: 242px`）切线扇出长方形预览卡。
- **原生滚轮隔离强制规范**：凡是在悬浮浮层内拦截鼠标滚轮的组件，**严禁仅依赖 React 合成 `onWheel`**（React 默认被动监听会忽略 `preventDefault()` 导致底层画布串台滚动）；必须通过 `useEffect` + `ref` 注册原生 `addEventListener('wheel', handler, { passive: false })`，且外层透明舞台保持 `pointer-events: none`，仅对半圆底座、节点与弹卡开启 `pointer-events: auto`。

### 3. 磁吸平铺协同画布（Tiled Split Canvas）
- **三栏协同**：展开模块按弹性权重占满 `100%` 宽度；任意模块可贴边收起为 `38px` 竖向窄条（至少保留 `1` 个展开模块）。
- **磁吸激光分割线（`.canvas-splitter`）**：
  - 静息为 `1px` 极细灰线；悬停或拖拽时从中心向上下扩展 `82%` 高度的靛紫渐变激光线，中心浮现 `↔` 胶囊旋钮，相邻两栏内侧泛起磁吸微光（`.is-drag-glow-right` / `.is-drag-glow-left`）；双击分割线均分相邻两栏宽度。
- **折射玻璃面板头部（`.canvas-pane-header`）**：
  - 顶部带 `1px` 居中渐变折射高光线（`::before`）；标题前配 `6px` 焦点状态圆点（`.pane-focus-dot`），当前焦点面板的圆点点亮并开启外围虚线陀螺仪旋转（`gyroSpin`）。

### 4. 三栏靶向联动规范（Cross-Pane Targeted Linking）
- 凡涉及“右侧诊断/审查建议 → 左侧编辑 + 中间预览”的页面，必须统一通过条目稳定主键 `itemId` 建立联动：
  - 编辑侧挂载 `data-editor-entry-id={entry.id}`，预览侧挂载 `data-entry-id={entry.id}`；
  - 悬停右侧建议卡时，两侧目标条目自动 `scrollIntoView({ behavior: 'smooth', block: 'nearest' })`，并叠加 `.is-target-lit`（呼吸靛紫边框 + `115deg` 斜向高光扫掠）；
  - 采纳变更瞬间触发 `.is-applied-flash`（`850ms` 翠绿全息涟漪闪烁）。

### 5. 顶栏流体滑块与同心圆环仪表
- **顶栏导航（`.nav-tabs`）**：使用共享绝对定位 `.nav-pill-slider` 配合 `useLayoutEffect + ResizeObserver` 同步 `offsetLeft / offsetWidth`，切换页面时产生弹性滑行 + 底部激光下划线。
- **指标可视化（`RadialScoreGauge`）**：关键健康度指标（如结构基准分、JD 匹配覆盖率）优先使用直径 `46px` 的 SVG 同心圆环仪表（外圈虚线陀螺仪刻度 + 内圈进度弧 + 居中 `tabular-nums` 数值），配合分析触发时的自上而下全息扫描线（`.analysis-holo-scanline`）。

---

## 五、 动效曲线与节奏标准（Motion System）

| 动效层级 | 时长 | 缓动曲线 | 典型场景 |
| --- | --- | --- | --- |
| **微交互（Micro）** | `120ms ~ 180ms` | `var(--ease-out)` (`cubic-bezier(0.16, 1, 0.3, 1)`) | 按钮悬停、图标缩放、边框点亮 |
| **机械阻尼（Mechanical）** | `240ms ~ 340ms` | `cubic-bezier(0.22, 1, 0.36, 1)` | 顶栏流体滑块、星轨旋转、卫星圆弹出、AI 舱滑入、激光分割线展开 |
| **全息扫掠（Holographic）** | `680ms ~ 1180ms` | `cubic-bezier(0.4, 0, 0.2, 1)` | 卡片对角扫光、采纳翠绿闪烁、全息扫描线 |
| **环境呼吸（Ambient）** | `2.8s ~ 10s` | `linear` / `ease-in-out` | 陀螺仪外环自转、AI 能量核呼吸脉冲、全局环境光晕迁移 |

---

## 六、 后续开发 UI 自检清单（PR / 提交前必查）

- [ ] 新增组件是否全部使用 `tokens.css` 变量（无散落硬编码亮暗色值）？
- [ ] 是否避免了不必要的解释性副标题、提示段落或冗余标签？
- [ ] 悬浮面板/抽屉是否做到“不挤压主画布、不串台滚动（原生 `passive: false`）、无误触闪退（带离开容差）”？
- [ ] 新增的高亮光晕与动效是否足够克制、不遮挡正文阅读？
- [ ] 所有新增动画与过渡选择器是否已同步加入 `app.css` 末尾的 `@media (prefers-reduced-motion: reduce)`？
- [ ] 提交前是否已通过 `cd frontend && npm run build`（`tsc && vite build`）零报错校验？
