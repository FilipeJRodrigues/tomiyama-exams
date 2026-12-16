"""Template of the removal of an attendance (RN020, card #199).

One route (``DELETE /events/{id}/exams/{student_id}``) and a background
function with no route, invoked asynchronously. Least privilege: only the
route deletes exams and writes the student and the event's counters, and in
``Answers`` it only writes the pending removals (``dynamodb:LeadingKeys``);
only the background function deletes answers and subtracts ``answer_count``.
Since #211 the closing that removes the attendances in progress
(``POST /events/{id}/close``) does the same removals and also starts the
cleanup; its template is in ``test_template_event_close.py``. No table, no
GSI, the same ``DevCapacity``. The boundary of #179 is checked for every
function by ``test_cd_function_boundary.py``.
"""

from pathlib import Path
from typing import Any

import pytest
from cfnlint.decode import decode

from handlers import exam_removal_cleanup as cleanup
from repository import client_retries
from repository.answers import CLEANUP_FUNCTION_ENV, REMOVALS_PARTITION

TEMPLATE = Path(__file__).resolve().parents[2] / "infra" / "template.yaml"
ROUTE = "RemoveAttendanceFunction"
WORKER = "RemovedExamCleanupFunction"
# Every function that starts the cleanup: the removal of one attendance and
# the closing that removes the attendances in progress (#211,
# test_template_event_close.py).
STARTERS = frozenset({ROUTE, "CloseEventWithRemovalsFunction"})
# The biggest exam: the Marrom belt has 139 items (Apêndice A).
MOST_MARKS = 139


@pytest.fixture(scope="module")
def template() -> dict[str, Any]:
    parsed, errors = decode(str(TEMPLATE))
    assert not errors, errors
    return parsed


def _functions(template: dict[str, Any]) -> dict[str, dict[str, Any]]:
    return {
        name: resource["Properties"]
        for name, resource in template["Resources"].items()
        if resource["Type"] == "AWS::Serverless::Function"
    }


def _arn(name: str) -> dict[str, Any]:
    return {"Fn::GetAtt": [name, "Arn"]}


def test_rn020_remove_attendance_route(template: dict[str, Any]) -> None:
    properties = _functions(template)[ROUTE]
    api = properties["Events"]["Api"]

    assert properties["Handler"] == "handlers.exams.remove_attendance"
    assert api["Type"] == "HttpApi"
    assert (api["Properties"]["Method"], api["Properties"]["Path"]) == (
        "DELETE",
        "/events/{id}/exams/{student_id}",
    )
    assert api["Properties"]["ApiId"] == {"Ref": "HttpApi"}
    # Behind the API's default Cognito authorizer; the examiner check is in the handler.
    assert "Auth" not in api["Properties"]
    assert set(properties["Events"]) == {"Api"}
    assert "Timeout" not in properties  # the 10 s of every API function


def test_rn020_remove_attendance_route_with_least_privilege(template: dict[str, Any]) -> None:
    properties = _functions(template)[ROUTE]

    assert properties["Policies"] == [
        {
            "Statement": [
                {
                    "Effect": "Allow",
                    "Action": ["dynamodb:GetItem", "dynamodb:UpdateItem"],
                    "Resource": [_arn("EventsTable"), _arn("StudentsTable")],
                },
                {
                    "Effect": "Allow",
                    "Action": ["dynamodb:GetItem", "dynamodb:DeleteItem"],
                    "Resource": _arn("ExamsTable"),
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
    assert properties["Environment"]["Variables"] == {CLEANUP_FUNCTION_ENV: {"Ref": WORKER}}


def test_rn020_cleanup_function_runs_in_the_background(template: dict[str, Any]) -> None:
    properties = _functions(template)[WORKER]

    assert properties["Handler"] == "handlers.exam_removal_cleanup.handler"
    assert "Events" not in properties  # no route: only the STARTERS invoke it
    assert properties["Timeout"] == 900
    assert properties["EventInvokeConfig"] == {
        "MaximumRetryAttempts": 2,
        "MaximumEventAgeInSeconds": 3600,
    }
    assert properties["Environment"]["Variables"] == {
        cleanup.ITEMS_PER_SECOND_ENV: {
            "Fn::FindInMap": ["EnvConfig", {"Ref": "Environment"}, "RemovedAnswersPerSecond"]
        },
        client_retries.CLIENT_RETRIES_ENV: client_retries.LEGACY_RETRIES,
    }


def test_rn020_cleanup_function_with_least_privilege(template: dict[str, Any]) -> None:
    properties = _functions(template)[WORKER]

    # Never Exams, Events nor Students: the removal itself is the route's transaction.
    assert properties["Policies"] == [
        {
            "Statement": [
                {
                    "Effect": "Allow",
                    "Action": ["dynamodb:Query", "dynamodb:DeleteItem"],
                    "Resource": _arn("AnswersTable"),
                },
                {
                    "Effect": "Allow",
                    "Action": "dynamodb:UpdateItem",
                    "Resource": _arn("RequirementsTable"),
                },
            ]
        }
    ]


def test_rn020_cleanup_pace_fits_the_dev_capacity_and_one_run(template: dict[str, Any]) -> None:
    config = template["Mappings"]["EnvConfig"]
    capacity = template["Mappings"]["DevCapacity"]
    pace = float(config["dev"]["RemovedAnswersPerSecond"])
    seconds_per_run = _functions(template)[WORKER]["Timeout"] - cleanup.SAFETY_MARGIN_SECONDS

    # Each answer is a transaction: 2 WCU in Answers and 2 in Requirements.
    # At most a third of the WCU of Answers, so the marking keeps the rest.
    assert 2 * pace <= int(capacity["Answers"]["Write"]) / 3
    assert 2 * pace <= int(capacity["Requirements"]["Write"]) / 2
    # The biggest exam fits in one run, twice over.
    assert seconds_per_run >= 2 * MOST_MARKS / pace
    # Longer than one run of the biggest exam: two runs rarely overlap.
    assert cleanup.STALE_AFTER_SECONDS > MOST_MARKS / pace
    assert float(config["prod"]["RemovedAnswersPerSecond"]) > 0
    assert cleanup.DEFAULT_ITEMS_PER_SECOND == pace


def test_rn020_only_the_removal_route_starts_the_cleanup(template: dict[str, Any]) -> None:
    """The removal route and, since #211, the closing that removes attendances; no other."""
    worker_arn = _arn(WORKER)
    for name, properties in _functions(template).items():
        variables = properties.get("Environment", {}).get("Variables", {})
        invoked = [
            resource
            for policy in properties.get("Policies", [])
            if isinstance(policy, dict)
            for statement in policy.get("Statement", [])
            if "lambda:InvokeFunction"
            in (
                [statement["Action"]]
                if isinstance(statement["Action"], str)
                else statement["Action"]
            )
            for resource in (
                statement["Resource"]
                if isinstance(statement["Resource"], list)
                else [statement["Resource"]]
            )
        ]
        if name in STARTERS:
            assert invoked == [worker_arn], name
            assert variables[CLEANUP_FUNCTION_ENV] == {"Ref": WORKER}, name
        else:
            assert worker_arn not in invoked, name
            assert CLEANUP_FUNCTION_ENV not in variables, name
    assert CLEANUP_FUNCTION_ENV not in template["Globals"]["Function"]["Environment"]["Variables"]
