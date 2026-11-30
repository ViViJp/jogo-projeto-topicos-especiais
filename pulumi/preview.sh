#!/usr/bin/env bash
# Preview do Pulumi para o workflow "ISN deploy".
# Uso: preview.sh <diretório de saída>   (a stack já precisa estar selecionada)
#
# Qualquer falha do Pulumi, do jq ou de JSON inválido termina com código diferente de zero,
# o que derruba o job de preview e impede o job de apply.
#
# Grava no diretório:
#   preview.json  saída completa do `pulumi preview --json`
#   steps.txt     operações que mudam algo, ordenadas ("create urn"), sem as "same"
#   digest.txt    SHA-256 de steps.txt, usado para conferir que o plano aplicado é o revisado
set -euo pipefail

dir="${1:?informe o diretório de saída}"
mkdir -p "$dir"

pulumi preview --json --non-interactive > "$dir/preview.json"

jq -e '.steps | type == "array"' "$dir/preview.json" > /dev/null
jq -r '[.steps[] | select(.op != "same") | "\(.op) \(.urn)"] | sort | .[]' "$dir/preview.json" > "$dir/steps.txt"

if command -v sha256sum > /dev/null; then
  sha256sum "$dir/steps.txt" | cut -d' ' -f1 > "$dir/digest.txt"
else
  shasum -a 256 "$dir/steps.txt" | cut -d' ' -f1 > "$dir/digest.txt"
fi

echo "Mudanças previstas: $(wc -l < "$dir/steps.txt" | tr -d ' ')"
cat "$dir/steps.txt"
