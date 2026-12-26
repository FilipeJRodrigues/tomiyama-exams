"""O comando que lê os eventos do primeiro deploy que falhou não mostra o motivo da falha.

Erro observado (qa, 2026-12-25, card #251): em `ROLLBACK_COMPLETE`, "Depois da falha" e o
item 3 de "Primeira execução no prod" mandam decidir pelo motivo nos eventos da stack: um
recurso em `CREATE_FAILED` pede a conferência de origem antes de apagar a stack. O comando
do item 3 lê só os 20 eventos mais recentes (`--max-items 20`). Quando a falha vem no fim
da criação (o exemplo do README é o `InitialData` respondendo `FAILED`), o rollback grava
dezenas de eventos de exclusão depois do `CREATE_FAILED`, que fica fora dos 20. Quem segue
o guia não vê o motivo de nenhum dos dois casos e não sabe qual caminho tomar.

Esperado: algum comando do item 3 mostra o `CREATE_FAILED` e o motivo dele, mesmo depois de
um rollback longo (por exemplo, uma consulta que filtra `CREATE_FAILED`, sem `--max-items`).
Issue: #251
"""

import json
import shlex

import jmespath
import test_cd_pipeline_template as cd_tests
import test_readme_aws_cli_qa as cli_tests
import test_readme_prod_deploy as prod

REASON = "Received response status [FAILED] from custom resource"


def _event(logical: str, status: str, reason: str | None = None) -> dict[str, str | None]:
    return {
        "Timestamp": "2026-12-25T18:00:00+00:00",
        "LogicalResourceId": logical,
        "PhysicalResourceId": f"id-{logical}",
        "ResourceType": "AWS::Any::Type",
        "ResourceStatus": status,
        "ResourceStatusReason": reason,
    }


def _events_after_the_rollback() -> list[dict[str, str | None]]:
    """Newest first, as the API returns them. Only the resources written in the template
    count (SAM generates more: roles, permissions), with a single event per deletion."""
    resources = cd_tests._load(prod.APP_TEMPLATE)["Resources"]
    deleted = [
        name for name, resource in resources.items() if "Cognito" not in str(resource["Type"])
    ]
    return [
        _event(prod.APP_STACK, "ROLLBACK_COMPLETE"),
        *(_event(name, "DELETE_COMPLETE") for name in deleted if name != "InitialData"),
        _event(prod.APP_STACK, "ROLLBACK_IN_PROGRESS"),
        _event("InitialData", "CREATE_FAILED", REASON),
    ]


def test_251_readme_first_run_shows_the_reason_after_a_long_rollback() -> None:
    commands = [
        tokens
        for _, tokens in cli_tests._commands(prod._subsection("Primeira execução no prod"))
        if tokens[1:3] == ["cloudformation", "describe-stack-events"]
    ]
    assert commands
    outputs = []
    for tokens in commands:
        # The AWS CLI cuts the list at --max-items before it applies --query.
        limit = prod._option(tokens, "--max-items")
        events = _events_after_the_rollback()[: int(limit) if limit else None]
        query = prod._option(tokens, "--query") or "@"
        outputs.append(json.dumps(jmespath.search(query, {"StackEvents": events})))

    assert any(REASON in output for output in outputs), (
        "nenhum comando do item 3 mostra o CREATE_FAILED e o motivo depois do rollback:\n"
        + "\n".join(shlex.join(tokens) for tokens in commands)
    )
