"""O README não diz como publicar no prod um commit que só mexe no front.

Erro observado (qa, 2026-12-24, card #249): "Deploys seguintes no prod" manda publicar o
front "depois que a execução terminar bem". Num commit que só mexe no front, a execução da
esteira nunca termina bem: por "Quando não há mudanças", ou a ação do change set falha, ou
quem opera rejeita a aprovação. O item desse caso só diz que a stack não muda, então, pela
ordem escrita, esse front nunca seria publicado. O frontend/AMPLIFY.md ("Versões
seguintes") manda publicá-lo mesmo assim.

Esperado: o item do commit que só mexe no front diz que ele é publicado mesmo sem a execução
terminar bem.
Issue: #249
"""

import re

import test_readme_aws_cli_qa as cli_tests

SUBSECTION = "Deploys seguintes no prod"


def _front_only_item() -> str:
    text = cli_tests.README.read_text(encoding="utf-8")
    section = text.split(f"\n### {SUBSECTION}\n", 1)[1]
    section = re.split(r"\n#{2,3} ", section, maxsplit=1)[0]
    items = re.split(r"\n(?=- )", section)
    (item,) = [item for item in items if "só mexe no front" in item]
    return " ".join(item.split())


def test_249_readme_front_only_commit_is_published_without_a_successful_run() -> None:
    item = _front_only_item()

    assert re.search(r"\bpubli(?:que|car|cad)", item), (
        f"o item não diz que o front é publicado mesmo sem a execução terminar bem: {item}"
    )
