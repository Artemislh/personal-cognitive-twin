#!/usr/bin/env bash
set -euo pipefail
source_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
experiment="$(dirname "$source_dir")"
out="$(realpath "${1:?provide existing preview static directory}")"
vendor="$(realpath "${2:?provide verified local Wllama runtime}")"
printf '%s  %s\n' f022676cfcef2f631c86746f0dc5ba422f33cdc3f734286d6d23b492f904e5bf "$vendor" | sha256sum --check --status
stage="$(mktemp -d)"
trap 'rm -rf -- "$stage"' EXIT
mkdir -p "$stage/sandbox/vendor" "$out/isolated"
cp -- "$experiment"/{local-weights,probe}.mjs "$stage/"
cp -- "$source_dir"/*.mjs "$stage/sandbox/"
cp -- "$source_dir"/*.html "$out/isolated/"
cp -- "$vendor" "$stage/sandbox/vendor/cpu-runtime.mjs"
"${ESBUILD:-esbuild}" "$stage/sandbox/"{loader,runner,parent,worker-runner}.mjs --bundle --format=iife --target=chrome123 --outdir="$out/isolated"
node "$source_dir/inline-csp.mjs" "$source_dir" "$out/isolated"
