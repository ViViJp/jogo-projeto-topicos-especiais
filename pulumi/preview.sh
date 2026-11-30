#!/usr/bin/env bash
# Preview do Pulumi para o workflow "ISN deploy".
# Uso: preview.sh <diretório de saída>   (a stack já precisa estar selecionada)
#
# Qualquer falha do Pulumi, do jq ou de JSON inválido termina com código diferente de zero,
# o que derruba o job de preview e impede o job de apply.
#
# Grava no diretório:
#   steps.txt   o que muda: "op urn" e os caminhos das propriedades alteradas, sem valores
#   digest.txt  SHA-256 do plano canônico
#
# O digest cobre, por recurso que muda: op, urn, os valores de entrada antigos e novos
# (oldState.inputs e newState.inputs), diffReasons, replaceReasons e detailedDiff.
# Chaves em ordem alfabética e passos ordenados, então a mesma mudança dá sempre o mesmo hash.
#
# O JSON completo fica só num arquivo temporário apagado ao sair. Nenhum valor de propriedade vai
# para a saída, para o resumo ou para o diretório de saída. Sem --show-secrets, o Pulumi já
# troca os valores secretos por "[secret]" no JSON do preview.
set -euo pipefail

dir="${1:?informe o diretório de saída}"
mkdir -p "$dir"

raw="$(mktemp)"
trap 'rm -f "$raw"' EXIT

pulumi preview --json --non-interactive > "$raw"

jq -e '.steps | type == "array"' "$raw" > /dev/null

# Só nomes de propriedade, nunca valores.
jq -r '
  [.steps[] | select(.op != "same")
    | "\(.op) \(.urn)" + (
        ((.detailedDiff // {}) | keys | sort) as $paths
        | if ($paths | length) > 0 then " [" + ($paths | join(", ")) + "]" else "" end
      )
  ] | sort | .[]' "$raw" > "$dir/steps.txt"

canonical() {
  jq -S -c '
    [.steps[] | select(.op != "same")
      | {
          op,
          urn,
          oldInputs: (.oldState.inputs // null),
          newInputs: (.newState.inputs // null),
          diffReasons: ((.diffReasons // []) | sort),
          replaceReasons: ((.replaceReasons // []) | sort),
          detailedDiff: (.detailedDiff // {})
        }
    ] | sort_by([.urn, .op])' "$raw"
}

if command -v sha256sum > /dev/null; then
  canonical | sha256sum | cut -d' ' -f1 > "$dir/digest.txt"
else
  canonical | shasum -a 256 | cut -d' ' -f1 > "$dir/digest.txt"
fi

echo "Mudanças previstas: $(wc -l < "$dir/steps.txt" | tr -d ' ')"
cat "$dir/steps.txt"
