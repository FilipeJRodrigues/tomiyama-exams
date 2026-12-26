"""QA coverage of card #251: the change set read of "Deploys seguintes no prod" with the real
AWS CLI against the local fake endpoint. Nothing goes to AWS.

- A change set in several pages gives a single call and a single table: ``--no-paginate``
  keeps ``Status``, ``StatusReason`` and ``CreationTime`` of the first page.
- The table shows ``CreationTime`` in UTC whatever the time zone of the machine, as the text
  says: the operator compares it with the start of the ``Deploy`` stage.
- Second round: the command that shows why the first deploy failed, as written in item 3 and
  in "Quando a regra age", pasted in bash: every page is read, and the origin is the last
  ``CREATE_FAILED`` of the table.
"""

import re
from pathlib import Path

import pytest
import test_readme_prod_deploy as prod
import test_readme_prod_deploy_qa as prod_qa

REASON = "The submitted information didn't contain changes. Submit different information."


def _change_set(action: str, page: str) -> str:
    assert action == "DescribeChangeSet"
    token = "" if page == "3" else f"<NextToken>{int(page) + 1}</NextToken>"
    return (
        f'<{action}Response xmlns="{prod_qa.NS}"><{action}Result>'
        "<ChangeSetName>codepipeline-changeset</ChangeSetName><Status>FAILED</Status>"
        f"<StatusReason>{REASON}</StatusReason>"
        "<CreationTime>2026-12-25T18:00:00.123Z</CreationTime><Changes/>"
        f"{token}</{action}Result>"
        f"<ResponseMetadata><RequestId>r</RequestId></ResponseMetadata></{action}Response>"
    )


@prod_qa.needs_cli
@pytest.mark.parametrize("zone", ["UTC", "BRT3"])
def test_251_qa_change_set_read_gives_one_table_with_the_utc_time(
    zone: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(prod_qa, "_cfn", _change_set)
    monkeypatch.setenv("TZ", zone)
    blocks = re.findall(r"```bash\n(.*?)```", prod._subsection("Deploys seguintes no prod"), re.S)
    (block,) = [block for block in blocks if "StatusReason" in block]

    out, calls = prod_qa._run_block(block, tmp_path)

    assert calls == [f"DescribeChangeSet 1 {prod.APP_STACK}"]
    assert out.count("DescribeChangeSet") == 1, out
    assert "FAILED" in out and REASON in out, out
    assert re.search(r"2026-12-25T18:00:00(\.123(000)?)?(\+00:00|Z)", out), out


# Sentences a mutation run of the QA changed or removed with every test green.
KEPT = {
    "fuso": ("Quando não há mudanças", "18:00 em UTC são 15:00 em Brasília"),
    "outro-motivo": (
        "Quando não há mudanças",
        "Trate qualquer outro motivo como uma falha de verdade.",
    ),
    "delete-skipped-na-stack-do-app": (
        "Primeira execução no prod",
        "só nesses recursos do Cognito, mas isso não foi conferido numa falha da stack do app.",
    ),
    "uma-pagina": (
        "Deploys seguintes no prod",
        '--no-paginate \\ --query "{Status: Status, StatusReason: StatusReason,',
    ),
}


@pytest.mark.parametrize(("title", "sentence"), KEPT.values(), ids=KEPT.keys())
def test_251_qa_keeps_the_sentences_no_test_held(title: str, sentence: str) -> None:
    section = prod._readme().split(f"\n### {title}\n", 1)[1].split("\n### ", 1)[0]

    assert sentence in prod._flat(section)


# ------------------------------------------------------------------ second round
# The text as it is written, not the tokens quoted again: the quotes, "&&", "||" and the
# continuation lines go through bash as the operator pastes them.
STACK_TYPE = "AWS::CloudFormation::Stack"
ORIGIN = "Received response status [FAILED] from custom resource"
CANCELLED = "Resource creation cancelled"
RULE = "Parameter validation failed: assertion error: No prod, o AllowedOrigin"
# Newest first: (page, logical id, type, status, reason).
EVENTS = [
    ("1", prod.APP_STACK, STACK_TYPE, "ROLLBACK_COMPLETE", ""),
    *(("1", f"Table{i}", "AWS::DynamoDB::Table", "DELETE_COMPLETE", "") for i in range(40)),
    ("2", "UserPool", "AWS::Cognito::UserPool", "DELETE_SKIPPED", "retained"),
    ("2", prod.APP_STACK, STACK_TYPE, "ROLLBACK_IN_PROGRESS", "failed to create: [A, B, C]"),
    # Same timestamp: only the order of the answer tells them apart.
    *(("2", f"Fn{i}", "AWS::Lambda::Function", "CREATE_FAILED", CANCELLED) for i in range(3)),
    ("3", "InitialData", "Custom::InitialData", "CREATE_FAILED", ORIGIN),
    ("3", "InitialData", "Custom::InitialData", "CREATE_IN_PROGRESS", "Initiated"),
    ("3", prod.APP_STACK, STACK_TYPE, "CREATE_IN_PROGRESS", "User Initiated"),
]
RULE_EVENTS = [
    ("1", prod.APP_STACK, STACK_TYPE, "ROLLBACK_COMPLETE", ""),
    ("2", prod.APP_STACK, STACK_TYPE, "ROLLBACK_IN_PROGRESS", RULE),
    ("3", prod.APP_STACK, STACK_TYPE, "REVIEW_IN_PROGRESS", "User Initiated"),
]


def _pasted_commands() -> list[str]:
    blocks = re.findall(r"```bash\n(.*?)```", prod._subsection("Primeira execução no prod"), re.S)
    (block,) = [block for block in blocks if "ResourceStatus=='CREATE_FAILED'" in block]
    cors = prod._readme().split("\n### CORS e Amplify\n", 1)[1].split("\n### ", 1)[0]
    (inline,) = re.findall(r"`(aws cloudformation describe-stack-events [^`]*)`", cors)
    return [block, inline.replace("<stack>", prod.APP_STACK)]


@prod_qa.needs_cli
@pytest.mark.parametrize("where", [0, 1], ids=["item-3", "quando-a-regra-age"])
@pytest.mark.parametrize("rule", [False, True], ids=["recurso", "regra"])
def test_251_qa_reason_command_as_pasted(
    where: int, rule: bool, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    events = RULE_EVENTS if rule else EVENTS

    def answer(action: str, page: str) -> str:
        if action == "DescribeStacks":
            body = (
                f"<Stacks><member><StackName>{prod.APP_STACK}</StackName>"
                "<CreationTime>2026-12-25T18:00:00Z</CreationTime>"
                "<StackStatus>ROLLBACK_COMPLETE</StackStatus></member></Stacks>"
            )
        else:
            assert action == "DescribeStackEvents"
            members = "".join(
                f"<member><EventId>{index}</EventId><Timestamp>2026-12-25T18:00:00Z</Timestamp>"
                f"<LogicalResourceId>{name}</LogicalResourceId><ResourceType>{kind}</ResourceType>"
                f"<ResourceStatus>{status}</ResourceStatus>"
                + (f"<ResourceStatusReason>{reason}</ResourceStatusReason>" if reason else "")
                + "</member>"
                for index, (at, name, kind, status, reason) in enumerate(events)
                if at == page
            )
            token = "" if page == "3" else f"<NextToken>{int(page) + 1}</NextToken>"
            body = f"<StackEvents>{members}</StackEvents>{token}"
        return (
            f'<{action}Response xmlns="{prod_qa.NS}"><{action}Result>{body}'
            f"</{action}Result></{action}Response>"
        )

    monkeypatch.setattr(prod_qa, "_cfn", answer)
    out, calls = prod_qa._run_block(_pasted_commands()[where], tmp_path)

    assert [call for call in calls if call.startswith("DescribeStackEvents")] == [
        f"DescribeStackEvents {page} {prod.APP_STACK}" for page in "123"
    ]
    assert "DELETE_" not in out, out
    if rule:
        assert RULE in out and "CREATE_FAILED" not in out, out
    else:
        failed = [line for line in out.splitlines() if "CREATE_FAILED" in line]
        assert len(failed) == 4, out
        assert "InitialData" in failed[-1] and ORIGIN in failed[-1], out
