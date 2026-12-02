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
#   fingerprints.tsv  recurso, propriedade e SHA-256 do valor (sem valores), para apontar o que mudou
#
# O digest cobre, por recurso que muda: op, urn, os valores de entrada antigos e novos
# (oldState.inputs e newState.inputs), diffReasons, replaceReasons e detailedDiff.
# Chaves em ordem alfabética e passos ordenados, então a mesma mudança dá sempre o mesmo hash.
# Exceção: nomes que o Pulumi sorteia em recursos novos (lista AUTONAMED abaixo) ficam de fora,
# porque mudam a cada preview.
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

# Nomes que o Pulumi sorteia (sufixo aleatório) a cada preview de um recurso NOVO. Eles mudam
# sozinhos entre dois previews do mesmo código e fariam o digest nunca fechar na prod, que só
# tem recursos novos. Só entram aqui propriedades de nome, só de recursos em criação
# (create / create-replacement); mudanças em recursos existentes continuam no digest.
# Se um recurso novo passar a ter nome fixo no código, ele sai desta lista sem perder cobertura.
AUTONAMED='{
  "aws:iam/role:Role": ["name"],
  "aws:iam/rolePolicy:RolePolicy": ["name"],
  "aws:iam/rolePolicyAttachment:RolePolicyAttachment": ["role"],
  "aws:lambda/permission:Permission": ["statementId"]
}'

# Tira de um passo as propriedades sorteadas acima. Uso dentro do jq: `$auto` já vem por --argjson.
STRIP_AUTO='
  def strip_auto:
    if (.op | test("^create")) and (.newState.inputs | type) == "object" then
      (.urn | split("::")[2]) as $type
      | reduce ($auto[$type] // [])[] as $k (.; del(.newState.inputs[$k]))
    else . end;
'

hash_stdin() {
  if command -v sha256sum > /dev/null; then sha256sum | cut -d' ' -f1; else shasum -a 256 | cut -d' ' -f1; fi
}

# Impressão por propriedade: "urn <TAB> new:chave <TAB> sha256 do valor". Serve só para dizer,
# no apply da prod, quais propriedades mudaram desde o preview revisado. Não guarda valores.
jq -r --argjson auto "$AUTONAMED" "$STRIP_AUTO"'
  .steps[] | select(.op != "same") | strip_auto | .urn as $urn
  | ( (.oldState.inputs // {} | to_entries[] | [$urn, "old:" + .key, (.value | tojson)])
    , (.newState.inputs // {} | to_entries[] | [$urn, "new:" + .key, (.value | tojson)]) )
  | @tsv' "$raw" \
  | while IFS=$'\t' read -r urn key value; do
      printf '%s\t%s\t%s\n' "$urn" "$key" "$(printf '%s' "$value" | hash_stdin)"
    done | sort > "$dir/fingerprints.tsv"

canonical() {
  jq -S -c --argjson auto "$AUTONAMED" "$STRIP_AUTO"'
    [.steps[] | select(.op != "same") | strip_auto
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
