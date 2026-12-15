#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p build/models
cd build/models
revision=7eab74f3463c736418d0eb10296261ae581146c9
source_url=https://huggingface.co/FluidInference/speaker-diarization-coreml/resolve/$revision
while read -r digest file; do
    if [[ ! -f "$file" ]] || [[ "$(shasum -a 256 "$file" | cut -d' ' -f1)" != "$digest" ]]; then
        mkdir -p "$(dirname "$file")"
        curl -fsSL --retry 3 --max-time 120 "$source_url/$file" -o "$file.part"
        mv "$file.part" "$file"
    fi
done < ../../models.sha256
shasum -a 256 -c ../../models.sha256
