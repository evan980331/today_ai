# P10 Windows desktop adapter.
#
# Invoked only by WindowsDesktopDriver when the operator explicitly opted in to
# real input (allowRealInput + consentToken). Reads one JSON command from stdin
# and writes one JSON result to stdout. Every failure is reported as JSON so the
# Node caller never has to guess.
#
# Capability split (enforced here, not just documented):
#   read  : list_windows, screenshot, uia_tree, uia_find
#   write : focus_window, move, click, drag, type, key, scroll, uia_invoke, uia_set_value
#
# Safety rules:
# - real input requires `windowTitle` and the foreground window must match it,
#   otherwise nothing is sent and COMPUTER_FOCUS_MISMATCH is returned;
# - windows in another Windows session are ignored and cannot be targeted;
# - the process is short-lived: it reads one command, acts once and exits;
# - PowerShell never writes usage data, credentials or files.
#
# Manual read-only check (the automated suite never runs this):
#   '{"consent":"local-dev-token","action":"desktop.list_windows","args":{}}' |
#     powershell.exe -NoProfile -NonInteractive -File scripts/computer-use-win.ps1
param()

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

function Write-Result($obj) {
    $json = $obj | ConvertTo-Json -Depth 8 -Compress
    [Console]::Out.WriteLine($json)
}

function Fail($code, $message) {
    Write-Result @{ ok = $false; code = $code; message = [string]$message }
    exit 0
}

# ------------------------------------------------------------------ Win32
$win32Source = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public class CometWin32 {
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, int dx, int dy, int data, UIntPtr extra);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr SendMessage(IntPtr hWnd, uint msg, IntPtr wParam, string lParam);

    public static void SetText(IntPtr hWnd, string text) {
        SendMessage(hWnd, 0x000C, IntPtr.Zero, text);
    }

    public static void ClickButton(IntPtr hWnd) {
        SendMessage(hWnd, 0x00F5, IntPtr.Zero, null);
    }

    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();

    /// <summary>Make cursor, window and UIA coordinates all use physical pixels.</summary>
    public static void EnableDpiAwareness() {
        try {
            if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) { SetProcessDPIAware(); }
        } catch {
            SetProcessDPIAware();
        }
    }

    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
    [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder text, int count);

    public static string HitClass(int x, int y) {
        var point = new POINT();
        point.X = x; point.Y = y;
        var sb = new StringBuilder(256);
        GetClassName(WindowFromPoint(point), sb, sb.Capacity);
        return sb.ToString();
    }

    public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

    public static List<string> Windows() {
        var list = new List<string>();
        EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {
            if (!IsWindowVisible(hWnd)) return true;
            var sb = new StringBuilder(512);
            GetWindowText(hWnd, sb, sb.Capacity);
            var title = sb.ToString();
            if (string.IsNullOrWhiteSpace(title)) return true;
            uint pid;
            GetWindowThreadProcessId(hWnd, out pid);
            list.Add(hWnd.ToInt64().ToString() + "|" + pid.ToString() + "|" + title);
            return true;
        }, IntPtr.Zero);
        return list;
    }

    public static string Title(IntPtr hWnd) {
        var sb = new StringBuilder(512);
        GetWindowText(hWnd, sb, sb.Capacity);
        return sb.ToString();
    }

    public static int[] Rect(IntPtr hWnd) {
        RECT r;
        if (!GetWindowRect(hWnd, out r)) return new int[] { 0, 0, 0, 0 };
        return new int[] { r.Left, r.Top, r.Right - r.Left, r.Bottom - r.Top };
    }
}
'@

try {
    if (-not ('CometWin32' -as [type])) {
        Add-Type -TypeDefinition $win32Source -Language CSharp | Out-Null
    }
    # Must happen before any coordinate is used: otherwise UIA reports physical
    # pixels while SetCursorPos uses virtualized ones and clicks land elsewhere.
    [CometWin32]::EnableDpiAwareness()
} catch {
    Fail 'COMPUTER_DRIVER_FAILED' "cannot load Win32 helpers: $($_.Exception.Message)"
}

# System.Windows.Forms/Drawing are loaded lazily: loading WinForms makes the
# process DPI-aware, which would change how SetCursorPos maps the UIA rectangle.
try {
    Add-Type -AssemblyName UIAutomationClient
    Add-Type -AssemblyName UIAutomationTypes
} catch {
    Fail 'COMPUTER_UIA_UNAVAILABLE' 'UI Automation assemblies are not available on this host'
}

$LeftDown = 0x0002; $LeftUp = 0x0004
$RightDown = 0x0008; $RightUp = 0x0010
$MiddleDown = 0x0020; $MiddleUp = 0x0040
$Wheel = 0x0800

function Current-SessionId() {
    return (Get-Process -Id $PID).SessionId
}

function Get-WindowEntry([string]$title) {
    if ([string]::IsNullOrWhiteSpace($title)) { return $null }
    $sessionId = Current-SessionId
    $needle = $title.ToLowerInvariant()
    foreach ($line in [CometWin32]::Windows()) {
        $parts = $line.Split('|')
        $hwnd = [IntPtr][Int64]$parts[0]
        $procId = [int]$parts[1]
        $windowTitle = ($parts[2..($parts.Length - 1)] -join '|')
        if (-not $windowTitle.ToLowerInvariant().Contains($needle)) { continue }
        try {
            $windowSession = (Get-Process -Id $procId).SessionId
        } catch {
            continue
        }
        # Never target a window owned by another Windows session.
        if ($windowSession -ne $sessionId) { continue }
        return @{ hwnd = $hwnd; pid = $procId; title = $windowTitle }
    }
    return $null
}

function Assert-Foreground([string]$expected) {
    if ([string]::IsNullOrWhiteSpace($expected)) {
        Fail 'COMPUTER_FOCUS_REQUIRED' 'real input requires windowTitle so the target window is explicit'
    }
    $fg = [CometWin32]::Title([CometWin32]::GetForegroundWindow())
    if (-not $fg.ToLowerInvariant().Contains($expected.ToLowerInvariant())) {
        Fail 'COMPUTER_FOCUS_MISMATCH' "foreground window '$fg' does not match '$expected'"
    }
    return $fg
}

function Escape-SendKeys([string]$text) {
    $sb = New-Object System.Text.StringBuilder
    foreach ($ch in $text.ToCharArray()) {
        switch ($ch) {
            '+' { [void]$sb.Append('{+}') }
            '^' { [void]$sb.Append('{^}') }
            '%' { [void]$sb.Append('{%}') }
            '~' { [void]$sb.Append('{~}') }
            '(' { [void]$sb.Append('{(}') }
            ')' { [void]$sb.Append('{)}') }
            '{' { [void]$sb.Append('{{}') }
            '}' { [void]$sb.Append('{}}') }
            '[' { [void]$sb.Append('{[}') }
            ']' { [void]$sb.Append('{]}') }
            default { [void]$sb.Append($ch) }
        }
    }
    return $sb.ToString()
}

function Find-UiaElements($root, [string]$name, [string]$automationId, [string]$controlType, [string]$className, [int]$max) {
    $result = New-Object System.Collections.ArrayList
    $all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
    $scanned = 0
    foreach ($el in $all) {
        $scanned += 1
        if ($scanned -gt 2000) { break }
        $current = $el.Current
        if ($name -and -not ([string]$current.Name).ToLowerInvariant().Contains($name.ToLowerInvariant())) { continue }
        if ($automationId -and [string]$current.AutomationId -ne $automationId) { continue }
        if ($controlType -and [string]$current.ControlType.ProgrammaticName -ne "ControlType.$controlType") { continue }
        if ($className -and -not ([string]$current.ClassName).ToLowerInvariant().Contains($className.ToLowerInvariant())) { continue }
        [void]$result.Add($el)
        if ($result.Count -ge $max) { break }
    }
    return $result
}

function Element-Info($el) {
    $c = $el.Current
    $rect = $c.BoundingRectangle
    $patterns = @()
    foreach ($patternId in @(
        [System.Windows.Automation.InvokePattern]::Pattern,
        [System.Windows.Automation.ValuePattern]::Pattern,
        [System.Windows.Automation.TogglePattern]::Pattern,
        [System.Windows.Automation.SelectionItemPattern]::Pattern
    )) {
        $probe = $null
        if ($el.TryGetCurrentPattern($patternId, [ref]$probe)) { $patterns += ([string]$patternId.ProgrammaticName).Replace('PatternIdentifiers.Pattern', '') }
    }
    return @{
        name = [string]$c.Name
        automationId = [string]$c.AutomationId
        controlType = ([string]$c.ControlType.ProgrammaticName).Replace('ControlType.', '')
        className = [string]$c.ClassName
        enabled = [bool]$c.IsEnabled
        offscreen = [bool]$c.IsOffscreen
        hwnd = [int64]$c.NativeWindowHandle
        patterns = $patterns
        bounds = @{ x = [int]$rect.X; y = [int]$rect.Y; width = [int]$rect.Width; height = [int]$rect.Height }
    }
}

function Root-For([string]$title) {
    if ([string]::IsNullOrWhiteSpace($title)) {
        return [System.Windows.Automation.AutomationElement]::RootElement
    }
    $entry = Get-WindowEntry $title
    if (-not $entry) { Fail 'COMPUTER_WINDOW_NOT_FOUND' "no window matching '$title' in this session" }
    try {
        return [System.Windows.Automation.AutomationElement]::FromHandle($entry.hwnd)
    } catch {
        Fail 'COMPUTER_WINDOW_NOT_FOUND' "cannot attach to window '$title'"
    }
}

function Invoke-WithWindow([string]$windowTitle) {
    $entry = Get-WindowEntry $windowTitle
    if (-not $entry) { Fail 'COMPUTER_WINDOW_NOT_FOUND' "no window matching '$windowTitle' in this session" }
    [void][CometWin32]::ShowWindow($entry.hwnd, 9)
    [void][CometWin32]::SetForegroundWindow($entry.hwnd)
    # Activation needs to settle before the first injected click, otherwise the
    # click is consumed by activation and the control never receives it.
    Start-Sleep -Milliseconds 350
    return Assert-Foreground $windowTitle
}

# ------------------------------------------------------------------ command
try {
    $raw = [Console]::In.ReadToEnd()
    if ([string]::IsNullOrWhiteSpace($raw)) { Fail 'COMPUTER_COMMAND_REQUIRED' 'no command on stdin' }
    $command = $raw | ConvertFrom-Json
    if (-not $command.consent -or ([string]$command.consent).Length -lt 8) {
        Fail 'COMPUTER_CONSENT_REQUIRED' 'consent token missing'
    }
    if (-not [Environment]::UserInteractive) {
        Fail 'COMPUTER_NOT_INTERACTIVE' 'desktop input requires an interactive Windows session'
    }

    $action = [string]$command.action
    $a = $command.args
    if ($null -eq $a) { $a = [pscustomobject]@{} }

    switch ($action) {
        'desktop.list_windows' {
            $sessionId = Current-SessionId
            $windows = @()
            foreach ($line in [CometWin32]::Windows()) {
                $parts = $line.Split('|')
                $hwnd = [IntPtr][Int64]$parts[0]
                $procId = [int]$parts[1]
                $windowTitle = ($parts[2..($parts.Length - 1)] -join '|')
                try { $windowSession = (Get-Process -Id $procId).SessionId } catch { continue }
                if ($windowSession -ne $sessionId) { continue }
                $windows += @{ hwnd = [int64]$hwnd; pid = $procId; title = $windowTitle }
            }
            Write-Result @{ ok = $true; state = @{ windows = $windows; sessionId = $sessionId } }
        }

        'desktop.focus_window' {
            $focused = Invoke-WithWindow ([string]$a.title)
            Write-Result @{ ok = $true; state = @{ focused = $focused } }
        }

        'desktop.screenshot' {
            Add-Type -AssemblyName System.Windows.Forms
            Add-Type -AssemblyName System.Drawing
            $rect = $null
            if ($a.title) {
                $entry = Get-WindowEntry ([string]$a.title)
                if (-not $entry) { Fail 'COMPUTER_WINDOW_NOT_FOUND' "no window matching '$($a.title)'" }
                $r = [CometWin32]::Rect($entry.hwnd)
                if ($r[2] -le 0 -or $r[3] -le 0) { Fail 'COMPUTER_WINDOW_NOT_FOUND' 'window has no drawable area' }
                $rect = @{ x = $r[0]; y = $r[1]; width = $r[2]; height = $r[3] }
            } else {
                $screen = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
                $rect = @{ x = $screen.X; y = $screen.Y; width = $screen.Width; height = $screen.Height }
            }
            $bitmap = New-Object System.Drawing.Bitmap $rect.width, $rect.height
            $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
            $graphics.CopyFromScreen($rect.x, $rect.y, 0, 0, (New-Object System.Drawing.Size $rect.width, $rect.height))
            $stream = New-Object System.IO.MemoryStream
            $bitmap.Save($stream, [System.Drawing.Imaging.ImageFormat]::Png)
            $base64 = [Convert]::ToBase64String($stream.ToArray())
            $graphics.Dispose(); $bitmap.Dispose(); $stream.Dispose()
            Write-Result @{ ok = $true; state = @{ width = $rect.width; height = $rect.height }; data = @{ base64 = $base64 } }
        }

        'desktop.move' {
            $focused = Invoke-WithWindow ([string]$a.windowTitle)
            [void][CometWin32]::SetCursorPos([int]$a.x, [int]$a.y)
            Write-Result @{ ok = $true; state = @{ x = [int]$a.x; y = [int]$a.y; focused = $focused } }
        }

        'desktop.click' {
            $focused = Invoke-WithWindow ([string]$a.windowTitle)
            [void][CometWin32]::SetCursorPos([int]$a.x, [int]$a.y)
            Start-Sleep -Milliseconds 180
            $button = [string]$a.button
            if ($a.double -eq $true) {
                if ($button -eq 'right') { [CometWin32]::mouse_event($RightDown, 0, 0, 0, [UIntPtr]::Zero); [CometWin32]::mouse_event($RightUp, 0, 0, 0, [UIntPtr]::Zero) }
                else { [CometWin32]::mouse_event($LeftDown, 0, 0, 0, [UIntPtr]::Zero); [CometWin32]::mouse_event($LeftUp, 0, 0, 0, [UIntPtr]::Zero) }
                Start-Sleep -Milliseconds 40
            }
            if ($button -eq 'right') {
                [CometWin32]::mouse_event($RightDown, 0, 0, 0, [UIntPtr]::Zero)
                [CometWin32]::mouse_event($RightUp, 0, 0, 0, [UIntPtr]::Zero)
            } elseif ($button -eq 'middle') {
                [CometWin32]::mouse_event($MiddleDown, 0, 0, 0, [UIntPtr]::Zero)
                [CometWin32]::mouse_event($MiddleUp, 0, 0, 0, [UIntPtr]::Zero)
            } else {
                [CometWin32]::mouse_event($LeftDown, 0, 0, 0, [UIntPtr]::Zero)
                [CometWin32]::mouse_event($LeftUp, 0, 0, 0, [UIntPtr]::Zero)
            }
            Write-Result @{ ok = $true; state = @{ x = [int]$a.x; y = [int]$a.y; focused = $focused; hit = [CometWin32]::HitClass([int]$a.x, [int]$a.y) } }
        }

        'desktop.drag' {
            $focused = Invoke-WithWindow ([string]$a.windowTitle)
            [void][CometWin32]::SetCursorPos([int]$a.fromX, [int]$a.fromY)
            Start-Sleep -Milliseconds 60
            [CometWin32]::mouse_event($LeftDown, 0, 0, 0, [UIntPtr]::Zero)
            Start-Sleep -Milliseconds 60
            [void][CometWin32]::SetCursorPos([int]$a.toX, [int]$a.toY)
            Start-Sleep -Milliseconds 60
            [CometWin32]::mouse_event($LeftUp, 0, 0, 0, [UIntPtr]::Zero)
            Write-Result @{ ok = $true; state = @{ fromX = [int]$a.fromX; fromY = [int]$a.fromY; toX = [int]$a.toX; toY = [int]$a.toY; focused = $focused } }
        }

        'desktop.type' {
            Add-Type -AssemblyName System.Windows.Forms
            $focused = Invoke-WithWindow ([string]$a.windowTitle)
            [System.Windows.Forms.SendKeys]::SendWait((Escape-SendKeys ([string]$a.text)))
            Write-Result @{ ok = $true; state = @{ focused = $focused; typed = ([string]$a.text).Length } }
        }

        'desktop.key' {
            Add-Type -AssemblyName System.Windows.Forms
            $focused = Invoke-WithWindow ([string]$a.windowTitle)
            [System.Windows.Forms.SendKeys]::SendWait([string]$a.key)
            Write-Result @{ ok = $true; state = @{ focused = $focused } }
        }

        'desktop.scroll' {
            $focused = Invoke-WithWindow ([string]$a.windowTitle)
            if ($null -eq $a.x -or $null -eq $a.y) { Fail 'COMPUTER_ACTION_FIELD_REQUIRED' 'scroll requires x and y' }
            [void][CometWin32]::SetCursorPos([int]$a.x, [int]$a.y)
            $amount = [int]$a.delta
            if ($amount -eq 0) { Fail 'COMPUTER_ACTION_FIELD_REQUIRED' 'scroll requires a non-zero delta' }
            [CometWin32]::mouse_event($Wheel, 0, 0, $amount, [UIntPtr]::Zero)
            Write-Result @{ ok = $true; state = @{ focused = $focused; delta = $amount } }
        }

        'desktop.uia_tree' {
            $root = Root-For ([string]$a.title)
            $max = 200
            if ($a.maxNodes) { $max = [int]$a.maxNodes }
            $nodes = New-Object System.Collections.ArrayList
            $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
            $walk = $null
            $walk = {
                param($el, [int]$depth)
                if ($null -eq $el -or $nodes.Count -ge $max) { return }
                [void]$nodes.Add((Element-Info $el))
                if ($depth -le 0) { return }
                $child = $walker.GetFirstChild($el)
                while ($null -ne $child) {
                    & $walk $child ($depth - 1)
                    if ($nodes.Count -ge $max) { break }
                    $child = $walker.GetNextSibling($child)
                }
            }
            $depth = 3
            if ($a.depth) { $depth = [int]$a.depth }
            & $walk $root $depth
            Write-Result @{ ok = $true; state = @{ nodes = $nodes.ToArray(); truncated = ($nodes.Count -ge $max) } }
        }

        'desktop.uia_find' {
            $root = Root-For ([string]$a.title)
            if (-not $a.name -and -not $a.automationId -and -not $a.controlType -and -not $a.className) {
                Fail 'COMPUTER_ACTION_FIELD_REQUIRED' 'uia_find requires name, automationId, controlType or className'
            }
            $max = 10
            if ($a.maxResults) { $max = [int]$a.maxResults }
            $matches = Find-UiaElements $root ([string]$a.name) ([string]$a.automationId) ([string]$a.controlType) ([string]$a.className) $max
            $nodes = @()
            foreach ($el in $matches) { $nodes += Element-Info $el }
            Write-Result @{ ok = $true; state = @{ matches = $nodes; count = $nodes.Count } }
        }

        'desktop.uia_invoke' {
            Invoke-WithWindow ([string]$a.windowTitle) | Out-Null
            $root = Root-For ([string]$a.title)
            if (-not $a.name -and -not $a.automationId -and -not $a.controlType -and -not $a.className) {
                Fail 'COMPUTER_ACTION_FIELD_REQUIRED' 'uia_invoke requires name, automationId, controlType or className'
            }
            $matches = Find-UiaElements $root ([string]$a.name) ([string]$a.automationId) ([string]$a.controlType) ([string]$a.className) 1
            if ($matches.Count -eq 0) { Fail 'COMPUTER_ELEMENT_NOT_FOUND' 'no matching UI Automation element' }
            $pattern = $null
            if ($matches[0].TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
                $pattern.Invoke()
            } else {
                # Legacy providers expose a Pane without InvokePattern. For a
                # Win32 button use BM_CLICK on the element's own handle: it is
                # scoped to that control, so no other window can receive it.
                # Other element kinds fall back to a click at their UIA bounds.
                $info = Element-Info $matches[0]
                if (([string]$info.className).Contains('BUTTON') -and $info.hwnd -gt 0) {
                    [CometWin32]::ClickButton([IntPtr]$info.hwnd)
                    Start-Sleep -Milliseconds 150
                    $afterButton = Element-Info $matches[0]
                    Write-Result @{ ok = $true; state = @{ element = $afterButton; invoked = $true } }
                    return
                }
                if ($info.offscreen -eq $true -or $info.bounds.width -le 0 -or $info.bounds.height -le 0) {
                    Fail 'COMPUTER_ELEMENT_NOT_INVOKABLE' 'element has no clickable bounds'
                }
                $cx = [int]($info.bounds.x + [Math]::Floor($info.bounds.width / 2))
                $cy = [int]($info.bounds.y + [Math]::Floor($info.bounds.height / 2))
                [void][CometWin32]::SetCursorPos($cx, $cy)
                Start-Sleep -Milliseconds 180
                [CometWin32]::mouse_event($LeftDown, 0, 0, 0, [UIntPtr]::Zero)
                [CometWin32]::mouse_event($LeftUp, 0, 0, 0, [UIntPtr]::Zero)
            }
            Start-Sleep -Milliseconds 150
            $after = Element-Info $matches[0]
            Write-Result @{ ok = $true; state = @{ element = $after; invoked = $true; hit = [CometWin32]::HitClass([int]$after.bounds.x, [int]$after.bounds.y) } }
        }

        'desktop.uia_set_value' {
            Invoke-WithWindow ([string]$a.windowTitle) | Out-Null
            $root = Root-For ([string]$a.title)
            if (-not $a.name -and -not $a.automationId -and -not $a.controlType -and -not $a.className) {
                Fail 'COMPUTER_ACTION_FIELD_REQUIRED' 'uia_set_value requires name, automationId, controlType or className'
            }
            $matches = Find-UiaElements $root ([string]$a.name) ([string]$a.automationId) ([string]$a.controlType) ([string]$a.className) 1
            if ($matches.Count -eq 0) { Fail 'COMPUTER_ELEMENT_NOT_FOUND' 'no matching UI Automation element' }
            $pattern = $null
            if ($matches[0].TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)) {
                $pattern.SetValue([string]$a.value)
                $readBack = $pattern.Current.Value
            } else {
                # UIA-located fallback: click the element, select all and type.
                $info = Element-Info $matches[0]
                if ($info.bounds.width -le 0 -or $info.bounds.height -le 0) {
                    Fail 'COMPUTER_ELEMENT_NOT_SETTABLE' 'element has no editable bounds'
                }
                if ($info.hwnd -le 0) {
                    Fail 'COMPUTER_ELEMENT_NOT_SETTABLE' 'element has no native handle for value fallback'
                }
                # Legacy provider: write through the element's own window handle
                # (WM_SETTEXT) after locating it through UIA. No desktop-wide
                # keystroke is sent, so no other window can receive the value.
                [CometWin32]::SetText([IntPtr]$info.hwnd, [string]$a.value)
                Start-Sleep -Milliseconds 120
                $readBack = [string]$matches[0].Current.Name
                if (-not $readBack) { $readBack = [CometWin32]::Title([IntPtr]$info.hwnd) }
            }
            Start-Sleep -Milliseconds 100
            Write-Result @{ ok = $true; state = @{ element = (Element-Info $matches[0]); value = $readBack } }
        }

        default {
            Fail 'COMPUTER_ACTION_UNSUPPORTED' "unsupported action: $action"
        }
    }
} catch {
    Fail 'COMPUTER_DRIVER_FAILED' $_.Exception.Message
}
