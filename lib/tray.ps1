param(
  [switch]$SelfTest
)

$ErrorActionPreference = 'Stop'

try {
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing
} catch {
  exit 1
}

$exePath = $env:SNAPLOCAL_TRAY_EXE
$httpPort = 0
[void][int]::TryParse($env:SNAPLOCAL_TRAY_HTTP_PORT, [ref]$httpPort)
$httpsPort = 0
[void][int]::TryParse($env:SNAPLOCAL_TRAY_HTTPS_PORT, [ref]$httpsPort)
$mobileUrl = $env:SNAPLOCAL_TRAY_URL
$consoleUrl = $env:SNAPLOCAL_TRAY_HTTP_URL
$photoDir = $env:SNAPLOCAL_TRAY_PHOTO_DIR
$token = $env:SNAPLOCAL_TRAY_TOKEN
$logPath = $env:SNAPLOCAL_TRAY_LOG
$noHttps = $env:SNAPLOCAL_TRAY_NO_HTTPS -eq '1'
$script:nodePid = 0
[void][int]::TryParse($env:SNAPLOCAL_TRAY_PID, [ref]$script:nodePid)
$script:running = $true

if (-not $consoleUrl) { $consoleUrl = "http://localhost:$httpPort" }
if (-not $mobileUrl) { $mobileUrl = $consoleUrl }

if ($SelfTest) {
  Write-Output "tray-selftest ok"
  Write-Output "http=$httpPort https=$httpsPort noHttps=$noHttps"
  Write-Output "console=$consoleUrl mobile=$mobileUrl"
  Write-Output "photo=$photoDir log=$logPath pid=$script:nodePid"
  exit 0
}

if (-not $exePath -or $httpPort -le 0) {
  exit 1
}

$runningIcon = $null
try {
  $runningIcon = [System.Drawing.Icon]::ExtractAssociatedIcon($exePath)
} catch {}
if ($null -eq $runningIcon) {
  $runningIcon = [System.Drawing.SystemIcons]::Application
}
$stoppedIcon = $runningIcon

$notify = New-Object System.Windows.Forms.NotifyIcon
$notify.Icon = $runningIcon
$notify.Text = 'SnapLocal 运行中'
$notify.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$openItem = $menu.Items.Add('打开控制台')
try {
  $openItem.Font = New-Object System.Drawing.Font($openItem.Font, [System.Drawing.FontStyle]::Bold)
} catch {}
$photoItem = $menu.Items.Add('打开照片文件夹')
$copyItem = $menu.Items.Add('复制手机访问地址')
$statusItem = $menu.Items.Add('状态：运行中')
$statusItem.Enabled = $false
[void]$menu.Items.Add('-')
$startItem = $menu.Items.Add('启动服务')
$stopItem = $menu.Items.Add('停止服务')
[void]$menu.Items.Add('-')
$logItem = $menu.Items.Add('查看运行日志')
[void]$menu.Items.Add('-')
$exitItem = $menu.Items.Add('退出 SnapLocal')
$notify.ContextMenuStrip = $menu

function Show-Balloon([string]$title, [string]$text, [System.Windows.Forms.ToolTipIcon]$icon) {
  try {
    $notify.BalloonTipTitle = $title
    $notify.BalloonTipText = $text
    $notify.BalloonTipIcon = $icon
    $notify.ShowBalloonTip(3000)
  } catch {}
}

function Test-Server {
  try {
    $response = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$httpPort/api/status" -TimeoutSec 2
    return ($response.StatusCode -eq 200)
  } catch {
    return $false
  }
}

function Update-TrayUi {
  if ($script:running) {
    $notify.Icon = $runningIcon
    $notify.Text = 'SnapLocal 运行中 · 手机可拍照'
    $statusItem.Text = "状态：运行中 · 端口 $httpPort"
    $openItem.Enabled = $true
    $photoItem.Enabled = $true
    $copyItem.Enabled = $true
    $startItem.Enabled = $false
    $stopItem.Enabled = $true
  } else {
    $notify.Icon = $stoppedIcon
    $notify.Text = 'SnapLocal 已停止'
    $statusItem.Text = '状态：已停止'
    $openItem.Enabled = $false
    $photoItem.Enabled = $true
    $copyItem.Enabled = $false
    $startItem.Enabled = $true
    $stopItem.Enabled = $false
  }
}

function Open-Console {
  if ($script:running) {
    try { Start-Process $consoleUrl } catch {}
  }
}

function Open-PhotoFolder {
  try {
    if (Test-Path -LiteralPath $photoDir) {
      Start-Process -FilePath explorer.exe -ArgumentList @($photoDir)
    }
  } catch {}
}

function Open-Log {
  try {
    if (Test-Path -LiteralPath $logPath) {
      Start-Process -FilePath notepad.exe -ArgumentList @($logPath)
    }
  } catch {}
}

function Copy-MobileUrl {
  try {
    [System.Windows.Forms.Clipboard]::SetText($mobileUrl)
    Show-Balloon '已复制手机访问地址' $mobileUrl ([System.Windows.Forms.ToolTipIcon]::Info)
  } catch {}
}

function Stop-SnapLocal([bool]$showNotification = $true) {
  if (-not $script:running) { return }

  try {
    Invoke-WebRequest -UseBasicParsing -Method Post `
      -Uri "http://127.0.0.1:$httpPort/api/app/exit" `
      -Headers @{ 'X-SnapLocal-Token' = $token } -TimeoutSec 3 | Out-Null
  } catch {}

  $deadline = (Get-Date).AddSeconds(4)
  while ((Get-Date) -lt $deadline) {
    if (-not (Get-Process -Id $script:nodePid -ErrorAction SilentlyContinue)) { break }
    Start-Sleep -Milliseconds 150
  }
  if (Get-Process -Id $script:nodePid -ErrorAction SilentlyContinue) {
    Stop-Process -Id $script:nodePid -Force -ErrorAction SilentlyContinue
  }

  $script:running = $false
  Update-TrayUi
  if ($showNotification) {
    Show-Balloon 'SnapLocal 已停止' '可右键托盘图标重新启动' ([System.Windows.Forms.ToolTipIcon]::Info)
  }
}

function Start-SnapLocal {
  if ($script:running) { return }
  try {
    $arguments = @('--port', "$httpPort", '--https-port', "$httpsPort", '--no-tray')
    if ($noHttps) { $arguments += '--no-https' }
    if ($token) { $env:SNAPLOCAL_CONTROL_TOKEN = $token }
    $process = Start-Process -FilePath $exePath -ArgumentList $arguments -WindowStyle Hidden -PassThru
    $script:nodePid = $process.Id

    $deadline = (Get-Date).AddSeconds(15)
    while ((Get-Date) -lt $deadline) {
      Start-Sleep -Milliseconds 400
      if (Test-Server) { break }
      if ($process.HasExited) { break }
    }

    if (Test-Server) {
      $script:running = $true
      Update-TrayUi
      Show-Balloon 'SnapLocal 已重新启动' $mobileUrl ([System.Windows.Forms.ToolTipIcon]::Info)
    } else {
      if (-not $process.HasExited) {
        Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
      }
      $script:running = $false
      Update-TrayUi
      Show-Balloon '启动失败' '端口可能被占用，请查看运行日志' ([System.Windows.Forms.ToolTipIcon]::Error)
    }
  } catch {
    Show-Balloon '启动失败' $_.Exception.Message ([System.Windows.Forms.ToolTipIcon]::Error)
  }
}

function Exit-SnapLocal {
  Stop-SnapLocal $false
  try { $notify.Visible = $false } catch {}
  [System.Windows.Forms.Application]::Exit()
}

$openItem.Add_Click({ Open-Console })
$photoItem.Add_Click({ Open-PhotoFolder })
$copyItem.Add_Click({ Copy-MobileUrl })
$startItem.Add_Click({ Start-SnapLocal })
$stopItem.Add_Click({ Stop-SnapLocal $true })
$logItem.Add_Click({ Open-Log })
$exitItem.Add_Click({ Exit-SnapLocal })
$notify.Add_MouseClick({
  param($sender, $eventArgs)
  if ($eventArgs.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
    Open-Console
  }
})

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 2000
$timer.Add_Tick({
  if ($script:running) {
    if (-not (Get-Process -Id $script:nodePid -ErrorAction SilentlyContinue)) {
      $script:running = $false
      Update-TrayUi
      Show-Balloon 'SnapLocal 服务已停止' '可右键托盘图标重新启动' ([System.Windows.Forms.ToolTipIcon]::Warning)
    }
  }
})
$timer.Start()

Update-TrayUi
Show-Balloon 'SnapLocal 已启动' "手机访问：$mobileUrl" ([System.Windows.Forms.ToolTipIcon]::Info)

try {
  [System.Windows.Forms.Application]::Run()
} catch {
  try { $notify.Visible = $false } catch {}
  exit 1
}
