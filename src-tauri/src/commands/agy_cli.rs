//! agy CLI expert-advice integration.
//!
//! Spawns `python scripts/agy-expert.py "prompt"` via tokio, waits for
//! completion, reads UTF-8 stdout, parses JSON, returns the assistant reply.
//!
//! The agy-expert.py script:
//!   1. Calls `agy -p "prompt" --log-file ... --print-timeout ... --dangerously-skip-permissions`
//!   2. Waits for agy to finish
//!   3. Finds the latest conversation SQLite DB in ~/.gemini/antigravity-cli/conversations/
//!   4. Extracts type=15 (assistant reply) steps from the steps table
//!   5. Filters binary garbage via is_text_payload + CJK density check
//!   6. Writes JSON to stdout: {"conversation_id":"...","responses":[...],"count":N}

use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::time::Duration;
use tokio::process::Command;
use tokio::time::timeout;

#[derive(Debug, Serialize, Deserialize)]
pub struct AgyExpertResponse {
    pub conversation_id: String,
    pub responses: Vec<String>,
    pub count: usize,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct AgyDetectResult {
    pub installed: bool,
    pub path: String,
    pub has_print_mode: Option<bool>,
}

fn resolve_script_path() -> PathBuf {
    // 1. Next to the running executable
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            let p = parent.join("scripts").join("agy-expert.py");
            if p.exists() {
                return p;
            }
        }
    }

    // 2. CARGO_MANIFEST_DIR (for dev builds)
    if let Ok(cargo_dir) = std::env::var("CARGO_MANIFEST_DIR") {
        let p = PathBuf::from(cargo_dir)
            .join("scripts")
            .join("agy-expert.py");
        if p.exists() {
            return p;
        }
    }

    // 3. Fallback to QMAI scripts dir (common install location)
    let qmai_scripts = PathBuf::from(r"D:\QMAI\scripts\agy-expert.py");
    if qmai_scripts.exists() {
        return qmai_scripts;
    }

    PathBuf::from("scripts").join("agy-expert.py")
}

fn resolve_python() -> String {
    let candidates = &[
        "python",
        "python3",
        r"C:\Users\13728\AppData\Local\Programs\Python\Python312\python.exe",
        r"C:\Python312\python.exe",
        r"C:\Python311\python.exe",
        r"C:\Program Files\Python312\python.exe",
    ];
    for &c in candidates {
        if let Ok(mut out) = std::process::Command::new(c)
            .arg("--version")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
        {
            if out.wait().is_ok() {
                return c.to_string();
            }
        }
    }
    "python".to_string()
}

#[tauri::command]
pub async fn ask_agy_expert(
    prompt: String,
    timeout_secs: Option<u64>,
    model: Option<String>,
) -> Result<AgyExpertResponse, String> {
    let timeout_duration = Duration::from_secs(timeout_secs.unwrap_or(120));
    let script_path = resolve_script_path();

    if !script_path.exists() {
        return Err(format!(
            "agy-expert.py not found at: {}. \
            Place it next to the QMAI executable or in the scripts/ directory.",
            script_path.display()
        ));
    }

    let python = resolve_python();

    let mut args = vec![script_path.to_string_lossy().to_string(), prompt];

    if let Some(m) = &model {
        args.push("--model".to_string());
        args.push(m.clone());
    }

    // Add timeout argument for the Python script
    args.push("--timeout".to_string());
    args.push(timeout_secs.unwrap_or(120).to_string());

    let mut cmd = Command::new(&python);
    cmd.args(&args)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);

    // Spawn and wait with explicit timeout
    let output = timeout(timeout_duration, cmd.output())
        .await
        .map_err(|_| "agy-expert.py timed out")?
        .map_err(|e| format!("agy-expert.py failed to spawn: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "agy-expert.py exited with {}: {}",
            output.status,
            stderr.trim()
        ));
    }

    // Decode stdout as UTF-8 (Python uses sys.stdout.reconfigure(encoding='utf-8'))
    let stdout_str = String::from_utf8_lossy(&output.stdout);
    let trimmed = stdout_str.trim();

    let data: AgyExpertResponse =
        serde_json::from_str(trimmed).map_err(|e| {
            format!(
                "Failed to parse agy-expert JSON output: {}\nRaw (first 500 chars): {}",
                e,
                &trimmed[..trimmed.len().min(500)]
            )
        })?;

    Ok(data)
}

#[tauri::command]
pub async fn detect_agy() -> Result<AgyDetectResult, String> {
    let agy_path = PathBuf::from(r"C:\Users\13728\AppData\Local\agy\bin\agy.exe");

    let installed = agy_path.exists();

    let mut result = AgyDetectResult {
        installed,
        path: agy_path.to_string_lossy().to_string(),
        has_print_mode: None,
    };

    if installed {
        if let Ok(output) = Command::new(&agy_path)
            .arg("--help")
            .output()
            .await
        {
            let help_text = String::from_utf8_lossy(&output.stdout);
            result.has_print_mode = Some(
                help_text.contains("--print") || help_text.contains("-p "),
            );
        }
    }

    Ok(result)
}