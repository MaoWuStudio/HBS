# SPDX-License-Identifier: MPL-2.0
<#
.SYNOPSIS
  Inventories possible system objects left by retired HBS sandbox provisioners.

.DESCRIPTION
  Transitional, read-only inventory only. This script is not part of active
  installation or runtime provisioning. It reports objects whose names overlap
  with names used by retired HBS provisioners, but it does not prove ownership
  and it does not change the machine.

  The former cleanup recipe could not safely establish provenance. In
  particular, an `HbsSbxO_*` name is not ownership proof, the readiness
  attestation's account name is not an AppContainer profile name, and fixed
  firewall names, an IP alias, or a ProgramData path may have been repurposed.
  Persistent WFP objects and AppContainer profiles also need owner-aware APIs
  that this transitional inventory intentionally does not call.

.PARAMETER Apply
  Deprecated compatibility switch. It always fails before any machine
  inspection so old automation cannot mistake this inventory for an approved
  cleanup workflow.

.EXAMPLE
  # Report possible legacy objects without changing anything:
  powershell -ExecutionPolicy Bypass -File .\remove-windows-sandbox-legacy-provisioning.ps1

.EXAMPLE
  # Refuses before inspecting or changing the machine:
  powershell -ExecutionPolicy Bypass -File .\remove-windows-sandbox-legacy-provisioning.ps1 -Apply

.NOTES
  A reported item is only a candidate. A zero-candidate result does not prove
  the machine is clean because AppContainer and WFP state is not inspected.
#>
[CmdletBinding()]
param(
  [switch]$Apply
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

if ($Apply) {
  throw 'HBS_LEGACY_SANDBOX_CLEANUP_APPLY_DISABLED: ownership-safe cleanup is not implemented; run without -Apply for read-only inventory.'
}

$AccountNamePattern = 'HbsSbxO_*'
$AccountGroupName = 'HbsSandboxUsers'
$FirewallRuleNames = @(
  'HBS-CommandSandbox-v1-Proxy-Allow-V4',
  'HBS-CommandSandbox-v1-Block-NonLoopback-Outbound',
  'HBS-CommandSandbox-v1-Block-Loopback-Udp',
  'HBS-CommandSandbox-v1-Block-Loopback-Tcp-Except-Proxy',
  'HBS-CommandSandbox-v2-Block-Except-ProxyAlias-Outbound',
  'HBS-CommandSandbox-v2-Block-Loopback-Udp',
  'HBS-CommandSandbox-v2-Block-Loopback-Tcp',
  'HBS-CommandSandbox-v3-Allow-ProxyAlias-Loopback-Inbound'
)
$ProxyAliasAddress = '198.18.0.1'
$ProxyAliasInterfaceIndex = 1
$UserListPath = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon\SpecialAccounts\UserList'

$programData = [Environment]::GetFolderPath([Environment+SpecialFolder]::CommonApplicationData)
if ([string]::IsNullOrWhiteSpace($programData) -or -not [IO.Path]::IsPathRooted($programData)) {
  throw 'ProgramData could not be resolved for read-only legacy inventory.'
}
$SandboxRoot = Join-Path $programData 'HongBaoShu\Sandbox'
$script:Found = 0

function Write-Candidate {
  param([string]$What, [string]$Detail)
  $script:Found++
  Write-Host "  candidate  $What  $Detail"
}

Write-Host ''
Write-Host 'HBS legacy sandbox provisioning  (read-only candidate inventory)'
Write-Host ''

Write-Host 'AppContainer profiles'
Write-Host '  not inspected: profile ownership requires the retired dedicated-user context and owner-aware verification'

Write-Host ''
Write-Host 'Persistent WFP objects'
Write-Host '  not inspected: provider, sublayer, and filter ownership requires a separately reviewed WFP workflow'

Write-Host ''
Write-Host 'Firewall rule name candidates'
$anyRule = $false
foreach ($ruleName in $FirewallRuleNames) {
  $rules = @(Get-NetFirewallRule -Name $ruleName -ErrorAction SilentlyContinue)
  if ($rules.Count -eq 0) {
    $rules = @(Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue)
  }
  foreach ($rule in $rules) {
    $anyRule = $true
    Write-Candidate 'firewall rule' "name=$($rule.Name); displayName=$($rule.DisplayName)"
  }
}
if (-not $anyRule) { Write-Host '  none found by the retired fixed names' }

Write-Host ''
Write-Host 'Loopback proxy alias candidates'
$aliasEntries = @(
  Get-NetIPAddress -AddressFamily IPv4 -InterfaceIndex $ProxyAliasInterfaceIndex `
    -IPAddress $ProxyAliasAddress -ErrorAction SilentlyContinue
)
foreach ($entry in $aliasEntries) {
  Write-Candidate 'IP alias' "$($entry.IPAddress) on interface $($entry.InterfaceIndex)"
}
if ($aliasEntries.Count -eq 0) { Write-Host '  fixed legacy address not present on the expected interface' }

Write-Host ''
Write-Host 'Local account name candidates'
$accounts = @(Get-LocalUser -Name $AccountNamePattern -ErrorAction SilentlyContinue)
foreach ($account in $accounts) {
  Write-Candidate 'local account' "name=$($account.Name); sid=$($account.SID.Value); description=$($account.Description)"
}
if ($accounts.Count -eq 0) { Write-Host '  none found by the retired name pattern' }

Write-Host ''
Write-Host 'Hidden sign-in registry candidates'
$hiddenAccounts = @()
if (Test-Path -LiteralPath $UserListPath) {
  $userList = Get-ItemProperty -LiteralPath $UserListPath -ErrorAction SilentlyContinue
  if ($null -ne $userList) {
    $hiddenAccounts = @(
      $userList.PSObject.Properties |
        Where-Object { $_.Name -like $AccountNamePattern } |
        Sort-Object Name
    )
  }
}
foreach ($hiddenAccount in $hiddenAccounts) {
  Write-Candidate 'registry value' "$UserListPath::$($hiddenAccount.Name)=$($hiddenAccount.Value)"
}
if ($hiddenAccounts.Count -eq 0) { Write-Host '  none found by the retired account name pattern' }

Write-Host ''
Write-Host 'Local group candidate'
$group = Get-LocalGroup -Name $AccountGroupName -ErrorAction SilentlyContinue
if ($null -ne $group) {
  $members = @(Get-LocalGroupMember -Group $AccountGroupName -ErrorAction SilentlyContinue)
  Write-Candidate 'local group' "name=$AccountGroupName; memberCount=$($members.Count); description=$($group.Description)"
  foreach ($member in $members) {
    Write-Host "    member  $($member.Name)  ($($member.SID.Value))"
  }
} else {
  Write-Host '  fixed legacy group name not present'
}

Write-Host ''
Write-Host 'ProgramData root candidate'
if (Test-Path -LiteralPath $SandboxRoot) {
  $sandboxRootItem = Get-Item -LiteralPath $SandboxRoot -Force -ErrorAction Stop
  Write-Candidate 'filesystem path' "path=$($sandboxRootItem.FullName); attributes=$($sandboxRootItem.Attributes)"
  Write-Host '  contents not traversed because this inventory cannot establish ownership or reparse safety'
} else {
  Write-Host '  retired fixed path not present'
}

Write-Host ''
if ($script:Found -eq 0) {
  Write-Host 'No name-based candidates were found. AppContainer and WFP state was not inspected.'
} else {
  Write-Host "$script:Found candidate object(s) or reference(s) found. No changes were made."
  Write-Host 'Do not act on these candidates without an ownership-safe, separately reviewed cleanup workflow.'
}
Write-Host ''
