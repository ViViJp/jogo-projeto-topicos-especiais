#!/usr/bin/env bash
# Confere que o plano atual é o que foi revisado no preview.
# Uso: verify-plan.sh <digest revisado> <diretório de saída> [fingerprints.tsv do preview revisado]
# Sai com 1 se o digest estiver vazio ou diferente. Não imprime valores de propriedades.
# Com o terceiro argumento, lista só os nomes dos recursos e das propriedades que mudaram.
set -euo pipefail

reviewed="${1:-}"
dir="${2:?informe o diretório de saída}"
reviewed_fingerprints="${3:-}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

bash "$here/preview.sh" "$dir"
current="$(cat "$dir/digest.txt")"

if [ -z "$reviewed" ] || [ "$current" != "$reviewed" ]; then
  echo "O plano mudou desde o preview revisado. Rode o preview de novo."
  echo "revisado: ${reviewed:-<vazio>}"
  echo "atual:    $current"

  if [ -n "$reviewed_fingerprints" ] && [ -f "$reviewed_fingerprints" ]; then
    echo "Propriedades que diferem (só nomes, sem valores):"
    # Linhas que existem só de um lado: valor diferente ou propriedade que apareceu ou sumiu.
    diff_lines="$(
      { comm -23 <(sort "$reviewed_fingerprints") <(sort "$dir/fingerprints.tsv") | sed 's/^/revisado\t/'
        comm -13 <(sort "$reviewed_fingerprints") <(sort "$dir/fingerprints.tsv") | sed 's/^/atual\t/'
      } | cut -f1-3
    )"
    if [ -n "$diff_lines" ]; then
      printf '%s\n' "$diff_lines" | awk -F'\t' '{ print $1 "  " $2 "  " $3 }' | sed 's#urn:pulumi:[^:]*::[^:]*::##' | sort | uniq -c | head -200
    else
      echo "(nenhuma propriedade de entrada diferente: a mudança está em op, diffReasons ou detailedDiff)"
    fi
  fi
  exit 1
fi

echo "O plano atual é o revisado."
