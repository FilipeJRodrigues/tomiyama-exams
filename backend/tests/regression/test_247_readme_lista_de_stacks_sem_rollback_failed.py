"""A lista de stacks esperadas no projeto do prod não conhece o `ROLLBACK_FAILED`.

Erro observado (qa, 2026-12-25, card #247): "Primeira execução no prod" passou a dizer que
um primeiro deploy que falha termina em `ROLLBACK_COMPLETE` ou em `ROLLBACK_FAILED`, mas
"Nada além do prod no projeto" ainda diz que, antes do primeiro deploy, a `tomiyama-prod`
"só pode aparecer" em `REVIEW_IN_PROGRESS` ou em `ROLLBACK_COMPLETE`. Quem lista as stacks
depois de um rollback que falhou vê um status que o texto exclui, sem o caminho a seguir.

Esperado: o parágrafo inclui o `ROLLBACK_FAILED`.
Issue: #247
"""

import re

import test_readme_prod_deploy as prod


def test_247_readme_expected_stacks_include_rollback_failed() -> None:
    first_run = prod._flat(prod._subsection("Primeira execução no prod"))
    section = prod._subsection("Nada além do prod no projeto")
    (paragraph,) = [p for p in section.split("\n\n") if p.startswith("Antes do primeiro deploy")]

    assert re.search(r"(?<!UPDATE_)ROLLBACK_FAILED", first_run)
    assert re.search(r"(?<!UPDATE_)ROLLBACK_FAILED", paragraph)
