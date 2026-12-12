# How to read a PR review

[简体中文](#如何阅读评审结果)

One GitHub Actions account publishes the results. Two reviewers read the same diff independently. Each inline comment names the reviewers who reported it. Check the commit shown in the summary before acting on a finding.

| Role | What it checks |
| --- | --- |
| Correctness and edge cases | Reproduce the failure from a changed line. Check inputs, errors and test coverage. |
| Session isolation and recovery | Check whether a cancellation happens before dispatch or after an operation may have taken effect. Flag a retry that can repeat a write with an unknown outcome. |
| Fix verification | After a clean review of a new commit, compare an earlier finding with the fix. Leave the discussion open if the evidence is incomplete. |

Both initial reviews must finish. A pending result needs a maintainer to check the missing evidence. Review comments do not count as votes.

### Adjust the roles

Edit the [role definitions](../.github/scripts/pr-review-roles.json) in a separate change. Keep the repository identifier and role keys. Change the display name and focus of each role to match the project. The reviewer loads the definitions from the base revision. A change cannot select the rules used for its own review.

Set the model and reasoning effort in the review environment. The first reviewer uses `PR_REVIEW_MODEL` and `PR_REVIEW_EFFORT`. The project reviewer and fix verifier use `PR_REVIEW_SECONDARY_MODEL` and `PR_REVIEW_SECONDARY_EFFORT`. After changing models, check the local consumer’s expected model and effort before enabling automatic fixes.

## 如何阅读评审结果

同一个 GitHub Actions 账号发布结果。两名评审各自阅读同一份差异，行内意见会标明来源。处理意见前，先核对汇总对应的提交。

| 角色 | 关注点 |
| --- | --- |
| 正确性与边界 | 从改动行还原触发条件，检查输入边界、错误路径和测试覆盖。 |
| 会话隔离与恢复 | 取消操作时，要区分尚未派发与可能已经生效两种情况。若结果未知时的重试可能重复写入，应指出相应分支。 |
| 修复复验 | 新提交的两路评审均未发现问题后，对照原意见和修复差异。证据不足时保留讨论。 |

两路初审都需要完成。结果待定时，由维护者补充核查。评论不计作投票。

### 调整角色

单独提交[角色配置](../.github/scripts/pr-review-roles.json)的改动。保留仓库标识和角色键，按项目需要调整各角色的显示名称与关注点。评审读取基线版本的配置，当前变更无法自行选择审查规则。

维护者可在评审环境设置两组模型与推理强度。正确性角色使用第一组，项目角色和复验角色使用第二组。更换模型后，先核对本机接收端认可的模型与推理强度，再启用自动修复。
