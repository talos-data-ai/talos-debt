<#
  Sets up Talos's email on talosksa.com's Microsoft 365 (docs/email.md).
  Run it on Windows, in PowerShell, signed in as a Microsoft 365 admin:

    powershell -ExecutionPolicy Bypass -File .\m365-mail-setup.ps1

  What it does, each step only if it is not done yet:
    1. Makes an app called "Talos Debt mail" in Microsoft Entra, with a new
       secret that lasts 24 months. The app gets no permission in Entra itself.
    2. Makes the shared mailbox no-reply@talosksa.com (shared mailboxes need
       no licence).
    3. Lets the app send as that one mailbox only, and nothing else (an
       Exchange role assignment scoped to it: "RBAC for Applications").
    4. Turns on DKIM signing for talosksa.com (its DNS records are already
       there).
    5. Prints the five settings for the API. The secret is shown only once:
       put it straight into the secret manager or api/.env, never in chat,
       email or the repository.

  Step 1 runs in a separate PowerShell process: the Microsoft Graph and
  Exchange Online modules carry different versions of the same sign-in
  library and fail when loaded together ("Method not found: ... WithBroker").

  -RemoveOldSecrets deletes the app's other secrets once the new one is made.
  Use it only when nothing uses an old secret yet (a first setup that stopped
  half way), or after the server has the new one.
#>
param(
  [string]$Domain = 'talosksa.com',
  [string]$Mailbox = 'no-reply@talosksa.com',
  [string]$AppName = 'Talos Debt mail',
  [switch]$RemoveOldSecrets
)
$ErrorActionPreference = 'Stop'

function Need-Module($name) {
  if (-not (Get-Module -ListAvailable -Name $name)) {
    Write-Host "Installing $name for your user..."
    Install-Module $name -Scope CurrentUser -Force -AllowClobber
  }
}
Need-Module 'Microsoft.Graph.Applications'
Need-Module 'ExchangeOnlineManagement'

# ---------------------------------------------------------------- 1. the app (in a separate process)
Write-Host "`n1. Signing in to Microsoft Entra (a window opens)..."
$appNameQuoted = "'" + ($AppName -replace "'", "''") + "'"
$removeOld = if ($RemoveOldSecrets) { '$true' } else { '$false' }
$graphPart = @"
`$ErrorActionPreference = 'Stop'
Import-Module Microsoft.Graph.Applications
Connect-MgGraph -Scopes 'Application.ReadWrite.All' -NoWelcome | Out-Null
`$name = $appNameQuoted
`$app = Get-MgApplication -Filter "displayName eq '`$name'" | Select-Object -First 1
`$made = `$false
if (-not `$app) { `$app = New-MgApplication -DisplayName `$name -SignInAudience 'AzureADMyOrg'; `$made = `$true }
`$sp = Get-MgServicePrincipal -Filter "appId eq '`$(`$app.AppId)'" | Select-Object -First 1
if (-not `$sp) { `$sp = New-MgServicePrincipal -AppId `$app.AppId }
`$secret = Add-MgApplicationPassword -ApplicationId `$app.Id -PasswordCredential @{
  displayName = "Talos API `$(Get-Date -Format yyyy-MM-dd)"
  endDateTime = (Get-Date).AddMonths(24)
}
`$removed = 0
if ($removeOld) {
  foreach (`$p in (Get-MgApplication -ApplicationId `$app.Id).PasswordCredentials) {
    if (`$p.KeyId -ne `$secret.KeyId) { Remove-MgApplicationPassword -ApplicationId `$app.Id -KeyId `$p.KeyId; `$removed++ }
  }
}
`$out = @{
  tenantId = (Get-MgContext).TenantId; appId = `$app.AppId; spId = `$sp.Id; made = `$made
  secret = `$secret.SecretText; ends = `$secret.EndDateTime.ToString('d MMMM yyyy'); removed = `$removed
}
Disconnect-MgGraph | Out-Null
Write-Output ('TALOS_JSON:' + (`$out | ConvertTo-Json -Compress))
"@
$encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($graphPart))
$lines = & powershell.exe -NoProfile -ExecutionPolicy Bypass -EncodedCommand $encoded
# Show what the other process said (sign-in notes, warnings), never the result line, which holds the secret.
$lines | Where-Object { "$_" -and -not "$_".StartsWith('TALOS_JSON:') } | ForEach-Object { Write-Host "   $_" }
$jsonLine = $lines | Where-Object { "$_".StartsWith('TALOS_JSON:') } | Select-Object -Last 1
if (-not $jsonLine) {
  throw 'Step 1 did not finish. Any error from Microsoft Entra is shown above.'
}
$g = "$jsonLine".Substring(11) | ConvertFrom-Json
if ($g.made) { Write-Host "   App made: $AppName" } else { Write-Host "   App already there: $AppName" }
Write-Host "   New secret made (ends $($g.ends))."
if ($g.removed -gt 0) { Write-Host "   Old secrets removed: $($g.removed)" }

# ---------------------------------------------------------------- 2. the mailbox
Write-Host "`n2. Signing in to Exchange Online (a window opens)..."
Import-Module ExchangeOnlineManagement
Connect-ExchangeOnline -ShowBanner:$false

if (-not (Get-Recipient -Identity $Mailbox -ErrorAction SilentlyContinue)) {
  New-Mailbox -Shared -Name 'Talos' -DisplayName 'Talos' -PrimarySmtpAddress $Mailbox | Out-Null
  Write-Host "   Shared mailbox made: $Mailbox"
} else {
  Write-Host "   Mailbox already there: $Mailbox"
}

# ---------------------------------------------------------------- 3. send as that mailbox only
if (-not (Get-ServicePrincipal -Identity $g.appId -ErrorAction SilentlyContinue)) {
  New-ServicePrincipal -AppId $g.appId -ObjectId $g.spId -DisplayName $AppName | Out-Null
}
$scopeName = "Talos mail: $Mailbox only"
if (-not (Get-ManagementScope -Identity $scopeName -ErrorAction SilentlyContinue)) {
  New-ManagementScope -Name $scopeName -RecipientRestrictionFilter "PrimarySmtpAddress -eq '$Mailbox'" | Out-Null
}
$assigned = Get-ManagementRoleAssignment -Role 'Application Mail.Send' -ErrorAction SilentlyContinue |
  Where-Object { $_.CustomResourceScope -eq $scopeName }
if (-not $assigned) {
  New-ManagementRoleAssignment -App $g.appId -Role 'Application Mail.Send' -CustomResourceScope $scopeName | Out-Null
}
Write-Host "`n3. The app may send as $Mailbox only. Check:"
Test-ServicePrincipalAuthorization -Identity $g.appId -Resource $Mailbox | Format-Table RoleName, InScope -AutoSize

# ---------------------------------------------------------------- 4. DKIM
$dkim = Get-DkimSigningConfig -Identity $Domain -ErrorAction SilentlyContinue
if ($dkim -and -not $dkim.Enabled) {
  Set-DkimSigningConfig -Identity $Domain -Enabled $true
  Write-Host "4. DKIM signing turned on for $Domain."
} elseif ($dkim) {
  Write-Host "4. DKIM signing is already on for $Domain."
} else {
  Write-Host "4. No DKIM settings found for ${Domain}: turn it on in security.microsoft.com, Email authentication settings, DKIM."
}

Disconnect-ExchangeOnline -Confirm:$false

# ---------------------------------------------------------------- 5. the settings
Write-Host "`n5. Put these in the API's settings (secret manager, or api/.env on the server)."
Write-Host "   The secret is not shown again.`n"
Write-Host "MAIL_DRIVER=microsoft365"
Write-Host "MAIL_FROM=Talos <$Mailbox>"
Write-Host "MS_TENANT_ID=$($g.tenantId)"
Write-Host "MS_CLIENT_ID=$($g.appId)"
Write-Host "MS_CLIENT_SECRET=$($g.secret)"
Write-Host "`nMicrosoft can take up to 2 hours to apply the permission. Then test with:"
Write-Host "   npm run mail:test -- --to you@example.com"
