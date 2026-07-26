#!/usr/bin/env python3
"""
agy-expert.py
通过 agy CLI 执行问题，从本地 SQLite 提取 assistant 回复。
用法:
  python agy-expert.py "你的问题" [--model MODEL] [--timeout SECONDS]
"""
import subprocess, sqlite3, re, os, sys, glob, json, time, tempfile

def get_latest_conv_db():
    base = os.path.expanduser(r"~/.gemini/antigravity-cli/conversations")
    dbs = glob.glob(os.path.join(base, "*.db"))
    if not dbs:
        return None
    return max(dbs, key=os.path.getmtime)

def run_agy(prompt, model="", timeout=90):
    exe = os.path.expanduser(r"~/AppData/Local/agy/bin/agy.exe")
    logf = tempfile.mktemp(suffix=".log")

    args = [exe, "-p", prompt, "--log-file", logf,
            "--dangerously-skip-permissions",
            "--print-timeout", f"{timeout}s"]
    if model:
        args += ["--model", model]

    print(f"[agy-expert] Executing: {prompt[:50]}...", flush=True)
    result = subprocess.run(args, capture_output=True)
    print(f"[agy-expert] agy exit: {result.returncode}, stdout empty={not result.stdout}", flush=True)
    return logf

def is_text_payload(blob, sample_size=200):
    if not blob:
        return False
    sample = blob[:sample_size]
    nulls = sample.count(b'\x00')
    ctrl = sum(1 for b in sample if 0 <= b < 32 and b not in (9, 10, 13))
    return (nulls + ctrl) / max(len(sample), 1) < 0.3

def extract_chinese_text(blob):
    if not is_text_payload(blob):
        return ""
    try:
        u8 = blob.decode('utf-8', errors='ignore')
    except:
        return ""

    seqs = re.findall(r'[\u4e00-\u9fff]{4,}', u8)
    if not seqs:
        return ""

    full = ''.join(seqs)
    valid = sum(1 for c in full if 0x4E00 <= ord(c) <= 0x9FFF)
    density = valid / max(len(full), 1)

    # 密度低于 70% → 二进制垃圾
    if density < 0.7:
        return ""

    n = len(full)
    # 去掉"片段片段"型重复
    if n > 20:
        # 检查前后两半是否完全相等（例如 "ABCDABCD" → "ABCD"）
        half = n // 2
        if n % 2 == 0 and full[half:] == full[:half]:
            return full[:half]
        # 全范围搜索重复片段：start 从 0 到 n-seg_len
        # （之前写成 range(n - seg_len*2) 会在 seg_len 接近 n/2 时漏掉重复起始位置）
        for seg_len in range(8, max(n // 2, 8)):
            for start in range(0, n - seg_len + 1):
                seg = full[start:start + seg_len]
                if len(seg) < 8:
                    continue
                if full.count(seg) >= 2:
                    # 找到重复段：截取到第一次重复前的位置
                    first_repeat_pos = full.find(seg, start + seg_len)
                    if first_repeat_pos > 0:
                        return full[:first_repeat_pos]
                    return full[:start + seg_len]

    # 尾部乱码
    if full and ord(full[-1]) > 0x9FFF:
        full = full[:-1]

    return full

def extract_from_db(db_path):
    conn = sqlite3.connect(db_path)
    cur = conn.cursor()
    rows = cur.execute(
        "select idx, step_type, step_payload from steps where step_type=15 order by idx"
    ).fetchall()
    conn.close()

    results = []
    for idx, step_type, payload in rows:
        if not payload:
            continue
        text = extract_chinese_text(payload)
        if text and len(text) >= 8:
            results.append({"idx": idx, "text": text})

    return {
        "conversation_id": os.path.basename(db_path).replace('.db', ''),
        "responses": [r["text"] for r in results],
        "count": len(results)
    }

def main():
    args = sys.argv[1:]

    if not args or '--help' in args or '-h' in args:
        print(__doc__)
        return

    prompt = args[0]
    model = ""
    timeout = 90

    i = 0
    while i < len(args):
        a = args[i]
        if a == "--model" and i + 1 < len(args):
            model = args[i + 1]
            i += 2
        elif a == "--timeout" and i + 1 < len(args):
            timeout = int(args[i + 1])
            i += 2
        else:
            i += 1

    # 执行 agy
    run_agy(prompt, model, timeout)

    # 等会话写入
    time.sleep(1.5)

    # 读取最新会话
    db_path = get_latest_conv_db()
    if not db_path:
        print("[agy-expert] ERROR: No conversation DB found", file=sys.stderr)
        sys.exit(1)

    data = extract_from_db(db_path)

    print(f"[agy-expert] Conv: {data['conversation_id']}, responses: {data['count']}")

    if data["responses"]:
        final = data["responses"][-1]
        print(f"[agy-expert] FINAL ANSWER:")
        print(final)
        print()
        print("=" * 40)
        print(final)  # 最后一行供 stdout 捕获
    else:
        print("[agy-expert] WARNING: No readable responses extracted")
        print(f"[agy-expert] DB: {db_path}")
        print("[agy-expert] This can happen with complex sessions that use binary-encoded responses")

if __name__ == "__main__":
    main()