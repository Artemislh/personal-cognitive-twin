#!/usr/bin/env bash
# Optional Linux amd64 native setup. Only --install downloads anything; no Docker.
set -euo pipefail
umask 077
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
assets="${TWIN_HYBRID_ASSETS:-$HOME/.local/share/twin-hybrid-linux-v1}"
if [[ "$assets" != /* || "$assets" == / || "$(uname -s)-$(uname -m)" != Linux-x86_64 ]]; then
  echo '需要 Linux x86_64，并且运行文件目录须为绝对路径。' >&2; exit 2
fi
mkdir -p -m 700 -- "$assets"
protected(){
  [[ -d "$1" && ! -L "$1" && "$(stat -c %u -- "$1")" == "$(id -u)" && "$(stat -c %a -- "$1")" == 700 ]]
}
protected "$assets" || { echo '请使用当前用户独占 (0700) 的运行文件目录。' >&2; exit 2; }
unset NODE_USE_ENV_PROXY
export NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost
meiliSha=7c5160f9aebadfa7f33ed3d131090b52407dda074be53e4e9ac3ffe19d65eb8c
qZipSha=c20979b642f3e7f40ae92bf577cc252227ff1e73aa1b2fab47c823cd5c2083a0
qSha=e978355d26f63062a32adc741e5029683bf6073837d3c7576223f176e665ba4a
modelSha=15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc
tokenSha=48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26
verified(){ [[ -f "$2" && ! -L "$2" ]] && printf '%s  %s\n' "$1" "$2" | sha256sum --check --status; }
if [[ "${1:-}" == --install ]]; then
  [[ $# == 1 ]] || exit 2
  temp="$(mktemp -d "$assets/.install.XXXXXX")"
  trap 'rm -rf -- "$temp"' EXIT
  mkdir "$temp/model"
  publicAsset(){
    curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --retry 2 --max-time 300 "$1" -o "$2"
    verified "$3" "$2" || { echo '运行文件校验失败，中止安装。' >&2; exit 1; }
  }
  publicAsset 'https://github.com/meilisearch/meilisearch/releases/download/v1.15.2/meilisearch-linux-amd64' "$temp/meilisearch" "$meiliSha"
  publicAsset 'https://github.com/qdrant/qdrant/releases/download/v1.15.4/qdrant-x86_64-unknown-linux-musl.tar.gz' "$temp/qdrant.tar.gz" "$qZipSha"
  tar -xzf "$temp/qdrant.tar.gz" -O qdrant > "$temp/qdrant"
  verified "$qSha" "$temp/qdrant" || exit 1
  rev=75c43b069aac4d136ba6bc1122f995fedcfd2781
  base="https://huggingface.co/Xenova/bge-small-zh-v1.5/resolve/$rev"
  publicAsset "$base/onnx/model_quantized.onnx" "$temp/model/model.onnx" "$modelSha"
  publicAsset "$base/tokenizer.json" "$temp/model/tokenizer.json" "$tokenSha"
  python3 -m venv "$assets/venv"
  "$assets/venv/bin/python" -m pip --disable-pip-version-check install 'onnxruntime==1.23.2' 'tokenizers==0.22.2'
  chmod 700 "$temp/meilisearch" "$temp/qdrant"
  mkdir -p -m 700 "$assets/model"
  protected "$assets/model" || exit 2
  mv -fT -- "$temp/meilisearch" "$assets/meilisearch"
  mv -fT -- "$temp/qdrant" "$assets/qdrant"
  mv -fT -- "$temp/model/model.onnx" "$assets/model/model.onnx"
  mv -fT -- "$temp/model/tokenizer.json" "$assets/model/tokenizer.json"
  echo '本机双检索依赖已安装，尚未访问任何资料。'; exit 0
fi
[[ $# == 1 || ( $# == 3 && "$2" == --restore ) ]] || { echo '用法：bash hybrid-linux.sh 本机资料目录 [--restore 知识库备份.json] 或 --gateway' >&2; exit 2; }
[[ -x "$assets/qdrant" && ! -L "$assets/qdrant" && -x "$assets/venv/bin/python" ]] &&
verified "$meiliSha" "$assets/meilisearch" &&
verified "$qSha" "$assets/qdrant" &&
verified "$modelSha" "$assets/model/model.onnx" &&
verified "$tokenSha" "$assets/model/tokenizer.json" ||
  { echo '缺少已校验的组件，请先运行 bash hybrid-linux.sh --install。' >&2; exit 2; }
command -v node >/dev/null; command -v openssl >/dev/null
[[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 24 ]] || { echo '需要 Node.js 24 或以上。' >&2; exit 2; }
run="$(mktemp -d "$assets/session.XXXXXX")"; mkdir "$run/meili" "$run/qdrant"
cleanup(){
  for pid in "${t:-}" "${m:-}" "${q:-}"; do [[ -z "$pid" ]] || kill "$pid" 2>/dev/null || true; done
  for pid in "${t:-}" "${m:-}" "${q:-}"; do [[ -z "$pid" ]] || wait "$pid" 2>/dev/null || true; done
  rm -rf -- "$run"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
export TWIN_MEILI_KEY="$(openssl rand -hex 24)" TWIN_QDRANT_KEY="$(openssl rand -hex 24)"
export TWIN_HYBRID=1 TWIN_EMBED_PYTHON="$assets/venv/bin/python" TWIN_EMBED_MODEL_DIR="$assets/model"
export TWIN_MEILI_URL=http://127.0.0.1:17770 TWIN_QDRANT_URL=http://127.0.0.1:17771
MEILI_ENV=production MEILI_MASTER_KEY="$TWIN_MEILI_KEY" MEILI_NO_ANALYTICS=true MEILI_HTTP_ADDR=127.0.0.1:17770 \
  MEILI_DB_PATH="$run/meili" "$assets/meilisearch" >"$run/meili.log" 2>&1 & m=$!
(
  cd "$run/qdrant"
  QDRANT__TELEMETRY_DISABLED=true QDRANT__SERVICE__HOST=127.0.0.1 QDRANT__SERVICE__HTTP_PORT=17771 \
    QDRANT__SERVICE__GRPC_PORT=17772 QDRANT__SERVICE__API_KEY="$TWIN_QDRANT_KEY" exec "$assets/qdrant" >../qdrant.log 2>&1
) & q=$!
ready=false
for _ in $(seq 1 100); do
  if ! kill -0 "$m" "$q" 2>/dev/null; then break; fi
  # Only a fresh matching API key can finish readiness, even if another process had bound the port.
  if printf 'header = "Authorization: Bearer %s"\n' "$TWIN_MEILI_KEY" |
      curl --max-time 1 -fsS -K - "$TWIN_MEILI_URL/indexes" >/dev/null 2>&1 &&
     printf 'header = "api-key: %s"\n' "$TWIN_QDRANT_KEY" |
      curl --max-time 1 -fsS -K - "$TWIN_QDRANT_URL/collections" >/dev/null 2>&1; then ready=true; break; fi
  sleep .15
done
if [[ "$ready" != true ]]; then
  echo '无法启动本机检索服务。请检查 17770–17772 是否已有其他服务占用；未读取资料。' >&2; exit 1
fi
if [[ "$1" == --gateway ]]; then
  [[ $# == 1 ]] || exit 2
  node "$here/hybrid-gateway.mjs" & t=$!
else
  node "$here/start.mjs" "$@" & t=$!
fi
wait "$t"
