use anyhow::{Result, ensure};
use std::process::Command;

#[cfg(target_os = "macos")]
fn client(id: &str, mode: &str) -> &'static str {
    use objc2_app_kit::NSRunningApplication;
    use objc2_foundation::NSString;
    use std::{thread::sleep, time::Duration};

    let identifier = NSString::from_str(id);
    let running =
        || NSRunningApplication::runningApplicationsWithBundleIdentifier(&identifier).firstObject();
    let Some(app) = running() else {
        return "idle";
    };
    if mode == "inspect" {
        return "running";
    }
    let Some(path) = app.bundleURL().and_then(|url| url.to_file_path()) else {
        return "missing";
    };
    if !app.terminate() {
        return "denied";
    }
    for _ in 0..60 {
        if app.isTerminated() {
            if mode == "close" {
                return if running().is_none() {
                    "closed"
                } else {
                    "denied"
                };
            }
            if !Command::new("/usr/bin/open")
                .arg("-g")
                .arg(path)
                .status()
                .is_ok_and(|s| s.success())
            {
                return "launch_failed";
            }
            for _ in 0..20 {
                if running().is_some() {
                    return "reopened";
                }
                sleep(Duration::from_millis(250));
            }
            return "launch_failed";
        }
        sleep(Duration::from_millis(250));
    }
    "timeout"
}

fn clients(selected: [bool; 2], mode: &str) -> Result<Vec<String>> {
    #[cfg(target_os = "macos")]
    return Ok(["com.openai.codex", "com.google.antigravity"]
        .into_iter()
        .zip(selected)
        .filter(|(_, on)| *on)
        .map(|(id, _)| client(id, mode).to_owned())
        .collect());
    #[cfg(not(target_os = "macos"))]
    {
        #[cfg(windows)]
        let mut cmd = {
            use std::os::windows::process::CommandExt;
            let mut c = Command::new("powershell.exe");
            c.creation_flags(0x08000000).args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                include_str!("reopen.ps1"),
            ]);
            c
        };
        #[cfg(target_os = "linux")]
        let mut cmd = {
            let mut c = Command::new("/bin/sh");
            c.args(["-c", include_str!("reopen.sh")]);
            c
        };
        let out = cmd
            .env("NS_MODE", mode)
            .env("NS_CODEX", u8::from(selected[0]).to_string())
            .env("NS_ANTIGRAVITY", u8::from(selected[1]).to_string())
            .output()?;
        ensure!(out.status.success(), "无法识别或操作客户端，请检查系统权限");
        Ok(String::from_utf8_lossy(&out.stdout)
            .lines()
            .map(String::from)
            .collect())
    }
}

fn power_command(action: &str) -> Result<Command> {
    #[cfg(target_os = "macos")]
    let (program, args): (&str, &[&str]) = match action {
        "sleep" => ("/usr/bin/pmset", &["sleepnow"]),
        "shutdown" => (
            "/usr/bin/osascript",
            &["-e", "tell application \"System Events\" to shut down"],
        ),
        _ => anyhow::bail!("此 Mac 不提供独立的休眠操作"),
    };
    #[cfg(target_os = "linux")]
    let (program, args): (&str, &[&str]) = match action {
        "sleep" => ("/usr/bin/systemctl", &["--no-ask-password", "suspend"]),
        "hibernate" => ("/usr/bin/systemctl", &["--no-ask-password", "hibernate"]),
        "shutdown" => ("/usr/bin/systemctl", &["--no-ask-password", "poweroff"]),
        _ => anyhow::bail!("无效的电源操作"),
    };
    #[cfg(windows)]
    let (program, args): (&str, &[&str]) = match action {
        "sleep" => (
            "powershell.exe",
            &[
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Windows.Forms; if (![System.Windows.Forms.Application]::SetSuspendState([System.Windows.Forms.PowerState]::Suspend,$false,$false)) { exit 1 }",
            ],
        ),
        "hibernate" => ("shutdown.exe", &["/h"]),
        "shutdown" => ("shutdown.exe", &["/s", "/t", "0"]),
        _ => anyhow::bail!("无效的电源操作"),
    };
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd.args(args);
    Ok(cmd)
}

async fn disconnected() -> Result<()> {
    let cfg = crate::config::Config::verge().await.data_arc();
    ensure!(
        cfg.enable_system_proxy == Some(false)
            && cfg.enable_tun_mode != Some(true)
            && !crate::core::handle::Handle::mihomo()
                .get_base_config()
                .await?
                .tun
                .enable,
        "无法确认 VPN 已断开，已停止后续操作"
    );
    Ok(())
}

fn all_closed(results: &[String], expected: usize) -> bool {
    results.len() == expected
        && results.iter().any(|r| r == "closed")
        && results
            .iter()
            .all(|r| matches!(r.as_str(), "closed" | "idle"))
}

pub async fn manage_net_clients(
    codex: bool,
    antigravity: bool,
    operation: &str,
) -> Result<Vec<String>> {
    let selected = [codex, antigravity];
    let count = selected.iter().filter(|b| **b).count();
    ensure!(count > 0, "没有选定客户端");
    let mode = match operation {
        "inspect" => "inspect",
        "restart" => "restart",
        _ => "close",
    };
    let power = if mode == "close" {
        let cmd = power_command(operation)?;
        disconnected().await?;
        Some(cmd)
    } else {
        None
    };
    let result = tokio::task::spawn_blocking(move || clients(selected, mode)).await??;
    if let Some(mut cmd) = power {
        ensure!(
            all_closed(&result, count),
            "未能确认异常客户端已正常退出，已取消电源操作"
        );
        disconnected().await?;
        let status = tokio::task::spawn_blocking(move || cmd.status()).await??;
        ensure!(status.success(), "系统未接受电源请求，请检查权限与电源设置");
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn power_requires_confirmed_exit() {
        assert!(all_closed(&["closed".into(), "idle".into()], 2));
        for result in ["idle", "timeout", "denied", "missing", "launch_failed"] {
            assert!(!all_closed(&[result.into()], 1));
        }
        assert!(!all_closed(&["closed".into()], 2));
        assert!(!all_closed(&["closed".into(), "timeout".into()], 2));
    }
    #[test]
    fn commands_are_fixed_and_never_launched_in_tests() {
        assert!(power_command("sleep").is_ok());
        assert!(power_command("shutdown").is_ok());
        assert_eq!(
            power_command("hibernate").is_ok(),
            !cfg!(target_os = "macos")
        );
        assert!(power_command("reboot").is_err());
    }
}
