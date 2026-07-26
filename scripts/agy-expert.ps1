# agy-expert.ps1
# 通过 agy CLI 获取专家建议，从 SQLite 中提取回复文本
param(
    [Parameter(Mandatory=$true, Position=0)]
    [string]$Prompt,

    [Parameter(Mandatory=$false)]
    [string]$Model = "",

    [Parameter(Mandatory=$false)]
    [int]$Timeout = 60
)

$ErrorActionPreference = "Stop"
$BASE_DIR = "$env:USERPROFILE\.gemini\antigravity-cli"
$LOG_FILE = "$env:TEMP\agy_expert_$PID.log"
$EXE = "$env:LOCALAPPDATA\agy\bin\agy.exe"
$PY_TEMP = "$env:TEMP\agy_extract_$PID.py"

function Get-LatestConversationDB {
    Get-ChildItem "$BASE_DIR\conversations\*.db" -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending |
        Select-Object -First 1 | ForEach-Object { $_.FullName }
}

function Invoke-AgyCLI {
    param([string]$p, [string]$m, [string]$lf, [int]$to)

    $args = @("-p", $p, "--log-file", $lf, "--dangerously-skip-permissions", "--print-timeout", "${to}s")
    if ($m) { $args += @("--model", $m) }

    $proc = Start-Process -FilePath $EXE -ArgumentList $args -NoNewWindow -Wait -PassThru
    return $proc.ExitCode
}

function Write-PythonExtractor {
    param([string]$dbPath, [string]$outPath)

    $pyCode = @"
import os, sys, sqlite3, re, json

os.environ['PYTHONIOENCODING'] = 'utf-8'
sys.stdout.reconfigure(encoding='utf-8', errors='replace')

BASE = r'${BASE_DIR}'
CONV_DIR = os.path.join(BASE, "conversations")

def is_text_payload(blob, sample_size=200):
    sample = blob[:sample_size]
    if not sample:
        return False
    nulls = sample.count(b'\x00')
    ctrl = sum(1 for b in sample if 0 <= b < 32 and b not in (9, 10, 13))
    return (nulls + ctrl) / len(sample) < 0.3

def extract_text_from_blob(blob):
    if not is_text_payload(blob):
        return ''
    try:
        u8 = blob.decode('utf-8', errors='ignore')
    except:
        return ''
    chinese_seqs = re.findall(r'[\u4e00-\u9fff]{4,}', u8)
    if not chinese_seqs:
        return ''
    all_chinese = ''.join(chinese_seqs)
    valid_cjk = sum(1 for c in all_chinese if 0x4E00 <= ord(c) <= 0x9FFF)
    density = valid_cjk / max(len(all_chinese), 1)
    if density < 0.7:
        return ''
    full_text = ''.join(chinese_seqs)
    n = len(full_text)
    if n > 20:
        half = n // 2
        if full_text[half:] == full_text[:half]:
            return full_text[:half]
        for seg_len in range(10, max(n // 3, 10)):
            for start in range(n - seg_len * 2):
                seg = full_text[start:start + seg_len]
                if full_text.count(seg) >= 2:
                    return full_text[:start + seg_len]
    if full_text and ord(full_text[-1]) > 0x9FFF:
        full_text = full_text[:-1]
    return full_text

db_path = r'${dbPath}'
if not os.path.exists(db_path):
    print(json.dumps({"error": "DB not found"}))
    sys.exit(1)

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
    text = extract_text_from_blob(payload)
    if text and len(text) >= 8:
        results.append({"idx": idx, "text": text})

conv_id = os.path.basename(db_path).replace('.db', '')
output = {
    "conversation_id": conv_id,
    "steps_total": len(rows),
    "responses_found": len(results),
    "results": results
}
print(json.dumps(output, ensure_ascii=False))
"@

    $pyCode | Out-File -FilePath $outPath -Encoding UTF8
}

# ---- 主流程 ----

if (-not (Test-Path $EXE)) {
    Write-Error "agy.exe not found at: $EXE"
    exit 1
}

Write-Host "[agy-expert] Prompt: $Prompt"
if ($Model) { Write-Host "[agy-expert] Model: $Model" }

# 执行 agy
Write-Host "[agy-expert] Executing agy..."
$exitCode = Invoke-AgyCLI -p $Prompt -m $Model -lf $LOG_FILE -to $Timeout

if ($exitCode -ne 0) {
    Write-Error "[agy-expert] agy exit code: $exitCode"
    Remove-Item $PY_TEMP -ErrorAction SilentlyContinue
    exit $exitCode
}

Start-Sleep -Milliseconds 800

$dbPath = Get-LatestConversationDB
if (-not $dbPath) {
    Write-Error "[agy-expert] No conversation DB found"
    Remove-Item $PY_TEMP -ErrorAction SilentlyContinue
    exit 1
}

Write-Host "[agy-expert] DB: $dbPath"

# 生成 Python 提取脚本
Write-PythonExtractor -dbPath $dbPath -outPath $PY_TEMP

# 执行提取
$jsonResult = & python $PY_TEMP 2>&1

# 清理 temp
Remove-Item $PY_TEMP -ErrorAction SilentlyContinue

# 解析输出
try {
    $data = $jsonResult | ConvertFrom-Json
    Write-Host "[agy-expert] Responses: $($data.responses_found)"

    if ($data.results.Count -gt 0) {
        $lastResponse = $data.results[-1].text
        Write-Host "[agy-expert] FINAL:"
        Write-Output $lastResponse
    } else {
        Write-Warning "[agy-expert] No readable responses (conversation ID: $($data.conversation_id))"
        Write-Output "[agy-expert] No readable response extracted. Try a simpler question."
    }
} catch {
    Write-Error "[agy-expert] Parse error: $jsonResult"
    Write-Output "[agy-expert] $jsonResult"
}