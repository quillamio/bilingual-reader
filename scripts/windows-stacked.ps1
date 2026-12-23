# Run from the checkout after npm ci. Uses the isolated scaffold profile.
param([Parameter(Mandatory)][string]$PDF,[Parameter(Mandatory)][string]$Output,
      [string]$OldXPI,
      [string]$ZoteroExe="C:\Program Files\Zotero\zotero.exe")
$ErrorActionPreference="Stop"
$os=Get-CimInstance Win32_OperatingSystem
if ($os.Caption -notmatch 'Windows 11') { throw "Requires Windows 11" }
$ini=Join-Path (Split-Path $ZoteroExe) 'app\application.ini'
$version=((Select-String -LiteralPath $ini -Pattern '^Version=').Line -split '=')[1]
if ($version -notmatch '^(10\.0\.11|11\..+)$') {throw 'Requires Zotero 10.0.11 or 11.x'}
$env:ZOTERO_PLUGIN_ZOTERO_BIN_PATH=(Resolve-Path $ZoteroExe).Path
$env:BR_REAL_PDF=(Resolve-Path $PDF).Path
$env:BR_OLD_XPI=$null
if ($OldXPI -and $version -eq '10.0.11') {$env:BR_OLD_XPI=(Resolve-Path $OldXPI).Path}
$env:BR_REAL_OUTPUT=(New-Item -ItemType Directory -Path $Output).FullName
npm run build
if($LASTEXITCODE){throw "build failed"}
$env:BR_NEW_XPI=(Resolve-Path ".scaffold/build/bilingual-reader.xpi").Path
Copy-Item $env:BR_NEW_XPI $Output
$env:BR_NEW_XPI=Join-Path $env:BR_REAL_OUTPUT 'bilingual-reader.xpi'
npm run test:review
if($LASTEXITCODE){throw "Zotero tests failed"}
$trace=(Get-Content -Raw -Encoding UTF8 (Join-Path $Output 'trace.json') | ConvertFrom-Json)[-1]
if ($trace.platform.os -ne 'Windows' -or $trace.platform.zotero -ne $version -or $trace.pages -lt 21 -or $trace.result -ne 'success') {throw 'Check trace.json'}
