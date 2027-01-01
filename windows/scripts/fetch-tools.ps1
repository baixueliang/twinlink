<#
.SYNOPSIS
  下载随包的 scrcpy + adb（官方 Windows 发布包，含 adb.exe 与全部 DLL），
  校验 SHA-256 后解压到 src-tauri/resources/tools/，打包时随安装包分发。
.DESCRIPTION
  版本与哈希钉死在脚本里，升级时改这两个值并同步 THIRD_PARTY_NOTICES.md。
  哈希来源：scrcpy 官方仓库 doc/windows.md（v5.1）。
  工具二进制不入库（.gitignore 已排除），CI 与本地打包前各跑一次即可，重复跑会跳过。
#>
$ErrorActionPreference = "Stop"

$ScrcpyVersion = "5.1"
$ScrcpySha256 = "c605b06a5875f54dcceecc499dcee0eca0e3102ecfacf738660c12dbcbdc78d4"
$ZipName = "scrcpy-win64-v$ScrcpyVersion.zip"
$Url = "https://github.com/Genymobile/scrcpy/releases/download/v$ScrcpyVersion/$ZipName"

$Root = Split-Path -Parent $PSScriptRoot
$ToolsDir = Join-Path $Root "src-tauri\resources\tools"
# 手机 App 随包 APK：一键推送安装/下载入口用（源头是仓库根安卓构建产物，
# 拷到 resources/companion/ 随安装包分发；放在工具缓存判断之前，每次都刷新）。
$CompanionSrc = Join-Path $Root "..\TwinLink-companion-debug.apk"
$CompanionDir = Join-Path $Root "src-tauri\resources\companion"
if (Test-Path $CompanionSrc) {
    New-Item -ItemType Directory -Force -Path $CompanionDir | Out-Null
    Copy-Item -Path $CompanionSrc -Destination (Join-Path $CompanionDir "TwinLink-companion.apk") -Force
    Write-Host "随包 APK 已就绪：$CompanionDir\TwinLink-companion.apk"
} else {
    Write-Warning "仓库根没有 TwinLink-companion-debug.apk，随包 APK 缺失（一键推送不可用）"
}

$Marker = Join-Path $ToolsDir ".scrcpy-$ScrcpyVersion.ok"

if ((Test-Path $Marker) -and (Test-Path (Join-Path $ToolsDir "scrcpy.exe")) -and (Test-Path (Join-Path $ToolsDir "adb.exe"))) {
    Write-Host "scrcpy $ScrcpyVersion 已就绪，跳过下载。"
    exit 0
}

$Tmp = Join-Path ([System.IO.Path]::GetTempPath()) "twinlink-tools-$ScrcpyVersion"
New-Item -ItemType Directory -Force -Path $Tmp | Out-Null
$ZipPath = Join-Path $Tmp $ZipName

Write-Host "下载 $Url"
Invoke-WebRequest -Uri $Url -OutFile $ZipPath

$Actual = (Get-FileHash -Path $ZipPath -Algorithm SHA256).Hash.ToLowerInvariant()
if ($Actual -ne $ScrcpySha256) {
    throw "SHA-256 校验失败：期望 $ScrcpySha256，实际 $Actual。已中止，不使用该文件。"
}
Write-Host "SHA-256 校验通过。"

Expand-Archive -Path $ZipPath -DestinationPath $Tmp -Force
$Extracted = Join-Path $Tmp "scrcpy-win64-v$ScrcpyVersion"
New-Item -ItemType Directory -Force -Path $ToolsDir | Out-Null
# 只带运行时需要的文件；许可证改名保留，满足 Apache-2.0 分发要求。
Get-ChildItem -Path $Extracted -File | Where-Object {
    $_.Extension -in ".exe", ".dll", ".png" -or $_.Name -eq "scrcpy-server"  # .png=scrcpy.png 窗口图标，漏带会报 Could not load icon
} | Copy-Item -Destination $ToolsDir -Force
Copy-Item -Path (Join-Path $Extracted "LICENSE.txt") -Destination (Join-Path $ToolsDir "scrcpy-LICENSE.txt") -Force
New-Item -ItemType File -Force -Path $Marker | Out-Null

Write-Host "已就绪：$ToolsDir"
Get-ChildItem $ToolsDir | Select-Object Name, Length | Format-Table -AutoSize

# ---- 随包 Node.js 运行时（agent 服务用，装一个 App 就能用，不依赖系统预装）----
# 版本与哈希钉死，来源 nodejs.org 官方 SHASUMS256.txt（v22.22.3 win-x64/node.exe）。
$NodeVersion = "22.22.3"
$NodeSha256 = "780f44f2c53c108bae261ada21a525b4bfe733c020ac85e41bfe94479090ac9b"
$NodeExe = Join-Path $ToolsDir "node.exe"
$NodeMarker = Join-Path $ToolsDir ".node-$NodeVersion.ok"
if ((Test-Path $NodeMarker) -and (Test-Path $NodeExe)) {
    Write-Host "node $NodeVersion 已就绪，跳过下载。"
} else {
    $NodeUrl = "https://nodejs.org/dist/v$NodeVersion/win-x64/node.exe"
    Write-Host "下载 $NodeUrl"
    New-Item -ItemType Directory -Force -Path $ToolsDir | Out-Null
    Invoke-WebRequest -Uri $NodeUrl -OutFile $NodeExe
    $ActualNode = (Get-FileHash -Path $NodeExe -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($ActualNode -ne $NodeSha256) {
        Remove-Item $NodeExe -Force
        throw "node.exe SHA-256 校验失败：期望 $NodeSha256，实际 $ActualNode。已中止并删除。"
    }
    Write-Host "node.exe SHA-256 校验通过。"
    New-Item -ItemType File -Force -Path $NodeMarker | Out-Null
}
