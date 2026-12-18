"""ChatGPT Web Relay 的最小 Python 客户端（Cookbook 配套，未在真实网页实测）。

用法：
    from relay_client import ask_relay
    res = ask_relay("用三句话解释什么是 smoke test")
    print(res["report"])

接口依据：上游 docs/consumer-integration-guide.md
  POST /jobs -> GET /jobs/<id> 轮询 -> GET /jobs/<id>/result.json
"""

from __future__ import annotations

import json
import time
import urllib.error
import urllib.request

RELAY_BASE_URL = "http://127.0.0.1:8787"
FINAL_STATUSES = {"completed", "failed", "needs_user_input"}


def _request(method: str, path: str, body: dict | None = None) -> dict:
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(
        RELAY_BASE_URL + path,
        data=data,
        method=method,
        headers={"content-type": "application/json"} if data else {},
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.loads(resp.read().decode("utf-8"))


def create_job(prompt: str, mode: str = "normal", conversation: str = "new") -> dict:
    """mode: normal | deep_research | create_image；conversation: new | current"""
    return _request("POST", "/jobs", {"prompt": prompt, "mode": mode, "conversation": conversation})


def wait_for_job(job_id: str, interval_s: float = 1.5, timeout_s: float = 600) -> dict:
    started = time.monotonic()
    while time.monotonic() - started < timeout_s:
        job = _request("GET", f"/jobs/{job_id}")
        status = job.get("status")
        if status == "completed":
            return job
        if status in FINAL_STATUSES:
            raise RuntimeError(f"{status}: {job.get('error') or 'Relay job did not complete.'}")
        time.sleep(interval_s)
    raise TimeoutError(f"Timed out waiting for relay job: {job_id}")


def fetch_result_json(job_id: str) -> dict:
    return _request("GET", f"/jobs/{job_id}/result.json")


def ask_relay(prompt: str, mode: str = "normal", conversation: str = "new") -> dict:
    """提交一个任务并等到完成，返回 result.json 的结构化结果。"""
    created = create_job(prompt, mode=mode, conversation=conversation)
    timeout_s = 35 * 60 if mode == "deep_research" else 10 * 60
    wait_for_job(created["id"], timeout_s=timeout_s)
    return fetch_result_json(created["id"])


if __name__ == "__main__":
    import sys

    prompt = " ".join(sys.argv[1:]) or "Reply with exactly: relay smoke ok"
    try:
        result = ask_relay(prompt)
    except (urllib.error.URLError, RuntimeError, TimeoutError) as exc:
        # needs_user_input 属于浏览器状态问题：去 relay 浏览器窗口完成登录/验证
        print(f"relay 调用失败：{exc}")
        raise SystemExit(1)
    print(result.get("report", ""))
