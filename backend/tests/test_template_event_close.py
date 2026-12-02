"""Template of the closing that removes the attendances in progress (RN016, RN020; card #211).

One route (``POST /events/{id}/close``) in its own function,
``CloseEventWithRemovalsFunction``, behind the API's Cognito authorizer, with
15 s (the reads, up to 4 attempts of the transaction and the asynchronous
``Invoke`` of the cleanup, up to about 7 s). Least privilege, exactly what
the route calls: ``GetItem`` and ``UpdateItem`` in ``Events`` (the event and
its update in the transaction), ``Query`` and ``DeleteItem`` in ``Exams`` (the
table, never an index), ``BatchGetItem`` and ``UpdateItem`` in ``Students``,
``PutItem`` in ``Answers`` only in the partition of the pending removals
(``dynamodb:LeadingKeys``) and ``lambda:InvokeFunction`` only on the cleanup
function. Nothing in ``Requirements`` nor ``Settings``, no answer of an exam
ever read or deleted. No table, no GSI, the same ``DevCapacity``. The
boundary of #179 is checked for every function by
``test_cd_function_boundary.py``.
"""

from pathlib import Path
from typing import Any

import pytest
from cfnlint.decode import decode

from repository.answers import CLEANUP_FUNCTION_ENV, REMOVALS_PARTITION

TEMPLATE = Path(__file__).resolve().parents[2] / "infra" / "template.yaml"
FUNCTION = "CloseEventWithRemovalsFunction"
WORKER = "RemovedExamCleanupFunction"


@pytest.fixture(scope="module")
def template() -> dict[str, Any]:
    parsed, errors = decode(str(TEMPLATE))
    assert not errors, errors
    return parsed


def _arn(name: str) -> dict[str, Any]:
    return {"Fn::GetAtt": [name, "Arn"]}


def _properties(template: dict[str, Any]) -> dict[str, Any]:
    resource = template["Resources"][FUNCTION]
    assert resource["Type"] == "AWS::Serverless::Function"
    return resource["Properties"]


def test_rn016_close_with_removals_route(template: dict[str, Any]) -> None:
    properties = _properties(template)
    api = properties["Events"]["Api"]

    assert properties["Handler"] == "handlers.events.close_with_removals"
    assert api["Type"] == "HttpApi"
    assert (api["Properties"]["Method"], api["Properties"]["Path"]) == (
        "POST",
        "/events/{id}/close",
    )
    assert api["Properties"]["ApiId"] == {"Ref": "HttpApi"}
    # Behind the API's default Cognito authorizer; the examiner check is in the handler.
    assert "Auth" not in api["Properties"]
    assert set(properties["Events"]) == {"Api"}
    assert properties["Timeout"] == 15
    # The same variable the removal route uses to start the cleanup.
    assert properties["Environment"]["Variables"] == {CLEANUP_FUNCTION_ENV: {"Ref": WORKER}}


def test_rn016_close_with_removals_is_the_only_route_of_its_path(template: dict[str, Any]) -> None:
    routes = [
        (name, event["Properties"]["Method"])
        for name, resource in template["Resources"].items()
        if resource["Type"] == "AWS::Serverless::Function"
        for event in resource["Properties"].get("Events", {}).values()
        if event.get("Type") == "HttpApi" and event["Properties"]["Path"] == "/events/{id}/close"
    ]

    assert routes == [(FUNCTION, "POST")]


def test_rn016_close_with_removals_function_with_least_privilege(template: dict[str, Any]) -> None:
    properties = _properties(template)

    assert properties["Policies"] == [
        {
            "Statement": [
                {
                    "Effect": "Allow",
                    "Action": ["dynamodb:GetItem", "dynamodb:UpdateItem"],
                    "Resource": _arn("EventsTable"),
                },
                {
                    "Effect": "Allow",
                    "Action": ["dynamodb:Query", "dynamodb:DeleteItem"],
                    "Resource": _arn("ExamsTable"),
                },
                {
                    "Effect": "Allow",
                    "Action": ["dynamodb:BatchGetItem", "dynamodb:UpdateItem"],
                    "Resource": _arn("StudentsTable"),
                },
                {
                    "Effect": "Allow",
                    "Action": "dynamodb:PutItem",
                    "Resource": _arn("AnswersTable"),
                    # Only the pending removals: never an answer of an exam.
                    "Condition": {
                        "ForAllValues:StringEquals": {"dynamodb:LeadingKeys": [REMOVALS_PARTITION]}
                    },
                },
                {
                    "Effect": "Allow",
                    "Action": "lambda:InvokeFunction",
                    "Resource": _arn(WORKER),
                },
            ]
        }
    ]


def test_rn016_close_with_removals_adds_no_table(template: dict[str, Any]) -> None:
    """The same seven tables (the ``DevCapacity`` is checked by test_template_without_by_belt)."""
    tables = {
        name
        for name, resource in template["Resources"].items()
        if resource["Type"] == "AWS::DynamoDB::Table"
    }

    assert tables == {
        "BeltsTable",
        "StudentsTable",
        "ExamsTable",
        "RequirementsTable",
        "SettingsTable",
        "EventsTable",
        "AnswersTable",
    }
