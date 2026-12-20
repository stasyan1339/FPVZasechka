param(
    [string]$FirmwareProject = 'D:\claude\fpvgate',
    [string]$OutputDirectory = (Join-Path $PSScriptRoot 'dist')
)

$ErrorActionPreference = 'Stop'
$dist = [IO.Path]::GetFullPath($OutputDirectory)
$firmware = Join-Path $dist 'firmware'
$release = Join-Path $FirmwareProject 'C3SuperMini/flash'

$boards = @(
    @{
        Key = 'c3'
        Version = '1.2.5'
        Chip = 'ESP32-C3'
        Build = 'C3SuperMini/.pio/build/direct-c3'
    },
    @{
        Key = 'c5'
        Version = '1.2.5-zasechka+c5supermini'
        Chip = 'ESP32-C5'
        Build = 'C5MK/multipilot/.pio/build/c5supermini'
    }
)

foreach ($board in $boards) {
    $build = Join-Path $FirmwareProject $board.Build
    $argsPath = Join-Path $build 'flasher_args.json'
    $meta = Get-Content -Raw -LiteralPath $argsPath | ConvertFrom-Json
    $partsDirectory = Join-Path $firmware $board.Key
    New-Item -ItemType Directory -Force -Path $partsDirectory | Out-Null
    $parts = @(
        foreach ($file in $meta.flash_files.PSObject.Properties) {
            $source = Join-Path $build $file.Value
            $name = if ($file.Value -eq $meta.app.file) { 'application.bin' } else { Split-Path -Leaf $source }
            $offset = [Convert]::ToInt32($file.Name.Substring(2), 16)
            Copy-Item -LiteralPath $source -Destination (Join-Path $partsDirectory $name) -Force
            [ordered]@{ path = "$($board.Key)/$name"; offset = $offset }
        }
    ) | Sort-Object { $_.offset }
    $manifest = [ordered]@{
        name = "FPVZasechka $($board.Chip) SuperMini"
        version = $board.Version
        new_install_prompt_erase = $false
        builds = @(
            [ordered]@{ chipFamily = $board.Chip; improv = $false; parts = @($parts) }
        )
    }
    $manifest | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $firmware "$($board.Key).json") -Encoding utf8

}

$dashboard = Join-Path $dist 'c5'
$dashboardSource = Join-Path $FirmwareProject 'C5MK/multipilot/web'
New-Item -ItemType Directory -Force -Path $dashboard | Out-Null
foreach ($item in (Get-ChildItem -LiteralPath $dashboardSource)) {
    if ($item.Name -in 'robots.txt', 'sitemap.xml', 'favicon.svg', 'logo-black.svg', 'logo-white.svg', 'assets') { continue }
    Copy-Item -LiteralPath $item.FullName -Destination $dashboard -Recurse -Force
}
$dashboardAssets = Join-Path $dashboard 'assets'
New-Item -ItemType Directory -Force -Path $dashboardAssets | Out-Null
Get-ChildItem -LiteralPath (Join-Path $dashboardSource 'assets') -File |
    Where-Object Extension -in '.woff2', '.txt' |
    Copy-Item -Destination $dashboardAssets -Force
Copy-Item -LiteralPath (Join-Path $dist 'assets/mark.png') -Destination $dashboardAssets -Force

foreach ($page in (Get-ChildItem -LiteralPath $dashboard -Filter '*.html' -Recurse)) {
    $base = if ($page.DirectoryName -eq $dashboard) { '../' } else { '../../' }
    $html = [IO.File]::ReadAllText($page.FullName)
    $html = $html -replace '(?s)<script type="application/ld\+json">.*?</script>\s*', ''
    $html = $html -replace '(?m)^<link rel="canonical"[^\r\n]*\r?\n', ''
    $html = $html -replace '(?m)^<meta (?:property|name)="(?:og:(?:url|image[^"]*)|twitter:image)"[^\r\n]*\r?\n', ''
    $html = $html.Replace('fpvgate-logo.png', 'mark.png?v=2')
    $html = $html.Replace('href="https://fpvgate.xyz/c5.html#flasher"', "href=`"${base}tools#install`"")
    $html = $html.Replace('href="https://fpvgate.xyz/c5.html"', "href=`"${base}guide`"")
    $html = $html -replace 'href="https://(?:c5mk\.)?fpvgate\.xyz/?"', "href=`"$base`""
    $html = $html -replace '>\s*(?:c5mk\.)?fpvgate\.xyz\s*<', '>FPVZasechka<'
    $html = $html -creplace '\bFPVGate(?: C5MK)?\b', 'FPVZasechka'
    $html = $html -creplace '\bC5MK\b', 'FPVZasechka C5'
    $html = $html.Replace('Find out more at fpvgate.xyz', 'Find out more about FPVZasechka')
    $html = $html.Replace('FPVZasechka C5 on GitHub', 'Upstream receiver on GitHub')
    $html = $html -replace '<li><a href="https://github\.com/LouisHitchcock/[^"]*"[^>]*>[^<]*</a></li>\s*', ''
    $html = $html -replace '<a href="https://github\.com/LouisHitchcock/[^"]*"[^>]*>[^<]*</a>(?: · )?', ''
    [IO.File]::WriteAllText($page.FullName, $html)
}
foreach ($name in 'c5mk-link.js', 'spectrum.js') {
    $script = Join-Path $dashboard $name
    [IO.File]::WriteAllText($script, [IO.File]::ReadAllText($script).Replace('FPVGate took control', 'FPVZasechka took control'))
}

$licenses = Join-Path $dist 'licenses'
New-Item -ItemType Directory -Force -Path $licenses | Out-Null
Copy-Item -LiteralPath (Join-Path $FirmwareProject 'LICENSE') -Destination (Join-Path $licenses 'FPVGate.txt') -Force
Copy-Item -LiteralPath (Join-Path $FirmwareProject 'C5MK/LICENSE') -Destination (Join-Path $licenses 'C5MK.txt') -Force

$headersFile = Join-Path $dist '_headers'
if (Test-Path -LiteralPath $headersFile) {
    $scriptHashes = @(
        foreach ($page in (Get-ChildItem -LiteralPath $dashboard -Filter '*.html' -Recurse | Sort-Object FullName)) {
            $html = [IO.File]::ReadAllText($page.FullName).Replace("`r`n", "`n").Replace("`r", "`n")
            foreach ($match in [regex]::Matches($html, '(?is)<script\b[^>]*>(.*?)</script>')) {
                $bytes = [Text.Encoding]::UTF8.GetBytes($match.Groups[1].Value)
                "'sha256-" + [Convert]::ToBase64String([Security.Cryptography.SHA256]::HashData($bytes)) + "'"
            }
        }
    )
    $headersText = [IO.File]::ReadAllText($headersFile)
    $policy = "script-src 'self' " + ($scriptHashes -join ' ')
    $headersText = [regex]::Replace($headersText, "script-src 'self'(?: 'sha256-[^']+')+", $policy)
    [IO.File]::WriteAllText($headersFile, $headersText)
}
