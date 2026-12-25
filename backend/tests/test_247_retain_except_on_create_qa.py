"""QA coverage of card #247 (``RetainExceptOnCreate`` on the prod tables and bucket).

- The rollback of a first deploy now deletes the tables and the bucket: the execution role
  of the CD stack must allow what the delete handlers of those types call.
- The ``DELETE_FAILED`` listing of "Primeira execução no prod" runs with the real AWS CLI
  against the local fake endpoint and reads every page of the events.
- The sentences that keep the operator from deleting the live prod
  (``UPDATE_ROLLBACK_FAILED``) and from orphaning a table stay in the text.
"""

import re
from pathlib import Path
from typing import Any

import pytest
import test_readme_prod_deploy as prod
import test_readme_prod_deploy_qa as prod_qa
from cfnlint.decode import decode

INFRA = Path(__file__).resolve().parents[2] / "infra"


def _allowed(sid: str) -> dict[str, Any]:
    template, errors = decode(str(INFRA / "cd-pipeline.yaml"))
    assert not errors, errors
    document = template["Resources"]["ExecutionDataPolicy"]["Properties"]["PolicyDocument"]
    (statement,) = [s for s in document["Statement"] if s.get("Sid") == sid]
    assert statement["Effect"] == "Allow"
    return statement


@pytest.mark.parametrize(
    ("sid", "actions"),
    [
        # "delete" handler of each type in the CloudFormation registry schema.
        ("DynamoDBTables", {"dynamodb:DeleteTable", "dynamodb:DescribeTable"}),
        ("S3Buckets", {"s3:DeleteBucket", "s3:ListBucket"}),
        ("S3Buckets", {"s3:GetBucketPolicy", "s3:DeleteBucketPolicy"}),
    ],
    ids=["table", "bucket", "bucket-policy"],
)
def test_execution_role_can_delete_what_the_rollback_deletes(sid: str, actions: set[str]) -> None:
    assert actions <= set(_allowed(sid)["Action"])


@prod_qa.needs_cli
def test_readme_delete_failed_listing_reads_every_page_with_the_real_cli(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    pages = dict(prod_qa.EVENT_PAGES)
    failed = ("ExamsTable", "AWS::DynamoDB::Table", "DELETE_FAILED", "tomiyama-prod-ExamsTable-X1")
    pages["3"] = ([*pages["3"][0], failed], None)
    monkeypatch.setattr(prod_qa, "EVENT_PAGES", pages)
    blocks = re.findall(r"```bash\n(.*?)```", prod._subsection("Primeira execução no prod"), re.S)
    (block,) = [block for block in blocks if "DELETE_FAILED" in block]

    out, calls = prod_qa._run_block(block, tmp_path)

    assert calls == [f"DescribeStackEvents {page} {prod.APP_STACK}" for page in "123"]
    assert "ExamsTable" in out and "tomiyama-prod-ExamsTable-X1" in out
    assert "UserPool" not in out and "InitialData" not in out


@pytest.mark.parametrize(
    "sentence",
    [
        "não o confunda com `UPDATE_ROLLBACK_FAILED`, que é o prod com os dados e nunca deve "
        "ser apagado",
        "Apagar só a stack não resolve: fora do rollback da criação, o `RetainExceptOnCreate` "
        "retém o recurso",
        "confira de novo que o status é `ROLLBACK_FAILED`",
    ],
    ids=["update-rollback-failed", "orphan", "status-again"],
)
def test_readme_rollback_failed_keeps_the_safety_sentences(sentence: str) -> None:
    assert sentence in prod._flat(prod._subsection("Primeira execução no prod"))
