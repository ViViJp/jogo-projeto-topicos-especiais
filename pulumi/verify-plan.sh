#!/usr/bin/env bash
# Confere que o plano atual é o que foi revisado no preview.
# Uso: verify-plan.sh <digest revisado> <diretório de saída>
# Sai com 1 se o digest estiver vazio ou diferente. Não imprime valores de propriedades.
set -euo pipefail

reviewed="${1:-}"
dir="${2:?informe o diretório de saída}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

bash "$here/preview.sh" "$dir"
current="$(cat "$dir/digest.txt")"

if [ -z "$reviewed" ] || [ "$current" != "$reviewed" ]; then
  echo "O plano mudou desde o preview revisado. Rode o preview de novo."
  echo "revisado: ${reviewed:-<vazio>}"
  echo "atual:    $current"
  exit 1
fi

echo "O plano atual é o revisado."
