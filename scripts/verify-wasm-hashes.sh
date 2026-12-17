#!/usr/bin/env bash
# =============================================================================
# iPredict — Contract WASM Hash Manifest Check (#1168)
# =============================================================================
# Compares the SHA-256 of each reproducibly built contract WASM against the
# committed manifest (contracts/wasm-hashes.txt).
#
#   - pinned entry whose hash differs  -> FAIL (source changed, manifest stale)
#   - built wasm with no manifest line -> FAIL (new crate must be pinned)
#   - entry marked UNPINNED            -> warn only, until it is pinned
#
# Expects to run from the repository root with the WASM already built under
# contracts/target/wasm32-unknown-unknown/release/ (CI does this with the
# toolchain pinned in contracts/rust-toolchain.toml).
#
# Usage: ./scripts/verify-wasm-hashes.sh
# =============================================================================

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MANIFEST="$ROOT/contracts/wasm-hashes.txt"
WASM_DIR="$ROOT/contracts/target/wasm32-unknown-unknown/release"

failures=0

if [[ ! -f "$MANIFEST" ]]; then
  echo "ERROR: manifest not found at $MANIFEST" >&2
  exit 1
fi

if [[ ! -d "$WASM_DIR" ]]; then
  echo "No built WASM found under contracts/target — skipping hash check."
  exit 0
fi

declare -A PINNED=()
declare -A SEEN=()

while read -r crate hash; do
  [[ -z "${crate:-}" || "$crate" == \#* ]] && continue
  PINNED["$crate"]="$hash"
  SEEN["$crate"]=0
done < "$MANIFEST"

shopt -s nullglob
for wasm in "$WASM_DIR"/*.wasm; do
  crate="$(basename "$wasm" .wasm)"
  actual="$(sha256sum "$wasm" | awk '{print $1}')"

  if [[ -z "${PINNED["$crate"]:-}" ]]; then
    echo "FAIL: $crate builds a WASM but has no manifest entry; pin it in contracts/wasm-hashes.txt"
    failures=$((failures + 1))
    continue
  fi

  SEEN["$crate"]=1
  expected="${PINNED["$crate"]}"

  if [[ "$expected" == "UNPINNED" ]]; then
    echo "WARN: $crate is not pinned yet (manifest says UNPINNED); hash is $actual"
    continue
  fi

  if [[ "$actual" != "$expected" ]]; then
    echo "FAIL: $crate WASM hash mismatch — expected $expected, built $actual"
    echo "      The contract source changed without updating contracts/wasm-hashes.txt."
    failures=$((failures + 1))
  else
    echo "OK: $crate WASM hash matches the manifest ($actual)"
  fi
done

for crate in "${!SEEN[@]}"; do
  if [[ "${SEEN[$crate]}" -eq 0 && "${PINNED[$crate]}" != "UNPINNED" ]]; then
    echo "FAIL: manifest pins $crate but no ${crate}.wasm was built"
    failures=$((failures + 1))
  fi
done

exit "$failures"
