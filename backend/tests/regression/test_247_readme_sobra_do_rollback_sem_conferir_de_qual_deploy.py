"""O README manda apagar a tabela que sobrou sem conferir se ela é do deploy que falhou.

Erro observado (qa, 2026-12-25, card #247): em "Primeira execução no prod", item 3, o
operador procura no console "as tabelas do app" e o bucket de imagens, e o texto garante:
"Se sobrar uma tabela ou o bucket, apague-o à mão, no console: é um recurso deste deploy
que falhou, sem dados de uso". Isso só é verdade se nunca houve outra stack prod. O próprio
README diz que, com a stack prod apagada, as tabelas e o bucket ficam retidos, fora de
qualquer stack. Se o prod for recriado depois disso e esse primeiro deploy falhar, as
tabelas antigas, com os dados dos alunos, aparecem na mesma lista, com o mesmo prefixo
`tomiyama-prod-`, e o texto manda apagá-las.

Esperado: antes de mandar apagar, o mesmo item diz como saber que o recurso é do deploy que
falhou (comparar o nome com o dos eventos da stack, ou a data de criação) ou avisa das
tabelas retidas de uma stack prod anterior.
Issue: #247
"""

import re

import test_readme_prod_deploy as prod

CHECK = re.compile(
    r"\bcompar\w+|\bdata de criação|\bstack (?:prod )?(?:anterior|antiga|apagada)"
    r"|\bjá (?:existi\w+|houve)|\bCREATE_COMPLETE\b",
    re.I,
)


def test_247_readme_leftovers_are_matched_to_the_failed_deploy_before_deletion() -> None:
    first_run = prod._subsection("Primeira execução no prod")
    start = first_run.index("- **Falha depois de criar recursos**")
    end = first_run.index("- **A stack parou em `ROLLBACK_FAILED`", start)
    item = prod._flat(first_run[start:end])

    assert re.search(r"tabela ou o bucket, apague", item), "a instrução mudou: revise o teste"
    assert CHECK.search(item), (
        "o item manda apagar a tabela ou o bucket que sobrou sem dizer como conferir que é do "
        "deploy que falhou, e não de uma stack prod anterior, com dados"
    )
