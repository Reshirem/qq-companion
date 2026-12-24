param([string]$Archive, [switch]$DecoderOnly)
$ErrorActionPreference = 'Stop'
$root = Join-Path $PSScriptRoot '../state/voice'
$model = 'sherpa-onnx-paraformer-zh-small-2024-03-09'
New-Item -ItemType Directory -Force -Path $root | Out-Null
if ($DecoderOnly) {
    npm.cmd install --prefix $root --ignore-scripts --no-audit --no-fund --save-exact silk-wasm@3.7.1
    if ($LASTEXITCODE) { throw 'SILK decoder install failed' }
    return
}
if (!$Archive) {
    $Archive = Join-Path $root 'model.tar.bz2'
    Invoke-WebRequest -UseBasicParsing -Uri "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/$model.tar.bz2" -OutFile $Archive
}
if ((Get-FileHash -LiteralPath $Archive).Hash -ne 'DA92B3DB5218C5BE53AAD53E57D1B6E63E7FC98A0E054FBDD6DBE18E9C6B1450') {
    throw 'Unexpected voice model archive checksum'
}
npm.cmd install --prefix $root --ignore-scripts --no-audit --no-fund --save-exact silk-wasm@3.7.1 sherpa-onnx-node@2.0.4
if ($LASTEXITCODE) { throw 'Voice dependency install failed' }
tar.exe -xf $Archive -C $root --strip-components 1 "$model/model.int8.onnx" "$model/tokens.txt"
if ($LASTEXITCODE) { throw 'Voice model extraction failed' }
