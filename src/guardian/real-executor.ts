import { execFile } from "child_process";
import { classify } from "../collector/classifier.js";
import { getConfig } from "./config.js";
import type { ExecutionResult, Executor } from "./executor.js";
import * as link from "./extension-link.js";
import { groupOf } from "./groups.js";
import { isFocusRule, type Intervention } from "./interventions.js";
import { isOpenableFile, type Workspace } from "./workspace.js";

// The real executor. Everything it does is on a whitelist:
//   - close tabs that are entertainment *right now* (re-classified at execution)
//   - open http/https URLs from the intervention plan (our own data or config)
//   - minimize every window except the browsers' (one fixed PowerShell script)
//   - open documents from the plan that still exist under watched folders
// No string from outside is ever put into a command line: the file path is
// passed to PowerShell through an environment variable.

export type Shell = {
  /** Minimizes every app window except the browsers', which stay where they are. */
  minimizeOthers(): Promise<void>;
  openFile(file: string): Promise<void>;
};

function powershell(command: string, env: Record<string, string> = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", command],
      { env: { ...process.env, ...env }, windowsHide: true, timeout: 10_000 },
      (err) => (err ? reject(err) : resolve()),
    );
  });
}

// Browsers stay up: focus mode opens the work sites in one of them, and
// Windows does not let a background process bring a minimized window back to
// the front (it only flashes in the taskbar). Process names, lower-case.
export const BROWSER_PROCESSES = ["chrome", "msedge", "whale", "brave", "opera", "vivaldi", "firefox"];

// Top-level, visible, titled app windows that are not owned popups or tool
// windows, minus the desktop and the taskbar. Fixed script; the only input
// is the constant list above.
const MINIMIZE_OTHERS = `
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
public static class PbWindows {
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern int GetWindowTextLength(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int index);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr h, int cmd);
  public static int MinimizeExcept(string[] keep) {
    var keepSet = new HashSet<string>(keep, StringComparer.OrdinalIgnoreCase);
    var shell = new HashSet<string>(new[] { "Progman", "WorkerW", "Shell_TrayWnd", "Shell_SecondaryTrayWnd" });
    int n = 0;
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h) || IsIconic(h) || GetWindowTextLength(h) == 0) return true;
      if (GetWindow(h, 4) != IntPtr.Zero) return true;
      if ((GetWindowLong(h, -20) & 0x80) != 0) return true;
      var cls = new StringBuilder(256); GetClassName(h, cls, cls.Capacity);
      if (shell.Contains(cls.ToString())) return true;
      uint pid; GetWindowThreadProcessId(h, out pid);
      string name;
      try { name = Process.GetProcessById((int)pid).ProcessName; } catch { return true; }
      if (keepSet.Contains(name)) return true;
      ShowWindowAsync(h, 6);
      n++;
      return true;
    }, IntPtr.Zero);
    return n;
  }
}
"@
[void][PbWindows]::MinimizeExcept(@(${BROWSER_PROCESSES.map((b) => `'${b}'`).join(", ")}))
`;

export const windowsShell: Shell = {
  minimizeOthers: () => powershell(MINIMIZE_OTHERS),
  openFile: (file) => powershell("Start-Process -LiteralPath $env:PB_OPEN_FILE", { PB_OPEN_FILE: file }),
};

function isEntertainment(tab: link.Tab): boolean {
  return groupOf(getConfig(), classify({ url: tab.url, title: tab.title }).category) === "entertainment";
}

function bannerText(it: Intervention): string {
  const snoozed = it.plan.snoozedMinutes ? `(${it.plan.snoozedMinutes}분 미룸) ` : "";
  return snoozed + baseBannerText(it);
}

function baseBannerText(it: Intervention): string {
  if (isFocusRule(it.rule)) {
    return it.plan["rewarn"]
      ? "아직 오늘 공부·작업 시간이 부족해요. 곧 생산 모드를 켤게요."
      : "오늘 공부·작업 시간이 평소보다 부족해요. 잠시 후 생산 모드를 켤게요.";
  }
  if (it.plan["rewarn"]) {
    return it.plan["previousEnd"] === "executed"
      ? "방금 정리한 오락 콘텐츠를 다시 열었어요. 곧 다시 정리할게요."
      : "다시 오락 콘텐츠로 돌아왔어요. 곧 오락 탭을 정리할게요.";
  }
  return "오락 콘텐츠를 오래 보고 있어요. 잠시 후 오락 탭을 정리할게요.";
}

export class RealExecutor implements Executor {
  constructor(private readonly shell: Shell = windowsShell) {}

  async showBanner(it: Intervention, secondsLeft: number): Promise<void> {
    if (!link.isConnected()) {
      console.warn(`[executor] #${it.id} banner skipped: extension not connected`);
      return;
    }
    const tabs = await link.getTabs();
    const targets = it.rule === "R1"
      ? tabs.filter(isEntertainment)
      : tabs.filter((t) => t.active && t.focusedWindow).concat(tabs.filter((t) => t.active && !t.focusedWindow)).slice(0, 1);
    await link.showBanner(it.id, targets, secondsLeft, bannerText(it));
  }

  async hideBanner(it: Intervention): Promise<void> {
    if (!link.isConnected()) return;
    await link.hideBanner(it.id).catch(() => {});
  }

  async execute(it: Intervention): Promise<ExecutionResult> {
    if (!link.isConnected()) return { ok: false, detail: { error: "extension_not_connected" } };
    try {
      const tabs = await link.getTabs();
      const closed = await link.closeTabs(tabs.filter(isEntertainment));
      if (!isFocusRule(it.rule)) return { ok: true, detail: { closed } };

      // Focus mode: clear the screen, then bring up the usual workspace.
      const ws = (it.plan["workspace"] ?? { files: [], urls: [] }) as Workspace;
      await this.shell.minimizeOthers().catch((err: unknown) => console.warn("[executor] minimize failed:", String(err)));
      let filesOpened = 0;
      for (const file of ws.files ?? []) {
        if (!isOpenableFile(getConfig(), file)) continue;
        try {
          await this.shell.openFile(file);
          filesOpened++;
        } catch (err) {
          console.warn("[executor] open file failed:", err instanceof Error ? err.message : String(err));
        }
      }
      // Open them in the browser the user was in (its window is focused), else any.
      const inFront = tabs.find((t) => t.focusedWindow)?.browser;
      const urlsOpened = await link.openUrls(ws.urls ?? [], inFront);
      return { ok: true, detail: { closed, minimized: true, filesOpened, urlsOpened } };
    } catch (err) {
      return { ok: false, detail: { error: err instanceof Error ? err.message : String(err) } };
    }
  }
}
