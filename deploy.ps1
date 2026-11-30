# Deploys Saathi to Google Cloud Run (Mumbai region). The API key goes to Secret Manager, never into the image.
# Usage:  .\deploy.ps1 -Project your-project-id
param(
  [Parameter(Mandatory = $true)][string]$Project,
  [string]$Region = 'asia-south1',
  [string]$Service = 'saathi'
)
# gcloud prints progress on stderr, which Windows PowerShell 5 treats as errors - so check exit codes instead.
$ErrorActionPreference = 'Continue'
$gcloudExe = (Get-Command gcloud.cmd -ErrorAction SilentlyContinue).Source
if (-not $gcloudExe) { $gcloudExe = "$env:LOCALAPPDATA\Google\Cloud SDK\google-cloud-sdk\bin\gcloud.cmd" }
function gcloud {
  & $gcloudExe @args
  if ($LASTEXITCODE -ne 0) { throw "gcloud $($args -join ' ') failed (exit $LASTEXITCODE)" }
}

function Get-EnvValue($name) {
  $line = Get-Content .env | Where-Object { $_ -match "^$name=" } | Select-Object -First 1
  if ($line) { return ($line -split '=', 2)[1].Trim() }
}

gcloud config set project $Project
Write-Host '== Enabling APIs (first run takes ~1 min)'
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com secretmanager.googleapis.com

Write-Host '== Storing GEMINI_API_KEY in Secret Manager'
$key = Get-EnvValue 'GEMINI_API_KEY'
if (-not $key) { throw 'GEMINI_API_KEY missing from .env' }
$tmp = New-TemporaryFile
[IO.File]::WriteAllText($tmp, $key)
$exists = gcloud secrets list --filter="name:gemini-api-key" --format="value(name)"
if (-not $exists) { gcloud secrets create gemini-api-key --replication-policy=automatic --data-file=$tmp }
else { gcloud secrets versions add gemini-api-key --data-file=$tmp }
Remove-Item $tmp

$num = gcloud projects describe $Project --format='value(projectNumber)'
gcloud secrets add-iam-policy-binding gemini-api-key --member="serviceAccount:$num-compute@developer.gserviceaccount.com" --role=roles/secretmanager.secretAccessor | Out-Null

$vars = @(
  "LIVE_MODEL=$(Get-EnvValue 'LIVE_MODEL')",
  "ANALYTICS_MODEL=$(Get-EnvValue 'ANALYTICS_MODEL')",
  "VOICE_NAME=$(Get-EnvValue 'VOICE_NAME')",
  'REFUND_AUTO_LIMIT=1000', 'AI_COST_PER_MIN_INR=2.0', 'HUMAN_COST_PER_CALL_INR=45'
) -join ','

Write-Host '== Building and deploying (3-5 min)'
# session-affinity + 1 instance keeps calls and the supervisor console on the same in-memory state;
# timeout 3600 lets WebSocket calls stay open up to an hour.
gcloud run deploy $Service --source . --region $Region --allow-unauthenticated `
  --set-env-vars $vars --set-secrets GEMINI_API_KEY=gemini-api-key:latest `
  --session-affinity --timeout 3600 --min-instances 1 --max-instances 1 --memory 512Mi --cpu 1 --no-cpu-throttling

$url = gcloud run services describe $Service --region $Region --format='value(status.url)'
Write-Host "`nLIVE:  $url    supervisor: $url/supervisor.html"
