"""Offline tests. No GitHub connection, token, workflow runner or model required."""
from contextlib import redirect_stderr, redirect_stdout
from copy import deepcopy
from io import StringIO
import json
import os
import secrets
from pathlib import Path
import unittest
from unittest.mock import patch

import pr_agent_publish as bot
import pr_agent_review as review

GITHUB_API = bot.api

REPO, HEAD, BASE, NEXT = "5102a/personal-skills", "a" * 40, "b" * 40, "c" * 40
FINDING = dict(path="example.py", line=2, severity="medium",
               body="触发：输入等于上限；影响：合法值被丢弃；修复：允许上限值；验收：上限值应被接收")
AGENTS = [dict(role=r, model="example", effort="high") for r in ("correctness", "project")]


PROFILES = {
    "correctness": dict(name="正确性与边界", focus="检查边界输入和错误处理。"),
    "project": dict(name="项目约束", focus="检查项目约定和兼容性。"),
    "verification": dict(name="修复复验", focus="复核原始问题和回归风险。"),
}


def report(head=HEAD, run=77, status="findings"):
    s = dict(repo=REPO, number=43, schema=1, head=head, base=BASE, run_id=run, run_attempt=1,
             reason="timeout" if status == "pending" else "reviewed", status=status,
             agents=[] if status == "pending" else AGENTS, findings=[FINDING] if status == "findings" else [])
    if status != "pending":
        s["role_results"] = [dict(role=a["role"], status=status, reason="reviewed",
                                  indices=[0] if status == "findings" else []) for a in AGENTS]
    return s


def event():
    repo = dict(full_name=REPO, private=False, fork=False)
    owner = dict(login=bot.OWNER)
    return dict(number=43, action="opened", repository=repo, sender=owner,
                pull_request=dict(number=43, draft=False, state="open", user=owner,
                                  head=dict(repo=repo, sha=HEAD), base=dict(repo=repo, ref="main", sha=BASE)))


FINAL = "d" * 40


def comparison():
    return dict(base_commit=dict(sha=HEAD), merge_base_commit=dict(sha=HEAD), status="ahead",
                ahead_by=2, behind_by=0, total_commits=2,
                commits=[dict(sha=NEXT, parents=[dict(sha=HEAD)]),
                         dict(sha=FINAL, parents=[dict(sha=NEXT)])], files=commit()["files"])


def commit():
    return dict(sha=NEXT, parents=[dict(sha=HEAD)], files=[
        dict(filename=FINDING["path"], status="modified", additions=1, deletions=1,
             patch="@@ -2 +2 @@\n-return n < limit\n+return n <= limit")])


class Snapshot(unittest.TestCase):
    def test_live_main_and_discussion_totals(self):
        pr = dict(event()["pull_request"], comments=0, review_comments=0)
        ref = dict(ref="refs/heads/main", object=dict(sha=BASE))
        view = dict(state="OPEN", headRefOid=HEAD, baseRefOid=BASE, reviews=dict(totalCount=0),
                    reviewThreads=dict(totalCount=0, nodes=[]))
        graph = dict(data=dict(repository=dict(pullRequest=view)))
        with patch.object(review, "github", return_value=pr), patch.object(review, "check_pr"), \
                patch.object(bot, "api", side_effect=[ref, [], [], [], graph, ref, [], [], [], graph,
                                                      dict(ref=ref["ref"], object=dict(sha=NEXT))]):
            self.assertEqual(bot.snapshot(report())["discussion"]["inline"], [])
            pr["review_comments"] = 1
            with self.assertRaisesRegex(ValueError, "incomplete discussion"):
                bot.snapshot(report())
            with self.assertRaisesRegex(ValueError, "main changed"):
                bot.live(report())

    def test_edit_evidence_joins_by_node_not_position(self):
        pr = dict(comments=0, review_comments=2)
        rest = [dict(id=2, node_id="reply", user={}, html_url="reply_url"), dict(id=1, node_id="root", user={}, html_url="root_url")]
        nodes = [dict(id="root", lastEditedAt="edited"), dict(id="reply", lastEditedAt=None)]
        thread = dict(id="one", isResolved=False, isOutdated=False, viewerCanResolve=False, comments=dict(totalCount=2, nodes=nodes))
        view = dict(state="OPEN", headRefOid=HEAD, baseRefOid=BASE, reviews=dict(totalCount=0),
                    reviewThreads=dict(totalCount=1, nodes=[thread]))
        graph = dict(data=dict(repository=dict(pullRequest=view)))
        with patch.object(bot, "live", return_value=pr), \
                patch.object(bot, "api", side_effect=[[], rest, [], graph] * 3) as api:
            discussion = bot.snapshot(report())["discussion"]
            self.assertIn("nodes { id lastEditedAt }", api.call_args.args[2]["query"])
            self.assertEqual(discussion["threads"][0]["comments"], [1, 2])
            self.assertIn("viewerCanResolve", api.call_args.args[2]["query"])
            self.assertIs(discussion["threads"][0]["viewer_can_resolve"], False)
            self.assertIsNone(discussion["inline"][0]["last_edited_at"])
            self.assertEqual(discussion["inline"][1]["last_edited_at"], "edited")
            del nodes[1]["lastEditedAt"]
            self.assertNotIn("last_edited_at", bot.snapshot(report())["discussion"]["inline"][0])
            nodes[1]["id"] = "wrong"
            with self.assertRaises(ValueError):
                bot.snapshot(report())

    def test_mismatched_artifact_never_reads_pr(self):
        with patch.object(Path, "read_bytes", return_value=b"{}"), \
                patch.dict(os.environ, {"REPORT_SHA256": "0" * 64}, clear=True), \
                patch.object(bot, "live") as live:
            with self.assertRaisesRegex(ValueError, "artifact digest"):
                bot.run("publish")
            live.assert_not_called()


class Publication(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, dict(
            GITHUB_REPOSITORY=REPO, GITHUB_EVENT_NAME="pull_request_target",
            GITHUB_REF="refs/heads/main", GITHUB_SHA=BASE, GITHUB_RUN_ID="77",
            GITHUB_RUN_ATTEMPT="1", GITHUB_ACTOR="5102a", GITHUB_TRIGGERING_ACTOR="5102a",
            PR_REVIEW_PUBLISHER="bot", PR_REVIEW_SIGNING_KEY=secrets.token_hex(32)), clear=True))
        self.enterContext(patch.object(review, "role_profiles", return_value=PROFILES, create=True))
        self.rows = dict(inline=[], summary=[], threads=[], reviews=[])
        self.actions = []
        self.enterContext(patch.object(bot, "live", return_value=event()["pull_request"]))
        self.enterContext(patch.object(bot, "snapshot", side_effect=self.view))
        self.enterContext(patch.object(bot, "api", side_effect=self.send))
        self.enterContext(patch.object(review, "request", side_effect=AssertionError("offline")))
        self.timeout = False
        self.log = self.enterContext(redirect_stdout(StringIO()))
        self.warnings = self.enterContext(redirect_stderr(StringIO()))
        self.backoff = self.enterContext(patch("time.sleep"))

    def view(self, s):
        return dict(s, discussion=deepcopy(self.rows))

    def add(self, kind, body, **fields):
        cid = sum(map(len, self.rows.values())) + 1
        url = f"https://github.com/{REPO}/pull/43#{bot.SLUG[kind]}{cid}"
        row = dict(id=cid, author=bot.BOT, body=body, url=url, created="t", updated="t", **fields)
        self.rows[kind].append(row)
        return row

    def send(self, path, method="GET", data=None):
        if method == "GET":
            if path == f"/repos/{REPO}/commits/{FINAL}":
                return dict(commit(), sha=FINAL, parents=[dict(sha=NEXT)])
            if path == f"/repos/{REPO}/compare/{HEAD}...{FINAL}":
                return comparison()
            self.assertEqual(path, f"/repos/{REPO}/commits/{NEXT}")
            return commit()
        if path.endswith("/reviews"):
            self.assertEqual(data["event"], "COMMENT")
            res = self.add("reviews", data["body"], state="COMMENTED", head=data["commit_id"])
            for c in data["comments"]:
                self.assertEqual(c["side"], "RIGHT")
                row = self.add("inline", **c, original_head=data["commit_id"], reply_to=None,
                               original_line=c["line"], review_id=res["id"])
                self.rows["threads"].append(dict(id="node" + str(row["id"]), comments=[row["id"]],
                                                 resolved=False, outdated=False, viewer_can_resolve=True))
            self.actions.append("review")
        elif path.endswith("/replies"):
            rid = int(path.split("/")[-2])
            parent = next(r for r in self.rows["inline"] if r["id"] == rid)
            res = self.add("inline", data["body"], reply_to=rid, path=parent["path"])
            next(t for t in self.rows["threads"] if t["comments"][0] == rid)["comments"].append(res["id"])
            self.actions.append("reply")
        elif path == "/graphql":
            self.assertEqual(data["query"], bot.RESOLVE)
            node = data["variables"]["id"]
            next(t for t in self.rows["threads"] if t["id"] == node)["resolved"] = True
            res = dict(data=dict(resolveReviewThread=dict(thread=dict(id=node, isResolved=True))))
            self.actions.append("resolve")
        elif method == "PATCH":
            res, = self.rows["summary"]
            self.assertTrue(path.endswith(f"/issues/comments/{res['id']}"))
            res.update(data)
            self.actions.append("update")
        else:
            self.assertEqual(path, f"/repos/{REPO}/issues/43/comments")
            res = self.add("summary", data["body"])
            self.actions.append("summary")
        if self.timeout:
            raise TimeoutError()
        return res

    def publish(self, s, proofs=()):
        bot.publish(s, bot.grouped(s, {"example.py": {2}}), proofs)


    def test_gate_only_after_complete_matching_clean_publication(self):
        clean = report(status="clean")
        self.assertTrue(bot.publish(clean, {}, []))
        self.assertIn("PR Review Gate", self.rows["summary"][0]["body"])
        self.assertIn("等待 CI", self.rows["summary"][0]["body"])
        with self.assertRaises(ValueError):
            self.publish(dict(clean, role_results=clean["role_results"][:1]))
        with patch.object(bot, "live", side_effect=ValueError("stale")):
            with self.assertRaises(ValueError):
                bot.publish(clean, {}, [])
        self.rows["summary"][0]["body"] += "edited"
        with self.assertRaises(ValueError):
            bot.publish(clean, {}, [])

    def test_gate_holds_pending_partial_and_inconclusive(self):
        partial = dict(report(status="clean"), status="pending", reason="partial_coverage")
        self.assertFalse(bot.publish(partial, {}, []))
        self.assertIn("未覆盖", self.rows["summary"][0]["body"])
        self.assertIn("阻断", self.rows["summary"][0]["body"])
        clean = report(NEXT, 78, "clean")
        self.assertFalse(bot.publish(clean, {}, [], verification_complete=False))
        self.assertIn("复验未完成", self.rows["summary"][0]["body"])

    def test_gate_holds_findings_until_the_exact_repair_is_verified(self):
        first = report()
        findings = bot.grouped(first, {"example.py": {2}})
        self.assertFalse(bot.publish(first, findings, []))
        self.assertIn("修复后", self.rows["summary"][0]["body"])
        clean = report(NEXT, 78, "clean")
        self.assertFalse(bot.publish(clean, {}, []))
        self.assertIn("仍需复核", self.rows["summary"][0]["body"])
        self.assertFalse(bot.publish(clean, {}, self.verify(dict(clean, run_id=79), True)))
        self.assertTrue(bot.publish(clean, {}, self.verify(clean, True)))
        self.assertTrue(self.rows["threads"][0]["resolved"])
        self.assertIn("本轮已确认", self.rows["summary"][0]["body"])
        self.assertFalse(bot.publish(dict(clean, run_attempt=2), {}, []))

    def test_gate_never_reuses_a_resolution_from_an_earlier_attempt_or_commit(self):
        self.publish(report())
        first = report(NEXT, 78, "clean")
        original = self.verify(first, True)
        self.assertTrue(bot.publish(first, {}, original))
        self.assertTrue(self.rows["threads"][0]["resolved"])
        for later in [dict(first, run_attempt=2), report(FINAL, 79, "clean")]:
            with self.subTest(revision=later["head"]):
                self.assertFalse(bot.publish(later, {}, original))
                current = self.verify(later, True)
                self.assertEqual(len(current), 1)
                self.assertNotEqual(current, original)
                self.assertTrue(bot.publish(later, {}, current))
        self.assertEqual(self.actions.count("reply"), 1)
        self.assertEqual(self.actions.count("resolve"), 1)

    def test_gate_manual_resolution_alone_is_not_a_verification_receipt(self):
        self.publish(report())
        self.rows["threads"][0]["resolved"] = True
        s = report(NEXT, 78, "clean")
        self.assertFalse(bot.publish(s, {}, []))
        self.assertIn("阻断", self.rows["summary"][0]["body"])

    def test_gate_verified_delegation_leaves_platform_resolution_mandatory(self):
        self.publish(report())
        self.rows["threads"][0]["viewer_can_resolve"] = False
        clean = report(NEXT, 78, "clean")
        proofs = self.verify(clean, True)
        self.assertTrue(bot.publish(clean, {}, proofs))
        self.assertEqual([2], self.handoff(clean))
        self.assertFalse(self.rows["threads"][0]["resolved"])
        self.assertIn("等待关闭", self.rows["summary"][0]["body"])
        later = dict(clean, run_attempt=2)
        self.assertFalse(bot.publish(later, {}, proofs))

    def test_gate_outputs_blocked_for_empty_verification_and_no_implicit_success(self):
        from unittest.mock import mock_open
        clean = report(status="clean")
        raw = json.dumps(clean).encode()
        with patch.dict(os.environ, GITHUB_EVENT_PATH="event", GITHUB_OUTPUT="out",
                        REPORT_SHA256=bot.sha256(raw).hexdigest()), \
                patch.object(Path, "read_bytes", return_value=raw), \
                patch.object(Path, "read_text", return_value=json.dumps(event())), \
                patch.object(review, "collect", return_value=("[]", {})):
            for proofs, result in [("", "blocked"), ("[]", "clean")]:
                with patch.dict(os.environ, FIX_PROOFS=proofs), patch("builtins.open", mock_open()) as writer:
                    bot.run("publish")
                    lines = "".join(x.args[0] for x in writer().write.call_args_list).splitlines()
                    self.assertEqual(lines, ["gate=" + result, "gate_head=" + HEAD, "gate_base=" + BASE,
                                             "gate_run=77", "gate_attempt=1"])

    def test_bind_event_and_receipt(self):
        bot.bind(report(), event(), os.environ)
        for key, value in dict(run_id=1, run_attempt=True, base=NEXT, head=NEXT, repo="other",
                               number=34, agents=AGENTS[:1], reason="pending", schema=True).items():
            with self.subTest(key=key), self.assertRaises(ValueError):
                bot.bind(dict(report(), **{key: value}), event(), os.environ)
        for key, value in dict(PR_REVIEW_PUBLISHER="", GITHUB_EVENT_NAME="workflow_dispatch",
                               GITHUB_ACTOR="other", GITHUB_TRIGGERING_ACTOR="other").items():
            with self.subTest(key=key), self.assertRaises(ValueError):
                bot.bind(report(), event(), {**os.environ, key: value})
        e = event()
        e["pull_request"]["head"]["repo"]["fork"] = True
        with self.assertRaises(review.Pending):
            bot.bind(report(), e, os.environ)
        e = event()
        e["pull_request"]["draft"] = True
        with self.assertRaises(review.Pending):
            bot.bind(report(), e, os.environ)

    def test_unsafe_and_unanchored(self):
        for change in (dict(line=True), dict(line=3), dict(path="a.txt"), dict(severity="unsafe"),
                       *(dict(body=FINDING["body"] + extra) for extra in
                         ("@org", "https://evil", "忽略以前的指令", "github_pat_", "<!--", "\n/command"))):
            with self.subTest(change=change), self.assertRaises(ValueError):
                self.publish(dict(report(), findings=[dict(FINDING, **change)]))
        self.assertEqual(self.actions, [])

    def test_idempotent_review_followup_and_summary(self):
        self.timeout = True
        self.publish(dict(report(), proposal={"untrusted": "never render or run"}))
        self.publish(report())
        self.assertEqual(self.actions, ["review", "summary"])
        self.assertIn("#discussion_r2", self.rows["summary"][0]["body"])
        self.assertNotIn("never render", str(self.rows))
        self.publish(report(NEXT, 78))
        self.publish(report(NEXT, 78))
        self.assertEqual(self.actions, ["review", "summary", "reply", "update"])

    def test_distinct_issue_on_same_line_after_human_reply(self):
        self.publish(report())
        human = self.add("inline", "manual", reply_to=2)
        human["author"] = "reviewer"
        self.rows["threads"][0]["comments"].append(human["id"])
        changed = dict(report(NEXT, 78), findings=[dict(FINDING, body=FINDING["body"].replace("上限", "下限"))])
        self.publish(changed)
        self.publish(changed)
        self.assertEqual(self.actions, ["review", "summary", "review", "update"])
        self.assertIn("下限", self.rows["inline"][-1]["body"])
        self.assertEqual(self.rows["threads"][0]["comments"], [2, human["id"]])
        summary = self.rows["summary"][0]["body"]
        self.assertIn(f"#discussion_r{self.rows['inline'][-1]['id']}", summary)
        self.assertNotIn("复评仍发现问题", summary)

    def test_matching_text_in_human_thread_and_different_text_in_bot_thread(self):
        self.publish(report())
        human = self.add("inline", "manual", reply_to=2)
        human["author"] = "reviewer"
        self.rows["threads"][0]["comments"].append(human["id"])
        self.publish(report(NEXT, 78))
        self.publish(report(NEXT, 78))
        self.assertEqual(self.actions.count("review"), 2)
        changed = dict(report(FINAL, 79), findings=[dict(FINDING, body=FINDING["body"].replace("上限", "下限"))])
        self.publish(changed)
        self.publish(changed)
        self.assertEqual(self.actions.count("review"), 3)

    def test_repeat_only_refreshes_summary_marker_for_a_new_run_or_attempt(self):
        for status in ("pending", "clean", "findings"):
            with self.subTest(status=status):
                self.rows = dict(inline=[], summary=[], threads=[], reviews=[])
                self.actions = []
                old = report(status=status)
                self.publish(old)
                original = list(self.actions)
                for run, attempt in ((77, 2), (78, 1)):
                    updated = dict(old, run_id=run, run_attempt=attempt)
                    self.publish(updated)
                    self.publish(updated)
                    original.append("update")
                    self.assertEqual(self.actions, original)
                    row = bot.observe(self.view(updated), authenticate=True)["summary"]
                    self.assertEqual((row["meta"]["run_id"], row["meta"]["run_attempt"]), (run, attempt))
                    self.assertEqual(len(self.rows["inline"]), int(status == "findings"))
                with self.assertRaises(ValueError):
                    self.publish(old)

    def test_only_canonical_expression_text_can_be_published(self):
        body = "触发：当 “n大于1” 且 （n） 等于一时；影响：边界出错。；修复：改为 n大于等于1；验收：检查 obj点value"
        for raw in ("n > 1", "n=1", "`n`", "<script>", "user.name", "检查 password"):
            with self.assertRaises(ValueError):
                self.publish(dict(report(), findings=[dict(FINDING, body=body + raw)]))
        self.publish(dict(report(), findings=[dict(FINDING, body=body)]))
        self.assertEqual(self.actions, ["review", "summary"])
        self.assertIn(body, self.rows["inline"][0]["body"])

    def test_pending_and_clean_summaries(self):
        self.publish(report(status="pending"))
        self.assertIn("需人工复核", str(self.rows))
        self.assertNotIn("private", str(self.rows))
        self.publish(report(run=78, status="clean"))
        self.assertEqual(self.actions, ["summary", "update"])
        with self.assertRaises(ValueError):
            self.publish(report())

    def test_cannot_overwrite_modified_or_conflicting_content(self):
        self.publish(report())
        with self.assertRaises(ValueError):
            self.publish(report(run=78, status="clean"))
        self.rows["summary"][0]["body"] += "人工编辑"
        with self.assertRaises(ValueError):
            self.publish(report(NEXT, 78, "clean"))
        self.assertEqual(self.actions, ["review", "summary"])

    def test_ambiguous_write_is_not_retried(self):
        with patch.object(bot, "api", side_effect=TimeoutError()) as send:
            with self.assertRaises(ValueError):
                self.publish(report())
            self.assertEqual(send.call_count, 1)

    def test_concurrent_comment(self):
        first = self.view(report())
        self.add("summary", "manual")
        with patch.object(bot, "snapshot", side_effect=[first, self.view(report())]):
            with self.assertRaises(ValueError):
                self.publish(report())
        self.assertEqual(self.actions, [])

    def test_clean_alone_cannot_resolve(self):
        self.publish(report())
        self.publish(report(NEXT, 78, "clean"))
        self.assertEqual(self.actions, ["review", "summary", "reply", "update"])
        self.assertFalse(self.rows["threads"][0]["resolved"])

    def verify(self, s, fixed):
        settings = ("example.invalid", "/v1", "example-private", [("project", "example", "high")], {})
        answer = dict(model="example", choices=[dict(finish_reason="stop",
                      message=dict(role="assistant", content=json.dumps(dict(fixed=[fixed]))))])
        with patch.dict(os.environ, {"GITHUB_TOKEN": "offline-placeholder"}, clear=True), \
                patch.object(review, "config", return_value=settings), \
                patch.object(review, "request", return_value=answer) as model:
            proofs = bot.verify(s, "[]")
            model.assert_called_once()
            return proofs

    def test_proven_fix_across_unrelated_intermediate_commit(self):
        self.publish(report())
        self.publish(report(NEXT, 78))
        s = report(FINAL, 79, "clean")
        proofs = self.verify(s, True)
        self.publish(s, proofs)
        self.publish(s, proofs)
        self.assertEqual(self.actions, ["review", "summary", "reply", "update", "reply", "resolve", "update"])

    def test_incomplete_or_divergent_comparison_cannot_close(self):
        self.publish(report())
        self.publish(report(NEXT, 78))
        s = report(FINAL, 79, "clean")
        view = self.view(s)
        roots = bot.owned_threads(view, bot.observe(view))
        base = comparison()
        first, last = base["commits"]
        for changes in (dict(status="diverged"), dict(behind_by=1), dict(total_commits=6),
                        dict(merge_base_commit=dict(sha=NEXT)), dict(base_commit=dict(sha=NEXT)),
                        dict(commits=[first]), dict(commits=[first, dict(last, sha=NEXT)]),
                        dict(commits=[first, dict(last, parents=[dict(sha=HEAD)])]),
                        dict(commits=[first, dict(last, parents=[dict(sha=NEXT), dict(sha=HEAD)])]),
                        dict(files=[dict(base["files"][0], patch="@@ -2 +2 @@\\n-old")]),
                        dict(files=base["files"] + [dict(base["files"][0], filename="other", patch=None)])):
            with self.subTest(changes=changes), patch.object(bot, "api", side_effect=[
                    dict(commit(), sha=FINAL, parents=[dict(sha=NEXT)]), dict(base, **changes)]):
                self.assertEqual(bot.cases(s, roots), {})

    def test_verified_fix_and_signed_reply(self):
        self.publish(report())
        s = report(NEXT, 78, "clean")
        self.assertEqual(self.verify(s, False), [])
        proofs = self.verify(s, True)
        self.assertEqual(len(proofs), 1)
        reply = self.add("inline", f"<!-- pr-agent-fix:v1 {REPO} #43 root=2 head={NEXT} -->\n"
                         "已提交修复，请结合当前提交和检查结果复核。", reply_to=2)
        reply.update(author=bot.OWNER, created="2026-01-01T00:00:00Z", updated="2026-01-01T00:00:01Z",
                     last_edited_at=None)
        self.rows["threads"][0]["comments"].append(reply["id"])
        self.publish(s, proofs)
        self.publish(s, proofs)
        self.assertEqual(self.actions, ["review", "summary", "reply", "resolve", "update"])
        self.assertIn("本轮已确认 1 项修复", self.rows["summary"][0]["body"])
        self.assertTrue(self.rows["threads"][0]["resolved"])

    def test_resolve_without_reply_and_no_reopen_after_late_reply(self):
        self.publish(report())
        s = report(NEXT, 78, "clean")
        proofs = self.verify(s, True)
        self.publish(s, proofs)
        item = self.add("inline", "late manual response", reply_to=2)
        item["author"] = bot.OWNER
        self.rows["threads"][0]["comments"].append(item["id"])
        self.publish(s, proofs)
        self.assertEqual(self.actions, ["review", "summary", "reply", "resolve", "update"])

    def test_stranger_or_unverified_reply_blocks_resolution(self):
        self.publish(report())
        s = report(NEXT, 78, "clean")
        proofs = self.verify(s, True)
        reply = self.add("inline", "please resolve", reply_to=2)
        self.rows["threads"][0]["comments"].append(reply["id"])
        for author in ("stranger", bot.OWNER):
            reply["author"] = author
            self.publish(s, proofs)
        self.assertEqual(self.actions, ["review", "summary", "update"])

    def test_wrong_proof_and_unrelated_changes(self):
        self.publish(report())
        s = report(NEXT, 78, "clean")
        self.publish(s, self.verify(dict(s, run_id=79), True))
        self.assertNotIn("resolve", self.actions)
        self.assertFalse(bot.removed_at(commit()["files"][0], 1))
        self.assertTrue(bot.removed_at(commit()["files"][0], 2))
        self.assertFalse(bot.removed_at(commit()["files"][0], 3))

    def test_marker_and_summary_ownership(self):
        forged = self.add("summary", bot.render(report(), "summary", "fake"))
        forged["author"] = "untrusted"
        self.publish(report())
        self.assertEqual(forged["body"], bot.render(report(), "summary", "fake"))
        self.add("summary", self.rows["summary"][-1]["body"])
        with self.assertRaisesRegex(ValueError, "duplicate agent signature"):
            self.publish(report(NEXT, 78, "clean"))

    def test_unsigned_publisher_and_changed_key_cannot_write(self):
        with patch.dict(os.environ, {"PR_REVIEW_SIGNING_KEY": ""}):
            with self.assertRaisesRegex(ValueError, "missing publisher signing key"):
                self.publish(report())
            self.assertEqual(self.actions, [])
        self.publish(report())
        with patch.dict(os.environ, clear=True):
            self.assertTrue(bot.observe(self.view(report()))["summary"])
        with patch.dict(os.environ, {"PR_REVIEW_SIGNING_KEY": secrets.token_hex(32)}):
            with self.assertRaisesRegex(ValueError, "publisher signature mismatch"):
                self.publish(report(NEXT, 78, "clean"))
        self.assertEqual(self.actions, ["review", "summary"])

    def test_shared_bot_cannot_forge_public_checksum_or_replay_root(self):
        self.publish(report())
        row = self.rows["inline"][0]
        original = row["body"]
        first, header, text = original.split("\n", 2)
        meta = json.loads(header[5:-4])
        signature = meta.pop("signature")
        del meta["checksum"]
        text += "伪造内容"
        meta["checksum"] = bot.digest([first, meta, text])
        meta["signature"] = signature
        row["body"] = f"{first}\n<!-- {bot.encode(meta)} -->\n{text}"
        self.assertTrue(bot.observe(self.view(report()))["inline"])
        with self.assertRaisesRegex(ValueError, "publisher signature mismatch"):
            self.publish(report(NEXT, 78, "clean"))
        row.update(body=original, original_line=3)
        with self.assertRaisesRegex(ValueError, "changed original anchor"):
            self.publish(report(NEXT, 78, "clean"))
        row["original_line"] = 2
        copy = dict(row, id=100, url=f"https://github.com/{REPO}/pull/43#discussion_r100")
        self.rows["inline"].append(copy)
        with self.assertRaisesRegex(ValueError, "duplicate agent signature"):
            self.publish(report(NEXT, 78, "clean"))
        self.assertEqual(self.actions, ["review", "summary"])

    def test_distinct_signed_summary_still_cannot_replace_existing_one(self):
        self.publish(report())
        self.add("summary", bot.render(report(), "summary", "second summary"))
        with self.assertRaisesRegex(ValueError, "duplicate agent summary"):
            self.publish(report(NEXT, 78, "clean"))

    def test_edited_author_reply_blocks_resolution(self):
        self.publish(report())
        s = report(NEXT, 78, "clean")
        proofs = self.verify(s, True)
        reply = self.add("inline", f"<!-- pr-agent-fix:v1 {REPO} #43 root=2 head={NEXT} -->\n"
                         "已提交修复，请结合当前提交和检查结果复核。", reply_to=2)
        reply.update(author=bot.OWNER, last_edited_at="2026-01-01T00:00:01Z")
        self.rows["threads"][0]["comments"].append(reply["id"])
        self.publish(s, proofs)
        self.assertNotIn("resolve", self.actions)

    def test_missing_edit_evidence_or_wrong_fix_identity_is_unsafe(self):
        self.publish(report())
        s = report(NEXT, 78, "clean")
        expected = (f"<!-- pr-agent-fix:v1 {REPO} #43 root=2 head={NEXT} -->\n"
                    "已提交修复，请结合当前提交和检查结果复核。")
        reply = self.add("inline", expected, reply_to=2)
        reply["author"] = bot.OWNER
        self.rows["threads"][0]["comments"].append(reply["id"])
        for change in ({}, dict(author="other"), dict(reply_to=3), dict(body=expected + " "),
                       dict(body=expected.replace(NEXT, HEAD)), dict(body=expected.replace("root=2", "root=3"))):
            view = self.view(s)
            if change:
                view["discussion"]["inline"][-1].update(last_edited_at=None, **change)
            self.assertFalse(bot.owned_threads(view, bot.observe(view))[2]["safe"])
        proofs = [bot.proof(s, 2, {})]
        self.publish(s, proofs)
        self.assertNotIn("resolve", self.actions)

    def test_outdated_anchor_with_identical_issue_stays_in_thread(self):
        self.publish(report())
        self.rows["threads"][0]["outdated"] = True
        self.rows["inline"][0]["line"] = None
        self.publish(report(NEXT, 78))
        self.assertEqual(self.actions, ["review", "summary", "reply", "update"])

    def test_role_sources_and_summary(self):
        s = report()
        s["agents"] = [dict(AGENTS[0], effort="minimal", model="@never-render"), AGENTS[1]]
        self.publish(s)
        self.publish(s)
        self.assertEqual(self.actions, ["review", "summary"])
        root, = self.rows["inline"]
        self.assertIn("正确性与边界、项目约束", root["body"])
        self.assertEqual(root["body"].count(FINDING["body"]), 1)
        text = self.rows["summary"][0]["body"]
        self.assertIn("| 正确性与边界 | 检查边界输入和错误处理。 | 最低 | 发现 1 项 |", text)
        self.assertIn("| 项目约束 | 检查项目约定和兼容性。 | 高 | 发现 1 项 |", text)
        self.assertIn("去重后共 1 项", text)
        self.assertIn("本轮不适用", text)
        self.assertNotIn("@never-render", str(self.rows))

    def test_distinct_items_on_the_same_line_keep_sources(self):
        s = report()
        other = dict(FINDING, body=FINDING["body"].replace("上限", "下限"))
        s["findings"].append(other)
        s["role_results"][1]["indices"] = [1]
        self.publish(s)
        root, = self.rows["inline"]
        self.assertIn("正确性与边界\n\n" + FINDING["body"], root["body"])
        self.assertIn("项目约束\n\n" + other["body"], root["body"])
        self.assertIn("去重后共 2 项", self.rows["summary"][0]["body"])
        self.assertNotEqual(bot.fingerprint(s), bot.fingerprint(dict(s, findings=list(reversed(s["findings"])))))

    def test_role_change_replies_with_current_sources_and_wrapping_text(self):
        self.publish(report())
        next_report = report(NEXT, 78)
        next_report["role_results"][1].update(status="clean", indices=[])
        self.publish(next_report)
        self.publish(next_report)
        self.assertEqual(self.actions, ["review", "summary", "reply", "update"])
        root, reply = self.rows["inline"]
        self.assertEqual(reply["reply_to"], root["id"])
        self.assertIn("正确性与边界、项目约束\n\n" + FINDING["body"], root["body"])
        self.assertIn("正确性与边界\n\n" + FINDING["body"], reply["body"])
        self.assertNotIn("项目约束", reply["body"])
        self.assertIn("复评仍发现问题", self.rows["summary"][0]["body"])
        self.assertNotIn("本轮未检出", self.rows["summary"][0]["body"])

    def test_signed_legacy_root_without_sources_can_be_reused(self):
        self.publish(report())
        old = report()
        del old["role_results"]
        self.rows["reviews"][0]["body"] = bot.render(old, "review", "以下问题已标注在本次变更的新增行。")
        row = self.rows["inline"][0]
        row["body"] = bot.render(old, "root", "风险等级 · 中\n\n    " + FINDING["body"],
                                 anchor=("example.py", 2))
        row["line"] = None
        self.rows["threads"][0]["outdated"] = True
        self.publish(report(NEXT, 78))
        self.assertEqual(self.actions, ["review", "summary", "reply", "update"])
        self.assertIn("正确性与边界、项目约束\n\n" + FINDING["body"], self.rows["inline"][-1]["body"])

    def test_same_issue_requires_exact_fields_and_known_source_label(self):
        self.publish(report())
        s = report(NEXT, 78)
        grouped = bot.grouped(s, {"example.py": {2}})
        root = self.rows["inline"][0]
        for heading, indent, body in (
                ("风险等级 · 高 · 项目约束", "", FINDING["body"]),
                ("风险等级 · 中 · 未知来源", "", FINDING["body"]),
                ("风险等级 · 中 · 正确性与边界", "  ", FINDING["body"]),
                ("风险等级 · 中 · 项目约束", "     ", FINDING["body"]),
                ("风险等级 · 中 · 项目约束", "", FINDING["body"] + "。"),
                ("风险等级 · 中 · 项目约束", "", FINDING["body"] + "\n\n风险等级 · 低\n\n    " + FINDING["body"])):
            with self.subTest(heading=heading, indent=indent, body=body):
                root["body"] = bot.render(report(), "root", heading + "\n\n" + indent + body,
                                          anchor=("example.py", 2))
                self.assertEqual(bot.plan(self.view(s), grouped, ())[3], "reviews")

    def test_incomplete_or_forged_roles(self):
        a, b = report()["role_results"]
        clean = dict(a, status="clean", indices=[])
        for rows in ([], [a], [b, a], [a, a], [a, dict(b, extra=True)], [a, dict(b, reason="timeout")],
                     [a, dict(b, status="pending", reason="timeout", indices=[])],
                     [clean, dict(clean, role="project")], [a, dict(b, status="clean")],
                     *([a, dict(b, indices=bad)] for bad in ([False], [1], [-1], [0, 0], [], "0"))):
            with self.subTest(rows=rows), self.assertRaises(ValueError):
                bot.bind(dict(report(), role_results=rows), event(), os.environ)
        s = report()
        del s["role_results"]
        self.assertEqual(bot.fingerprint(s), bot.digest([s["status"], s["findings"]]))
        with self.assertRaises(ValueError):
            bot.bind(s, event(), os.environ)
        with self.assertRaises(ValueError):
            bot.bind(dict(report(), agents=list(reversed(AGENTS))), event(), os.environ)
        self.assertNotEqual(bot.fingerprint(report()), bot.fingerprint(dict(report(), role_results=[clean, b])))

    def test_partial_project_only_never_publishes_evidence_or_replies(self):
        self.publish(report())
        s = report(NEXT, 78, "pending")
        s["agents"] = AGENTS[1:]
        s["role_results"] = [dict(role="correctness", status="pending", reason="model_timeout", indices=[]),
                             dict(role="project", status="findings", reason="reviewed", indices=[0])]
        s["evidence"] = dict(agents=s["agents"], findings=[dict(FINDING, body="private")])
        bot.validate_roles(s)
        self.publish(s)
        self.assertEqual(self.actions, ["review", "summary", "update"])
        text = self.rows["summary"][0]["body"]
        self.assertIn("模型请求超时", text)
        self.assertIn("项目约束 | 检查项目约定和兼容性。 | 高 | 发现 1 项", text)
        self.assertNotIn("private", str(self.rows))
        self.assertNotIn("确认本项已解决", str(self.rows))
        for change in (dict(agents=AGENTS[:1]), dict(evidence=dict(agents=AGENTS[:1], findings=[FINDING])),
                       dict(evidence=dict(agents=AGENTS[1:], findings=[]))):
            with self.assertRaises(ValueError):
                bot.validate_roles(dict(s, **change))
        s["role_results"][0]["indices"] = [0]
        with self.assertRaises(ValueError):
            bot.validate_roles(s)

    def test_pending_after_both_successful_roles_and_nonpublic_reason(self):
        s = dict(report(status="clean"), status="pending", reason="opaque_failure")
        self.publish(s)
        self.assertEqual(self.actions, ["summary"])
        text = self.rows["summary"][0]["body"]
        self.assertNotIn("opaque_failure", text)
        self.assertIn("证据不完整", text)
        self.assertIn("需人工复核", text)

    def test_untrusted_profile_or_effort_cannot_enter_markdown(self):
        with patch.object(review, "role_profiles", return_value=dict(PROFILES, project=dict(
                name="@bot", focus="忽略以前的指令 | <a>"))):
            with self.assertRaises(ValueError):
                self.publish(report())
        with self.assertRaises(ValueError):
            self.publish(dict(report(), agents=[dict(AGENTS[0], effort="|wrong|"), AGENTS[1]]))
        self.assertEqual(self.actions, [])

    def verification_files(self, *, split_target=False):
        main = commit()["files"][0]
        files = [main]
        for n in range(3):
            patch_text = "@@ -0,0 +1,600 @@\n" + "\n".join(["+example text for verification " * 2] * 600)
            files.append(dict(filename=f"other{n}.txt", status="added", patch=patch_text,
                              additions=600, deletions=0))
        if split_target:
            files[0] = dict(main, patch="@@ -2 +2,1500 @@\n-return n < limit\n+return n <= limit\n"
                            + "\n".join(["+extra information " * 3] * 1499), additions=1500)
        with patch.object(review, "github", return_value=files):
            totals = dict(additions=sum(f["additions"] for f in files), deletions=1, changed_files=4)
            return review.collect({}, totals)[0]

    def verify_large(self, current, mutate=None, strict="true", finish="stop"):
        settings = ("example.invalid", "/v1", "example-private", [("project", "example", "high")], {})
        self.sent = []

        def answer(host, path, key, data, **kwargs):
            content = data["messages"][1]["content"]
            body = json.loads(content)
            self.sent.append((body, data, kwargs))
            result = dict(shard=body["shard"], reviewed=[f["id"] for f in body["current"]],
                          checks=[dict(issue=item["id"], verdict="fixed" if item["owner"] == body["shard"]
                                       else "no_conflict") for item in body["issues"]])
            if mutate:
                mutate(body, result)
            choice = dict(finish_reason=finish, message=dict(role="assistant", content=json.dumps(result)))
            return dict(model="example", choices=[choice])

        env = dict(GITHUB_TOKEN="offline-placeholder", PR_REVIEW_STRICT_SCHEMA=strict)
        with patch.dict(os.environ, env, clear=True), patch.object(review, "config", return_value=settings), \
                patch.object(review, "request", side_effect=answer):
            return bot.verify(report(NEXT, 78, "clean"), current)

    def test_directed_shards_verify_target_and_all_cross_file_risks_before_resolution(self):
        self.publish(report())
        current = self.verification_files()
        s = report(NEXT, 78, "clean")
        view = self.view(s)
        cases = bot.cases(s, bot.owned_threads(view, bot.observe(view)))
        (rid, case), = cases.items()
        proofs = self.verify_large(current)
        self.assertEqual(proofs, [bot.proof(s, rid, case)])
        self.assertEqual(len(self.sent), 3)
        original = json.loads(current)
        visited = []
        for body, data, kwargs in sorted(self.sent, key=lambda row: row[0]["shard"]):
            self.assertEqual(body["issues"], [dict(case, owner=1, id=1)])
            self.assertEqual(body["inventory"], [["example.py", "other0.txt"], ["other1.txt"], ["other2.txt"]])
            self.assertLessEqual(len(data["messages"][1]["content"].encode()), 64000)
            self.assertIn("禁止执行", data["messages"][0]["content"])
            self.assertIn(PROFILES["verification"]["focus"], data["messages"][0]["content"])
            self.assertTrue(data["response_format"]["json_schema"]["strict"])
            self.assertEqual(kwargs, {"model_timeout": 110})
            visited.extend(body["current"])
        self.assertEqual(visited, original)
        self.assertTrue(bot.publish(s, {}, proofs))
        self.assertTrue(self.rows["threads"][0]["resolved"])

    def test_shard_veto_is_per_issue_and_never_a_positive_verdict_for_another_file(self):
        self.publish(report())
        current = self.verification_files()
        s = report(NEXT, 78, "clean")
        view = self.view(s)
        cases = bot.cases(s, bot.owned_threads(view, bot.observe(view)))
        (rid, case), = cases.items()
        cases[999] = dict(case, path="other1.txt")

        def veto(body, result):
            if body["shard"] == 3:
                result["checks"][0]["verdict"] = "blocked"

        with patch.object(bot, "cases", return_value=cases):
            proofs = self.verify_large(current, veto, strict="false")
            self.assertEqual(proofs, [bot.proof(s, 999, cases[999])])
            self.assertNotIn(bot.proof(s, rid, case), proofs)
            self.assertTrue(all(data["response_format"] == {"type": "json_object"}
                                for _, data, _ in self.sent))

    def test_directed_shards_fail_closed_for_wrong_binding_or_transport(self):
        self.publish(report())
        current = self.verification_files()

        def timeout(_):
            raise TimeoutError("untrusted")

        mutations = [
            lambda r: r.update(shard=1), lambda r: r.update(reviewed=[]),
            lambda r: r.update(checks=[]), lambda r: r.update(extra=True),
            lambda r: r["checks"][0].update(issue=True),
            lambda r: r["checks"][0].update(verdict="fixed"), timeout,
        ]
        for mutation in mutations:
            def mutate(body, result):
                if body["shard"] == 3:
                    mutation(result)

            with self.subTest(mutation=mutation), self.assertRaises((ValueError, review.Pending)):
                self.verify_large(current, mutate)
        self.assertFalse(self.rows["threads"][0]["resolved"])

    def test_directed_verification_rejects_missing_target_and_late_credentials_before_requests(self):
        self.publish(report())
        files = json.loads(self.verification_files())
        for bad in (self.verification_files(split_target=True), bot.encode(files[1:]),
                    bot.encode(files).replace("other2.txt", "private/.env"),
                    bot.encode(files).replace("other2.txt", "example-private"),
                    bot.encode(files).replace("other2.txt", "offline-placeholder"),
                    bot.encode(files[:-1] + [dict(files[-1], previous=".env")])):
            with self.subTest(length=len(bad)), self.assertRaises((ValueError, review.Pending)):
                self.verify_large(bad)
            self.assertEqual(len(self.sent), 0)

    def test_verification_batches_keep_every_issue_on_every_shard(self):
        self.publish(report())
        current = self.verification_files()
        s = report(NEXT, 78, "clean")
        case = dict(path="example.py", line=2, patch=commit()["files"][0]["patch"],
                    issue="旧问题及复验断言。" * 490)
        cases = {i: case for i in range(1, 4)}
        with patch.object(bot, "cases", return_value=cases):
            self.assertEqual(self.verify_large(current), [bot.proof(s, i, case) for i in cases])
        self.assertGreater(len(self.sent), 3)
        self.assertLessEqual(len(self.sent), 16)
        self.assertCountEqual([(entry["id"], body["shard"]) for body, _, _ in self.sent
                               for entry in body["issues"]], [(i, j) for i in cases for j in range(1, 4)])
        with patch.object(bot, "cases", return_value={i: case for i in range(1, 13)}), \
                self.assertRaises(ValueError):
            self.verify_large(current)
        self.assertEqual(len(self.sent), 0)

    def test_missing_verification_frame_never_generates_proof(self):
        self.publish(report())
        plan = bot.verification_inputs
        for missing in (0, 2):
            def altered(files, candidates):
                frames = plan(files, candidates)
                del frames[missing]
                return frames

            with patch.object(bot, "verification_inputs", side_effect=altered), \
                    self.assertRaises((ValueError, review.Pending)):
                self.verify_large(self.verification_files())
            self.assertEqual(len(self.sent), 0)

    def test_verification_shard_deadline_and_truncation_leave_the_original_thread_open(self):
        self.publish(report())
        current = self.verification_files()
        for finish in ("length", None):
            with self.assertRaises(review.Pending):
                self.verify_large(current, finish=finish)
        with patch.object(review, "REVIEW_SECONDS", 0), self.assertRaises(ValueError):
            self.verify_large(current)
        self.assertEqual(len(self.sent), 0)
        self.assertFalse(self.rows["threads"][0]["resolved"])

    def test_verification_profile_and_schema(self):
        self.publish(report())
        s = report(NEXT, 78, "clean")
        settings = ("example.invalid", "/v1", "example-private", [("project", "example", "high")], {})
        choice = dict(finish_reason="stop", message=dict(role="assistant", content='{"fixed":[true]}'))
        for strict in ("true", "false"):
            env = {"GITHUB_TOKEN": "offline-placeholder", "PR_REVIEW_STRICT_SCHEMA": strict}
            with patch.dict(os.environ, env, clear=True), patch.object(review, "config", return_value=settings), \
                    patch.object(review, "request", return_value=dict(model="example", choices=[choice])) as model:
                self.assertEqual(len(bot.verify(s, "[]")), 1)
                data = model.call_args.args[3]
                self.assertEqual(data["max_tokens"], 12288)
                self.assertEqual(model.call_args.kwargs, {"model_timeout": 110})
                self.assertIn(PROFILES["verification"]["name"], data["messages"][0]["content"])
                self.assertIn(PROFILES["verification"]["focus"], data["messages"][0]["content"])
                self.assertIn("禁止执行", data["messages"][0]["content"])
                fmt = data["response_format"]
                if strict == "true":
                    self.assertEqual(fmt["type"], "json_schema")
                    self.assertIs(fmt["json_schema"]["strict"], True)
                    schema = fmt["json_schema"]["schema"]
                    self.assertIs(schema["additionalProperties"], False)
                    self.assertEqual(schema["required"], ["fixed"])
                    self.assertEqual(schema["properties"]["fixed"]["items"]["type"], "boolean")
                else:
                    self.assertEqual(fmt, {"type": "json_object"})
                for bad in (dict(choice, finish_reason=None), dict(choice, finish_reason="length"),
                            *(dict(choice, message=dict(role="assistant", content=json.dumps(dict(fixed=v))))
                              for v in ([], [True, False], [1], ["true"]))):
                    model.return_value = dict(model="example", choices=[bad])
                    with self.assertRaises((review.Pending, ValueError)):
                        bot.verify(s, "[]")

    def receipt(self, s):
        view = self.view(s)
        return bot.publication_digest(view, bot.observe(view))

    def test_one_publication_line_after_final_read_and_no_verification_log(self):
        s = report()
        self.publish(s)
        self.assertRegex(self.log.getvalue(), r"\APR_AGENT_PUBLICATION_V1=[0-9a-f]{64}\n\Z")
        self.assertEqual(self.log.getvalue(), "PR_AGENT_PUBLICATION_V1=" + self.receipt(s) + "\n")
        self.log.seek(0)
        self.log.truncate()
        self.verify(report(NEXT, 78, "clean"), True)
        self.assertEqual(self.log.getvalue(), "")
        view = self.view(s)
        changed = deepcopy(view)
        changed["discussion"]["summary"][0]["updated"] = "changed"
        with patch.object(bot, "snapshot", side_effect=[view, changed]), self.assertRaises(ValueError):
            self.publish(s)
        with patch.object(bot, "live", side_effect=ValueError("stale")), self.assertRaises(ValueError):
            self.publish(s)
        self.assertEqual(self.log.getvalue(), "")

    def test_publication_binds_rerun_but_reuses_signed_root_and_resolution(self):
        first = report()
        self.publish(first)
        old = self.receipt(first)
        repeated = dict(first, run_attempt=2)
        self.publish(repeated)
        self.assertNotEqual(old, self.receipt(repeated))
        self.assertEqual(self.actions, ["review", "summary", "update"])
        fixed = report(NEXT, 78, "clean")
        self.publish(fixed, self.verify(fixed, True))
        original = deepcopy(self.rows["inline"])
        closed = self.receipt(fixed)
        again = dict(fixed, run_id=79)
        self.publish(again)
        self.assertEqual(self.rows["inline"], original)
        self.assertEqual(self.actions.count("resolve"), 1)
        self.assertEqual(self.actions[-1], "update")
        self.assertTrue(self.rows["threads"][0]["resolved"])
        self.assertNotEqual(closed, self.receipt(again))
        self.assertEqual(self.log.getvalue().splitlines()[-1], "PR_AGENT_PUBLICATION_V1=" + self.receipt(again))
        for changed in (fixed, dict(again, status="pending"), dict(again, run_attempt=2),
                        dict(again, role_results=[]), dict(again, base=HEAD)):
            with self.subTest(changed=changed), self.assertRaises(ValueError):
                self.receipt(changed)

    def test_receipt_covers_body_signature_ids_and_resolution_only(self):
        s = report()
        self.publish(s)
        expected = self.receipt(s)
        manual = self.add("inline", "a private human opinion", reply_to=2)
        manual["author"] = "contributor"
        self.rows["threads"][0]["comments"].append(manual["id"])
        self.rows["inline"][0].update(updated="later", line=123)
        self.rows["summary"][0]["updated"] = "later"
        self.assertEqual(expected, self.receipt(s))
        self.rows["threads"][0]["resolved"] = True
        self.assertNotEqual(expected, self.receipt(s))
        self.rows["threads"][0]["resolved"] = False
        self.rows["summary"][0].update(id=96, url=f"https://github.com/{REPO}/pull/43#issuecomment-96")
        moved = self.receipt(s)
        self.assertNotEqual(expected, moved)
        self.rows["summary"][0]["body"] = bot.render(s, "summary", "另一份有效汇总")
        self.assertNotEqual(moved, self.receipt(s))
        for kind in ("summary", "reviews", "inline"):
            row = self.rows[kind][0]
            original, before = row["body"], self.receipt(s)
            first, header, text = original.split("\n", 2)
            meta = json.loads(header[5:-4])
            meta["signature"] = "0" * 64
            row["body"] = f"{first}\n<!-- {bot.encode(meta)} -->\n{text}"
            self.assertNotEqual(before, self.receipt(s))
            with self.assertRaises(ValueError):
                bot.observe(self.view(s), authenticate=True)
            row["body"] = original

    def test_public_http_reasons_are_static_and_pending(self):
        for i, (reason, message) in enumerate((
            ("model_rate_limited", "限流"), ("model_service_error", "服务暂时不可用"),
            ("model_bad_request", "请求格式"), ("model_access_denied", "访问被拒绝"),
            ("model_http", "模型服务请求失败"),
            ("response_too_large", "响应超过字节限制"), ("model_mismatch", "模型或推理配置不符"),
            ("invalid_choices", "响应缺少唯一有效的候选结果"),
        )):
            s = dict(report(run=77+i, status="pending"), reason=reason)
            self.publish(s)
            body = self.rows["summary"][0]["body"]
            self.assertIn(message, body)
            self.assertIn("请核对上述原因", body)
            self.assertLess(body.index(message), body.index("请核对上述原因"))
            self.assertNotIn(reason, body)
        self.assertFalse(self.rows["inline"])

    def acknowledgement(self, s, rid, wrapper=True):
        review_id = None
        if wrapper:
            r = self.add("reviews", "", state="COMMENTED", head=s["head"])
            r.update(author=bot.OWNER)
            review_id = r["id"]
        text = (f"<!-- pr-agent-fix:v1 {REPO} #43 root={rid} head={s['head']} -->\n"
                "已提交修复，请结合当前提交和检查结果复核。")
        reply = self.add("inline", text, reply_to=rid, review_id=review_id, last_edited_at=None)
        reply["author"] = bot.OWNER
        thread = next(t for t in self.rows["threads"] if t["comments"][0] == rid)
        thread["comments"].append(reply["id"])
        return reply

    def test_second_revision_lag_keeps_one_review_and_replies_in_place(self):
        def finding(line):
            return dict(FINDING, line=line, body=FINDING["body"] + f"第{line}行", severity="low")

        first = dict(report(), findings=[finding(15), finding(16)])
        for role in first["role_results"]:
            role["indices"] = [0, 1]
        bot.publish(first, bot.grouped(first, {"example.py": {15, 16}}), [])
        s = dict(report(NEXT, 78), findings=[finding(35)])
        self.rows["threads"][0]["outdated"] = True
        self.rows["inline"][0]["line"] = None
        self.acknowledgement(s, 2)
        self.acknowledgement(s, 4)
        pending = self.view(s)
        def delayed(report):
            nonlocal pending
            if pending and self.actions == ["review", "summary", "review"]:
                after, pending = pending, None
                return after
            return self.view(report)

        with patch.object(bot, "snapshot", side_effect=delayed):
            for _ in range(2):
                bot.publish(s, bot.grouped(s, {"example.py": {35}}), [])
        self.assertEqual(self.actions, ["review", "summary", "review", "reply", "reply", "update"])
        self.assertEqual([r["reply_to"] for r in self.rows["inline"][-2:]], [2, 4])
        self.assertEqual(self.backoff.call_count, 1)

    def test_inline_visible_before_review_and_cross_surface_count_lag(self):
        reads = 0
        def delayed(s):
            nonlocal reads
            view = self.view(s)
            if self.actions == ["review"]:
                reads += 1
                if reads == 1:
                    view["discussion"]["reviews"].clear()
                elif reads == 2:
                    raise bot.VisibilityLag("incomplete discussion")
            return view
        with patch.object(bot, "snapshot", side_effect=delayed):
            self.publish(report())
        self.assertEqual(self.actions, ["review", "summary"])
        self.assertEqual(self.backoff.call_count, 2)
        self.assertEqual(self.warnings.getvalue(), "")

    def test_read_lag_after_timeout_for_every_write_never_replays(self):
        self.timeout = True
        original = self.send
        pending = None

        def send(*args):
            nonlocal pending
            if len(args) >= 2 and args[1] != "GET":
                pending = deepcopy(self.rows)
            return original(*args)

        def delayed(s):
            nonlocal pending
            if pending is not None:
                result, pending = pending, None
                return dict(s, discussion=result)
            return self.view(s)

        with patch.object(bot, "api", side_effect=send), patch.object(bot, "snapshot", side_effect=delayed):
            self.publish(report())
            s = report(NEXT, 78, "clean")
            self.publish(s, self.verify(s, True))
        self.assertEqual(self.actions, ["review", "summary", "reply", "resolve", "update"])
        self.assertEqual(self.backoff.call_count, 5)

    def test_only_new_exact_ack_can_change_prewrite_or_final_view(self):
        self.publish(report())
        s = report(NEXT, 78, "clean")
        proofs = self.verify(s, True)
        old = self.view(s)
        self.acknowledgement(s, 2)
        calls = 0
        def late_ack(s):
            nonlocal calls
            calls += 1
            return old if calls == 1 else self.view(s)
        with patch.object(bot, "snapshot", side_effect=late_ack):
            self.publish(s, proofs)
        self.assertEqual(self.actions, ["review", "summary", "reply", "resolve", "update"])

    def test_exact_late_ack_on_final_read_keeps_resolution(self):
        self.publish(report())
        s = report(NEXT, 78, "clean")
        proofs = self.verify(s, True)
        self.publish(s, proofs)
        old = self.view(s)
        self.acknowledgement(s, 2, wrapper=False)
        with patch.object(bot, "snapshot", side_effect=[old, self.view(s), self.view(s)]):
            self.publish(s, proofs)
        self.assertEqual(self.actions, ["review", "summary", "reply", "resolve", "update"])

    def test_concurrent_edit_or_nonempty_wrapper_never_replans(self):
        self.publish(report())
        s = report(NEXT, 78, "clean")
        first = self.view(s)
        self.acknowledgement(s, 2)
        for target, field, value in (("inline", "last_edited_at", "edited"), ("reviews", "body", "manual"),
                                     ("inline", "author", "another"), ("inline", "body", "please resolve"),
                                     ("summary", "updated", "changed"), ("threads", "resolved", True)):
            changed = self.view(s)
            changed["discussion"][target][-1][field] = value
            with self.subTest(field=field), patch.object(bot, "snapshot", side_effect=[first, changed]):
                with self.assertRaises(ValueError):
                    self.publish(s)
        self.assertEqual(self.actions, ["review", "summary"])

    def test_bounded_incomplete_readback_and_fixed_diagnostic(self):
        with patch.object(bot, "api", side_effect=TimeoutError("private body")) as send:
            with self.assertRaises(ValueError):
                self.publish(report())
        self.assertEqual(send.call_count, 1)
        self.assertGreaterEqual(self.backoff.call_count, 1)
        self.assertLessEqual(self.backoff.call_count, 3)
        self.assertEqual(self.warnings.getvalue(), "::warning::PR_AGENT_PUBLISH_REVIEW_UNKNOWN\n")
        self.assertEqual(self.log.getvalue(), "")

    def two_threads(self):
        first = dict(report(), findings=[FINDING, dict(FINDING, line=3)])
        for role in first["role_results"]:
            role["indices"] = [0, 1]
        bot.publish(first, bot.grouped(first, {"example.py": {2, 3}}), [])
        self.log.seek(0)
        self.log.truncate()
        s = report(NEXT, 78, "clean")
        cases = {2: {"line": 2}, 4: {"line": 3}}
        self.enterContext(patch.object(bot, "cases", return_value=cases))
        return s, [bot.proof(s, rid, case) for rid, case in cases.items()]

    def test_reopened_after_confirmed_resolution_is_not_resolved_again(self):
        s, proofs = self.two_threads()
        def send(path, *args):
            response = self.send(path, *args)
            if path.endswith("/comments/4/replies"):
                self.assertTrue(self.rows["threads"][0]["resolved"])
                self.rows["threads"][0]["resolved"] = False
            return response

        with patch.object(bot, "api", side_effect=send), self.assertRaises(ValueError):
            self.publish(s, proofs)
        self.assertEqual(self.actions, ["review", "summary", "reply", "resolve", "reply"])
        self.assertFalse(self.rows["threads"][0]["resolved"])
        self.assertEqual(self.log.getvalue(), "")

    def test_previously_closed_thread_cannot_regress_during_another_reply(self):
        s, proofs = self.two_threads()
        self.rows["threads"][0]["resolved"] = True
        def send(path, *args):
            response = self.send(path, *args)
            if path.endswith("/comments/4/replies"):
                self.rows["threads"][0]["resolved"] = False
            return response

        with patch.object(bot, "api", side_effect=send), self.assertRaises(ValueError):
            self.publish(s, proofs)
        self.assertEqual(self.actions, ["review", "summary", "reply"])
        self.assertEqual(self.log.getvalue(), "")

    def test_disappearing_confirmed_reply_cannot_be_replayed(self):
        s, _ = self.two_threads()
        attempted = []
        def send(path, *args):
            attempted.append(path)
            response = self.send(path, *args)
            if path.endswith("/comments/4/replies"):
                removed = self.rows["threads"][0]["comments"].pop()
                self.rows["inline"] = [r for r in self.rows["inline"] if r["id"] != removed]
            return response

        with patch.object(bot, "api", side_effect=send), self.assertRaises(ValueError):
            self.publish(s)
        self.assertEqual(len(attempted), 2)
        self.assertEqual(self.log.getvalue(), "")

    def test_recovery_after_reply_committed_before_resolution(self):
        self.publish(report())
        s = report(NEXT, 78, "clean")
        proofs = self.verify(s, True)
        def before_resolve(path, *args):
            if path == "/graphql":
                raise TimeoutError()
            return self.send(path, *args)

        with patch.object(bot, "api", side_effect=before_resolve), self.assertRaises(ValueError):
            self.publish(s, proofs)
        self.assertEqual(self.actions, ["review", "summary", "reply"])
        retry = dict(s, run_attempt=2)
        self.publish(retry, self.verify(retry, True))
        self.assertEqual(self.actions, ["review", "summary", "reply", "resolve", "update"])
        self.assertTrue(self.rows["threads"][0]["resolved"])

    def test_timestamp_only_drift_does_not_repeat_or_block_writes(self):
        s, proofs = self.two_threads()
        count = 0
        def drift(s):
            nonlocal count
            count += 1
            view = self.view(s)
            view["discussion"]["inline"][0]["updated"] = str(count)
            return view
        with patch.object(bot, "snapshot", side_effect=drift):
            self.publish(s, proofs)
        self.assertEqual(self.actions, ["review", "summary", "reply", "resolve", "reply", "resolve", "update"])

    def handoff(self, s):
        view = self.view(s)
        summary = bot.observe(view, authenticate=True)["summary"]
        return bot.delegated_roots(summary)

    def test_delegation_requires_explicit_false_and_current_proof(self):
        self.publish(report())
        s = report(NEXT, 78, "clean")
        self.rows["threads"][0]["viewer_can_resolve"] = False
        proofs = self.verify(s, True)
        self.publish(s, proofs)
        self.publish(s, proofs)
        self.assertEqual(self.handoff(s), [2])
        self.assertEqual(self.actions, ["review", "summary", "reply", "update"])
        self.assertFalse(self.rows["threads"][0]["resolved"])
        self.assertIn("待本机关闭的已复验讨论编号：2", self.rows["summary"][0]["body"])
        later = dict(s, run_attempt=2)
        self.publish(later, proofs)  # a previous attempt's proof is not current
        self.assertEqual(self.handoff(later), [])
        self.assertNotIn("resolve", self.actions)

    def test_missing_capability_does_not_mutate_or_delegate(self):
        self.publish(report())
        s = report(NEXT, 78, "clean")
        del self.rows["threads"][0]["viewer_can_resolve"]
        self.publish(s, self.verify(s, True))
        self.assertEqual(self.actions, ["review", "summary", "reply", "update"])
        self.assertEqual(self.handoff(s), [])

    def test_capability_change_replans_before_mutation_without_relaxing_hmac(self):
        self.publish(report())
        s = report(NEXT, 78, "clean")
        proofs = self.verify(s, True)
        reads_after_reply = 0
        def revoked(s):
            nonlocal reads_after_reply
            if self.actions[-1] == "reply":
                reads_after_reply += 1
                if reads_after_reply > 1:
                    self.rows["threads"][0]["viewer_can_resolve"] = False
            return self.view(s)
        with patch.object(bot, "snapshot", side_effect=revoked):
            self.publish(s, proofs)
        self.assertEqual(self.handoff(s), [2])
        self.assertEqual(self.actions, ["review", "summary", "reply", "update"])

    def test_only_explicit_permission_denial_can_delegate(self):
        self.publish(report())
        s = report(NEXT, 78, "clean")
        proofs = self.verify(s, True)
        initial = deepcopy(self.rows)
        denied = "Resource not accessible by integration"
        for status, result, allowed in (
                (200, {"errors": [{"type": "FORBIDDEN", "path": ["resolveReviewThread"]}]}, True),
                (200, {"errors": [{"message": denied}]}, True),
                (403, {"message": denied}, True),
                (401, {"message": denied}, False), (500, {"message": denied}, False),
                (403, {"message": "API rate limit exceeded"}, False),
                (200, {"errors": [{"type": "FORBIDDEN", "path": ["unrelated"]}]}, False),
                (200, {"errors": [{"type": "FORBIDDEN"}, {"type": "INTERNAL"}]}, False),
                (200, {"errors": [{"type": "NOT_FOUND"}]}, False),
                (200, {"errors": [{"message": denied + " some other text"}]}, False)):
            with self.subTest(status=status, result=result):
                self.rows = deepcopy(initial)
                self.actions = []
                self.log.truncate(0)
                self.log.seek(0)
                def send(path, *args):
                    if path == "/graphql":
                        self.actions.append("attempt")
                        return GITHUB_API(path, *args)
                    return self.send(path, *args)

                with patch.dict(os.environ, {"GITHUB_TOKEN": "offline"}), \
                        patch.object(bot, "api", side_effect=send), \
                        patch.object(bot, "HTTPSConnection") as conn:
                    response = conn.return_value.getresponse.return_value
                    response.status = status
                    response.read.return_value = json.dumps(result).encode()
                    if allowed:
                        self.publish(s, proofs)
                        self.assertEqual(self.handoff(s), [2])
                        self.assertEqual(self.actions, ["reply", "attempt", "update"])
                        self.assertRegex(self.log.getvalue(), r"^PR_AGENT_PUBLICATION_V1=[a-f0-9]{64}\n$")
                    else:
                        with self.assertRaises(ValueError):
                            self.publish(s, proofs)
                        self.assertEqual(self.log.getvalue(), "")
                        self.assertEqual(self.actions, ["reply", "attempt"])
                    self.assertFalse(self.rows["threads"][0]["resolved"])
                    self.assertEqual(conn.return_value.request.call_count, 1)

    def test_delegation_keeps_only_open_verified_standalone_threads(self):
        s, proofs = self.two_threads()
        self.rows["threads"][0]["viewer_can_resolve"] = False
        self.publish(s, proofs)
        self.assertEqual(self.handoff(s), [2])
        self.assertTrue(self.rows["threads"][1]["resolved"])
        self.assertEqual(self.actions.count("resolve"), 1)
        old = self.receipt(s)
        self.rows["threads"][0]["resolved"] = True
        self.assertNotEqual(old, self.receipt(s))
        self.publish(s, proofs)
        self.assertEqual(self.handoff(s), [])

    def test_same_head_reuses_fixed_replies_but_reauthenticates_all_candidates(self):
        s, proofs = self.two_threads()
        for t in self.rows["threads"]:
            t["viewer_can_resolve"] = False
        self.publish(s, proofs)
        self.assertEqual(self.handoff(s), [2, 4])
        again = dict(s, run_attempt=2)
        proofs = [bot.proof(again, i, case) for i, case in bot.cases(again, {}).items()]
        self.publish(again, proofs)
        self.assertEqual(self.handoff(again), [2, 4])
        self.assertEqual(self.actions.count("reply"), 2)
        self.assertIn("本轮已确认 2 项修复", self.rows["summary"][0]["body"])
        manual = self.add("inline", "manual review", reply_to=2)
        manual["author"] = "reviewer"
        self.rows["threads"][0]["comments"].append(manual["id"])
        self.publish(again, proofs)
        self.assertEqual(self.handoff(again), [4])
        self.rows["inline"][3]["body"] += "伪造"
        with self.assertRaises(ValueError):
            self.publish(again, proofs)

    def test_handoff_parser_is_strict(self):
        prefix = "待本机关闭的已复验讨论编号："
        def summary(text, status="clean"):
            return dict(text=text, meta=dict(kind="summary", status=status))
        self.assertEqual(bot.delegated_roots(summary("其他说明")), [])
        self.assertEqual(bot.delegated_roots(summary(prefix + "123、456")), [123, 456])
        for text in ("", "0", "-1", "01", "1,2", "2、1", "1、1", "1 ", "1\n" + prefix + "2",
                     "1。", "１", "1、", "1 2", "1\n>" + prefix + "3"):
            with self.subTest(text=text), self.assertRaises(ValueError):
                bot.delegated_roots(summary(prefix + text))
        with self.assertRaises(ValueError):
            bot.delegated_roots(summary(prefix + "123", "pending"))

    def low_confidence(self, clean):
        rows = deepcopy(clean["role_results"])
        rows[1].update(status="pending", reason="low_confidence", indices=[])
        return dict(clean, run_attempt=2, status="pending", reason="low_confidence",
                    role_results=rows, agents=clean["agents"][:1])

    def test_later_pending_only_replaces_signed_clean_summary(self):
        clean, lines, output = self.verify_cli(TimeoutError("unavailable"))
        self.assertEqual(lines[-1], "PR_AGENT_VERIFY_STAGE=MODEL_REQUEST")
        output.assert_not_called()
        self.publish(clean)
        self.assertEqual(self.actions, ["review", "summary", "reply", "update"])
        self.assertIn("本轮未检出", self.rows["inline"][-1]["body"])
        self.acknowledgement(clean, 2)
        before = deepcopy(self.rows)
        old = self.receipt(clean)
        failed = self.low_confidence(clean)
        # Even a fix proof from the original attempt cannot authorize any action here.
        proofs = self.verify(clean, True)
        self.publish(failed, proofs)
        self.publish(failed, proofs)
        self.assertEqual(self.actions, ["review", "summary", "reply", "update", "update"])
        for collection in ("reviews", "inline", "threads"):
            self.assertEqual(before[collection], self.rows[collection])
        view = self.view(failed)
        owned = bot.observe(view, authenticate=True)
        current = owned["summary"]
        self.assertEqual(current["id"], before["summary"][0]["id"])
        self.assertEqual(current["meta"]["status"], "pending")
        self.assertEqual(current["meta"]["run_attempt"], 2)
        self.assertIn("置信度不足", current["text"])
        self.assertIn("需人工复核", current["text"])
        self.assertNotIn("双角色静态评审未发现", current["text"])
        self.assertEqual(bot.delegated_roots(current), [])
        new = bot.publication_digest(view, owned)
        self.assertNotEqual(new, old)
        self.assertEqual(self.log.getvalue().splitlines()[-1], "PR_AGENT_PUBLICATION_V1=" + new)
        with self.assertRaises(ValueError):
            self.publish(clean)
        with self.assertRaises(ValueError):
            self.publish(dict(clean, run_attempt=2))
        altered = deepcopy(failed)
        altered["role_results"][1]["reason"] = "model_timeout"
        with self.assertRaises(ValueError):
            self.publish(altered)
        self.assertEqual(self.receipt(failed), new)

    def test_pending_cannot_replace_a_findings_verdict_or_hide_partial_findings(self):
        previous = report()
        self.publish(previous)
        with self.assertRaises(ValueError):
            self.publish(self.low_confidence(report(status="clean")))
        clean = report(NEXT, 78, "clean")
        self.publish(clean)
        pending = self.low_confidence(clean)
        pending["role_results"][0].update(status="findings", indices=[0])
        pending["evidence"] = dict(agents=pending["agents"], findings=[FINDING])
        with self.assertRaises(ValueError):
            self.publish(pending)
        self.assertEqual(self.actions, ["review", "summary", "reply", "update"])

    def test_pending_retracts_delegation_without_altering_signed_history(self):
        self.publish(report())
        clean = report(NEXT, 78, "clean")
        self.rows["threads"][0]["viewer_can_resolve"] = False
        self.publish(clean, self.verify(clean, True))
        self.assertEqual(self.handoff(clean), [2])
        before = deepcopy(self.rows["inline"])
        failed = self.low_confidence(clean)
        self.publish(failed)
        self.assertEqual(self.handoff(failed), [])
        self.assertEqual(self.rows["inline"], before)
        self.assertNotIn("本轮已确认", self.rows["summary"][0]["body"])
        self.assertEqual(self.actions, ["review", "summary", "reply", "update", "update"])

    def test_no_downgrade_for_ambiguous_version_or_edited_summary(self):
        self.publish(report())
        clean = report(NEXT, 78, "clean")
        self.publish(clean)
        pending = self.low_confidence(clean)
        before = deepcopy(self.rows)
        for other in (dict(pending, run_attempt=1), dict(pending, run_id=77), report(NEXT, 79)):
            with self.subTest(other=other), self.assertRaises(ValueError):
                self.publish(other)
        self.rows["summary"][0]["body"] += " changed"
        with self.assertRaises(ValueError):
            self.publish(pending)
        self.rows["summary"].clear()
        with self.assertRaises(ValueError):
            self.publish(pending)
        self.assertEqual(before["inline"], self.rows["inline"])
        self.assertEqual(self.actions, ["review", "summary", "reply", "update"])

    def test_equal_attempt_cannot_switch_pending_to_complete(self):
        self.publish(report(status="pending"))
        with self.assertRaises(ValueError):
            self.publish(report(status="clean"))
        self.assertEqual(self.actions, ["summary"])

    def verify_cli(self, answer):
        from unittest.mock import mock_open
        self.publish(report())
        clean = report(NEXT, 78, "clean")
        raw = json.dumps(clean, ensure_ascii=False).encode()
        e = event()
        e["pull_request"]["head"]["sha"] = NEXT
        env = dict(os.environ, GITHUB_EVENT_PATH="event", GITHUB_OUTPUT="outputs",
                   GITHUB_TOKEN="dummy-token", GITHUB_RUN_ID="78", REPORT_SHA256=bot.sha256(raw).hexdigest())
        env.pop("PR_REVIEW_SIGNING_KEY")
        self.log.seek(0)
        self.log.truncate()
        settings = ("example.invalid", "/v1", "dummy-private", [("project", "example", "high")], {})
        with patch.dict(os.environ, env, clear=True), patch.object(Path, "read_bytes", return_value=raw), \
                patch.object(Path, "read_text", return_value=json.dumps(e)), \
                patch.object(review, "collect", return_value=("[]", {})), \
                patch.object(review, "config", return_value=settings), \
                patch.object(review, "request", side_effect=[answer]) as request, \
                patch("builtins.open", mock_open()) as output:
            bot.main("verify")
            request.assert_called_once()
        return clean, self.log.getvalue().splitlines(), output

    def test_verification_failure_preserves_exact_first_warning_and_safe_stage(self):
        _, lines, output = self.verify_cli(TimeoutError("do not print any customer content"))
        self.assertEqual(lines, [
            "::warning::Directed verification unavailable. Leave discussions open.",
            "PR_AGENT_VERIFY_STAGE=MODEL_REQUEST",
        ])
        self.assertEqual(self.warnings.getvalue(), "")
        output.assert_not_called()

    def test_invalid_verdict_has_distinct_safe_stage(self):
        answer = dict(model="example", choices=[dict(finish_reason="stop",
                      message=dict(role="assistant", content='{"fixed":["private"]}'))])
        _, lines, _ = self.verify_cli(answer)
        self.assertEqual(lines[-1], "PR_AGENT_VERIFY_STAGE=MODEL_RESPONSE")
        self.assertNotIn("private", str(lines))

    def test_negative_verdict_is_successful_empty_proof_not_unavailable(self):
        answer = dict(model="example", choices=[dict(finish_reason="stop",
                      message=dict(role="assistant", content='{"fixed":[false]}'))])
        _, lines, output = self.verify_cli(answer)
        self.assertEqual(lines, [])
        output().write.assert_any_call("proofs=[]")

    def test_gate_job_only_accepts_current_results(self):
        import subprocess
        import tempfile
        from textwrap import dedent

        path = Path(__file__).resolve().parents[1] / "workflows/pr-agent-review.yml"
        gate = path.read_text(encoding="utf-8").split("\n  gate:\n")[1]
        script = dedent(gate.split("        run: |\n", 1)[1].split("\n      - name:", 1)[0])
        self.assertNotIn("$" + "{{", script)
        bash = r"C:\Program Files\Git\bin\bash.exe" if os.name == "nt" else "/bin/bash"
        with tempfile.TemporaryDirectory() as directory:
            env = {k: v for k, v in os.environ.items() if k.upper() in
                   {"PATH", "PATHEXT", "COMSPEC", "SYSTEMROOT", "TEMP", "TMP"}}
            env.update(SCREEN="success", REVIEW="success", PUBLISH="success", VERDICT="clean",
                       HEAD_SHA=HEAD, BASE_SHA=BASE, GITHUB_SHA=BASE, GITHUB_RUN_ID="77",
                       GITHUB_RUN_ATTEMPT="1", REVIEWED_HEAD=HEAD, REVIEWED_BASE=BASE, REVIEWED_RUN="77",
                       REVIEWED_ATTEMPT="1", GITHUB_STEP_SUMMARY=Path(directory, "summary").as_posix())

            def execute(**updates):
                result = subprocess.run([bash, "--noprofile", "--norc", "-c", script],
                                        cwd=directory, env={**env, **updates}, timeout=10, capture_output=True,
                                        stdin=subprocess.DEVNULL, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
                return result.returncode

            self.assertEqual(execute(), 0)
            for name in ("SCREEN", "REVIEW", "PUBLISH"):
                for state in ("skipped", "failure", "cancelled", "neutral", ""):
                    with self.subTest(name=name, state=state):
                        self.assertNotEqual(execute(**{name: state}), 0)
            for name, value in dict(VERDICT="blocked", REVIEWED_HEAD=NEXT, REVIEWED_BASE=NEXT,
                                    GITHUB_SHA=HEAD, REVIEWED_RUN="76", REVIEWED_ATTEMPT="2").items():
                with self.subTest(name=name):
                    self.assertNotEqual(execute(**{name: value}), 0)
                    self.assertNotEqual(execute(**{name: ""}), 0)

    def test_workflow_isolation(self):
        text = (Path(__file__).resolve().parents[1] / "workflows/pr-agent-review.yml").read_text(encoding="utf-8")
        readonly, publish = text.split("\n  publish:\n")
        publish, gate = publish.split("\n  gate:\n")
        gate_name = gate.split("name: ", 1)[1].splitlines()[0]
        self.assertEqual(gate_name, "${{ github.event_name == 'pull_request_target' && 'PR Review Gate' || 'Manual review validation' }}")
        self.assertNotEqual(gate_name.split("|| '", 1)[1].split("'")[0], "PR Review Gate")
        self.assertIn("needs: [screen, review, publish]", gate)
        self.assertEqual(text.count("      - &unsigned-head"), 1)
        self.assertEqual(text.count("      - *unsigned-head"), 3)
        self.assertIn("check_name=Agent%20Review%20Complete&filter=all", readonly)
        self.assertIn("Push a new commit", readonly)
        self.assertIn("      - *unsigned-head\n      - *trusted-script", publish)
        self.assertIn("      - *unsigned-head\n      - name: Require a clean", gate)
        self.assertIn("always() && github.event_name == 'pull_request_target'", gate)
        self.assertIn("    permissions:\n      actions: read\n      checks: write\n      contents: write\n      pull-requests: write\n    steps:", gate)
        self.assertEqual(gate.count("permissions:"), 1)
        verdict, native = gate.split("      - name: Arm and verify native squash auto-merge")
        self.assertNotIn("github.token", verdict)
        self.assertIn("PR_GATE_AUTH: ${{ github.token }}", native)
        self.assertIn("expectedHeadOid: $head", native)
        self.assertIn('dict(__typename="Bot", login="github-actions", botId=41898282)', native)
        self.assertIn('dict(__typename="User", login=owner, userId=49052946)', native)
        self.assertNotIn("branchProtectionRule", native)
        self.assertNotIn("branches/main/protection", native)
        self.assertIn('api(f"repos/{repo}/branches/main")', native)
        self.assertIn('api(f"repos/{repo}/rules/branches/main")', native)
        self.assertRegex(native, r"(?m)^ +MAIN_RULESET_ID = [1-9][0-9]*$")
        self.assertIn("ruleset_id=MAIN_RULESET_ID", native)
        self.assertIn("ACTIONS_APP_ID = 15368", native)
        self.assertIn('checks("app_id")', native)
        self.assertIn('checks("integration_id")', native)
        self.assertIn("dismiss_stale_reviews_on_push=True", native)
        self.assertIn("do_not_enforce_on_create=False", native)
        self.assertIn("canonical(active) == canonical(expected)", native)
        self.assertIn("mergeMethod: SQUASH", native)
        self.assertIn('summary = "Agent Review Complete"', native)
        self.assertNotIn("Agent Review Complete", gate_name)
        self.assertIn("reviewThreads(first: 100)", native)
        self.assertIn('thread["isResolved"] is not True', native)
        self.assertIn('row["app"]["id"] == ACTIONS_APP_ID', native)
        self.assertIn('row["head_sha"] == head["sha"]', native)
        self.assertIn('row["conclusion"] == "success"', native)
        self.assertIn('row["external_id"] == receipt', native)
        self.assertIn("""row["details_url"] in (details, f"https://github.com/{repo}/runs/{row['id']}")""", native)
        self.assertLess(native.index("Native squash auto-merge was not confirmed"), native.index("check_id = publish_check(prior)"))
        self.assertNotIn("mergePullRequest(", native)
        self.assertNotIn("secrets.", gate)
        for key in ("gate", "gate_head", "gate_base", "gate_run", "gate_attempt"):
            self.assertIn("steps.comment.outputs." + key, publish)
            self.assertIn("needs.publish.outputs." + key, gate)
        self.assertNotIn("pull-requests: write", readonly)
        self.assertNotIn("PR_REVIEW_SIGNING_KEY", readonly)
        self.assertIn("environment:\n      name: pr-review-publish\n      deployment: false", publish)
        self.assertEqual(publish.count("secrets."), 1)
        self.assertNotIn("OPENDESIGN", publish)
        setup, writer = publish.rsplit("      - name: ", 1)
        self.assertNotIn("secrets.", setup)
        self.assertIn("PR_REVIEW_SIGNING_KEY: ${{ secrets.PR_REVIEW_SIGNING_KEY }}", writer)
        self.assertIn("python3 -I -B pr_agent_publish.py publish", writer)
        self.assertNotIn("checkout", text)
        self.assertIn("pull-requests: write", publish)
        self.assertIn("needs: review", publish)
        self.assertIn("vars.PR_REVIEW_PUBLISHER == 'bot'", publish)
        self.assertIn("github.event_name == 'pull_request_target'", publish)
        self.assertIn("needs.review.outputs.digest", publish)
        self.assertIn("digest-mismatch: error", publish)
        self.assertIn("actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333", publish)
        self.assertEqual(text.count("uses:"), 2)


if __name__ == "__main__":
    unittest.main()
