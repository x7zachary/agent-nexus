param(
  [ValidateSet('install', 'uninstall', 'status')]
  [string]$Action = 'status'
)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$scriptJs = @"
const { getDefaultHookTargetPaths, installHooks, uninstallHooks, getHookInstallStatus } = require('./dist-electron/main/hooks/hookInstaller.js');
const paths = getDefaultHookTargetPaths('$($projectRoot.Replace('\', '\\'))');
const action = '$Action';
const result = action === 'install'
  ? installHooks(paths, 47821)
  : action === 'uninstall'
    ? uninstallHooks(paths, 47821)
    : getHookInstallStatus(paths, 47821);
console.log(JSON.stringify(result, null, 2));
"@

Push-Location $projectRoot
try {
  node -e $scriptJs
} finally {
  Pop-Location
}
