# 通用可变脚手架层

本目录是可随发行打包、也可整体挂载到其它仓库的**通用可变层**。它只承载与具体产品无关的工程脚手架，并在 `harness-check` 中受到两条额外静态护栏约束。

## 边界

- 只放通用工具、隔离插件与去实体化 Memory；不得包含任何具体业务仓的源码目录引用、模块前缀或任务标识。
- 需要说明来源时用文字描述，例如「平台业务源码目录」「本仓技能目录」，不要写出可被直接解析的路径字面量。
- 这里的内容必须能原样复制到任意独立微仓而不泄漏上下文，因此 `checkGeneralHarnessScope` 会拒绝出现平台专属路径前缀的文件。
- 打包发行时本层随其余产物一起进入不可变目录；回滚只移动活动指针，不改写本层内容。

## 确定性工具

`tools/env-snapshot.mjs` 提供零外部依赖、只读、去凭据的跨仓项目环境快照能力，可在任意独立仓库中直接运行，用于将目录结构、运行时与包脚本摘要预注入到初始上下文，减少重复探索。

- **安全契约**：仅使用 Node.js 内置模块，只输出相对正斜杠路径，忽略 `.git`/`node_modules`/`dist`/`build`/`.local`/`coverage`/`.next`/`.turbo` 等噪声目录，跳过 `.env`、`*.pem`、`*.key`、`*secret*`、`*password*` 等敏感文件，仅从 `package.json` 提取 `name`、`type`、`engines`、`scripts` 键名与依赖计数。
- **确定性与预算**：按字典序输出，并在超出 `maxOutputChars`（默认 `4000`）时确定性截断目录树并标记 `truncated: true`。
- **导出 API**：`collectEnvSnapshot(rootDir, options?)` 与 `formatSnapshotMarkdown(snapshot)`。
- **CLI 示例**：

```text
node tools/env-snapshot.mjs [targetDir]
node tools/env-snapshot.mjs [targetDir] --json
```

## P1 声明式隔离插件

`plugins/error-summarizer.json` 是纯声明式 JSON 策略配置，由固定白名单解释器直接执行，零代码执行面、零外部依赖，可无损挂载到任意独立仓库，用于抑制工具或测试冗长报错堆栈导致的上下文膨胀与重复失败编辑循环。

- **策略字段**：
  - `contextTrimMaxChars`（`12000`）：超出上限时确定性截断上下文并追加 `...[truncated]` 标记。
  - `summarizeToolErrors`（`true`）：提取每条工具报错首行、压缩空白、限制长度并去重。
  - `repeatEditAlertThreshold`（`3`）：同一文件编辑次数达到阈值时产出重复编辑告警，及时阻断盲目重试。
- **安全边界**：仅包含解释器白名单声明字段，不引入可执行脚本，也不依赖任何特定仓库的目录结构或环境变量。

## Memory

`memory/entries.json` 用于沉淀可跨仓复用的经验条目，受以下硬约束：

- 最多 20 条，全部条目合计不超过 6000 字符，单条（`id`、`pattern`、`guidance` 之和）不超过 400 字符。
- 每条必须是对象并包含非空字符串 `id`、`pattern`、`guidance`。
- `pattern` 与 `guidance` 严禁出现具体源码文件路径、任务 UUID 或盘符路径；只写模式与做法，不写实体。

## 与仓内专属层的关系

与业务强绑定的脚手架放在同级的产品专属目录中，只挂载到该产品自己的仓库。两层共用同一套检查入口，但只有通用层会被外部微仓复用。

## 验证

```text
pythonw.exe scripts/windows.pyw harness-check
```

任一护栏失败都会列出中文违规项并以非零退出码结束，先修复再交付。
