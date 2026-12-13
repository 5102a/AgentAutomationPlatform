# How to read a PR review

[简体中文](#如何阅读评审结果)

GitHub Actions publishes one summary. Two reviewers independently read the visible diff. Each new inline finding names the roles that reported it. Check the commit in the summary before acting.

| Role and configuration key | Scope |
| --- | --- |
| Correctness and edge cases (`correctness`) | Trace failure conditions from the diff. Check input boundaries, error paths and missing tests. |
| Session isolation and recovery (`project`) | Distinguish cancellation before dispatch from a write with an unknown outcome. Check whether a retry could repeat the write. |
| Fix verification (`verification`) | Only after both initial reviews find no new issues on the new commit, compare eligible earlier findings with the fix. Leave discussions open when evidence is incomplete. |

The checks are static. A pending result requires a maintainer to investigate. Comments do not count as votes.

If both roles flag the same retry on the same line, check the proposed changes together. Verify that a single fix handles every reported case before closing the discussion.

### Before merging

`main` requires a current pull request, including for administrators. No second approval is required for the sole maintainer's own PR. Every required check must match the latest revision. Resolve every conversation in GitHub.

- **PR Review Gate** waits for both roles and publication of the result. Each push needs a fresh decision. A queued run, a canceled job, missing evidence or a pending result blocks the merge. Closing a thread cannot substitute for verification.
- **CI Complete** checks the actual business jobs for this run and attempt. Inspect the failing job before retrying. For a transient error, rerun all jobs. If the base changed, update the branch and review the new revision.
- Large text changes are split at file or line boundaries. Both roles must account for every part. The review budget is 60 files, 8,000 added and deleted lines combined and up to eight parts of 48,000 encoded bytes each. The first limit reached applies. A missing patch, excluded content or incomplete result keeps the gate closed. Split oversized changes by responsibility and verify any omitted material separately.
- Only eligible, ready PRs from the maintainer in this repository use the credentialed review workflow. Forks never receive those credentials. Contact the maintainer for independent review when the automated workflow cannot cover a contribution. A comment, label or approval cannot turn an incomplete run into a passing check.

### Adjust the roles

Edit the [role definitions](../.github/scripts/pr-review-roles.json) in a separate change. Keep the repository identifier and the three keys above. Change each role’s display name and focus as needed. Reviews use the base revision, so a PR cannot change its own review rules.

In the review environment, Correctness and edge cases uses `PR_REVIEW_MODEL` and `PR_REVIEW_EFFORT`. Session isolation and recovery and Fix verification use `PR_REVIEW_SECONDARY_MODEL` and `PR_REVIEW_SECONDARY_EFFORT`. Each missing secondary setting inherits its primary counterpart. Before enabling automatic fixes, verify that the local client accepts the selected models and reasoning levels.

## 如何阅读评审结果

GitHub Actions 发布一份汇总。两名评审各自阅读可见差异，每项新增行内意见会标明报告它的角色。处理前请先核对汇总对应的提交。

| 角色和配置键 | 关注点 |
| --- | --- |
| 正确性与边界（`correctness`） | 从差异推断触发条件，检查输入边界、错误路径和缺失的测试。 |
| 会话隔离与恢复（`project`） | 区分派发前取消和写入结果未知两种情况，检查重试是否可能造成重复写入。 |
| 修复复验（`verification`） | 只有新提交的两路初审均未发现新问题时，才对照符合条件的原意见与修复差异。证据不足时保持讨论开放。 |

以上均为静态检查。结果待定时，由维护者补充核查。评论不计作投票。

若两名评审在同一行指出同一次重试的问题，请一起核对两份建议。关闭讨论前，应确认修复覆盖了两者提出的所有情况。

### 合入前检查

所有人向 `main` 合入都要经过 PR，管理员同样受约束。单人维护期间，本人提交无需第二人批准。所有必需检查都要对应最新版本，并在 GitHub 上解决全部讨论。

- **PR Review Gate** 等待两路独立评审和结果发布。每次推送都要取得新的结论。排队、取消、证据不全或待复核都会阻断合入。单独关闭讨论不能代替修复复验。
- **CI Complete** 核对这次运行和尝试中实际完成的各项业务检查。先看失败作业。遇到临时故障时重跑全部作业。如果基线已变，请更新分支并重新评审。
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
- {更新中断后核对活动指针、状态、配置及恢复后的调用 / active pointer, state, settings and first call after recovery}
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

只保留对应的一行和版本信息。维护者自己的改动也要独立复核。只有匹配当前 base 和 head 的可信 `clean` 结果才可自动通过 **PR Review Gate**。证据不全时保持阻断。
Keep the revision line and one decision. Maintainers also need independent review. Only a trusted `clean` result for the current base and head can pass **PR Review Gate** automatically. Missing evidence blocks merging.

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

If a fix cannot be verified, keep the original discussion link, both revisions and the failing example. Add evidence to the existing PR first. Closing a thread, posting a reply or repeating a run cannot replace verification.

If a base change, incomplete history or a large split file prevents reliable comparison, preserve the evidence. When a smaller replacement PR against current main is necessary, link each original issue, add reproduction and regression results, and obtain a new independent review. Keep the change blocked if any prior finding remains unverified.
