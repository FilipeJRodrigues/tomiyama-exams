"""QA of the card #249: the prod front is published from the git branch ``prod``.

The regression of the first round only looks for the word "publique" in the item of the
front-only commit. Here, the meaning: who follows the item reaches the publication, but only
after checking that the run stopped for lack of changes, and not for a real failure. Also:
the template accepts the prod domain, and the first deploy has no circular step.
"""

import re

import pytest
import test_readme_prod_deploy as prod_tests
import test_template_prod_origin as origin_tests

DOMAIN = "https://prod.d1abc2def3.amplifyapp.com"

template = origin_tests.template


def _front_only_item() -> str:
    section = prod_tests._subsection("Deploys seguintes no prod")
    (item,) = [i for i in re.split(r"\n(?=- )", section) if "só mexe no front" in i]
    return item


def test_249_front_only_item_publishes_only_when_the_reason_is_no_changes() -> None:
    item = _front_only_item()
    text = prod_tests._flat(item)

    assert "não impede de publicar o front" in text
    assert "o `Build` passou" in text
    assert "o `Status` tem de ser `FAILED`, e o motivo, a falta de mudanças" in text
    assert "Com qualquer outro motivo, não publique" in text


def test_249_front_only_item_reads_status_and_reason_of_the_pipeline_change_set() -> None:
    (block,) = re.findall(r"```bash\n(.*?)```", _front_only_item(), flags=re.S)
    command = prod_tests._flat(block.replace("\\\n", " "))

    assert command.startswith("aws cloudformation describe-change-set ")
    assert "--stack-name tomiyama-prod " in command
    assert "--change-set-name codepipeline-changeset " in command
    assert "--region us-east-2 --profile tomiyama-prod" in command
    assert "Status: Status, StatusReason: StatusReason" in command


def test_249_last_item_covers_the_run_that_stops_for_lack_of_changes() -> None:
    section = prod_tests._flat(prod_tests._subsection("Deploys seguintes no prod"))

    assert "Depois que a execução terminar bem, ou parar só por falta de mudanças" in section
    assert "com o mesmo commit" in section


def test_249_first_deploy_order_has_no_circular_step() -> None:
    order = prod_tests._flat(prod_tests._subsection("Ordem com o front do prod"))
    steps = [
        "Crie a branch `prod`",
        "Crie o app do Amplify do prod",
        "desligue o build automático",
        "Crie a stack de CD do prod",
        "Rode a esteira",
        "Leia as saídas da stack do app",
        "Configure com elas as variáveis",
        "publique o front",
    ]
    positions = [order.index(step) for step in steps]

    assert positions == sorted(positions)


@pytest.mark.parametrize(
    ("origins", "accepted"),
    [
        (DOMAIN, True),
        (f"{DOMAIN},http://localhost:5173", False),
        (f"http://localhost,{DOMAIN}", False),
    ],
)
def test_249_template_prod_rule_with_the_prod_branch_domain(
    template: dict, origins: str, accepted: bool
) -> None:
    refused = origin_tests._refusals(template, Environment="prod", AllowedOrigin=origins)

    assert (refused == []) is accepted
