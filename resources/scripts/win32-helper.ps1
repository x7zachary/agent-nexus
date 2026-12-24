$ErrorActionPreference = 'SilentlyContinue'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$script:uiaLoaded = $false
try {
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
    $script:uiaLoaded = $true
} catch {
    $script:uiaLoaded = $false
}

Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public class NexusWinInfo {
    public IntPtr Handle;
    public uint Pid;
    public string Title;
}

public class NexusProcEntry {
    public uint Pid;
    public uint ParentPid;
    public string ExeName;
}

public static class NexusWin32 {
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct PROCESSENTRY32W {
        public uint dwSize;
        public uint cntUsage;
        public uint th32ProcessID;
        public IntPtr th32DefaultHeapID;
        public uint th32ModuleID;
        public uint cntThreads;
        public uint th32ParentProcessID;
        public int pcPriClassBase;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string szExeFile;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr CreateToolhelp32Snapshot(uint dwFlags, uint th32ProcessID);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool Process32FirstW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool Process32NextW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(IntPtr hObject);

    [DllImport("kernel32.dll")]
    public static extern uint GetCurrentThreadId();

    [DllImport("user32.dll")]
    public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    [DllImport("user32.dll")]
    public static extern int GetWindowTextLength(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    public static extern bool AllowSetForegroundWindow(int dwProcessId);

    [DllImport("user32.dll")]
    public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

    [DllImport("user32.dll")]
    public static extern bool BringWindowToTop(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern void SwitchToThisWindow(IntPtr hWnd, bool fAltTab);

    [DllImport("user32.dll")]
    public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

    [DllImport("user32.dll")]
    public static extern uint GetWindowLong(IntPtr hWnd, int nIndex);

    [DllImport("user32.dll")]
    public static extern uint SetWindowLong(IntPtr hWnd, int nIndex, uint dwNewLong);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern IntPtr CreateWindowEx(
        uint dwExStyle, string lpClassName, string lpWindowName, uint dwStyle,
        int x, int y, int nWidth, int nHeight,
        IntPtr hWndParent, IntPtr hMenu, IntPtr hInstance, IntPtr lpParam);

    [DllImport("user32.dll")]
    public static extern bool DestroyWindow(IntPtr hWnd);

    [DllImport("dwmapi.dll")]
    public static extern int DwmSetWindowAttribute(IntPtr hwnd, int dwAttribute, ref int pvAttribute, int cbAttribute);

    [DllImport("user32.dll")]
    public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);

    private static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
    private static readonly IntPtr HWND_NOTOPMOST = new IntPtr(-2);
    private static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);
    private const int GWL_STYLE = -16;
    private const int DWMWA_WINDOW_CORNER_PREFERENCE = 33;
    private const int DWMWCP_ROUND = 2;
    private const uint WS_POPUP = 0x80000000u;
    private const uint WS_OVERLAPPED_CHROME_MASK = 0x00CF0000u;
    private const uint TH32CS_SNAPPROCESS = 0x00000002;
    private const uint SWP_NOSIZE = 0x0001;
    private const uint SWP_NOMOVE = 0x0002;
    private const uint SWP_NOZORDER = 0x0004;
    private const uint SWP_NOACTIVATE = 0x0010;
    private const uint SWP_FRAMECHANGED = 0x0020;
    private const uint SWP_SHOWWINDOW = 0x0040;

    public static int ApplyDwmRoundCorners(IntPtr hWnd) {
        if (hWnd == IntPtr.Zero) return -1;
        int pref = DWMWCP_ROUND;
        try {
            return DwmSetWindowAttribute(hWnd, DWMWA_WINDOW_CORNER_PREFERENCE, ref pref, 4);
        } catch {
            return -1;
        }
    }

    public static uint MakePopupFrameless(IntPtr hWnd) {
        if (hWnd == IntPtr.Zero) return 0u;
        uint cur = GetWindowLong(hWnd, GWL_STYLE);
        uint next = (cur & ~WS_OVERLAPPED_CHROME_MASK) | WS_POPUP;
        if (next != cur) {
            SetWindowLong(hWnd, GWL_STYLE, next);
            SetWindowPos(
                hWnd,
                IntPtr.Zero,
                0, 0, 0, 0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED
            );
        }
        ApplyDwmRoundCorners(hWnd);
        return GetWindowLong(hWnd, GWL_STYLE);
    }

    public static uint SelfTestPopupStyle(out int dwmHr) {
        dwmHr = -1;
        IntPtr dummy = CreateWindowEx(0u, "STATIC", "", 0x00CF0000u, 0, 0, 100, 40, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
        if (dummy == IntPtr.Zero) return 0u;
        try {
            uint st = MakePopupFrameless(dummy);
            dwmHr = ApplyDwmRoundCorners(dummy);
            return st;
        } finally {
            DestroyWindow(dummy);
        }
    }

    public static Dictionary<uint, NexusProcEntry> SnapshotProcesses() {
        var map = new Dictionary<uint, NexusProcEntry>();
        IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snap == IntPtr.Zero || snap == INVALID_HANDLE_VALUE) {
            return map;
        }
        try {
            var entry = new PROCESSENTRY32W();
            entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W));
            if (Process32FirstW(snap, ref entry)) {
                do {
                    string name = (entry.szExeFile ?? "").ToLowerInvariant();
                    if (name.EndsWith(".exe")) {
                        name = name.Substring(0, name.Length - 4);
                    }
                    map[entry.th32ProcessID] = new NexusProcEntry {
                        Pid = entry.th32ProcessID,
                        ParentPid = entry.th32ParentProcessID,
                        ExeName = name
                    };
                } while (Process32NextW(snap, ref entry));
            }
        } finally {
            CloseHandle(snap);
        }
        return map;
    }

    public static HashSet<uint> GetAncestorsFromMap(Dictionary<uint, NexusProcEntry> map, uint startPid) {
        var set = new HashSet<uint>();
        uint cur = startPid;
        for (int i = 0; i < 12 && cur > 0; i++) {
            if (!set.Add(cur)) break;
            NexusProcEntry item;
            if (!map.TryGetValue(cur, out item) || item.ParentPid == 0 || item.ParentPid == cur) {
                break;
            }
            cur = item.ParentPid;
        }
        return set;
    }

    public static HashSet<uint> FindAncestorsOfMatchingExe(Dictionary<uint, NexusProcEntry> map, string targetExe) {
        var hosts = new HashSet<uint>();
        string needle = (targetExe ?? "").ToLowerInvariant();
        if (string.IsNullOrEmpty(needle)) return hosts;
        foreach (var kv in map) {
            if (kv.Value.ExeName == needle) {
                foreach (uint anc in GetAncestorsFromMap(map, kv.Key)) {
                    hosts.Add(anc);
                }
            }
        }
        return hosts;
    }

    public static List<NexusWinInfo> ListVisibleWindows() {
        var list = new List<NexusWinInfo>();
        EnumWindows((hWnd, lParam) => {
            if (!IsWindowVisible(hWnd)) return true;
            int len = GetWindowTextLength(hWnd);
            if (len <= 0) return true;
            var sb = new StringBuilder(len + 2);
            GetWindowText(hWnd, sb, sb.Capacity);
            uint pid = 0;
            GetWindowThreadProcessId(hWnd, out pid);
            list.Add(new NexusWinInfo { Handle = hWnd, Pid = pid, Title = sb.ToString() });
            return true;
        }, IntPtr.Zero);
        return list;
    }

    public static bool ForceActivate(IntPtr hWnd) {
        if (hWnd == IntPtr.Zero) return false;
        AllowSetForegroundWindow(-1);

        if (IsIconic(hWnd)) {
            ShowWindow(hWnd, 9); // SW_RESTORE
        } else {
            ShowWindow(hWnd, 5); // SW_SHOW
        }

        IntPtr fg = GetForegroundWindow();
        uint dummy1 = 0;
        uint dummy2 = 0;
        uint curThread = GetCurrentThreadId();
        uint fgThread = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out dummy1) : 0;
        uint targetThread = GetWindowThreadProcessId(hWnd, out dummy2);

        // Attach current helper thread to the foreground window's input queue (Agent Nexus) so Windows grants foreground switch
        keybd_event(0x12, 0, 0, UIntPtr.Zero);
        bool attachedFg = false;
        bool attachedTarget = false;
        try {
            if (fgThread != 0 && curThread != fgThread) {
                attachedFg = AttachThreadInput(curThread, fgThread, true);
            }
            if (targetThread != 0 && curThread != targetThread && targetThread != fgThread) {
                attachedTarget = AttachThreadInput(curThread, targetThread, true);
            }

            SetWindowPos(hWnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
            SetWindowPos(hWnd, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
            BringWindowToTop(hWnd);
            SetForegroundWindow(hWnd);
            SwitchToThisWindow(hWnd, true);
        } finally {
            if (attachedTarget) {
                AttachThreadInput(curThread, targetThread, false);
            }
            if (attachedFg) {
                AttachThreadInput(curThread, fgThread, false);
            }
            keybd_event(0x12, 0, 2, UIntPtr.Zero);
        }
        return true;
    }
}
"@

function Invoke-UiaElement($el) {
    if ($null -eq $el) { return $false }
    try {
        if ($el.Current.IsOffscreen) {
            $scrollPat = $null
            if ($el.TryGetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern, [ref]$scrollPat)) {
                $scrollPat.ScrollIntoView()
                Start-Sleep -Milliseconds 30
            }
        }
    } catch {}
    try {
        $selPat = $null
        if ($el.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$selPat)) {
            $selPat.Select()
            return $true
        }
    } catch {}
    try {
        $invPat = $null
        if ($el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$invPat)) {
            $invPat.Invoke()
            return $true
        }
    } catch {}
    return $false
}

function Test-SidebarElementEligible([double]$winLeft, [double]$winWidth, [double]$elLeft, [double]$elWidth, [double]$elHeight) {
    if ([double]::IsInfinity($elWidth) -or [double]::IsNaN($elWidth) -or $elWidth -le 0 -or $elHeight -le 0) {
        return $false
    }
    if (-not [double]::IsInfinity($winWidth) -and -not [double]::IsNaN($winWidth) -and $winWidth -gt 0) {
        $relLeft = $elLeft - $winLeft
        $maxRelLeft = [Math]::Max(280.0, $winWidth * 0.24)
        $maxRelRight = [Math]::Max(560.0, $winWidth * 0.36)
        if ($relLeft -lt -20.0 -or $relLeft -gt $maxRelLeft -or ($relLeft + $elWidth) -gt $maxRelRight) {
            return $false
        }
    }
    return $true
}

function Test-AgyConversationLinkMatch([string]$urlValue, [string]$rawId) {
    if (-not $urlValue -or -not $rawId) { return $false }
    $val = $urlValue.Trim()
    if ($val -notmatch '^(?i)(https?://(?:127\.0\.0\.1|localhost)(?::\d+)?/|/)') {
        return $false
    }
    $escaped = [regex]::Escape($rawId.Trim())
    return ($val -match "(?i)/c/$escaped(?:$|[/?#])")
}

function Test-IsExternalWebUrl([string]$urlValue) {
    if (-not $urlValue) { return $false }
    $val = $urlValue.Trim()
    if ($val -match '^(?i)https?://(?!127\.0\.0\.1(?::|/|$)|localhost(?::|/|$))') {
        return $true
    }
    return $false
}

function Test-SidebarScrollerEligible([double]$winLeft, [double]$winTop, [double]$winWidth, [double]$winHeight, [double]$elLeft, [double]$elTop, [double]$elWidth, [double]$elHeight) {
    if ([double]::IsInfinity($winWidth) -or [double]::IsNaN($winWidth) -or $winWidth -le 0) { return $false }
    if ([double]::IsInfinity($winHeight) -or [double]::IsNaN($winHeight) -or $winHeight -le 0) { return $false }
    if ([double]::IsInfinity($elWidth) -or [double]::IsNaN($elWidth) -or $elWidth -le 0) { return $false }
    if ([double]::IsInfinity($elHeight) -or [double]::IsNaN($elHeight) -or $elHeight -le 0) { return $false }
    if ([double]::IsInfinity($elLeft) -or [double]::IsNaN($elLeft)) { return $false }
    if ([double]::IsInfinity($elTop) -or [double]::IsNaN($elTop)) { return $false }

    $relLeft = $elLeft - $winLeft
    $relTop = $elTop - $winTop
    $maxRelLeft = [Math]::Max(180.0, $winWidth * 0.16)
    $maxRelTop = $winHeight * 0.65
    $maxWidth = [Math]::Max(420.0, $winWidth * 0.42)
    $minHeight = [Math]::Max(220.0, $winHeight * 0.30)
    $maxHeight = $winHeight + 48.0
    return (
        $relLeft -ge -24.0 -and
        $relLeft -le $maxRelLeft -and
        $relTop -ge -24.0 -and
        $relTop -le $maxRelTop -and
        $elWidth -ge 140.0 -and
        $elWidth -le $maxWidth -and
        $elHeight -ge $minHeight -and
        $elHeight -le $maxHeight
    )
}

function Select-BestSidebarScrollerCandidate($winRect, $candidates) {
    $best = $null
    $bestScore = -1.0
    if ($null -eq $candidates) { return $null }
    foreach ($c in $candidates) {
        if (-not [bool]$c.vScrollable) { continue }
        if (-not (Test-SidebarScrollerEligible ([double]$winRect.left) ([double]$winRect.top) ([double]$winRect.width) ([double]$winRect.height) ([double]$c.left) ([double]$c.top) ([double]$c.width) ([double]$c.height))) {
            continue
        }
        $linkBonus = if ([int]$c.agyLinkCount -gt 0) { 100000.0 + ([Math]::Min([int]$c.agyLinkCount, 200) * 10.0) } else { 0.0 }
        $sc = $linkBonus + [double]$c.height
        if ($sc -gt $bestScore) {
            $bestScore = $sc
            $best = $c
        }
    }
    return $best
}

function Get-SidebarScrollStops([double]$origPct, [double]$viewPct) {
    $v = [Math]::Max(10.0, [Math]::Min(50.0, $viewPct))
    $step = [Math]::Max(12.0, [Math]::Min(40.0, $v * 0.85))
    $stops = New-Object 'System.Collections.Generic.List[double]'
    $pct = 0.0
    while ($pct -lt 100.0 -and $stops.Count -lt 8) {
        if ([Math]::Abs($pct - $origPct) -ge 8.0) {
            [void]$stops.Add([Math]::Round($pct, 1))
        }
        $pct += $step
    }
    if ($stops.Count -lt 9 -and [Math]::Abs(100.0 - $origPct) -ge 8.0) {
        if ($stops.Count -eq 0 -or $stops[$stops.Count - 1] -lt 99.9) {
            [void]$stops.Add(100.0)
        }
    }
    return $stops.ToArray()
}

# ID of the conversation an app page shows, 'none' for the app's other pages, '' when the page is not the app itself
function Get-ConversationIdFromUrl([string]$url, [string]$provider) {
    if (-not $url) { return '' }
    if ($provider -eq 'claude') {
        if ($url -notmatch '^https://claude\.ai(?:/|$)') { return '' }
        $path = ($url -split '[?#]', 2)[0]
        if ($path -match '/(local_[A-Za-z0-9-]{1,64})(?:/|$)') { return $Matches[1] }
        return 'none'
    }
    if ($provider -eq 'antigravity') {
        if ($url -notmatch '^(?i)https?://(?:127\.0\.0\.1|localhost)(?::\d+)?/') { return '' }
        if ($url -match '[?&]focused=([^&#]+)') { return [Uri]::UnescapeDataString($Matches[1]) }
        if ($url -notmatch '/c/([^/?#]+)') { return 'none' }
        # Several conversations side by side and no word on which one has the focus
        $ids = @([Uri]::UnescapeDataString($Matches[1]) -split '\+' | Where-Object { $_ })
        if ($ids.Count -eq 1) { return $ids[0] }
    }
    return ''
}

function Get-ElementUrl($el) {
    $vp = $null
    if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
        return [string]$vp.Current.Value
    }
    return ''
}

function Get-ActiveConversationId($root, [string]$provider) {
    if ($null -eq $root) { return '' }
    if ($provider -eq 'antigravity') {
        $shell = Find-AgyShellDocument $root
        if ($null -eq $shell) { return '' }
        return (Get-ConversationIdFromUrl (Get-ElementUrl $shell) $provider)
    }
    if ($provider -ne 'claude') { return '' }
    $seen = ''
    try {
        $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
        $queue = New-Object 'System.Collections.Generic.Queue[object]'
        $queue.Enqueue(@{ el = $root; d = 0 })
        $visited = 0
        while ($queue.Count -gt 0 -and $visited -lt 64) {
            $item = $queue.Dequeue()
            $visited += 1
            if ($item.el.Current.ControlType -eq [System.Windows.Automation.ControlType]::Document) {
                $url = Get-ElementUrl $item.el
                $id = Get-ConversationIdFromUrl $url $provider
                if ($id -and $id -ne 'none') { return $id }
                if ($id) { $seen = $id }
                # The page itself can be huge; everything needed is in its address
                if ($url) { continue }
            }
            if ([int]$item.d -lt 12) {
                $ch = $walker.GetFirstChild($item.el)
                while ($null -ne $ch) {
                    $queue.Enqueue(@{ el = $ch; d = ([int]$item.d + 1) })
                    $ch = $walker.GetNextSibling($ch)
                }
            }
        }
    } catch {}
    return $seen
}

# After a click that went by title: did the app really switch to the wanted conversation?
function Wait-ActiveConversation($root, [string]$provider, [string]$wantedId) {
    $seen = ''
    for ($i = 0; $i -lt 6; $i++) {
        Start-Sleep -Milliseconds 100
        $seen = Get-ActiveConversationId $root $provider
        if ($seen -eq $wantedId) { return $true }
    }
    return (-not $seen)
}

function Get-DistinctRowCount($rows) {
    $centers = New-Object 'System.Collections.Generic.List[double]'
    foreach ($r in $rows) {
        $h = [double]$r.height
        $center = [double]$r.top + $h / 2.0
        $known = $false
        foreach ($c in $centers) {
            if ([Math]::Abs($c - $center) -lt ($h / 2.0)) { $known = $true; break }
        }
        if (-not $known) { [void]$centers.Add($center) }
    }
    return $centers.Count
}

function Find-AgyShellDocument($root) {
    if ($null -eq $root) { return $null }
    try {
        $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
        $queue = New-Object 'System.Collections.Generic.Queue[object]'
        $queue.Enqueue(@{ el = $root; d = 0 })
        $visited = 0
        while ($queue.Count -gt 0 -and $visited -lt 64) {
            $item = $queue.Dequeue()
            $visited += 1
            $el = $item.el
            $d = [int]$item.d
            if ($el.Current.ControlType -eq [System.Windows.Automation.ControlType]::Document) {
                $docName = [string]$el.Current.Name
                if ($docName -match '(?i)(?:-\s*Antigravity$|^Antigravity$)') {
                    return $el
                }
                # Never descend into embedded browser webview Documents!
                continue
            }
            if ($d -lt 11) {
                $ch = $walker.GetFirstChild($el)
                while ($null -ne $ch) {
                    $queue.Enqueue(@{ el = $ch; d = ($d + 1) })
                    $ch = $walker.GetNextSibling($ch)
                }
            }
        }
    } catch {}
    return $null
}

function Find-AgySidebarGroup($shellOrRoot, $winRect) {
    if ($null -eq $shellOrRoot) { return $null }
    try {
        $sidebarCond = New-Object System.Windows.Automation.AndCondition(
            (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Group)),
            (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, 'Sidebar'))
        )
        $matches = $shellOrRoot.FindAll([System.Windows.Automation.TreeScope]::Descendants, $sidebarCond)
        if ($null -ne $matches) {
            for ($i = 0; $i -lt $matches.Count; $i++) {
                $cand = $matches.Item($i)
                $r = $cand.Current.BoundingRectangle
                if (-not [double]::IsInfinity($r.Width) -and $r.Width -gt 120.0) {
                    if ([double]::IsInfinity($winRect.Width) -or $winRect.Width -le 0 -or (($r.Left - $winRect.Left) -ge -24.0 -and ($r.Left - $winRect.Left) -le [Math]::Max(180.0, $winRect.Width * 0.16))) {
                        return $cand
                    }
                }
            }
        }
    } catch {}
    return $null
}

function Expand-CollapsedSidebarSections($sidebarScope) {
    $expandedCount = 0
    if ($null -eq $sidebarScope) { return 0 }
    try {
        $btnCond = New-Object System.Windows.Automation.PropertyCondition(
            [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
            [System.Windows.Automation.ControlType]::Button
        )
        $btns = $sidebarScope.FindAll([System.Windows.Automation.TreeScope]::Descendants, $btnCond)
        if ($null -ne $btns) {
            for ($i = 0; $i -lt $btns.Count; $i++) {
                $b = $btns.Item($i)
                $nm = ([string]$b.Current.Name).Trim()
                if ($nm -in @('Running', 'Idle', 'Pinned')) {
                    $ep = $null
                    if ($b.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$ep)) {
                        if ($ep.Current.ExpandCollapseState -eq [System.Windows.Automation.ExpandCollapseState]::Collapsed) {
                            try {
                                $ep.Expand()
                                $expandedCount += 1
                            } catch {}
                        }
                    }
                }
            }
        }
    } catch {}
    return $expandedCount
}

function Find-SidebarScrollContainer($searchScope, $winRect) {
    if ($null -eq $searchScope) { return $null }
    try {
        $scrollCond = New-Object System.Windows.Automation.PropertyCondition(
            [System.Windows.Automation.AutomationElement]::IsScrollPatternAvailableProperty,
            $true
        )
        $scrollers = $searchScope.FindAll([System.Windows.Automation.TreeScope]::Descendants, $scrollCond)
        if ($null -eq $scrollers) { return $null }
        $winBox = @{
            left = [double]$winRect.Left
            top = [double]$winRect.Top
            width = [double]$winRect.Width
            height = [double]$winRect.Height
        }
        $cands = New-Object System.Collections.ArrayList
        for ($i = 0; $i -lt $scrollers.Count; $i++) {
            $s = $scrollers.Item($i)
            $sp = $null
            if (-not $s.TryGetCurrentPattern([System.Windows.Automation.ScrollPattern]::Pattern, [ref]$sp)) {
                continue
            }
            if (-not $sp.Current.VerticallyScrollable) {
                continue
            }
            $r = $s.Current.BoundingRectangle
            if (-not (Test-SidebarScrollerEligible $winBox.left $winBox.top $winBox.width $winBox.height $r.Left $r.Top $r.Width $r.Height)) {
                continue
            }
            $linkProbe = Find-AgyLinkInScope $s '__probe_count_only__'
            [void]$cands.Add(@{
                el = $s
                left = [double]$r.Left
                top = [double]$r.Top
                width = [double]$r.Width
                height = [double]$r.Height
                vScrollable = $true
                agyLinkCount = [int]$linkProbe.agyLinkCount
            })
        }
        $picked = Select-BestSidebarScrollerCandidate $winBox $cands
        if ($null -ne $picked) {
            return $picked.el
        }
        return $null
    } catch {
        return $null
    }
}

function Find-AgyLinkInScope($scope, [string]$rawId) {
    $count = 0
    if ($null -eq $scope -or -not $rawId) {
        return @{ element = $null; agyLinkCount = 0 }
    }
    try {
        $linkCond = New-Object System.Windows.Automation.PropertyCondition(
            [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
            [System.Windows.Automation.ControlType]::Hyperlink
        )
        $links = $scope.FindAll([System.Windows.Automation.TreeScope]::Descendants, $linkCond)
        if ($null -ne $links) {
            for ($i = 0; $i -lt $links.Count; $i++) {
                $lnk = $links.Item($i)
                $vp = $null
                if ($lnk.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
                    $val = [string]$vp.Current.Value
                    if ($val -match '(?i)^https?://(?:127\.0\.0\.1|localhost)(?::\d+)?/c/') {
                        $count += 1
                    }
                    if (Test-AgyConversationLinkMatch $val $rawId) {
                        return @{ element = $lnk; agyLinkCount = $count }
                    }
                }
            }
        }
    } catch {}
    return @{ element = $null; agyLinkCount = $count }
}

function Test-IsGenericProjectName([string]$name) {
    if (-not $name) { return $true }
    if ($name -in @('Antigravity', 'Claude', 'Codex')) { return $true }
    if ($env:USERNAME -and $name.Equals([string]$env:USERNAME, [System.StringComparison]::OrdinalIgnoreCase)) {
        return $true
    }
    return $false
}

function Select-TerminalTab([IntPtr]$hWnd, [string]$proj, [string]$cwdLeaf, [string]$title, [string]$cliKeyword) {
    if (-not $script:uiaLoaded -or $hWnd -eq [IntPtr]::Zero) { return $false }
    try {
        $root = [System.Windows.Automation.AutomationElement]::FromHandle($hWnd)
        if ($null -eq $root) { return $false }
        $cond = New-Object System.Windows.Automation.PropertyCondition(
            [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
            [System.Windows.Automation.ControlType]::TabItem
        )
        $tabs = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
        if ($null -eq $tabs -or $tabs.Count -le 1) { return ($null -ne $tabs -and $tabs.Count -eq 1) }

        $bestTab = $null
        $bestScore = 0
        for ($i = 0; $i -lt $tabs.Count; $i++) {
            $tab = $tabs.Item($i)
            $tName = [string]$tab.Current.Name
            if (-not $tName) { continue }
            $sc = 0
            if (-not (Test-IsGenericProjectName $proj) -and $tName.IndexOf($proj, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
                $sc += 100
            }
            if (-not (Test-IsGenericProjectName $cwdLeaf) -and $tName.IndexOf($cwdLeaf, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
                $sc += 85
            }
            if ($title -and $tName.IndexOf($title, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
                $sc += 70
            }
            if ($cliKeyword -and $tName.IndexOf($cliKeyword, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
                $sc += 45
            }
            if ($sc -gt $bestScore) {
                $bestScore = $sc
                $bestTab = $tab
            }
        }

        if ($null -ne $bestTab -and $bestScore -ge 45) {
            return (Invoke-UiaElement $bestTab)
        }
    } catch {}
    return $false
}

function Get-WindowLeadTitle([string]$winTitle) {
    if (-not $winTitle) { return '' }
    $parts = $winTitle -split '\s+(?:-|—|–)\s+'
    if ($null -ne $parts -and $parts.Length -gt 0) {
        return ([string]$parts[0]).Trim()
    }
    return $winTitle.Trim()
}

# Claude names a window after the session that has the focus in it, followed by the app name in the main window
function Test-ClaudeWindowShowsTitle([string]$winTitle, [string]$title) {
    $wanted = $title.Trim()
    if (-not $wanted) { return $false }
    $shown = $winTitle.Trim() -replace '\s+[-—–]\s+Claude$', ''
    return $shown.Equals($wanted, [System.StringComparison]::OrdinalIgnoreCase)
}

function Select-AppConversationItem([IntPtr]$hWnd, [string]$winTitle, [string]$targetTitle, [string]$projectName, [string]$rawId, [string]$provider, [string]$hostSessionId, [bool]$activeOnly) {
    if (-not $script:uiaLoaded -or $hWnd -eq [IntPtr]::Zero) {
        return @{ selected = $false; selectionPath = 'none' }
    }
    $wantedId = ''
    if ($provider -eq 'claude') { $wantedId = $hostSessionId }
    elseif ($provider -eq 'antigravity') { $wantedId = $rawId }
    $activeId = ''
    try {
        $root = [System.Windows.Automation.AutomationElement]::FromHandle($hWnd)
        if ($null -eq $root) {
            return @{ selected = $false; selectionPath = 'none' }
        }
        if ($wantedId) {
            $activeId = Get-ActiveConversationId $root $provider
            if ($activeId -eq $wantedId) {
                return @{ selected = $true; selectionPath = 'active_id'; activeId = $activeId }
            }
        }
        if ($activeOnly) {
            return @{ selected = $false; selectionPath = 'none'; activeId = $activeId }
        }
        # Window titles are not unique, so they only count when the visible conversation has no readable ID
        if ($targetTitle -and -not $activeId) {
            $leadTitle = Get-WindowLeadTitle $winTitle
            if ($leadTitle -and $leadTitle.Equals($targetTitle, [System.StringComparison]::OrdinalIgnoreCase)) {
                return @{ selected = $true; selectionPath = 'already_active' }
            }
        }

        $winRect = $root.Current.BoundingRectangle
        $hasWinRect = (-not [double]::IsInfinity($winRect.Width) -and -not [double]::IsNaN($winRect.Width) -and $winRect.Width -gt 0)

        # Antigravity Desktop exact conversation-ID match: scoped shell/Sidebar fast path -> uncollapse sidebar/sections -> virtualized sidebar scroll sweep -> top tab bar
        $agyShellScope = $null
        $agySidebarScope = $null
        if ($provider -eq 'antigravity') {
            $agyShellScope = Find-AgyShellDocument $root
            $baseScope = if ($null -ne $agyShellScope) { $agyShellScope } else { $root }
            $agySidebarScope = Find-AgySidebarGroup $baseScope $winRect
        }

        if ($provider -eq 'antigravity' -and $rawId) {
            $baseScope = if ($null -ne $agyShellScope) { $agyShellScope } else { $root }
            $fastScope = if ($null -ne $agySidebarScope) { $agySidebarScope } else { $baseScope }

            # Pass 1: fast path inside scoped Sidebar (avoids scanning thousands of embedded webview nodes!)
            $pass1 = Find-AgyLinkInScope $fastScope $rawId
            if ($null -ne $pass1.element) {
                $ok = [bool](Invoke-UiaElement $pass1.element)
                return @{ selected = $ok; selectionPath = if ($ok) { 'agy_raw_id' } else { 'none' } }
            }

            # Pass 2: collapsed sidebar auto-open + collapsed section auto-expand + virtualized sidebar scroll sweep
            if ($hasWinRect) {
                if ($null -eq $agySidebarScope -and [int]$pass1.agyLinkCount -eq 0) {
                    try {
                        $toggleCond = New-Object System.Windows.Automation.AndCondition(
                            (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)),
                            (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, 'Toggle Sidebar'))
                        )
                        $toggleBtns = $baseScope.FindAll([System.Windows.Automation.TreeScope]::Descendants, $toggleCond)
                        if ($null -ne $toggleBtns) {
                            for ($i = 0; $i -lt $toggleBtns.Count; $i++) {
                                $tb = $toggleBtns.Item($i)
                                $tr = $tb.Current.BoundingRectangle
                                if (($tr.Left - $winRect.Left) -lt 300.0 -and ($tr.Top - $winRect.Top) -lt 120.0) {
                                    $toggled = $false
                                    $ep = $null
                                    if ($tb.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$ep)) {
                                        if ($ep.Current.ExpandCollapseState -eq [System.Windows.Automation.ExpandCollapseState]::Collapsed) {
                                            try {
                                                $ep.Expand()
                                                $toggled = $true
                                            } catch {}
                                        }
                                    }
                                    if (-not $toggled) {
                                        $toggled = [bool](Invoke-UiaElement $tb)
                                    }
                                    if ($toggled) {
                                        Start-Sleep -Milliseconds 110
                                        $agySidebarScope = Find-AgySidebarGroup $baseScope $winRect
                                        $fastScope = if ($null -ne $agySidebarScope) { $agySidebarScope } else { $baseScope }
                                        $uncollapseHit = Find-AgyLinkInScope $fastScope $rawId
                                        if ($null -ne $uncollapseHit.element) {
                                            $ok = [bool](Invoke-UiaElement $uncollapseHit.element)
                                            return @{ selected = $ok; selectionPath = if ($ok) { 'agy_raw_id_uncollapse' } else { 'none' } }
                                        }
                                    }
                                    break
                                }
                            }
                        }
                    } catch {}
                }

                # Auto-expand collapsed Running / Idle / Pinned section headers inside Sidebar
                if ((Expand-CollapsedSidebarSections $fastScope) -gt 0) {
                    Start-Sleep -Milliseconds 80
                    $secHit = Find-AgyLinkInScope $fastScope $rawId
                    if ($null -ne $secHit.element) {
                        $ok = [bool](Invoke-UiaElement $secHit.element)
                        return @{ selected = $ok; selectionPath = if ($ok) { 'agy_raw_id_section_expand' } else { 'none' } }
                    }
                }

                $scroller = Find-SidebarScrollContainer $fastScope $winRect
                if ($null -eq $scroller -and $fastScope -ne $baseScope) {
                    $scroller = Find-SidebarScrollContainer $baseScope $winRect
                }
                if ($null -ne $scroller) {
                    $sp = $null
                    if ($scroller.TryGetCurrentPattern([System.Windows.Automation.ScrollPattern]::Pattern, [ref]$sp)) {
                        $origPct = [double]$sp.Current.VerticalScrollPercent
                        $viewPct = [double]$sp.Current.VerticalViewSize
                        if ($origPct -lt 0.0) { $origPct = 0.0 }
                        $stops = @(Get-SidebarScrollStops $origPct $viewPct)
                        foreach ($pct in $stops) {
                            try {
                                $sp.SetScrollPercent([System.Windows.Automation.ScrollPattern]::NoScroll, [double]$pct)
                                Start-Sleep -Milliseconds 60
                                [void](Expand-CollapsedSidebarSections $scroller)
                                $hit = Find-AgyLinkInScope $scroller $rawId
                                if ($null -ne $hit.element) {
                                    $ok = [bool](Invoke-UiaElement $hit.element)
                                    return @{ selected = $ok; selectionPath = if ($ok) { 'agy_raw_id_scroll' } else { 'none' } }
                                }
                            } catch {}
                        }
                        try {
                            $sp.SetScrollPercent([System.Windows.Automation.ScrollPattern]::NoScroll, [double]$origPct)
                        } catch {}
                    }
                }
            }

            # Pass 3: top conversation tab bar fallback (for open pinned/hidden chats)
            if ($targetTitle -and $hasWinRect) {
                try {
                    $tabCond = New-Object System.Windows.Automation.PropertyCondition(
                        [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
                        [System.Windows.Automation.ControlType]::Button
                    )
                    $btns = $baseScope.FindAll([System.Windows.Automation.TreeScope]::Descendants, $tabCond)
                    $expectedTabName = "Conversation: $targetTitle"
                    if ($null -ne $btns) {
                        for ($i = 0; $i -lt $btns.Count; $i++) {
                            $btn = $btns.Item($i)
                            $br = $btn.Current.BoundingRectangle
                            if (-not [double]::IsInfinity($br.Top) -and ($br.Top - $winRect.Top) -ge -20.0 -and ($br.Top - $winRect.Top) -lt 120.0) {
                                $bName = [string]$btn.Current.Name
                                if ($bName -and $bName.Equals($expectedTabName, [System.StringComparison]::OrdinalIgnoreCase)) {
                                    $ok = [bool](Invoke-UiaElement $btn) -and (Wait-ActiveConversation $root $provider $rawId)
                                    return @{ selected = $ok; selectionPath = if ($ok) { 'agy_top_tab' } else { 'wrong_conversation' } }
                                }
                            }
                        }
                    }
                } catch {}
            }
        }

        if (-not $targetTitle) {
            return @{ selected = $false; selectionPath = 'none' }
        }
        $titleSearchScope = if ($null -ne $agySidebarScope) {
            $agySidebarScope
        } elseif ($null -ne $agyShellScope) {
            $agyShellScope
        } else {
            $root
        }
        $orCond = New-Object System.Windows.Automation.OrCondition(
            (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)),
            (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::ListItem)),
            (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::TreeItem)),
            (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Hyperlink)),
            (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::TabItem))
        )
        $nodes = $titleSearchScope.FindAll([System.Windows.Automation.TreeScope]::Descendants, $orCond)
        if ($null -eq $nodes) {
            return @{ selected = $false; selectionPath = 'none' }
        }

        $sameAsProject = ($projectName -and $targetTitle.Equals($projectName, [System.StringComparison]::OrdinalIgnoreCase))
        $bestEl = $null
        $bestScore = 0
        $bestTop = -1.0
        $bestTier = 0
        $bestTierRows = New-Object System.Collections.ArrayList
        $maxScan = [Math]::Min($nodes.Count, 2500)
        for ($i = 0; $i -lt $maxScan; $i++) {
            $el = $nodes.Item($i)
            $elName = [string]$el.Current.Name
            if (-not $elName) { continue }
            $trimmed = $elName.Trim()
            if (-not $trimmed) { continue }

            # Never click action buttons that create a new conversation or spawn a new window
            if ($trimmed -match '^(?i)(new conversation|new chat|new window|open in new window|create new|start new|新建|新建对话|新对话|新建会话|新建窗口|新窗口|打开新窗口)$') {
                continue
            }
            if ($trimmed -match '(?i)\b(new window|open in new window|新建窗口|打开新窗口)\b' -and -not $trimmed.Equals($targetTitle, [System.StringComparison]::OrdinalIgnoreCase)) {
                continue
            }

            $sc = 0
            if ($trimmed.Equals($targetTitle, [System.StringComparison]::OrdinalIgnoreCase)) {
                $sc = 150
            } elseif ($trimmed.IndexOf($targetTitle, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
                $sc = 95
            } else {
                continue
            }
            $tier = $sc

            $rect = $el.Current.BoundingRectangle
            if ($hasWinRect) {
                if (-not (Test-SidebarElementEligible $winRect.Left $winRect.Width $rect.Left $rect.Width $rect.Height)) {
                    continue
                }
                $sc += 35
            } elseif ([double]::IsInfinity($rect.Width) -or [double]::IsNaN($rect.Width) -or $rect.Width -le 0 -or $rect.Height -le 0) {
                continue
            }

            $ct = $el.Current.ControlType
            if ($ct -eq [System.Windows.Automation.ControlType]::Hyperlink) {
                $vp = $null
                if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
                    if (Test-IsExternalWebUrl ([string]$vp.Current.Value)) {
                        continue
                    }
                }
            }

            if ($ct -eq [System.Windows.Automation.ControlType]::ListItem -or
                $ct -eq [System.Windows.Automation.ControlType]::TreeItem -or
                $ct -eq [System.Windows.Automation.ControlType]::Hyperlink -or
                $ct -eq [System.Windows.Automation.ControlType]::TabItem) {
                $sc += 12
            }

            if ($tier -gt $bestTier) {
                $bestTier = $tier
                $bestTierRows.Clear()
            }
            if ($tier -eq $bestTier) {
                [void]$bestTierRows.Add(@{ top = [double]$rect.Top; height = [double]$rect.Height })
            }

            $take = $false
            if ($sc -gt $bestScore) {
                $take = $true
            } elseif ($sc -eq $bestScore -and $sameAsProject -and $rect.Top -gt $bestTop) {
                $take = $true
            }

            if ($take) {
                $bestScore = $sc
                $bestEl = $el
                $bestTop = [double]$rect.Top
            }
        }

        # Several rows carry this title: clicking one of them would be a guess
        if (-not $sameAsProject -and (Get-DistinctRowCount $bestTierRows) -gt 1) {
            return @{ selected = $false; selectionPath = 'ambiguous_title'; activeId = $activeId }
        }

        if ($null -ne $bestEl -and $bestScore -ge 95) {
            $ok = [bool](Invoke-UiaElement $bestEl)
            if ($ok -and $provider -eq 'antigravity' -and $rawId -and -not (Wait-ActiveConversation $root $provider $rawId)) {
                return @{ selected = $false; selectionPath = 'wrong_conversation' }
            }
            return @{ selected = $ok; selectionPath = if ($ok) { 'sidebar_title' } else { 'none' } }
        }
    } catch {}
    return @{ selected = $false; selectionPath = 'none'; activeId = $activeId }
}

function Test-PidHasVisibleTerminal($procMap, $visibleWinExesByPid, [bool]$hasDedicatedTermWin, [uint32]$startPid) {
    if ($startPid -eq 0 -or -not $procMap.ContainsKey($startPid)) { return $false }
    $dedicatedSet = @('windowsterminal', 'uuyc', 'pwsh', 'powershell', 'cmd', 'conhost', 'openconsole', 'wezterm-gui', 'alacritty', 'mintty', 'hyper', 'tabby', 'warp', 'wave', 'cmder', 'conemu', 'conemu64')
    $embeddedSet = @('obsidian', 'cursor', 'code', 'windsurf', 'idea64', 'pycharm64', 'webstorm64', 'goland64', 'clion64', 'rider64', 'devenv')
    $headlessRunners = @('language_server_windows_x64', 'pythonw', 'wscript', 'cscript', 'agent nexus', 'antigravity', 'chatgpt')
    $shellSet = @('pwsh', 'powershell', 'cmd', 'wsl', 'bash')

    $visited = New-Object 'System.Collections.Generic.HashSet[uint32]'
    $cur = $startPid
    $sawDaemonRuntime = $false
    for ($depth = 0; $depth -lt 14 -and $cur -gt 0; $depth++) {
        if (-not $visited.Add($cur)) { break }
        if (-not $procMap.ContainsKey($cur)) { break }
        $entry = $procMap[$cur]
        $exe = [string]$entry.ExeName

        if ($exe -in $headlessRunners) {
            return $false
        }
        if ($depth -gt 0 -and $exe -eq 'claude' -and $visibleWinExesByPid.ContainsKey($cur)) {
            return $false
        }

        if ($visibleWinExesByPid.ContainsKey($cur)) {
            $winExe = $visibleWinExesByPid[$cur]
            if ($winExe -in $dedicatedSet -or $winExe -in $embeddedSet) {
                return $true
            }
        }

        if ($exe -in @('python', 'uvicorn', 'gunicorn', 'celery', 'pm2')) {
            $sawDaemonRuntime = $true
        }

        $parentPid = [uint32]$entry.ParentPid
        if ($parentPid -eq 0 -or $parentPid -eq $cur) { break }

        if (-not $sawDaemonRuntime -and $hasDedicatedTermWin -and ($exe -in $shellSet) -and $procMap.ContainsKey($parentPid)) {
            $parentExe = [string]$procMap[$parentPid].ExeName
            if ($parentExe -eq 'explorer') {
                return $true
            }
        }

        $cur = $parentPid
    }
    return $false
}

function Test-TerminalReachability($req) {
    $procMap = [NexusWin32]::SnapshotProcesses()
    $wins = [NexusWin32]::ListVisibleWindows()
    $dedicatedSet = @('windowsterminal', 'uuyc', 'pwsh', 'powershell', 'cmd', 'conhost', 'openconsole', 'wezterm-gui', 'alacritty', 'mintty', 'hyper', 'tabby', 'warp', 'wave', 'cmder', 'conemu', 'conemu64')
    $embeddedSet = @('obsidian', 'cursor', 'code', 'windsurf', 'idea64', 'pycharm64', 'webstorm64', 'goland64', 'clion64', 'rider64', 'devenv')
    $shellOrCliSet = @('pwsh', 'powershell', 'cmd', 'wsl', 'bash', 'agy', 'claude', 'codex')

    $visibleWinExesByPid = @{}
    $hasDedicatedTermWin = $false
    $hasVisibleEmbeddedWin = $false

    foreach ($w in $wins) {
        if (-not $procMap.ContainsKey($w.Pid)) { continue }
        $exe = [string]$procMap[$w.Pid].ExeName
        if ($exe -eq 'agent nexus' -or $w.Title -match 'Agent Nexus') { continue }
        $visibleWinExesByPid[$w.Pid] = $exe
        if ($exe -in $dedicatedSet) {
            $hasDedicatedTermWin = $true
        } elseif ($exe -in $embeddedSet) {
            $hasVisibleEmbeddedWin = $true
        }
    }

    $hasActiveEmbeddedShell = $false
    if (-not $hasDedicatedTermWin -and $hasVisibleEmbeddedWin) {
        foreach ($kv in $procMap.GetEnumerator()) {
            $pEntry = $kv.Value
            if ($pEntry.ExeName -in $shellOrCliSet) {
                if (Test-PidHasVisibleTerminal $procMap $visibleWinExesByPid $false ([uint32]$pEntry.Pid)) {
                    $hasActiveEmbeddedShell = $true
                    break
                }
            }
        }
    }

    $hasGenericTerminalWindow = ($hasDedicatedTermWin -or $hasActiveEmbeddedShell)
    $reachablePids = @{}
    if ($null -ne $req.pids) {
        foreach ($rawPid in $req.pids) {
            $pVal = [uint32]$rawPid
            if ($pVal -gt 0) {
                $reachablePids[[string]$pVal] = [bool](Test-PidHasVisibleTerminal $procMap $visibleWinExesByPid $hasDedicatedTermWin $pVal)
            }
        }
    }

    return @{
        hasGenericTerminalWindow = [bool]$hasGenericTerminalWindow
        reachablePids = $reachablePids
    }
}

function Test-WindowHostEligible([string]$surface, [string]$provider, [string]$exeName, [string]$winTitle, [bool]$isAncestor, [bool]$isCliHost) {
    $exe = ([string]$exeName).ToLowerInvariant()
    if (-not $exe) { return $false }

    if ($surface -eq 'desktop') {
        if ($provider -eq 'antigravity') {
            return ($exe -eq 'antigravity')
        }
        if ($provider -eq 'claude') {
            return ($exe -eq 'claude' -or ($exe -eq 'applicationframehost' -and $winTitle -match '(?i)\bclaude\b'))
        }
        if ($provider -eq 'codex') {
            return ($exe -in @('chatgpt', 'codex') -or ($exe -eq 'applicationframehost' -and $winTitle -match '(?i)\b(chatgpt|codex)\b'))
        }
        return $false
    }

    if ($surface -eq 'ide') {
        if ($isAncestor) { return $true }
        return ($exe -in @('antigravity', 'code', 'cursor', 'windsurf', 'idea64', 'pycharm64', 'webstorm64', 'goland64', 'clion64', 'rider64', 'devenv'))
    }

    if ($isAncestor -or $isCliHost) { return $true }
    return ($exe -in @('windowsterminal', 'uuyc', 'pwsh', 'powershell', 'cmd', 'conhost', 'openconsole', 'wezterm-gui', 'alacritty', 'mintty', 'hyper', 'tabby', 'warp', 'wave', 'cmder', 'conemu', 'conemu64', 'obsidian', 'cursor', 'code', 'windsurf'))
}

function Select-TargetWindowCandidate($req, $candidates, $ancestors, $cliHostPids) {
    $proj = [string]$req.projectName
    $cwd = [string]$req.cwd
    $cwdLeaf = if ($cwd) { Split-Path $cwd -Leaf } else { '' }
    $uiaTargetTitle = [string]$req.uiaTargetTitle
    $provider = [string]$req.provider
    $surface = [string]$req.surface

    $bestWin = $null
    $bestExe = ''
    $bestScore = -1

    foreach ($w in $candidates) {
        $pName = ([string]$w.ExeName).ToLowerInvariant()
        $wTitle = [string]$w.Title
        if ($pName -eq 'agent nexus' -or $wTitle -match 'Agent Nexus') { continue }

        $wPid = [uint32]$w.Pid
        $isAnc = ($null -ne $ancestors -and $ancestors.Contains($wPid))
        $isCli = ($null -ne $cliHostPids -and $cliHostPids.Contains($wPid))
        if (-not (Test-WindowHostEligible $surface $provider $pName $wTitle $isAnc $isCli)) {
            continue
        }

        $score = 55
        if ($isAnc) { $score += 200 }
        elseif ($isCli) { $score += 90 }

        if (-not (Test-IsGenericProjectName $proj) -and $wTitle -and ($wTitle.IndexOf($proj, [System.StringComparison]::OrdinalIgnoreCase) -ge 0)) {
            $score += 75
        } elseif (-not (Test-IsGenericProjectName $cwdLeaf) -and $wTitle -and ($wTitle.IndexOf($cwdLeaf, [System.StringComparison]::OrdinalIgnoreCase) -ge 0)) {
            $score += 65
        }

        $leadTitle = Get-WindowLeadTitle $wTitle
        if ($uiaTargetTitle -and $leadTitle -and $leadTitle.Equals($uiaTargetTitle, [System.StringComparison]::OrdinalIgnoreCase)) {
            $score += 150
        } elseif ($uiaTargetTitle -and $wTitle -and ($wTitle.IndexOf($uiaTargetTitle, [System.StringComparison]::OrdinalIgnoreCase) -ge 0)) {
            $score += 70
        }

        if ($score -gt $bestScore -and $score -ge 45) {
            $bestScore = $score
            $bestWin = $w
            $bestExe = $pName
        }
    }

    return @{ win = $bestWin; exe = $bestExe; score = $bestScore }
}

function Focus-TargetWindow($req) {
    $procMap = [NexusWin32]::SnapshotProcesses()
    $wins = [NexusWin32]::ListVisibleWindows()

    $proj = [string]$req.projectName
    $cwd = [string]$req.cwd
    $cwdLeaf = if ($cwd) { Split-Path $cwd -Leaf } else { '' }
    $title = [string]$req.title
    $rawId = [string]$req.rawId
    $uiaTargetTitle = [string]$req.uiaTargetTitle
    $provider = [string]$req.provider
    $surface = [string]$req.surface
    $pidVal = if ($null -ne $req.pid -and [int]$req.pid -gt 0) { [uint32]$req.pid } else { [uint32]0 }
    $selectOnly = [bool]$req.selectOnly
    $hostSessionId = [string]$req.hostSessionId
    $activeOnly = [bool]$req.activeOnly

    $ancestors = if ($pidVal -gt 0) {
        [NexusWin32]::GetAncestorsFromMap($procMap, $pidVal)
    } else {
        New-Object 'System.Collections.Generic.HashSet[uint32]'
    }

    $cliExeHint = ''
    if ($surface -eq 'terminal') {
        if ($provider -eq 'antigravity') { $cliExeHint = 'agy' }
        elseif ($provider -eq 'claude') { $cliExeHint = 'claude' }
        elseif ($provider -eq 'codex') { $cliExeHint = 'codex' }
    }
    $cliHostPids = if ($pidVal -eq 0 -and $cliExeHint) {
        [NexusWin32]::FindAncestorsOfMatchingExe($procMap, $cliExeHint)
    } else {
        New-Object 'System.Collections.Generic.HashSet[uint32]'
    }

    $candidates = New-Object System.Collections.ArrayList
    foreach ($w in $wins) {
        $pEntry = if ($procMap.ContainsKey($w.Pid)) { $procMap[$w.Pid] } else { $null }
        $pName = if ($null -ne $pEntry) { $pEntry.ExeName } else { '' }
        [void]$candidates.Add(@{
            Handle = $w.Handle
            Pid = $w.Pid
            Title = $w.Title
            ExeName = $pName
        })
    }

    $matched = Select-TargetWindowCandidate $req $candidates $ancestors $cliHostPids
    $bestWin = $matched.win
    $bestExe = $matched.exe

    if ($null -eq $bestWin) {
        return @{
            focused = $false
            selectedItem = $false
            matchedExe = ''
            matchedTitle = ''
            matchScore = 0
            selectionPath = 'no_window'
        }
    }

    $focused = $true
    $wasIconic = [NexusWin32]::IsIconic($bestWin.Handle)
    if (-not $selectOnly) {
        $focused = [NexusWin32]::ForceActivate($bestWin.Handle)
        if ($wasIconic) {
            Start-Sleep -Milliseconds 80
        }
    }

    $selectedItem = $false
    $selectionPath = 'none'
    $activeId = ''
    if ($bestExe -like '*windowsterminal*') {
        $selectedItem = [bool](Select-TerminalTab $bestWin.Handle $proj $cwdLeaf $title $cliExeHint)
        $selectionPath = if ($selectedItem) { 'terminal_tab' } else { 'none' }
    } elseif ($surface -eq 'desktop' -and ($uiaTargetTitle -or $hostSessionId -or ($provider -eq 'antigravity' -and $rawId))) {
        $selRes = Select-AppConversationItem $bestWin.Handle $bestWin.Title $uiaTargetTitle $proj $rawId $provider $hostSessionId $activeOnly
        $selectedItem = [bool]$selRes.selected
        $selectionPath = [string]$selRes.selectionPath
        $activeId = [string]$selRes.activeId

        # Multi-window Desktop fallback: if multiple Antigravity/Claude/Codex windows are open and the first window did not contain this conversation, try remaining eligible windows!
        if (-not $selectedItem -and $candidates.Count -gt 1) {
            foreach ($altWin in $candidates) {
                if ($altWin.Handle -eq $bestWin.Handle) { continue }
                $altExe = ([string]$altWin.ExeName).ToLowerInvariant()
                $altTitle = [string]$altWin.Title
                if ($altExe -eq 'agent nexus' -or $altTitle -match 'Agent Nexus') { continue }
                $altPid = [uint32]$altWin.Pid
                $isAnc = ($null -ne $ancestors -and $ancestors.Contains($altPid))
                $isCli = ($null -ne $cliHostPids -and $cliHostPids.Contains($altPid))
                if (-not (Test-WindowHostEligible $surface $provider $altExe $altTitle $isAnc $isCli)) {
                    continue
                }
                $altSel = Select-AppConversationItem $altWin.Handle $altTitle $uiaTargetTitle $proj $rawId $provider $hostSessionId $activeOnly
                if ([bool]$altSel.selected) {
                    $bestWin = $altWin
                    $bestExe = $altExe
                    if (-not $selectOnly) {
                        $wasAltIconic = [NexusWin32]::IsIconic($altWin.Handle)
                        $focused = [NexusWin32]::ForceActivate($altWin.Handle)
                        if ($wasAltIconic) {
                            Start-Sleep -Milliseconds 80
                        }
                    }
                    $selectedItem = $true
                    $selectionPath = [string]$altSel.selectionPath
                    $activeId = [string]$altSel.activeId
                    break
                }
            }
        }
    }

    $titleShown = $false
    if ($surface -eq 'desktop' -and $provider -eq 'claude') {
        foreach ($w in $candidates) {
            if ((Test-WindowHostEligible $surface $provider $w.ExeName $w.Title $false $false) -and (Test-ClaudeWindowShowsTitle $w.Title $title)) {
                $titleShown = $true
                break
            }
        }
    }

    $bestTitleShort = [string]$bestWin.Title
    if ($bestTitleShort.Length -gt 80) {
        $bestTitleShort = $bestTitleShort.Substring(0, 80)
    }

    return @{
        focused = [bool]$focused
        selectedItem = [bool]$selectedItem
        matchedExe = [string]$bestExe
        matchedTitle = [string]$bestTitleShort
        matchScore = [int]$matched.score
        selectionPath = [string]$selectionPath
        activeId = [string]$activeId
        titleShown = [bool]$titleShown
    }
}

# Cheap checks first: the page is only looked at when the window title belongs to a watched session
function Get-ForegroundConversation($watched) {
    $nothing = @{ provider = ''; activeId = '' }
    if (-not $script:uiaLoaded -or $null -eq $watched) { return $nothing }
    $hWnd = [NexusWin32]::GetForegroundWindow()
    if ($hWnd -eq [IntPtr]::Zero) { return $nothing }
    $len = [NexusWin32]::GetWindowTextLength($hWnd)
    if ($len -le 0) { return $nothing }
    $sb = New-Object System.Text.StringBuilder ($len + 2)
    [void][NexusWin32]::GetWindowText($hWnd, $sb, $sb.Capacity)
    $winTitle = $sb.ToString()
    foreach ($w in $watched) {
        # Long titles are cut off on our side
        $prefix = [string]$w.title
        if ($prefix.Length -gt 40) { $prefix = $prefix.Substring(0, 40) }
        if (-not $prefix -or -not $winTitle.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)) { continue }
        [uint32]$winPid = 0
        [void][NexusWin32]::GetWindowThreadProcessId($hWnd, [ref]$winPid)
        $exe = [string](Get-Process -Id $winPid).ProcessName
        $provider = [string]$w.provider
        if (-not (Test-WindowHostEligible 'desktop' $provider $exe $winTitle $false $false)) { continue }
        $root = [System.Windows.Automation.AutomationElement]::FromHandle($hWnd)
        return @{ provider = $provider; activeId = [string](Get-ActiveConversationId $root $provider) }
    }
    return $nothing
}

while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $trimmed = $line.Trim()
    if (-not $trimmed) { continue }

    $resp = @{ id = 0; ok = $false }
    try {
        $req = $trimmed | ConvertFrom-Json
        $resp.id = $req.id
        switch ([string]$req.cmd) {
            'ping' {
                $resp.ok = $true
            }
            'selfTest' {
                $map = [NexusWin32]::SnapshotProcesses()
                $targetPid = [uint32]$req.targetPid
                $anc = [NexusWin32]::GetAncestorsFromMap($map, [uint32]$PID)
                $resp.ok = $true
                $resp.uiaLoaded = [bool]$script:uiaLoaded
                $resp.foundTargetPid = [bool]$anc.Contains($targetPid)
            }
            'makePopupFrameless' {
                $hwndVal = [int64]$req.hwnd
                $after = [NexusWin32]::MakePopupFrameless([IntPtr]$hwndVal)
                $resp.ok = ($after -ne 0)
                $resp.afterStyle = ("0x{0:X8}" -f $after)
            }
            'selfTestPopup' {
                $dwmHr = -1
                $after = [NexusWin32]::SelfTestPopupStyle([ref]$dwmHr)
                $resp.ok = ($after -ne 0)
                $resp.afterStyle = ("0x{0:X8}" -f $after)
                $resp.dwmRoundHr = [int]$dwmHr
            }
            'focus' {
                $res = Focus-TargetWindow $req
                $resp.ok = [bool]$res.focused
                $resp.selectedItem = [bool]$res.selectedItem
                $resp.matchedExe = [string]$res.matchedExe
                $resp.matchedTitle = [string]$res.matchedTitle
                $resp.matchScore = [int]$res.matchScore
                $resp.selectionPath = [string]$res.selectionPath
                $resp.activeId = [string]$res.activeId
                $resp.titleShown = [bool]$res.titleShown
            }
            'inspectForeground' {
                $res = Get-ForegroundConversation $req.watched
                $resp.ok = $true
                $resp.provider = [string]$res.provider
                $resp.activeId = [string]$res.activeId
            }
            'inspectTerminalHosts' {
                $res = Test-TerminalReachability $req
                $resp.ok = $true
                $resp.hasGenericTerminalWindow = [bool]$res.hasGenericTerminalWindow
                $resp.reachablePids = $res.reachablePids
            }
            'selfTestWindowMatch' {
                $testCandidates = New-Object System.Collections.ArrayList
                if ($null -ne $req.windows) {
                    foreach ($item in $req.windows) {
                        [void]$testCandidates.Add(@{
                            Handle = [int64]$item.handle
                            Pid = [uint32]$item.pid
                            Title = [string]$item.title
                            ExeName = [string]$item.exeName
                        })
                    }
                }
                $emptySet = New-Object 'System.Collections.Generic.HashSet[uint32]'
                $res = Select-TargetWindowCandidate $req.req $testCandidates $emptySet $emptySet
                $resp.ok = $true
                $resp.matchedHandle = if ($null -ne $res.win) { [int64]$res.win.Handle } else { 0 }
                $resp.matchedExe = [string]$res.exe
            }
            'selfTestSidebarMatch' {
                $resp.ok = $true
                $resp.sidebarAllowed = [bool](Test-SidebarElementEligible ([double]$req.winLeft) ([double]$req.winWidth) ([double]$req.elLeft) ([double]$req.elWidth) ([double]$req.elHeight))
                $resp.agyLinkMatched = [bool](Test-AgyConversationLinkMatch ([string]$req.urlValue) ([string]$req.rawId))
                $resp.externalWebBlocked = [bool](Test-IsExternalWebUrl ([string]$req.urlValue))
                $wTop = if ($null -ne $req.winTop) { [double]$req.winTop } else { 0.0 }
                $wHeight = if ($null -ne $req.winHeight) { [double]$req.winHeight } else { 1930.0 }
                $eTop = if ($null -ne $req.elTop) { [double]$req.elTop } else { 400.0 }
                $resp.scrollerAllowed = [bool](Test-SidebarScrollerEligible ([double]$req.winLeft) $wTop ([double]$req.winWidth) $wHeight ([double]$req.elLeft) $eTop ([double]$req.elWidth) ([double]$req.elHeight))
                $oPct = if ($null -ne $req.origPct) { [double]$req.origPct } else { 0.0 }
                $vPct = if ($null -ne $req.viewPct) { [double]$req.viewPct } else { 40.0 }
                $resp.scrollStops = @(Get-SidebarScrollStops $oPct $vPct)
            }
            'selfTestScrollerPick' {
                $winBox = @{
                    left = [double]$req.winRect.left
                    top = [double]$req.winRect.top
                    width = [double]$req.winRect.width
                    height = [double]$req.winRect.height
                }
                $cands = New-Object System.Collections.ArrayList
                if ($null -ne $req.candidates) {
                    foreach ($c in $req.candidates) {
                        [void]$cands.Add(@{
                            id = [string]$c.id
                            left = [double]$c.left
                            top = [double]$c.top
                            width = [double]$c.width
                            height = [double]$c.height
                            vScrollable = [bool]$c.vScrollable
                            agyLinkCount = [int]$c.agyLinkCount
                        })
                    }
                }
                $picked = Select-BestSidebarScrollerCandidate $winBox $cands
                $resp.ok = $true
                $resp.pickedId = if ($null -ne $picked) { [string]$picked.id } else { '' }
            }
            'selfTestConversationLookup' {
                $resp.ok = $true
                $resp.conversationId = [string](Get-ConversationIdFromUrl ([string]$req.url) ([string]$req.provider))
                $resp.titleShown = [bool](Test-ClaudeWindowShowsTitle ([string]$req.windowTitle) ([string]$req.title))
                $resp.distinctRows = [int](Get-DistinctRowCount $req.rows)
            }
            'createShortcut' {
                $ws = New-Object -ComObject WScript.Shell
                $sc = $ws.CreateShortcut([string]$req.shortcutPath)
                $sc.TargetPath = [string]$req.targetPath
                $sc.WorkingDirectory = Split-Path ([string]$req.targetPath) -Parent
                if ($req.iconPath) { $sc.IconLocation = [string]$req.iconPath }
                $sc.Description = 'Agent Nexus AI Mission Control'
                $sc.Save()
                $resp.ok = $true
            }
        }
    } catch {
        $resp.ok = $false
        $resp.error = $_.Exception.Message
    }

    $outJson = $resp | ConvertTo-Json -Compress
    [Console]::Out.WriteLine($outJson)
    [Console]::Out.Flush()
}
