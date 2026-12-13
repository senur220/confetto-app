# Renders ai-mark.html to ai-mark.png (transparent, 8x) with headless Chrome. Run from anywhere: .\render-ai-mark.ps1
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$chrome = @("C:\Program Files\Google\Chrome\Application\chrome.exe", "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $chrome) { throw "no Chrome or Edge found" }
$html = "file:///" + ($here -replace '\\', '/') + "/ai-mark.html"
# Chrome is a GUI program, so wait for it explicitly
Start-Process -Wait -FilePath $chrome -ArgumentList @("--headless=new", "--disable-gpu", "--hide-scrollbars",
  "--default-background-color=00000000", "--window-size=448,224", "--virtual-time-budget=3000",
  "--screenshot=`"$here\ai-mark.png`"", "`"$html`"")
if (-not (Test-Path "$here\ai-mark.png")) { throw "render failed" }
Write-Host "wrote $here\ai-mark.png"
