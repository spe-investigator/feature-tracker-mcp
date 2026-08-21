<#
.SYNOPSIS
    Builds feature-tracker-mcp, installs the /oz skill and agents, and registers
    the server with Claude Code.

.DESCRIPTION
    Idempotent: safe to re-run after a git pull. The tracker database itself
    needs no setup — it is created in the project's .oz folder on first use,
    and Docker is started automatically if it is not running.

.PARAMETER Scope
    Claude Code config scope. 'user' makes oz available in every project and is
    the default.

.PARAMETER SkipClaudeFiles
    Do not copy the skill or agents into ~/.claude.

.EXAMPLE
    .\install.ps1
#>
[CmdletBinding()]
param(
    [ValidateSet('user', 'local', 'project')]
    [string]$Scope = 'user',

    [string]$Name = 'feature-tracker',

    [switch]$SkipClaudeFiles,
    [switch]$SkipRegister
)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot

function Write-Step { param([string]$M) Write-Host "==> $M" -ForegroundColor Cyan }
function Write-Ok   { param([string]$M) Write-Host "    OK  $M" -ForegroundColor Green }
function Write-Warn { param([string]$M) Write-Host "    !   $M" -ForegroundColor Yellow }

Write-Step 'Checking prerequisites'

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    throw 'Node.js was not found on PATH. Install Node 18 or newer from https://nodejs.org.'
}
$nodeMajor = [int](((& node --version) -replace '^v', '') -split '\.')[0]
if ($nodeMajor -lt 18) { throw "Node 18 or newer is required; found $(& node --version)." }
Write-Ok "Node $(& node --version)"

# Docker is required at run time, not install time: the server starts the daemon
# itself. Absence is reported rather than fatal, so a machine can be set up now
# and Docker installed later.
if (Get-Command docker -ErrorAction SilentlyContinue) {
    Write-Ok 'docker present'
} else {
    Write-Warn 'docker not found. The tracker database runs in a container, so oz will not work until it is installed.'
}

Write-Step 'Installing dependencies and building'
Push-Location $root
try {
    & npm install --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw "npm install failed with exit code $LASTEXITCODE." }
    & npm run build
    if ($LASTEXITCODE -ne 0) { throw "Build failed with exit code $LASTEXITCODE." }
} finally {
    Pop-Location
}

$entry = Join-Path $root 'dist\main.js'
if (-not (Test-Path $entry)) { throw "Build finished but $entry is missing." }
Write-Ok $entry

# ------------------------------------------------------- skill and agents

if (-not $SkipClaudeFiles) {
    # The /oz skill and the oz-* agents are this server's interface, so they ship
    # with it. Left only in ~/.claude they are version-controlled nowhere, which
    # is how a day's work on them nearly went missing during a machine move.
    Write-Step 'Installing the /oz skill and agents'

    $claudeHome = Join-Path $env:USERPROFILE '.claude'
    $skillDst = Join-Path $claudeHome 'skills\oz'
    $agentDst = Join-Path $claudeHome 'agents'
    New-Item -ItemType Directory -Force -Path $skillDst, $agentDst | Out-Null

    Copy-Item (Join-Path $root 'claude\skills\oz\SKILL.md') $skillDst -Force
    Write-Ok "skill  -> $skillDst"

    Get-ChildItem (Join-Path $root 'claude\agents') -Filter 'oz-*.md' | ForEach-Object {
        Copy-Item $_.FullName $agentDst -Force
        Write-Ok "agent  -> $($_.Name)"
    }
}

# ---------------------------------------------------------------- register

if ($SkipRegister) {
    Write-Step 'Skipping registration (-SkipRegister)'
    Write-Host "  claude mcp add $Name -s $Scope -- node `"$entry`"" -ForegroundColor White
    return
}

if (-not (Get-Command claude -ErrorAction SilentlyContinue)) {
    Write-Warn 'The claude CLI was not found on PATH, so the server was not registered.'
    Write-Warn "Once available: claude mcp add $Name -s $Scope -- node `"$entry`""
    return
}

Write-Step "Registering '$Name' with Claude Code (scope: $Scope)"

# Removing a server that is not registered is reported on stderr, which Windows
# PowerShell turns into a terminating NativeCommandError under
# ErrorActionPreference = Stop -- hence the deliberate relaxation.
$previousPreference = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
try { & claude mcp remove $Name -s $Scope | Out-Null } catch { }
$ErrorActionPreference = $previousPreference
$global:LASTEXITCODE = 0

& claude mcp add $Name -s $Scope -- node $entry
if ($LASTEXITCODE -ne 0) { throw "claude mcp add failed with exit code $LASTEXITCODE." }

Write-Ok "Registered as '$Name'"
Write-Host ''
Write-Host 'Done. Restart Claude Code, then try:  /oz help' -ForegroundColor Green
Write-Host 'The database is created in the project''s .oz folder on first use.' -ForegroundColor Green
