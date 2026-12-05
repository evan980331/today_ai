# P10 safe local test window (manual UIA acceptance only).
#
# Creates one small WinForms window with a named text box, a button and a result
# label. Nothing else on the desktop is targeted. The window closes itself after
# 120 seconds; the caller may also kill this process.
#
#   powershell.exe -NoProfile -File scripts/p10-test-window.ps1
param([int]$Seconds = 120)

# Opt into the modern WinForms UI Automation provider so controls expose
# ValuePattern/InvokePattern and real control types instead of legacy Panes.
[System.AppContext]::SetSwitch('Switch.UseLegacyAccessibilityFeatures', $false)
[System.AppContext]::SetSwitch('Switch.UseLegacyAccessibilityFeatures.2', $false)
[System.AppContext]::SetSwitch('Switch.UseLegacyAccessibilityFeatures.3', $false)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$form = New-Object System.Windows.Forms.Form
$form.Text = 'Comet P10 Test Window'
$form.Width = 420
$form.Height = 240
$form.StartPosition = 'CenterScreen'
$form.TopMost = $true

$label = New-Object System.Windows.Forms.Label
$label.Text = 'Local UI Automation test window'
$label.Name = 'titleLabel'
$label.SetBounds(16, 12, 360, 24)
$form.Controls.Add($label)

$box = New-Object System.Windows.Forms.TextBox
$box.Name = 'nameBox'
$box.AccessibleName = 'Name field'
$box.SetBounds(16, 48, 360, 24)
$box.Text = ''
$form.Controls.Add($box)

$button = New-Object System.Windows.Forms.Button
$button.Name = 'saveButton'
$button.AccessibleName = 'Save button'
$button.Text = 'Save'
$button.SetBounds(16, 88, 120, 32)
$button.Add_Click({
    $result.Text = 'saved:' + $box.Text
})
$form.Controls.Add($button)

$result = New-Object System.Windows.Forms.Label
$result.Name = 'resultLabel'
$result.Text = 'idle'
$result.SetBounds(16, 136, 360, 24)
$form.Controls.Add($result)

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = [Math]::Max(1, $Seconds) * 1000
$timer.Add_Tick({ $form.Close() })
$timer.Start()

[Console]::Out.WriteLine('READY pid=' + $PID)
[System.Windows.Forms.Application]::Run($form)
