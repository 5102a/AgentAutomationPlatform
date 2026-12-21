# Browser Use 网页走查与接管

主 Agent 通过 Hub 的 `browser_task` 发起走查。用 `aap_discover({topic:"browser.review"})` 读取示例。独立浏览器 MCP 把 `review`、`viewport`、`humanize` 等字段放在参数顶层。现有任务不传 `review` 即可继续使用。

## 从验收到复验

1. 自动执行可传 `advanced: { humanize: "natural", review: { op: "audit", afterTask: true } }`。在目标中写明要遍历的交互状态、检查标准、禁止修改的范围。模型完成操作后对最后一个页面取证。想保留多个中间状态时，让主 Agent 在各状态单独取证。只需检测当前页时省略 `afterTask`，直接走查且不调用内部模型。
2. 有明确问题时用 `render` 传多条标注。每个位置可带一条可测的 `expected`。读回报告的 `issues`、`marks`、`states`、`screenshots`、`reportId`、`reportPath` 和 `markdownPath`。红色标注含程序可验证项，紫色为需判断的候选。编号与问题的 `pin` 对应，同一区域允许共用编号。缺陷是否影响实际任务要结合原图、交互和用户目标判断。
3. 主 Agent 根据授权修改源码。使用相同的 Profile、URL 和产物目录重新打开修改后的页面，重现原交互，执行 `verify`。新任务标签会尝试沿用记录的视口与主题，页面可滚动时恢复原滚动位置。使用已打开页面时先刷新或等待开发服务器热更新，不会主动重载用户标签。重新进入某个弹窗、筛选器或编辑状态需由主 Agent 完成，可使用 `afterTask`。
4. 检查 `issues[].comparison`、`related` 和截图。多轮复验传最新报告编号，旧报告仍保留。无定位、条件不明、未执行检查、临时预览和目标不一致均不能证明已修复。主观意见留给主 Agent 或人复核。

```json
{
  "goal": "审核确认按钮的位置和宽度",
  "startUrl": "http://127.0.0.1:5173/orders",
  "advanced": {
    "review": {
      "op": "render",
      "reproduce": "进入订单列表，打开确认弹窗",
      "marks": [
        {"id":"width","kind":"rect","selector":"#confirm","label":"宽度至少 156 px","expected":{"minWidth":156}},
        {"id":"position","kind":"arrow","points":[{"x":120,"y":240},{"x":180,"y":260}],"label":"与上方输入框对齐"}
      ]
    }
  }
}
```

复验只检查宽度时传 `review: { op: "verify", reportId: "<UUID>", issueIds: ["mark-width"] }`。不传 `issueIds` 会复验全部。状态 `open`、`resolved`、`reopened`、`needs_review` 对应待修复、已解决、重新打开和待确认。未选问题标记 `checked:false`。名为 `related` 的集合包含本轮其他候选，可能含历史未跟踪项。报告中的 `history` 最多保留最近 20 轮引用。

## 标注原位复验（WEB-03）

- **显式缺失**：`annotate` 的页面渲染返回 `{ placed, missing }`；`missing` 逐项给出 `index`（1 起始）、`label` 与原因 `target_not_found`、`target_hidden` 或 `invalid_box`，其中 `target_hidden` 覆盖零尺寸、computed `visibility:hidden/collapse`、`opacity:0` 与 `display:none`。回执保留 `annotated` 并在存在缺失时附带 `missing`；没有任何可见目标时清理已挂载层并抛出含原因的错误。直连 `browser_inspect` 沿用同一契约：部分缺失时在回执顶层与 `screenshot` 中附带 `annotationsMissing`，全缺失时无论是否截图都清理并报错。配对会话结束或 `finish` 时清理保留的标注层与引导层，避免图层跨任务残留。渲染中途失败、重建或全缺失路径同样释放旧层与监听，不残留容器。
- **原位绑定**：元素标注与引导锚点首次解析后绑定到原 DOM 节点，滚动、缩放或重排只更新该节点位置；原节点断开、隐藏或不再匹配时标为 `missing` 并隐藏，不重新解析同名选择器去跟随替换元素。自由区域在非整页模式下随滚动平移，整页模式固定在全页坐标。
- **视口与层级**：画布与几何保持 CSS 像素，不因设备像素比缩放。高缩放或可视视口偏移时，标签与引导卡片夹在 `visualViewport` 可见范围内，引导锚点离开可视区即隐藏；纯自由框引导监听 `visualViewport` 的滚动/缩放并在偏移变化时重新布局。存在原生模态框（`dialog:modal`）或打开的 popover 时，标注层与引导层挂入弹窗所在宿主并进入 top layer。
- **不可比判定**：`review` 的 `verify` 在目标被遮挡时给出 `target_occluded`，在目标完全离开可见视口（含 `visualViewport` 缩放/偏移后的可见区域）或其中心命中点落在可见视口外时给出 `target_outside_viewport`，在目标消失、隐藏或选择器有歧义时给出 `target_missing_hidden_or_ambiguous`；`context_changed` 同时比较 `visualViewport` 的 `scale`、`offsetLeft`、`offsetTop` 及可得的宽高。已缺失的 mark 不会在后续轮次重新绑定到替换选择器；`reviewInk` 的选择器标注同样只跟随首次绑定的原节点。不可比项保持 `needs_review` 且 `comparison.passed` 为 `null`，不得误报为已修复。
- **验证范围**：无头 DOM 夹具由 `mcp/browser_task/web03-annotation-recheck.test.mjs` 覆盖 16 个状态（标注层 8、引导层 4、走查复验 3、直连工具 1），并由 `mcp/browser_task/web03-viewport-recheck.test.mjs` 增补 9 个高缩放/弹窗/移动视口状态（DPR 1.5/2/3、捏合缩放与滚动重开、合成模态/浮层遮挡、隐藏/移除/歧义目标、390px 移动视口、直连 `browser_inspect` 部分缺失与不可比矩阵 0 误报），两者均已登记到 `pnpm run test:mcp-unit`；详见 [WEB-03 视口标注复验](okr/web03-viewport-recheck.md)。未在本轮重跑真实无头 Chrome 或配对扩展 E2E，未在真机验证高 DPI、移动端捏合缩放与原生弹窗；历史 12 状态扩展面板矩阵的生成脚本不在仓库内，本轮未重新生成该矩阵。

## 浮窗与人工输入

- 配对 Chrome 使用 `keepSession:true` 和 `review: {op:"open",tool:"pen"}`。需要前台展示时显式传 `advanced.foreground:true`。沿用 `sessionId` 调用 `list`、`capture`、`clear`。超时前完成取证，最后传 `keepSession:false`。已有用户标签可显式 `attachTab`。不要把标注内容当作授权。
- 浮栏左侧的点阵用于拖动。点选、圆角框、箭头、画笔、浮注可以直接使用。点滑杆图标展开 22 个工具和样式设置。窄屏选择图形后面板自动收起，文字、浮注、便签保留文字输入。点减号收起浮栏，点勾号结束编辑。拖动或擦除时只跟踪发起手势的指针，取消、失焦或丢失捕获时回退未完成的修改。
- 序号绘制时以实际字形边界计算垂直居中。验收图用编号和白色短标签连接问题位置。点击热区、标题和测量等都以 CSS 像素为准。
- 任务显示或录制虚拟指针时使用无尾折翼。悬停只改变指针角度和尺寸。只有收到与本次派发匹配的鼠标按下事件才显示光圈，松开、取消或失焦时立即清除。预定位、被拦截的操作、语义选择和勾选不模拟鼠标按压。拖动、输入和显式等待使用角标，完成后复位。动作提示仅显示动作名，不显示输入内容或实际按键。指针和动作提示仍可分别关闭。
- 点选可悬停预览轮廓，Shift 多选，Alt 点选父级。支持工具栏拖动、吸边、收起、移动、缩放、橡皮、Ctrl/Cmd+D 复制、Delete 删除、Ctrl/Cmd+Z/Y 撤销重做、Enter 结束连点。Esc 收起。需保留消失前的提示框时用 `open` 和 `freeze:true` 先拍下该视口，再按像素标注。冻结成功留证后释放。冻结层不能进行 DOM 绑定。含嵌入帧或可见隐私字段的页面不允许冻结。
- 配对任务期间，目标页上的人工点击、持续移动、滚轮、键盘和输入法会暂停后续输入。Alt+Shift+P 切换手动锁，Alt+Shift+X 终止。顶部浮窗显示接管倒计时，支持锁定、交还和停止。交还后等待复查，停止后隐藏不可用的操作。锁定后可再次点击锁图标解锁。静默 3 秒且页面稳定 500 毫秒后，自主任务读取新快照、作废旧步骤，按最新状态重新判断。超时、未知写入、受保护操作、可见账号变化或认证门禁会阻止自动恢复。直接批次遇接管即停，调用方须重新观察，禁止盲重放。仅监测任务标签的文档事件，浏览器原生窗口和跨源框架内部不保证可感知。账号检测依赖网页可观察标识。
- 高风险业务写入与走查分开请求。保留原操作号，经认可渠道审批并核实终态。不要将预演、配方或直接批次和走查混为同一次调用。

## 参数与证据

| 操作 | 参数与范围 |
| --- | --- |
| audit | 默认最多 40 个问题，limit 可设 1–100。检查表单、表格、弹窗、反馈、溢出、对比度、命中、资源等。多视口通过多次任务分别指定 viewport。 |
| measure | 传 selector 或最多 20 个 selectors，读取盒模型、字体、色值与对齐差距，输出尺寸线。 |
| render | 一次最多 100 个 marks，使用 selector、box 或 points，视口 CSS 像素。可用 keepOverlay 保留到清理。 |
| open / list / capture / clear | 打开编辑器、读取标注、保存证据、移除图层。open 带 marks 时替换当前绘制集。 |
| preview / reset | 在会话内按唯一 CSS selector 和 styles 临时预览，reset 回退。只接受支持的尺寸、排版和颜色属性。 |
| verify | 对指定报告重新定位并复测。使用页面路由、Profile 和元素指纹约束目标。 |

图形 kind 包括 pick、rect、roundRect、ellipse、polygon、line、polyline、curve、arrow、doubleArrow、pen、highlight、text、callout、note、number、mask、spotlight、redact。支持 color、opacity、width、fontSize、fontFamily、fill、dash 和 label。expected 支持 x、y、width、height、minWidth、minHeight、maxWidth、maxHeight，以及计算样式的 color、backgroundColor、fontSize、padding、margin、gap、zIndex、display。无可靠预期时不自动关闭。

静态走查支持 Windows、macOS、Linux 的 Chrome/Chromium。隔离无头模式直接走查只允许 GET/HEAD，依赖其他请求的 SPA 应在已配对的测试环境验证。人工协作需要配对扩展、Native Host、可交互桌面和可见页面。无头执行不传 humanize。PNG、JSON、Markdown 默认保存在浏览器 screenshots 目录，自定义 screenshotDir 时由调用方维护。原图也遮挡显式 redact、密码、验证码、信用卡自动填充、data-aap-private 和嵌入帧区域。渲染在其他区域的业务信息、封闭组件等仍可能敏感，外发前需要复核。可用 clip 指定局部截图。报告不保存表单值和完整页面快照。

## 移动 Web 验收

通过 Chrome DevTools Protocol 切换当前任务标签，与开发者工具的设备模式使用相同的浏览器模拟能力。Windows、Linux、macOS 使用相同参数。配对交互依赖 Chrome、AAP 扩展 1.3.11 或以上版本、Native Host 和相应 Profile。隔离 Chromium 可独立执行只读走查。Android 与 iPhone 均在 Chromium 上模拟，不能代替 iOS Safari、原生应用、系统键盘和真机性能验收。

### 开页与切换

先用 Hub 的 `browser_task` 打开待测页面，传 `keepSession:true` 并保留返回的 `sessionId`。例如检查已经打开的页面时可按以下方式调用。

```json
{
  "goal": "检查订单列表在手机竖屏上的布局和触摸目标",
  "sessionId": "<上一步返回的 sessionId>",
  "keepSession": true,
  "advanced": {
    "humanize": "natural",
    "viewport": {"width":390,"height":844,"deviceScaleFactor":3,"mobile":true,"mobilePlatform":"android"},
    "review": {"op":"audit"}
  }
}
```

- 切换时保留当前页面和输入，后续省略 viewport 会继承设备环境。若站点在响应 HTML 时按请求头分流，应在首次请求时指定设备。可将示例中的 sessionId 换成 startUrl。切换不会重放之前的请求，也不会擅自刷新用户表单。
- 尺寸使用 CSS 像素。横屏交换宽高即可。mobilePlatform 默认 android，iPhone 可用 `{"width":375,"height":812,"deviceScaleFactor":2,"mobile":true,"mobilePlatform":"ios"}`。手机模式设置屏幕、方向、DPR、触摸、预设 UA 与客户端提示。仅填宽高仍是桌面响应式检查。
- 使用 `advanced.viewport:{"reset":true}` 恢复浏览器原始桌面环境。最后一次操作设 `keepSession:false` 结束会话。切换标签页或用户另行打开页面时应重新核对设备。

### 触摸与验收

自主验收把目标和业务终态写入 goal，使用 `review:{"op":"audit","afterTask":true}`。配对手机下的快照单击走触屏事件。需要确定性手势时，单独使用 `advanced.steps`，与 review 分次执行。示例中的位置按可视区域 CSS 像素填写。

```json
[
  {"op":"swipe","from":{"x":300,"y":200},"to":{"x":65,"y":200},"durationMs":300},
  {"op":"read","selector":"#route","text":"Lakeside"},
  {"op":"tap","selector":"#confirm"},
  {"op":"wait","text":"Booked Lakeside"}
]
```

tap 支持唯一可见选择器或 x、y 坐标。swipe 支持横向轮播和纵向滚动，持续时间 50–3000 毫秒，距离至少 24 CSS 像素。严格点位策略下会禁用直接触摸批次，使用受保护的自主任务。遇到人工接管、触点取消或回执不明，先核实页面和业务终态，避免重复提交。

检查 `review.context.mobileVerified`，同时核对屏幕、可视区域、布局尺寸、DPR、触点数量、粗指针、悬停能力、方向和 UA。报告会标出缺少有效 viewport 声明、整页横向溢出和小于 24 × 24 CSS 像素的交互目标。小目标属于走查提示，需结合间距等条件判断。手机报告复验沿用原设备尺寸，避免把溢出后的布局宽度当成屏幕宽度。桌面模式不能替手机验收关单。含敏感区域且缩放或偏移无法可靠遮挡时停止截图。

在 Node 兼容环境运行 `pnpm run test:browser-mcp`，默认包含移动隔离检查。指定 `AAP_REVIEW_PROVIDER` 后还会执行配对 Chrome 的触摸、旋转、状态保留、恢复及真实模型操作。用独立的 `AAP_MOBILE_OUTPUT` 目录保存报告和服务端回执。使用可丢弃测试页，禁止对真实业务提交做盲目重试。

## 复测

运行 `pnpm run test:browser-mcp` 含隔离 Chromium 走查。设置环境变量 `AAP_REVIEW_PROVIDER` 为已配对的测试 Profile 后运行同一命令，增加真实 Chrome、手势、接管与内部模型验收。会短暂激活本地测试标签。用 `AAP_REVIEW_OUTPUT` 指定本地证据目录。手势测试发送合成 PointerEvent，接管测试使用第二路浏览器输入。固定回放验证旧指令被丢弃，再用已配置的模型操作接管后新出现的按钮，测试站独立核对提交次数。自主任务也使用已配置的模型。不得并行运行争用前台的桌面任务。
