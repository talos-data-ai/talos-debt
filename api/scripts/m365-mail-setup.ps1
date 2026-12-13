<#
  Sets up Talos's email on talosksa.com's Microsoft 365 (docs/email.md).
  Run it once on Windows, in PowerShell, signed in as a Microsoft 365 admin:

    powershell -ExecutionPolicy Bypass -File .\m365-mail-setup.ps1

  What it does, each step only if it is not done yet:
    1. Makes an app called "Talos Debt mail" in Microsoft Entra, with a secret
       that lasts 24 months. The app gets no permission in Entra itself.
    2. Makes the shared mailbox no-reply@talosksa.com (shared mailboxes need
       no licence).
    3. Lets the app send as that one mailbox only, and nothing else (an
       Exchange role assignment scoped to it: "RBAC for Applications").
    4. Turns on DKIM signing for talosksa.com (its DNS records are already
       there).
    5. Prints the four settings for the API. The secret is shown only once:
       put it straight into the secret manager or api/.env, never in chat,
       email or the repository.
#>
param(
  [string]$Domain = 'talosksa.com',
  [string]$Mailbox = 'no-reply@talosksa.com',
  [string]$AppName = 'Talos Debt mail'
)
$ErrorActionPreference = 'Stop'

function Need-Module($name) {
  if (-not (Get-Module -ListAvailable -Name $name)) {
    Write-Host "Installing $name for your user..."
    Install-Module $name -Scope CurrentUser -Force -AllowClobber
  }
  Import-Module $name
}
Need-Module 'Microsoft.Graph.Applications'
Need-Module 'ExchangeOnlineManagement'

# ---------------------------------------------------------------- 1. the app
Write-Host "`n1. Signing in to Microsoft Entra (a window opens)..."
Connect-MgGraph -Scopes 'Application.ReadWrite.All' -NoWelcome
$tenantId = (Get-MgContext).TenantId

$app = Get-MgApplication -Filter "displayName eq '$AppName'" | Select-Object -First 1
if (-not $app) {
  $app = New-MgApplication -DisplayName $AppName -SignInAudience 'AzureADMyOrg'
  Write-Host "   App made: $AppName"
} else {
  Write-Host "   App already there: $AppName"
}
$sp = Get-MgServicePrincipal -Filter "appId eq '$($app.AppId)'" | Select-Object -First 1
if (-not $sp) { $sp = New-MgServicePrincipal -AppId $app.AppId }

$secret = Add-MgApplicationPassword -ApplicationId $app.Id -PasswordCredential @{
  displayName = "Talos API $(Get-Date -Format yyyy-MM-dd)"
  endDateTime = (Get-Date).AddMonths(24)
}
Write-Host "   New secret made (ends $($secret.EndDateTime.ToString('d MMMM yyyy')))."

# ---------------------------------------------------------------- 2. the mailbox
Write-Host "`n2. Signing in to Exchange Online (a window opens)..."
Connect-ExchangeOnline -ShowBanner:$false

if (-not (Get-Recipient -Identity $Mailbox -ErrorAction SilentlyContinue)) {
  New-Mailbox -Shared -Name 'Talos' -DisplayName 'Talos' -PrimarySmtpAddress $Mailbox | Out-Null
  Write-Host "   Shared mailbox made: $Mailbox"
} else {
  Write-Host "   Mailbox already there: $Mailbox"
}

# ---------------------------------------------------------------- 3. send as that mailbox only
if (-not (Get-ServicePrincipal -Identity $app.AppId -ErrorAction SilentlyContinue)) {
  New-ServicePrincipal -AppId $app.AppId -ObjectId $sp.Id -DisplayName $AppName | Out-Null
}
$scopeName = "Talos mail: $Mailbox only"
if (-not (Get-ManagementScope -Identity $scopeName -ErrorAction SilentlyContinue)) {
  New-ManagementScope -Name $scopeName -RecipientRestrictionFilter "PrimarySmtpAddress -eq '$Mailbox'" | Out-Null
}
$assigned = Get-ManagementRoleAssignment -Role 'Application Mail.Send' -ErrorAction SilentlyContinue |
  Where-Object { $_.CustomResourceScope -eq $scopeName }
if (-not $assigned) {
  New-ManagementRoleAssignment -App $app.AppId -Role 'Application Mail.Send' -CustomResourceScope $scopeName | Out-Null
}
Write-Host "   The app may send as $Mailbox only. Check:"
Test-ServicePrincipalAuthorization -Identity $app.AppId -Resource $Mailbox | Format-Table RoleName, InScope -AutoSize

# ---------------------------------------------------------------- 4. DKIM
$dkim = Get-DkimSigningConfig -Identity $Domain -ErrorAction SilentlyContinue
if ($dkim -and -not $dkim.Enabled) {
  Set-DkimSigningConfig -Identity $Domain -Enabled $true
  Write-Host "`n4. DKIM signing turned on for $Domain."
} elseif ($dkim) {
  Write-Host "`n4. DKIM signing is already on for $Domain."
} else {
  Write-Host "`n4. No DKIM settings found for ${Domain}: turn it on in security.microsoft.com, Email authentication settings, DKIM."
}

Disconnect-ExchangeOnline -Confirm:$false
Disconnect-MgGraph | Out-Null

# ---------------------------------------------------------------- 5. the settings
Write-Host "`n5. Put these in the API's settings (secret manager, or api/.env on the server)."
Write-Host "   The secret is not shown again.`n"
Write-Host "MAIL_DRIVER=microsoft365"
Write-Host "MAIL_FROM=Talos <$Mailbox>"
Write-Host "MS_TENANT_ID=$tenantId"
Write-Host "MS_CLIENT_ID=$($app.AppId)"
Write-Host "MS_CLIENT_SECRET=$($secret.SecretText)"
Write-Host "`nMicrosoft can take up to 2 hours to apply the permission. Then test with:"
Write-Host "   npm run mail:test -- --to you@example.com"
