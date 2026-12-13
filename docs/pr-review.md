# How to read a PR review

[简体中文](#如何阅读评审结果)

**Current policy.** Automated code review and independent review verification are paused. Check the required jobs on the PR and resolve all open review threads. The templates below still apply to manual reviews. The role descriptions explain the optional workflow when enabled.

When enabled, GitHub Actions publishes one summary. Two reviewers independently read the visible diff. Each new inline finding names the roles that reported it. Check the commit in the summary before acting.

| Role and configuration key | Scope |
| --- | --- |
| Correctness and edge cases (`correctness`) | Trace failure conditions from the diff. Check input boundaries, error paths and missing tests. |
| Session isolation and recovery (`project`) | Distinguish cancellation before dispatch from a write with an unknown outcome. Check whether a retry could repeat the write. |
| Fix verification (`verification`) | Only after both initial reviews find no new issues on the new commit, compare eligible earlier findings with the fix. Leave discussions open when evidence is incomplete. |

Both cloud reviewers inspect the diff without running the proposed code. A maintainer investigates any pending result. Comments do not count as votes.

If both roles flag the same retry on the same line, check the proposed changes together. Verify that a single fix handles every reported case before closing the discussion.

### Before merging

`main` requires a current pull request, including for administrators. No human approval is required. Eligible pull requests can use squash auto-merge. GitHub waits for all required checks on the latest revision and all review threads to be resolved.

Use an inline review thread to track an issue that must block merging. A general PR comment has no resolution state. A bot summary does not require a reply when there is nothing to fix.

- **CI Complete** verifies each business job for the current run and attempt. For a transient error, rerun the entire business workflow. Update the branch and test again when the base changes.

#### Optional automated review

When the review requirement is active, **Agent Review Complete** records the final review decision. While it is paused, this check is absent from branch protection.
- The cloud job **PR Review Gate** records the two roles’ findings. After both return a verified clean result for the current base and head, publication succeeds and discussions are resolved, the job issues **Agent Review Complete**. A pending result leaves this path blocked.
- If the cloud review cannot finish, the maintainer may submit two independent reviews of the same base, head and tree. A signed manifest binds the reports to that revision. A separate workflow verifies the changed files, merge preview, business checks and resolved threads. The original cloud result stays visible. Fix reported defects and push a new commit before requesting another review.
- A new push needs a fresh decision. Once a revision has a verified result, use a new commit for a new review. Closing a discussion alone does not verify a fix.
- Large text changes are split at file or line boundaries. Both roles must account for every part. The review budget is 60 files, 8,000 added and deleted lines combined and up to eight parts of 48,000 encoded bytes each. The first limit reached applies. A missing patch, excluded content or incomplete result keeps the gate closed. Split oversized changes by responsibility and verify any omitted material separately.
- Only eligible, ready PRs from the maintainer in this repository use the credentialed review workflow. Forks never receive those credentials. Contact the maintainer for independent review when the automated workflow cannot cover a contribution. A comment, label or approval cannot turn an incomplete run into a passing check.

### Adjust the roles

Edit the [role definitions](../.github/scripts/pr-review-roles.json) in a separate change. Keep the repository identifier and the three keys above. Change each role’s display name and focus as needed. Reviews use the base revision, so a PR cannot change its own review rules.

In the review environment, Correctness and edge cases uses `PR_REVIEW_MODEL` and `PR_REVIEW_EFFORT`. Session isolation and recovery and Fix verification use `PR_REVIEW_SECONDARY_MODEL` and `PR_REVIEW_SECONDARY_EFFORT`. Each missing secondary setting inherits its primary counterpart. Before enabling automatic fixes, verify that the local client accepts the selected models and reasoning levels.

## 如何阅读评审结果

**当前规则**　自动代码评审与独立评审签发已暂停。请核对 PR 上的必需业务检查，解决所有未关闭的评审讨论。下方模板仍可用于人工评审。角色和机器人流程仅在启用自动评审时适用。

启用自动评审后，GitHub Actions 发布一份汇总。两名评审各自阅读可见差异，每项新增行内意见会标明报告它的角色。处理前请先核对汇总对应的提交。

| 角色和配置键 | 关注点 |
| --- | --- |
| 正确性与边界（`correctness`） | 从差异推断触发条件，检查输入边界、错误路径和缺失的测试。 |
| 会话隔离与恢复（`project`） | 区分派发前取消和写入结果未知两种情况，检查重试是否可能造成重复写入。 |
| 修复复验（`verification`） | 只有新提交的两路初审均未发现新问题时，才对照符合条件的原意见与修复差异。证据不足时保持讨论开放。 |

两位云端评审者只读差异，不执行候选代码。结果待定时，由维护者补充核查。评论不计作投票。

若两名评审在同一行指出同一次重试的问题，请一起核对两份建议。关闭讨论前，应确认修复覆盖了两者提出的所有情况。

### 合入前检查

所有人向 `main` 合入都要经过 PR，管理员同样受约束。无需人工批准。符合条件的 PR 可以启用自动合入。启用后，GitHub 会等待最新提交的所有必需检查通过、全部评审讨论解决，再合并为一个提交。

需要阻断合入的问题，请开行内评审讨论。普通 PR 留言没有解决状态。机器人汇总若无待修复项，无需专门回复。

- **CI Complete** 核对当前这次运行的各项业务检查。遇到临时故障时，重跑对应业务工作流的全部作业。基线变更后先更新分支再验证。

#### 可选的自动评审

启用评审要求时，**Agent Review Complete** 记录最终评审结论。暂停期间，主线保护不要求这项检查。
- 云端作业 **PR Review Gate** 记录两位评审者的结论。两路均对当前基线和提交给出可信的通过结论，机器人成功发布结果，全部讨论已解决后，该作业才签发 **Agent Review Complete**。待复核时，这条路径保持阻断。
- 云端评审未能完成时，维护者可提交两份独立评审报告。两位评审者必须核对相同基线、提交和文件树。签名清单绑定两份报告，独立工作流核验实际文件、合并预览、完整业务检查及全部讨论。原云端结果保留。已指出的缺陷要先修复并推送新提交。
- 每次推送都需要新的评审结论。已签发的提交需要重评时，请推送新提交。单独关闭讨论不能代替修复复验。
- 大型文本差异按文件或行分片，两路都需覆盖每一片。最多 60 个文件，增删合计最多 8,000 行，最多 8 片，每片编码后不超过 48,000 字节。先触及的限制生效。补丁缺失、内容被排除或结论不完整时，门禁保持关闭。请按职责拆分超限改动，单独核实遗漏材料。
- 只有维护者在同仓发起且已就绪的合格 PR 才进入带凭据的评审流程。Fork 不会获得这些凭据。自动评审无法覆盖时，请联系维护者安排独立复核。评论、标签和批准都不能将不完整的评审变成通过。

### 调整角色

单独提交[角色配置](../.github/scripts/pr-review-roles.json)的改动。保留仓库标识和表中三个配置键，按需要调整显示名称与关注点。评审读取基线版本的配置，当前 PR 无法修改自己的审查规则。

评审环境中，正确性与边界使用 `PR_REVIEW_MODEL` 和 `PR_REVIEW_EFFORT`。会话隔离与恢复与修复复验使用 `PR_REVIEW_SECONDARY_MODEL` 和 `PR_REVIEW_SECONDARY_EFFORT`。第二组中未配置的项分别沿用第一组的对应值。启用自动修复前，请核对本机接收端认可的模型与推理强度。

## Templates

[PR 正文 / PR description](../.github/PULL_REQUEST_TEMPLATE.md) · [PR 范例 / PR examples](#pr) · [评审 / CR](#review) · [行内意见 / Inline](#inline) · [回复 / Replies](#replies) · [总结 / Summary](#summary) · [恢复 / Recovery](#recovery)

按需复制，用任一语言替换花括号。只贴脱敏证据，敏感问题走[私密报告](../SECURITY.md)。
Replace placeholders in either language. Redact evidence and [report sensitive issues privately](../SECURITY.md).

### PR

日常改动沿用默认正文。缺陷、大改或治理按需补以下段落。治理与产品分开提。
Use the default body for routine changes. Add relevant blocks below. Keep governance in a separate PR.

**缺陷 / Bug fix**

```md
- {最小复现、根因、改前与改后结果 / minimal repro, cause and results before and after}
- {区分派发前取消与写入结果未知，附重试前的状态核对 / separate pre-dispatch cancellation from uncertain writes and show reconciliation before retry}
- {回归测试与相邻正常用例 / regression and nearby unaffected case}
```

**较大或高风险改动 / Major or high-risk change**

```md
- {CLI/MCP 兼容性、会话隔离、租约及资源清理 / CLI and MCP compatibility, isolation, lease and resource cleanup}
- {更新中断后核对活动指针、状态、配置及恢复后的首次调用 / after interrupting an update, verify the active pointer, state, settings and first call after recovery}
- {回退触发条件、恢复步骤和复核人 / rollback trigger, recovery steps and verifier}
```

**治理 / Governance**

```md
- {受保护路径、独立提交、基线与候选检查器、打包范围 / protected paths, isolated commits, base and candidate checkers and bundle scope}
- {规则为何改变、应放行与应拒绝的样例及实测 / rationale and observed accept and reject cases}
- {独立评审证据或待补项、撤销方法 / independent review link or gaps and rollback}
```

### Review

在 GitHub 的 **Review changes** 中选择有资格提交的实际结论。作者不能批准自己的 PR，评论里的文字不计作批准。
Choose a decision available to you in **Review changes**. Authors cannot approve their own PRs. A comment cannot grant approval.

```md
{base SHA} → {head SHA} · {检查范围与证据 / scope and evidence}
Approve / 批准 — {满足哪些验收条件、残余风险 / criteria met and residual risks}
Request changes / 要求修改 — {阻断讨论链接、影响和复验条件 / blockers, impact and retest criteria}
Comment / 评论 — {疑问、缺少的证据或可选建议 / question, missing evidence or suggestion}
```

只保留对应的一行和版本信息。维护者自己的改动也要独立复核。请附上当前基线、提交及适用的检查链接。
Keep the revision line and one decision. Maintainers also need independent review. Include the current base, head and links to the applicable checks.

### Inline

每个问题单开讨论。已有讨论请原处补证。无法定位到差异行时，在总评附固定版本链接。
Use one thread per issue. Add evidence to existing threads. If no diff line fits, add a permalink to the review.

```md
{阻断 / 待证 / 建议 · blocker / question / suggestion} · {high / medium / low} · {path:line @ SHA}
{触发条件和观察结果 / trigger and observation} → {影响与证据 / impact and evidence}
{建议改法或具体问题 / proposed fix or question} · {复验判据 / retest criteria}
```

> 请求发出后连接断开，服务端可能已写入。重试前靠什么确认上次结果？请补一个写入成功但回执丢失的用例。
>
> The connection can drop after a write. What confirms the outcome before retry? Please test a committed write with a lost response.

### Replies

选一条回复原讨论。修复待验、持有分歧或证据不足时保持开放。回复与 GitHub 解决状态分开核对。
Use one line in the original thread. Keep disputed or unverified issues open. Check resolution separately from replies.

人工意见由维护者或原评审者核对修复证据后手动关闭。机器人仅复验自己发布的适用意见。新提交仍需完整评审。
The maintainer or original reviewer verifies the evidence before manually resolving a human comment. The bot only rechecks eligible findings it posted. Each new commit still requires a full review.

```md
已修待验 / Fixed, awaiting review — {fix SHA} · {改动 / change} · {用例、结果与链接 / test, result and link}
持异议 / Disagree — {有争议的假设 / disputed assumption} · {反例 / counterexample} · {请谁按何判据裁决 / reviewer and criterion}
待证 / Need evidence — {已知与未知 / known and unknown} · {谁补哪份证据 / owner and requested evidence}
复验 / Retest — {head SHA} · {原例及边界例结果 / original and boundary results} · {证据与是否可关闭 / evidence and resolution recommendation}
重开 / Reopen — {原讨论 / prior thread} · {复发版本与复现 / revision and repro} · {新证据与下一步 / new evidence and next step}
```

### Summary

```md
{base SHA} → {head SHA} · {独立复核人与范围 / independent reviewer and scope}
{已复验讨论 / verified threads} · {未解决、待证或重开项 / open, uncertain or reopened items}
{检查结果与链接 / checks and links} · {残余风险、下一步与负责人 / residual risk, next step and owner}
```

### Recovery

旧问题复验不通过时，记录原讨论链接、原提交、修复提交和反例。先在原 PR 补齐证据。只关闭讨论、补一句“已修”或反复重跑都不能替代复验。

如果基线已变、原补丁无法可靠对照，或同一文件跨片导致无法确定问题位置，请保留原始记录。确需按当前主线拆分重提时，逐项关联原讨论，附上复现和回归结果，请独立审查者重新核对每项结论。原问题未核实或有遗漏时停止合入。

If a fix cannot be verified, keep the original discussion link, the original and fix SHAs and the failing example. Add evidence to the existing PR first. Closing a thread, posting a reply or repeating a run cannot replace verification.

If a base change, incomplete history or a large split file prevents reliable comparison, preserve the evidence. When a smaller replacement PR against current main is necessary, link each original review thread, add reproduction and regression results, and obtain a new independent review. Keep the change blocked if any prior finding remains unverified.
