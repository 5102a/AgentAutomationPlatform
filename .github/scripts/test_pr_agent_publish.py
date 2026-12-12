"""Offline tests. No GitHub connection, token, workflow runner or model required."""
from copy import deepcopy
import json
import os
import secrets
from pathlib import Path
import unittest
from unittest.mock import patch

import pr_agent_publish as bot
import pr_agent_review as review

REPO, HEAD, BASE, NEXT = "5102a/personal-skills", "a" * 40, "b" * 40, "c" * 40
FINDING = dict(path="example.py", line=2, severity="medium",
               body="触发：输入等于上限；影响：合法值被丢弃；修复：允许上限值；验收：上限值应被接收")
AGENTS = [dict(role=r, model="example", effort="high") for r in ("correctness", "project")]


def report(head=HEAD, run=77, status="findings"):
    return dict(repo=REPO, number=43, schema=1, head=head, base=BASE, run_id=run, run_attempt=1,
                reason="timeout" if status == "pending" else "reviewed", status=status,
                agents=[] if status == "pending" else AGENTS, findings=[FINDING] if status == "findings" else [])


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
        self.rows = dict(inline=[], summary=[], threads=[], reviews=[])
        self.actions = []
        self.enterContext(patch.object(bot, "live", return_value=event()["pull_request"]))
        self.enterContext(patch.object(bot, "snapshot", side_effect=self.view))
        self.enterContext(patch.object(bot, "api", side_effect=self.send))
        self.enterContext(patch.object(review, "request", side_effect=AssertionError("offline")))
        self.timeout = False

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
                                                 resolved=False, outdated=False))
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

    def test_pending_and_clean_summaries(self):
        self.publish(dict(report(status="pending"), evidence={"body": "private"}))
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
        reply["author"] = bot.OWNER
        self.rows["threads"][0]["comments"].append(reply["id"])
        self.publish(s, proofs)
        self.publish(s, proofs)
        self.assertEqual(self.actions, ["review", "summary", "reply", "resolve", "update"])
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
        reply.update(author=bot.OWNER, updated="later")
        self.rows["threads"][0]["comments"].append(reply["id"])
        self.publish(s, proofs)
        self.assertNotIn("resolve", self.actions)

    def test_outdated_anchor_with_identical_issue_stays_in_thread(self):
        self.publish(report())
        self.rows["threads"][0]["outdated"] = True
        self.rows["inline"][0]["line"] = None
        self.publish(report(NEXT, 78))
        self.assertEqual(self.actions, ["review", "summary", "reply", "update"])

    def test_workflow_isolation(self):
        text = (Path(__file__).resolve().parents[1] / "workflows/pr-agent-review.yml").read_text(encoding="utf-8")
        readonly, publish = text.split("\n  publish:\n")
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
