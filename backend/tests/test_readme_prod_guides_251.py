"""Card #251: adjustments to the prod guide of ``backend/README.md`` before its first deploy.

- The read of the pipeline change set brings ``CreationTime`` (UTC), compared with the start
  of the ``Deploy`` stage of the run (a queued run starts before its stage):
  the change set of an earlier run stays in the stack until it is replaced, and
  its ``FAILED`` for lack of changes could pass for the one of this run.
- "Quando não há mudanças" quotes the two reasons the AWS CLI takes as "no changes", and says
  the CloudFormation documentation has no text for it.
- The ``ROLLBACK_COMPLETE`` item of "Depois da falha" itself asks for the origin check,
  before it says the stack is empty and may be deleted.
- What the proof of 2026-12-25 showed on AWS (card #247) is written once, with what it did
  not cover; the passages it covers no longer say "not proved".
- The origin listing may repeat a resource: equal lines are the same one.
- The events command shows why the first deploy failed (a resource in ``CREATE_FAILED`` or
  the ``localhost`` rule, in the events of the stack itself) even after a long rollback.
- Any other reason, or a doubt, takes the safe path: the origin check before the delete.

These tests read the README and never call AWS.
"""

import re
import shlex
from pathlib import Path
from typing import Any

import botocore.session
import jmespath
import pytest
import test_cd_pipeline_template as cd_tests
import test_readme_aws_cli_qa as cli_tests
import test_readme_prod_deploy as prod
import test_readme_prod_deploy_qa as prod_qa

PROOF = "O que a prova de 2026-12-25 mostrou"
CLI_SOURCE = (
    "https://github.com/aws/aws-cli/blob/v2/awscli/customizations/cloudformation/deployer.py"
)
API_DOCS = (
    "https://docs.aws.amazon.com/AWSCloudFormation/latest/APIReference/API_DescribeChangeSet.html"
)


def _between(text: str, start: str, end: str) -> str:
    """The text from ``start`` to the first ``end`` after it, both present."""
    begin = text.index(start)
    return text[begin : text.index(end, begin + len(start))]


def _general(title: str) -> str:
    return _between(prod._readme(), f"\n### {title}\n", "\n### ")


def _line(text: str, start: str) -> str:
    (line,) = [line for line in text.splitlines() if line.strip().startswith(start)]
    return line.strip()


def _in_order(text: str, *parts: str) -> None:
    positions = [text.find(part) for part in parts]
    assert -1 not in positions, dict(zip(parts, positions, strict=True))
    assert positions == sorted(positions), dict(zip(parts, positions, strict=True))


def _front_only_item() -> str:
    section = prod._subsection("Deploys seguintes no prod")
    (item,) = [i for i in re.split(r"\n(?=- )", section) if "só mexe no front" in i]
    return item


# ------------------------------------------------------------------ 1. CreationTime
def test_251_front_only_item_reads_when_the_change_set_was_created() -> None:
    (block,) = re.findall(r"```bash\n(.*?)```", _front_only_item(), flags=re.S)
    (query,) = re.findall(r'--query "([^"]+)"', block)
    model = botocore.session.get_session().get_service_model("cloudformation")
    output = model.operation_model("DescribeChangeSet").output_shape
    change_set = {
        "Status": "FAILED",
        "StatusReason": "No updates are to be performed.",
        "CreationTime": "2026-12-25T18:00:00+00:00",
        "Changes": [],
    }

    assert output.members["CreationTime"].type_name == "timestamp"
    assert jmespath.search(query, change_set) == {
        key: value for key, value in change_set.items() if key != "Changes"
    }


def test_251_front_only_item_compares_the_creation_time_before_publishing() -> None:
    text = prod._flat(_front_only_item())

    _in_order(
        text,
        "o `Status` tem de ser `FAILED`",
        'um dos dois textos de "Quando não há mudanças"',
        "Confira também o `CreationTime`, que vem em UTC: ele tem de ser posterior ao início "
        "do estágio `Deploy` desta execução, e não só ao início dela, que pode ter "
        "esperado na fila",
        "Se for anterior, o `FAILED` é de uma execução anterior",
        "não publique e veja o erro da ação",
        "aws cloudformation describe-change-set",
    )


def test_251_no_changes_section_explains_the_reason_of_an_earlier_run() -> None:
    text = prod._flat(_general("Quando não há mudanças"))

    _in_order(
        text,
        "**O motivo pode ser de uma execução anterior.**",
        "Se a execução falhar antes disso",
        "leia também o `CreationTime`",
        f"[que vem em UTC]({API_DOCS})",
        "compare com a hora de início do estágio `Deploy` da execução",
        "o início da ação `CreateChangeSet`, a primeira do estágio",
        "no mesmo fuso",
        "Não use o início da execução inteira: no modo `QUEUED`",
        "Se o `CreationTime` for anterior ao início do `Deploy`, ou se a execução nem chegou ao "
        "`Deploy`, o motivo não é dela",
    )


# ------------------------------------------------------------------ 2. the message
def test_251_no_changes_section_quotes_the_two_reasons_and_their_source() -> None:
    section = _general("Quando não há mudanças")
    quoted = [line for line in section.splitlines() if line.startswith("- `")]

    assert len(quoted) == 2, quoted
    assert quoted[0] == "- `The submitted information didn't contain changes.`"
    assert quoted[1].startswith("- `No updates are to be performed`, que a documentação")
    assert "actions-invoke-lambda-function.html" in quoted[1]
    _in_order(
        prod._flat(section),
        "o change set termina em `FAILED`",
        "A documentação do CloudFormation não traz o texto desse motivo",
        f"[código da AWS CLI]({CLI_SOURCE})",
        "`The submitted information didn't contain changes.`",
        "Não foi conferido qual dos dois a nossa esteira mostra.",
    )


# ------------------------------------------------------------------ 3. ROLLBACK_COMPLETE
def test_251_rollback_complete_item_asks_for_the_origin_check_first() -> None:
    cors = _general("CORS e Amplify")
    item = _line(cors, "- **`ROLLBACK_COMPLETE`, no primeiro deploy")
    (warning,) = [
        bold
        for bold in re.findall(r"\*\*(.+?)\*\*", item)
        if bold.startswith("Se a falha foi depois de criar recursos")
    ]

    assert "não apague a stack ainda" in warning
    assert 'a conferência de origem do item 3 de "Primeira execução no prod"' in warning
    assert "lê os eventos da stack" in warning
    _in_order(
        item,
        warning,
        "Se a falha foi pela regra do `localhost`",
        "a stack ficou vazia",
        "você pode apagá-la direto",
    )
    # "Empty" is said once, of the localhost failure only.
    assert item.count("vazia") == 1
    # The paragraph before the delete block points to the item, with no second version.
    attention = _line(cors, "**Atenção: só apague a stack")
    assert "como avisa o item `ROLLBACK_COMPLETE` acima" in attention
    assert cors.index(item) < cors.index(attention) < cors.index("delete-stack")


# ------------------------------------------------------------------ 4. the proof
def test_251_proof_says_what_was_seen_and_what_was_not() -> None:
    first_run = prod._subsection("Primeira execução no prod")
    proof = _line(first_run, f"**{PROOF}")

    _in_order(
        proof,
        "stacks descartáveis, no projeto do dev, já apagadas",
        "Numa stack criada com sucesso e depois apagada, a tabela e o bucket ficaram.",
        "a tabela e o bucket com `RetainExceptOnCreate` saíram no rollback (`DELETE_COMPLETE`)",
        "um grupo de logs com `Retain` ficou (`DELETE_SKIPPED`)",
        "a stack terminou em `ROLLBACK_COMPLETE`",
        "A stack da prova não era a do app, então o deploy do prod não foi provado",
        "a conferência à mão continua obrigatória",
        "Continuam não vistos: o pool do Cognito, o papel de execução da esteira, a "
        "transform do SAM e o `ROLLBACK_FAILED`.",
    )
    case = _between(first_run, "- **Falha depois de criar recursos**", "- **A stack parou em")
    assert proof in case
    assert case.index(proof) < case.index("**Conferência de origem")


def test_251_passages_the_proof_covers_no_longer_say_it_is_missing() -> None:
    text = prod._readme()
    pool = _line(text, "- **Se o primeiro deploy prod falhar**")
    first_run = prod._flat(prod._subsection("Primeira execução no prod"))

    for sentence in re.split(r"(?<=\.)\s+", prod._flat(text)):
        if re.search(r"\btabelas?\b", sentence) and "bucket" in sentence:
            assert not re.search(r"não foi provad[oa] na AWS", sentence), sentence
    _in_order(
        pool,
        "numa stack descartável, que não era a do app",
        f'"{PROOF}"',
        "confira à mão",
    )
    assert "Faça essa conferência mesmo que a lista só traga recursos do Cognito" in first_run
    assert "só foi vista na stack da prova, e não na do app" in first_run
    # Not covered by the proof: the caveats stay.
    assert "se tentar (é uma dedução, não foi visto)" in pool
    failed = first_run[first_run.index("- **A stack parou em `ROLLBACK_FAILED`:**") :]
    assert "Esse caminho ainda não foi testado" in failed


# ------------------------------------------------------------------ 5. repeated lines
def test_251_origin_listing_says_equal_lines_are_the_same_resource() -> None:
    first_run = prod._flat(prod._subsection("Primeira execução no prod"))

    assert "uma linha por recurso" not in first_run
    _in_order(
        first_run,
        "ResourceStatus=='CREATE_IN_PROGRESS' && PhysicalResourceId",
        "Um recurso pode aparecer em mais de uma linha",
        "linhas iguais são o mesmo recurso",
        "Compare cada recurso que for apagar com a linha dele",
    )


# ------------------------------------------------------------------ 6. why it failed
STACK = "AWS::CloudFormation::Stack"
CANCELLED = "Resource creation cancelled"
SEED_FAILED = "Received response status [FAILED] from custom resource"
RULE = "Parameter validation failed: assertion error: No prod, o AllowedOrigin não pode ter"
FAILED_TO_CREATE = "The following resource(s) failed to create: [InitialData, ExamsFunction]."


def _event(logical: str, status: str, reason: str | None = None, **extra: Any) -> dict[str, Any]:
    kind = STACK if logical == prod.APP_STACK else "AWS::Any::Type"
    event = {"LogicalResourceId": logical, "ResourceType": kind, "ResourceStatus": status}
    return event | {"Timestamp": "t", "ResourceStatusReason": reason} | extra


def _reason_command() -> list[str]:
    (tokens,) = [
        tokens
        for _, tokens in cli_tests._commands(prod._subsection("Primeira execução no prod"))
        if tokens[1:3] == ["cloudformation", "describe-stack-events"]
        and "CREATE_FAILED" in (prod._option(tokens, "--query") or "")
    ]
    return tokens


def _reasons(events: list[dict[str, Any]]) -> list[list[str]]:
    """(logical id, status, reason) of each row the command of item 3 shows."""
    query = prod._option(_reason_command(), "--query")
    return [row[1:] for row in jmespath.search(query, {"StackEvents": events})]


def _late_failure() -> list[dict[str, Any]]:
    """Newest first: 60 deletions after the failure, some with a reason of their own."""
    no_reason = _event("NoReason", "CREATE_FAILED")
    del no_reason["ResourceStatusReason"]  # absent, and not only null
    return [
        _event(prod.APP_STACK, "ROLLBACK_COMPLETE"),
        *(_event(f"Fn{i}", "DELETE_COMPLETE") for i in range(60)),
        _event("UserPool", "DELETE_SKIPPED", "retained"),
        _event(prod.APP_STACK, "ROLLBACK_IN_PROGRESS", FAILED_TO_CREATE),
        no_reason,
        _event("ExamsFunction", "CREATE_FAILED", CANCELLED),
        _event("InitialData", "CREATE_FAILED", SEED_FAILED),
        _event("InitialData", "CREATE_IN_PROGRESS", "Resource creation Initiated"),
        _event(prod.APP_STACK, "CREATE_IN_PROGRESS", "User Initiated"),
    ]


def test_251_reason_command_reads_every_event_in_one_table() -> None:
    tokens = _reason_command()

    assert not [t for t in tokens if t.startswith(("--max-items", "--no-paginate"))]
    # The table output joins the pages before the query; text would query each one (#130).
    assert prod._option(tokens, "--output") == "table"


def test_251_reason_command_shows_a_late_failure_without_the_deletions() -> None:
    assert _reasons(_late_failure()) == [
        [prod.APP_STACK, "ROLLBACK_IN_PROGRESS", FAILED_TO_CREATE],
        ["ExamsFunction", "CREATE_FAILED", CANCELLED],
        ["InitialData", "CREATE_FAILED", SEED_FAILED],  # the oldest, at the bottom
        [prod.APP_STACK, "CREATE_IN_PROGRESS", "User Initiated"],
    ]


@pytest.mark.parametrize("status", ["ROLLBACK_IN_PROGRESS", "CREATE_FAILED", "ROLLBACK_COMPLETE"])
def test_251_reason_command_shows_the_localhost_rule_whatever_the_status(status: str) -> None:
    """The proof of #130 has the reason in the events of the stack, but not the status."""
    events = [
        _event(prod.APP_STACK, "ROLLBACK_COMPLETE"),
        _event(prod.APP_STACK, status, RULE),
        _event(prod.APP_STACK, "REVIEW_IN_PROGRESS"),
    ]

    assert _reasons(events) == [[prod.APP_STACK, status, RULE]]


@prod_qa.needs_cli
def test_251_reason_command_with_the_real_cli_and_three_pages(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    events = _late_failure()
    pages = {"1": events[:30], "2": events[30:62], "3": events[62:]}

    def answer(action: str, page: str) -> str:
        assert action == "DescribeStackEvents"
        members = "".join(
            f"<member><EventId>{page}-{index}</EventId><Timestamp>2026-12-25T18:00:00Z</Timestamp>"
            + "".join(f"<{k}>{v}</{k}>" for k, v in event.items() if v and k != "Timestamp")
            + "</member>"
            for index, event in enumerate(pages[page])
        )
        token = "" if page == "3" else f"<NextToken>{int(page) + 1}</NextToken>"
        return (
            f'<{action}Response xmlns="{prod_qa.NS}"><{action}Result><StackEvents>{members}'
            f"</StackEvents>{token}</{action}Result></{action}Response>"
        )

    monkeypatch.setattr(prod_qa, "_cfn", answer)
    out, calls = prod_qa._run_block(shlex.join(_reason_command()), tmp_path)

    assert calls == [f"DescribeStackEvents {page} {prod.APP_STACK}" for page in "123"]
    assert out.count("DescribeStackEvents") == 1, out
    _in_order(out, FAILED_TO_CREATE, CANCELLED, SEED_FAILED)
    assert "DELETE_" not in out and "NoReason" not in out, out


def test_251_reason_text_says_which_line_is_the_origin() -> None:
    _in_order(
        prod._flat(prod._subsection("Primeira execução no prod")),
        "lê todos os eventos, sem `--max-items`",
        "ou da própria stack, onde aparece a falha pela regra do `localhost`",
        "As linhas vêm da mais nova para a mais antiga.",
        "(`Resource creation cancelled`)",
        "o motivo de origem é o do `CREATE_FAILED` mais antigo, o mais embaixo na tabela",
        "Um primeiro deploy que falha termina em",
    )


def test_251_rule_paragraph_uses_the_same_command() -> None:
    line = _line(_general("CORS e Amplify"), "**Quando a regra age.**")
    ((_, tokens),) = cli_tests._commands(line)
    same = [prod.APP_STACK if token == "<stack>" else token for token in tokens]

    assert sorted(same) == sorted(_reason_command())
    assert 'É o comando do item 3 de "Primeira execução no prod"' in line
    assert "as de deploys anteriores também aparecem, então confira o `Timestamp`" in line


# ------------------------------------------------------------------ 7. safe default
def test_251_any_other_reason_asks_for_the_origin_check() -> None:
    item = _line(_general("CORS e Amplify"), "- **`ROLLBACK_COMPLETE`, no primeiro deploy")
    first_run = prod._flat(prod._subsection("Primeira execução no prod"))

    assert (
        "**Com qualquer outro motivo, ou na dúvida, faça a conferência de origem antes de "
        "apagar a stack.**" in item
    )
    _in_order(
        first_run,
        "**Com qualquer outro motivo, ou na dúvida, siga o segundo caso: faça a conferência de "
        "origem antes de apagar a stack.**",
        "- **Falha pela regra do `localhost`**",
        "- **Falha depois de criar recursos**",
    )


# ------------------------------------------------------------------ 8. queued runs
def test_251_change_set_action_is_the_first_of_the_stage_the_text_names() -> None:
    cd = cd_tests._load(prod.CD_TEMPLATE)
    (pipeline,) = [
        resource["Properties"]
        for resource in cd["Resources"].values()
        if resource["Type"] == "AWS::CodePipeline::Pipeline"
    ]
    (deploy,) = [stage for stage in pipeline["Stages"] if stage["Name"] == "Deploy"]

    assert pipeline["ExecutionMode"] == "QUEUED"
    assert deploy["Actions"][0]["Name"] == "CreateChangeSet"
