#!/usr/bin/env python3
"""
AAP <-> REAL Bench v2 (agi-inc/agisdk) 原生闭环桥接脚本。

核心机制（解决双浏览器会话隔离问题，100% 复用官方托管站点与官方确定性评分器）：
1. 通过 `agisdk.REAL.browsergym.webclones.task_config.TaskConfig` 读取官方 REAL Bench v2 任务（121 题，全确定性评估）；
2. 在同一个 AAP Chrome Provider（默认 `ai`）内顺序执行官方 3 步闭环：
   - 重置态：调用 AAP `browser_extract`（零 LLM）访问 `<url>/config?run_id=0&task_id=v2.<tid>&latency=0`；
   - 执行态：调用 AAP `browser_task`（L2，默认 `deepseek-v4.1-flash`）在 `<url>` 上执行官方 `goal`（严格透传思考档位/协议/视觉保真度等受控变量）；
   - 结算态：调用 AAP `browser_extract`（零 LLM）访问 `<url>/finish` 读取 `<pre>` 内的官方 `env_state` JSON；
3. 直接调用官方 `WebCloneEvaluator(task_config).evaluate(env_state, model_response)` 得出确定性通过/失败判定；
4. 输出结构化原始结果 JSON，直接交给 `real-bench-adapter.mjs --mode import-results` 生成标准 AAP 协议记分卡与双轨总榜。

示例：
  .local/eval/venv-real/Scripts/python.exe -B mcp/browser_task/benchmarks/adapters/real_bench_aap_agent.py --check
  .local/eval/venv-real/Scripts/python.exe -B mcp/browser_task/benchmarks/adapters/real_bench_aap_agent.py \
      --sample-per-site 1 --model deepseek-v4.1-flash --thinking enabled --thinking-budget 2048 \
      --trials 1 --out .local/eval/real-raw.json
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Any, Dict, List, Optional


REPO_ROOT = Path(__file__).resolve().parents[4]
AAP_L2_ENTRY = REPO_ROOT / "mcp" / "browser_task" / "aap-browser.mjs"


class AapMcpStdioClient:
    """极简零依赖 MCP stdio JSON-RPC 2.0 客户端，用于直接驱动 AAP L2（aap-browser.mjs）。"""

    def __init__(self, entry_path: Path, node_bin: str = "node", extra_env: Optional[Dict[str, str]] = None):
        self.entry_path = entry_path
        self.node_bin = node_bin
        self.extra_env = extra_env or {}
        self._proc: Optional[subprocess.Popen[str]] = None
        self._next_id = 1

    def start(self) -> None:
        env = os.environ.copy()
        env.update(self.extra_env)
        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
        self._proc = subprocess.Popen(
            [self.node_bin, str(self.entry_path)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            bufsize=1,
            env=env,
            creationflags=creationflags,
        )
        self._rpc(
            "initialize",
            {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": {"name": "aap-real-bench-bridge", "version": "2.0.0"},
            },
        )
        self._notify("notifications/initialized", {})

    def _notify(self, method: str, params: Dict[str, Any]) -> None:
        assert self._proc and self._proc.stdin
        payload = {"jsonrpc": "2.0", "method": method, "params": params}
        self._proc.stdin.write(json.dumps(payload, ensure_ascii=False) + "\n")
        self._proc.stdin.flush()

    def _rpc(self, method: str, params: Dict[str, Any]) -> Dict[str, Any]:
        assert self._proc and self._proc.stdin and self._proc.stdout
        req_id = self._next_id
        self._next_id += 1
        payload = {"jsonrpc": "2.0", "id": req_id, "method": method, "params": params}
        self._proc.stdin.write(json.dumps(payload, ensure_ascii=False) + "\n")
        self._proc.stdin.flush()

        while True:
            line = self._proc.stdout.readline()
            if not line:
                err_tail = self._proc.stderr.read() if self._proc.stderr else ""
                raise RuntimeError(f"AAP MCP process closed unexpectedly: {err_tail[-400:]}")
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except json.JSONDecodeError:
                continue
            if msg.get("id") == req_id:
                if "error" in msg:
                    raise RuntimeError(f"MCP error: {msg['error']}")
                return msg.get("result", {})

    def call_tool(self, name: str, arguments: Dict[str, Any]) -> Dict[str, Any]:
        return self._rpc("tools/call", {"name": name, "arguments": arguments})

    def close(self) -> None:
        if not self._proc:
            return
        try:
            if self._proc.stdin:
                self._proc.stdin.close()
            self._proc.wait(timeout=5)
        except Exception:
            self._proc.kill()
        finally:
            self._proc = None


def check_environment(node_bin: str) -> Dict[str, Any]:
    info: Dict[str, Any] = {
        "python": sys.executable,
        "pythonVersion": sys.version.split()[0],
        "nodeBin": shutil.which(node_bin) or node_bin,
        "l2EntryExists": AAP_L2_ENTRY.exists(),
        "agisdkInstalled": False,
        "v2TaskCount": 0,
    }
    try:
        from agisdk.REAL.browsergym.webclones import task_config  # type: ignore

        info["agisdkInstalled"] = True
        info["v2TaskCount"] = len(task_config.TASKS_BY_VERSION.get("v2", []))
    except Exception as exc:
        info["error"] = str(exc)
        info["installHint"] = "pip install agisdk && playwright install chromium"
    return info


def _load_registry_blocklists(registry_arg: str) -> tuple[Dict[str, Any], set[str], set[str]]:
    reg_path = Path(registry_arg) if registry_arg else (REPO_ROOT / "mcp" / "browser_task" / "benchmarks" / "suite-registry.json")
    if not reg_path.exists():
        return {}, set(), set()
    reg = json.loads(reg_path.read_text(encoding="utf-8"))
    rb = reg.get("realBenchV2") or {}
    excluded_ids = {
        (item["id"] if isinstance(item, dict) else str(item)).strip()
        for item in (rb.get("excluded") or [])
        if (item["id"] if isinstance(item, dict) else str(item)).strip()
    }
    retired_sites = {
        (item["site"] if isinstance(item, dict) else str(item)).strip().lower()
        for item in (rb.get("retiredSites") or [])
        if (item["site"] if isinstance(item, dict) else str(item)).strip()
    }
    return rb, excluded_ids, retired_sites


def select_real_task_ids(args: argparse.Namespace) -> List[str]:
    from agisdk.REAL.browsergym.webclones import task_config  # type: ignore

    version = args.task_version or "v2"
    all_ids = sorted(task_config.TASKS_BY_VERSION.get(version, task_config.TASKS))
    rb, registry_excluded_ids, registry_retired_sites = _load_registry_blocklists(args.registry)

    excluded_sites = {s.strip().lower() for s in (args.exclude_sites or "").split(",") if s.strip()}
    if not getattr(args, "include_excluded", False):
        excluded_sites |= registry_retired_sites
        all_ids = [t for t in all_ids if t not in registry_excluded_ids]
    if excluded_sites:
        all_ids = [t for t in all_ids if t.split("-")[0].lower() not in excluded_sites]

    if args.suite_tier:
        tier_key = args.suite_tier.strip().lower()
        tier_map = {
            "active-eval": list(rb.get("activeEval") or []),
            "active": list(rb.get("activeEval") or []),
            "holdout": list(rb.get("holdout") or []),
            "regression": [item["id"] if isinstance(item, dict) else item for item in (rb.get("regression") or [])],
            "reserve": list(rb.get("reserve") or []),
        }
        if tier_key not in tier_map:
            raise ValueError(f"Unsupported --suite-tier: {args.suite_tier}")
        wanted = [t for t in tier_map[tier_key] if t in all_ids]
        return wanted[: args.limit] if args.limit else wanted

    if args.task_ids:
        wanted = [t.strip() for t in args.task_ids.split(",") if t.strip()]
        return [t for t in wanted if t in all_ids]

    if args.task_name:
        return [t for t in all_ids if t == args.task_name or f"{version}.{t}" == args.task_name]

    if args.task_type:
        sites = {s.strip().lower() for s in args.task_type.split(",") if s.strip()}
        filtered = [t for t in all_ids if t.split("-")[0].lower() in sites]
        return filtered[: args.limit] if args.limit else filtered

    if args.sample_per_site and args.sample_per_site > 0:
        by_site: Dict[str, List[str]] = {}
        for tid in all_ids:
            site = tid.split("-")[0]
            by_site.setdefault(site, []).append(tid)
        picked: List[str] = []
        for site in sorted(by_site.keys()):
            picked.extend(by_site[site][: args.sample_per_site])
        return picked[: args.limit] if args.limit else picked

    return all_ids[: args.limit] if args.limit else all_ids


def build_aap_env(args: argparse.Namespace) -> Dict[str, str]:
    return {
        "AAP_BROWSER_VISUAL_FIDELITY": args.visual_fidelity,
    }


def fetch_finish_env_state(client: AapMcpStdioClient, finish_url: str, provider: str = "", retries: int = 2) -> Dict[str, Any]:
    """通过 browser_extract(keepSession=true + probe) 无损分片读取任意体积的 /finish <pre> JSON（含瞬态重试）。"""
    for attempt in range(max(1, retries)):
        try:
            state = _fetch_finish_env_state_once(client, finish_url, provider=provider)
            if state:
                return state
        except Exception:
            if attempt + 1 >= retries:
                return {}
        if attempt + 1 < retries:
            time.sleep(1.0)
    return {}


def _fetch_finish_env_state_once(client: AapMcpStdioClient, finish_url: str, provider: str = "") -> Dict[str, Any]:
    """单次读取 /finish <pre> JSON：页内压缩为紧凑 JSON 后转 UTF-8 Base64 分片，100% 比特无损且免疫转义膨胀与正则误改。"""
    slice_len = 3600
    slices_per_call = 7  # 25.2KB 纯 ASCII Base64，序列化后恒 < 26KB，安全低于 32KB probe 上限
    batch_span = slice_len * slices_per_call

    def make_probe(start_off: int) -> str:
        return (
            f"({{ doc }}) => {{ "
            f"let b64 = ''; "
            f"if (globalThis.__aapFinishB64 && globalThis.__aapFinishHref === location.href) {{ b64 = globalThis.__aapFinishB64; }} "
            f"else {{ "
            f"  const el = doc.querySelector('pre'); "
            f"  const src = (el ? el.innerText : '') || (doc.body ? doc.body.innerText : ''); "
            f"  const trimmed = src.trim(); "
            f"  let raw = trimmed; "
            f"  try {{ raw = JSON.stringify(JSON.parse(trimmed)); }} "
            f"  catch {{ const s = trimmed.indexOf('{{'); const e = trimmed.lastIndexOf('}}'); "
            f"    if (s !== -1 && e > s) {{ try {{ raw = JSON.stringify(JSON.parse(trimmed.slice(s, e + 1))); }} catch {{ raw = trimmed.slice(s, e + 1); }} }} "
            f"  }} "
            f"  const bytes = new TextEncoder().encode(raw); "
            f"  let bin = ''; "
            f"  for (let i = 0; i < bytes.length; i += 8192) {{ bin += String.fromCharCode(...bytes.subarray(i, i + 8192)); }} "
            f"  b64 = btoa(bin); "
            f"  globalThis.__aapFinishB64 = b64; globalThis.__aapFinishHref = location.href; "
            f"}} "
            f"const parts = []; for (let i = 0; i < {slices_per_call}; i++) {{ "
            f"  const s = {start_off} + i * {slice_len}; if (s >= b64.length) break; "
            f"  parts.push(b64.slice(s, s + {slice_len})); "
            f"}} "
            f"return {{ len: b64.length, encoding: 'base64', parts }}; }}"
        )

    base_args: Dict[str, Any] = {
        "startUrl": finish_url,
        "keepSession": True,
        "probe": make_probe(0),
        "maxTextChars": 200,
        "waitFor": {"selector": "pre", "ms": 1500, "timeoutMs": 15000},
    }
    if provider:
        base_args["provider"] = provider
    first = client.call_tool("browser_extract", base_args)
    sc = first.get("structuredContent") or {}
    sid = sc.get("sessionId")
    probe_val = sc.get("probeResult")
    if not isinstance(probe_val, dict):
        return {}
    total_len = int(probe_val.get("len") or 0)
    chunks: List[str] = [str(p) for p in (probe_val.get("parts") or [])]
    offset = sum(len(c) for c in chunks)

    try:
        while sid and offset < total_len:
            keep_more = (offset + batch_span) < total_len
            nxt = client.call_tool(
                "browser_extract",
                {
                    "sessionId": sid,
                    "keepSession": keep_more,
                    "maxTextChars": 200,
                    "probe": make_probe(offset),
                },
            )
            nxt_sc = nxt.get("structuredContent") or {}
            nxt_val = nxt_sc.get("probeResult")
            if not isinstance(nxt_val, dict):
                break
            parts = [str(p) for p in (nxt_val.get("parts") or [])]
            if not parts:
                break
            chunks.extend(parts)
            offset += sum(len(p) for p in parts)
    finally:
        if sid and total_len <= batch_span:
            try:
                client.call_tool(
                    "browser_extract",
                    {"sessionId": sid, "keepSession": False, "maxTextChars": 200},
                )
            except Exception:
                pass

    raw_joined = "".join(chunks).strip()
    if not raw_joined:
        return {}
    if probe_val.get("encoding") == "base64":
        try:
            raw_text = base64.b64decode(raw_joined).decode("utf-8")
        except Exception:
            return {}
    else:
        raw_text = raw_joined
    if not raw_text:
        return {}
    try:
        parsed = json.loads(raw_text)
        return parsed if isinstance(parsed, dict) else {}
    except Exception:
        start = raw_text.find("{")
        end = raw_text.rfind("}")
        if start != -1 and end > start:
            try:
                parsed = json.loads(raw_text[start : end + 1])
                return parsed if isinstance(parsed, dict) else {}
            except Exception:
                return {}
        return {}


def run_native_real_bench(args: argparse.Namespace) -> List[Dict[str, Any]]:
    from agisdk.REAL.browsergym.webclones.evaluate import WebCloneEvaluator  # type: ignore
    from agisdk.REAL.browsergym.webclones.task_config import TaskConfig  # type: ignore
    from agisdk.REAL.logging import logger as rich_logger  # type: ignore

    # 静默 agisdk 每次打印整份 250KB env_state JSON 的控制台刷屏
    rich_logger.info = lambda *a, **kw: None
    rich_logger.print = lambda *a, **kw: None

    task_ids = select_real_task_ids(args)
    if not task_ids:
        raise RuntimeError("No REAL Bench tasks matched the selection filters.")

    entry = AAP_L2_ENTRY
    providers = [p.strip() for p in (args.providers or args.provider or "ai").split(",") if p.strip()]
    max_workers = max(1, min(int(args.concurrency or 1), len(task_ids)))
    # 按 (provider, site) 细粒度加锁：不同 Chrome Profile 拥有完全隔离的 localStorage/IndexedDB/Cookie，
    # 同一站点在不同 Profile 上可完全并发，避免跨 Profile 无效串行；同一 (provider, site) 内仍严格串行防状态串扰。
    sched_cond = threading.Condition()
    busy_provider_site: set[tuple[str, str]] = set()
    provider_inflight: Dict[str, int] = {p: 0 for p in providers}
    print_lock = threading.Lock()

    def acquire_provider_for_site(site: str) -> str:
        with sched_cond:
            while True:
                candidates = [p for p in providers if (p, site) not in busy_provider_site]
                if candidates:
                    chosen = min(candidates, key=lambda p: provider_inflight.get(p, 0))
                    busy_provider_site.add((chosen, site))
                    provider_inflight[chosen] = provider_inflight.get(chosen, 0) + 1
                    return chosen
                sched_cond.wait(timeout=0.5)

    def release_provider_for_site(provider_name: str, site: str) -> None:
        with sched_cond:
            busy_provider_site.discard((provider_name, site))
            provider_inflight[provider_name] = max(0, provider_inflight.get(provider_name, 1) - 1)
            sched_cond.notify_all()

    def run_one_task(idx: int, tid: str) -> List[Dict[str, Any]]:
        tc = TaskConfig(tid, args.task_version)
        base_url = tc.get_start_url().rstrip("/")
        goal = tc.get_goal()
        site = tid.split("-")[0]
        canonical_id = f"{args.task_version}.{tid}"
        evaluator = WebCloneEvaluator(tc)
        task_records: List[Dict[str, Any]] = []
        chosen_provider = acquire_provider_for_site(site)

        try:
            # 每个站点任务使用独立临时 AAP_STATE_DB（不改 AAP_DATA_DIR，保留 Chrome Native Host 配对），彻底杜绝 SQLite 账本跨模型/跨试验串号
            isolated_state_dir = tempfile.mkdtemp(prefix=f"aap-real-{site}-")
            worker_env = build_aap_env(args)
            worker_env["AAP_STATE_DB"] = str(Path(isolated_state_dir) / "aap.db")
            client = AapMcpStdioClient(entry, node_bin=args.node_bin, extra_env=worker_env)
            client.start()
            try:
                for trial in range(1, args.trials + 1):
                    started = time.monotonic()
                    run_nonce = uuid.uuid4().hex[:10]
                    config_url = f"{base_url}/config?run_id=0&task_id={canonical_id}&latency=0"
                    finish_url = f"{base_url}/finish"
                    task_start_url = f"{base_url}/?_aap_eval={run_nonce}"
                    usage = None
                    answer = None
                    exec_err = None
                    trace_id = None
                    model_requests = None
                    error_code = None
                    error_cause = None
                    env_state: Dict[str, Any] = {}
                    reward = 0.0
                    eval_msg = ""

                    try:
                        # Step 1: 引擎级 CDP Storage.clearDataForOrigin + IndexedDB/localStorage 全清，再加载 /config（偶发冷启动瞬断允许退避重试，失败严禁继续）
                        reset_res: Dict[str, Any] = {}
                        for reset_attempt in range(3):
                            reset_res = client.call_tool(
                                "browser_batch",
                                {
                                    "startUrl": config_url,
                                    "provider": chosen_provider,
                                    "clearOriginStorage": True,
                                    "steps": [{"op": "wait", "ms": 1500}],
                                    "timeoutMs": 20000,
                                },
                            )
                            if not reset_res.get("isError"):
                                break
                            if reset_attempt < 2:
                                time.sleep(1.5 * (reset_attempt + 1))
                        if reset_res.get("isError"):
                            raise RuntimeError(f"Origin state reset failed: {reset_res.get('content')}")
                        client.call_tool(
                            "browser_extract",
                            {
                                "startUrl": finish_url,
                                "provider": chosen_provider,
                                "maxTextChars": 200,
                                "waitFor": {"selector": "pre", "ms": 800, "timeoutMs": 15000},
                            },
                        )

                        # Step 2: 在同一浏览器 Provider 上由 AAP L2 执行任务（带独立 ?_aap_eval nonce 杜绝幂等账本冲突）
                        task_res = client.call_tool(
                            "browser_task",
                            {
                                "goal": goal,
                                "startUrl": task_start_url,
                                "session": "existing",
                                "provider": chosen_provider,
                                "timeoutMs": args.timeout_ms,
                                "visualFidelity": args.visual_fidelity,
                            },
                        )

                        sc = task_res.get("structuredContent") or {}
                        usage = sc.get("usage")
                        answer = sc.get("answer")
                        trace_id = sc.get("traceId")
                        model_requests = sc.get("modelRequests")
                        error_code = None
                        error_cause = None
                        if task_res.get("isError"):
                            err_obj = sc.get("error")
                            if isinstance(err_obj, dict):
                                error_code = err_obj.get("code")
                                error_cause = err_obj.get("cause")
                                exec_err = err_obj.get("message") or str(err_obj)
                            else:
                                exec_err = str(err_obj or "browser_task failed")

                        # Step 3: 零 LLM 无损分片提取官方 /finish env_state JSON
                        env_state = fetch_finish_env_state(client, finish_url, provider=chosen_provider)

                        # Step 4: 官方 WebCloneEvaluator 确定性评分
                        model_resp = answer if isinstance(answer, str) else json.dumps(answer, ensure_ascii=False)
                        if env_state:
                            reward, _, eval_msg, _ = evaluator.evaluate(env_state, model_resp or "")
                        else:
                            eval_msg = "Failed to read /finish env_state JSON from webclone"
                    except Exception as exc:
                        exec_err = str(exc)

                    elapsed_ms = int((time.monotonic() - started) * 1000)
                    ok = float(reward or 0.0) > 0.0
                    record = {
                        "task_id": canonical_id,
                        "site": site,
                        "provider": chosen_provider,
                        "title": f"[REAL/{site}] {canonical_id}: {goal[:64]}",
                        "trial": trial,
                        "success": ok,
                        "cum_reward": float(reward or 0.0),
                        "elapsedMs": elapsed_ms,
                        "usage": usage,
                        "traceId": trace_id,
                        "modelRequests": model_requests,
                        "answer": answer,
                        "errorCode": None if ok else error_code,
                        "errorCause": None if ok else error_cause,
                        "error": None if ok else (exec_err or eval_msg or "REAL WebCloneEvaluator returned reward=0"),
                    }
                    task_records.append(record)
                    with print_lock:
                        if args.suite_tier == "holdout":
                            print(
                                json.dumps(
                                    {
                                        "task_id": canonical_id,
                                        "site": site,
                                        "trial": trial,
                                        "ok": ok,
                                        "elapsedMs": elapsed_ms,
                                        "hasEnvState": bool(env_state),
                                        "blindHoldout": True,
                                    },
                                    ensure_ascii=False,
                                ),
                                flush=True,
                            )
                        else:
                            print(
                                json.dumps(
                                    {
                                        "task_id": canonical_id,
                                        "provider": chosen_provider,
                                        "trial": trial,
                                        "ok": ok,
                                        "elapsedMs": elapsed_ms,
                                        "hasEnvState": bool(env_state),
                                        "error": record["error"],
                                    },
                                    ensure_ascii=False,
                                ),
                                flush=True,
                            )
            finally:
                client.close()
                shutil.rmtree(isolated_state_dir, ignore_errors=True)
        finally:
            release_provider_for_site(chosen_provider, site)
        return task_records

    all_records: List[Dict[str, Any]] = []
    if max_workers <= 1:
        for idx, tid in enumerate(task_ids):
            all_records.extend(run_one_task(idx, tid))
    else:
        ordered: Dict[int, List[Dict[str, Any]]] = {}
        with ThreadPoolExecutor(max_workers=max_workers) as pool:
            futs = {pool.submit(run_one_task, idx, tid): idx for idx, tid in enumerate(task_ids)}
            for fut in as_completed(futs):
                idx = futs[fut]
                ordered[idx] = fut.result()
        for idx in sorted(ordered.keys()):
            all_records.extend(ordered[idx])

    return all_records


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="AAP <-> REAL Bench v2 (agisdk) Native Bridge")
    parser.add_argument("--check", action="store_true", help="Check Python/Node/agisdk readiness and exit")
    parser.add_argument("--task-version", default="v2", choices=["v1", "v2"])
    parser.add_argument("--task-type", default="", help="Comma-separated REAL Bench site slugs (e.g. omnizon,gomail)")
    parser.add_argument("--task-name", default="", help="Single REAL Bench task name (e.g. omnizon-1)")
    parser.add_argument("--task-ids", default="", help="Comma-separated REAL Bench task IDs (e.g. omnizon-1,gomail-1)")
    parser.add_argument("--suite-tier", default="", choices=["", "active-eval", "holdout", "regression", "reserve"], help="Select tasks from suite-registry.json anti-overfitting lifecycle tier")
    parser.add_argument("--registry", default="", help="Optional path to suite-registry.json (defaults to repo benchmarks/suite-registry.json)")
    parser.add_argument("--exclude-sites", default="", help="Comma-separated site slugs to exclude (e.g. zilloft)")
    parser.add_argument("--include-excluded", action="store_true", help="Include registry-quarantined excluded tasks and retiredSites (default: always filtered out)")
    parser.add_argument("--sample-per-site", type=int, default=0, help="Stratified sample N tasks per app across all 11 apps")
    parser.add_argument("--limit", type=int, default=0)
    parser.add_argument("--provider", default="ai", help="Single paired Chrome provider name")
    parser.add_argument("--providers", default="", help="Comma-separated paired Chrome providers for parallel runs (e.g. ai,default)")
    parser.add_argument("--concurrency", type=int, default=14, help="Max concurrent (provider, site) tasks (default 14)")
    parser.add_argument("--visual-fidelity", choices=["standard", "high"], default="standard")
    parser.add_argument("--timeout-ms", type=int, default=150000)
    parser.add_argument("--trials", type=int, default=1)
    parser.add_argument("--node-bin", default="node")
    parser.add_argument("--out", default="", help="Output path for raw REAL Bench results JSON")
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    if args.check:
        status = check_environment(args.node_bin)
        print(json.dumps(status, indent=2, ensure_ascii=False))
        return 0 if (status["agisdkInstalled"] and status["l2EntryExists"]) else 1

    records = run_native_real_bench(args)
    payload = {
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "suite": "real-bench",
        "suiteTier": args.suite_tier or "custom",
        "blindHoldout": (args.suite_tier == "holdout"),
        "taskVersion": args.task_version,
        "driver": "l2",
        "model": "deepseek-v4.1-flash",
        "experimentConfig": {
            "thinking": "disabled",
            "visualFidelity": args.visual_fidelity,
            "provider": args.provider,
        },
        "trials": args.trials,
        "results": records,
    }
    if args.out:
        out_path = Path(args.out).resolve()
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print(json.dumps({"ok": True, "out": str(out_path), "records": len(records)}))
    else:
        print(json.dumps(payload, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
