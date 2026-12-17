"""A seção "Deploy do prod" afirma como certo o que ninguém conferiu.

Erro observado (qa, 2026-12-17, card #133): o backend escreveu a seção sem acesso à AWS e
relatou que não conseguiu conferir alguns comportamentos, mas o texto os afirma sem
ressalva e sem fonte:

- "O plano gratuito tem créditos e prazo: quando acabam, os recursos do projeto ficam
  inacessíveis até ele passar para o plano pago." Nenhuma fonte; o que acontece com os
  dados de um projeto do plano gratuito no fim dos créditos ou do prazo decide se o prod
  pode ficar nesse plano.
- "O primeiro mostra `401`: toda rota pede o token do Cognito, e o API Gateway recusa o
  pedido antes da função." O 401 do autorizador JWT sem token não foi visto.
- "O terceiro não mostra nada, porque o front local não está no CORS do prod". A resposta
  do API Gateway ao preflight de uma origem fora do `AllowOrigins` não foi vista.
- "o rollback marca esses recursos com `DELETE_SKIPPED`", e o `list-stack-resources` do
  bloco filtra por esse status. Não foi conferido que o `list-stack-resources` de uma
  stack em `ROLLBACK_COMPLETE` lista os recursos retidos com esse status; se não listar, a
  tabela sai vazia e quem lê conclui que nada ficou retido, apaga a stack e deixa o pool,
  as tabelas e o bucket órfãos.

Esperado: cada afirmação dessas diz que não foi conferida (na frase dela ou na seguinte),
cita a documentação da AWS que a sustenta, ou sai do texto. O teste acha a afirmação pelas
palavras dela; reescrever a frase para fugir dele não corrige o erro.
Issue: #133
"""

import re

import pytest
import test_readme_aws_cli_qa as cli_tests

SECTION = "Deploy do prod"
# "não foi conferido", "não conferimos", "sem testar", "ainda não confirmado"...
UNVERIFIED = re.compile(
    r"\bnão (?:foi |foram |é |está |)(?:conferid|confirmad|testad|verificad|provad|vist)"
    r"|\bnão (?:conferimos|confirmamos|testamos|verificamos|vimos)"
    r"|\bsem (?:conferir|confirmar|testar|verificar|prova)",
    re.I,
)
AWS_DOCS = re.compile(r"\]\(https://(?:docs\.)?aws\.amazon\.com/")

CLAIMS = {
    "plano-gratuito": r"\bplano gratuito\b.*\b(?:crédito|prazo|inacessíve|acab)",
    "401-sem-token": r"`401`",
    "preflight-fora-do-cors": r"\bterceiro\b.*\bnão mostra\b|front local não está no CORS",
    "delete-skipped": r"`DELETE_SKIPPED`",
}


def _sentences() -> list[str]:
    text = cli_tests.README.read_text(encoding="utf-8")
    start = text.index(f"\n## {SECTION}\n")
    end = text.find("\n## ", start + 1)
    prose = re.sub(r"```.*?```", " ", text[start:end], flags=re.S)
    return re.split(r"(?<=\.)\s+", " ".join(prose.split()))


@pytest.mark.parametrize("claim", sorted(CLAIMS))
def test_133_readme_prod_does_not_state_unchecked_behaviour_as_fact(claim: str) -> None:
    sentences = _sentences()
    pattern = re.compile(CLAIMS[claim], re.I)
    unchecked = [
        sentence
        for index, sentence in enumerate(sentences)
        if pattern.search(sentence)
        and not any(
            UNVERIFIED.search(near) or AWS_DOCS.search(near)
            for near in sentences[index : index + 2]
        )
    ]

    assert not unchecked, "afirmação não conferida, sem ressalva e sem fonte:\n" + "\n".join(
        unchecked
    )
