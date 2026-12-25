"""QA coverage of card #247, second round: the origin check of the prod README.

Before deleting what a failed first deploy left behind, the operator lists what this stack
created and deletes only what is in that list: a table, bucket or pool of an earlier prod
stack was retained with the students' data and looks the same on the console.

- The listing keeps a resource the rollback already deleted and one that failed after it
  got its physical id, and drops the events without one. It runs as plain JMESPath (always)
  and with the real AWS CLI against the local fake endpoint, over three pages.
- Every path to a deletion (the two cases of "Primeira execução no prod", "Se o primeiro
  deploy prod falhar" and "Depois da falha") asks for the check before the deletion.
"""

import re
from pathlib import Path

import botocore.session
import jmespath
import pytest
import test_readme_prod_deploy as prod
import test_readme_prod_deploy_qa as prod_qa

README = Path(__file__).resolve().parents[1] / "README.md"
STACK_ID = (
    "arn:aws:cloudformation:us-east-2:123456789012:stack/tomiyama-prod/"
    "11111111-2222-3333-4444-555555555555"
)
TABLE = "AWS::DynamoDB::Table"
STACK = "AWS::CloudFormation::Stack"
BELTS = "tomiyama-prod-BeltsTable-1AAAAAAAAAAAA"
EXAMS = "tomiyama-prod-ExamsTable-2BBBBBBBBBBBB"
BUCKET = "tomiyama-prod-imagesbucket-3cccccccccccc"
POOL = "us-east-2_AbCdEfGhI"

# (logical id, type, status, physical id), newest first, as the API returns them.
PAGES: dict[str, tuple[list[tuple[str, str, str, str]], str | None]] = {
    "1": (
        [
            ("tomiyama-prod", STACK, "ROLLBACK_COMPLETE", STACK_ID),
            ("BeltsTable", TABLE, "DELETE_COMPLETE", BELTS),
            ("UserPool", "AWS::Cognito::UserPool", "DELETE_SKIPPED", POOL),
            ("EventsTable", TABLE, "CREATE_FAILED", ""),
            ("ExamsTable", TABLE, "CREATE_FAILED", EXAMS),
        ],
        "2",
    ),
    "2": (
        [
            ("ExamsTable", TABLE, "CREATE_IN_PROGRESS", EXAMS),
            ("BeltsTable", TABLE, "CREATE_COMPLETE", BELTS),
            ("ImagesBucket", "AWS::S3::Bucket", "CREATE_IN_PROGRESS", BUCKET),
        ],
        "3",
    ),
    "3": (
        [
            ("BeltsTable", TABLE, "CREATE_IN_PROGRESS", BELTS),
            ("UserPool", "AWS::Cognito::UserPool", "CREATE_IN_PROGRESS", POOL),
            ("EventsTable", TABLE, "CREATE_IN_PROGRESS", ""),
            ("BeltsTable", TABLE, "CREATE_IN_PROGRESS", ""),
            ("tomiyama-prod", STACK, "CREATE_IN_PROGRESS", STACK_ID),
            ("tomiyama-prod", STACK, "REVIEW_IN_PROGRESS", STACK_ID),
        ],
        None,
    ),
}
CREATED = [
    ["ExamsTable", TABLE, EXAMS],
    ["ImagesBucket", "AWS::S3::Bucket", BUCKET],
    ["BeltsTable", TABLE, BELTS],
    ["UserPool", "AWS::Cognito::UserPool", POOL],
    ["tomiyama-prod", STACK, STACK_ID],
]


def _origin_block() -> str:
    blocks = re.findall(r"```bash\n(.*?)```", prod._subsection("Primeira execução no prod"), re.S)
    (block,) = [block for block in blocks if "CREATE_IN_PROGRESS" in block]
    return block


def test_readme_origin_listing_selects_what_this_stack_created() -> None:
    (query,) = re.findall(r'--query "([^"]+)"', _origin_block())
    model = botocore.session.get_session().get_service_model("cloudformation")
    event = model.shape_for("StackEvent")
    names = ("LogicalResourceId", "ResourceType", "ResourceStatus", "PhysicalResourceId")
    assert set(names) <= set(event.members)
    assert "CREATE_IN_PROGRESS" in event.members["ResourceStatus"].enum

    events = [dict(zip(names, row, strict=True)) for rows, _ in PAGES.values() for row in rows]
    # An event may also come without the field at all.
    events.append({"LogicalResourceId": "Never", "ResourceStatus": "CREATE_IN_PROGRESS"})

    assert jmespath.search(query, {"StackEvents": events}) == CREATED


@prod_qa.needs_cli
def test_readme_origin_listing_reads_every_page_with_the_real_cli(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(prod_qa, "EVENT_PAGES", PAGES)

    out, calls = prod_qa._run_block(_origin_block(), tmp_path)

    assert calls == [f"DescribeStackEvents {page} {prod.APP_STACK}" for page in "123"]
    assert out.count("DescribeStackEvents") == 1  # one table, not one per page
    rows = [
        [cell.strip() for cell in line.strip().strip("|").split("|")]
        for line in out.splitlines()
        if "::" in line
    ]
    assert rows == CREATED, out


def _bullet(start: str) -> str:
    (line,) = [x for x in README.read_text(encoding="utf-8").splitlines() if x.startswith(start)]
    return line


def _assert_order(text: str, *parts: str) -> None:
    positions = [text.find(part) for part in parts]
    assert -1 not in positions, dict(zip(parts, positions, strict=True))
    assert positions == sorted(positions), dict(zip(parts, positions, strict=True))


def test_readme_first_run_checks_the_origin_before_any_deletion() -> None:
    first_run = prod._flat(prod._subsection("Primeira execução no prod"))
    created, failed = first_run.split("- **Falha depois de criar recursos**")[1].split(
        "- **A stack parou em `ROLLBACK_FAILED`:**"
    )
    _assert_order(
        created,
        "**Conferência de origem, antes de apagar qualquer coisa, inclusive a stack.**",
        "`PhysicalResourceId`. **O que não estiver na lista pode ser de uma stack prod anterior, "
        "com dados: não apague, pare e fale com o responsável.**",
        "Guarde a saída antes de apagar a stack",
        "só se o nome estiver na lista da conferência de origem",
        "apague o pool, se o id dele estiver na lista, e por último a stack vazia",
    )
    _assert_order(
        failed,
        "Antes de apagar ou esvaziar qualquer coisa, faça a conferência de origem",
        "o que não estiver na lista não se apaga",
        "apague à mão a tabela ou o bucket que sobrou",
        "apague o pool deste deploy",
        "A stack é a última a apagar",
    )


def test_readme_direct_entries_send_the_operator_to_the_origin_check_first() -> None:
    pool = _bullet("- **Se o primeiro deploy prod falhar**")
    _assert_order(
        pool,
        "Antes de apagar o pool, uma tabela, o bucket ou a stack, faça a conferência de origem do "
        'item 3 de "Primeira execução no prod"',
        "não apague, pare e fale com o responsável",
        "Com a origem confirmada",
        "--deletion-protection INACTIVE",
        "apague o pool órfão deste deploy",
    )

    warning = _bullet("**Atenção: só apague a stack se o status for `ROLLBACK_COMPLETE`")
    assert "`UPDATE_ROLLBACK_FAILED` também é o prod com os dados: nunca apague" in warning
    assert "faça a conferência de origem desse mesmo item antes de apagar a stack" in warning
    text = README.read_text(encoding="utf-8")
    assert text.index(warning) < text.index("aws cloudformation delete-stack")
