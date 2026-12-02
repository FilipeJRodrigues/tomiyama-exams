"""Template of the event's exam list with the marks of each exam in progress (RN020, card #211).

``GET /events/{id}/exams?include=marked_count`` counts the answers of each exam
in progress (``Query`` with ``Select="COUNT"`` in ``Answers``). Least privilege:
the function gets only ``dynamodb:Query`` on the ``Answers`` table itself (no
index, no write, no other action), and only with ``dynamodb:Select`` ``COUNT``
(it never reads the answers themselves), besides what the list already had.
No table, no GSI, the same ``DevCapacity``. The boundary of #179 is checked
for every function by ``test_cd_function_boundary.py``.
"""

from pathlib import Path
from typing import Any

import pytest
from cfnlint.decode import decode

TEMPLATE = Path(__file__).resolve().parents[2] / "infra" / "template.yaml"
FUNCTION = "ListEventExamsFunction"


@pytest.fixture(scope="module")
def template() -> dict[str, Any]:
    parsed, errors = decode(str(TEMPLATE))
    assert not errors, errors
    return parsed


def _arn(name: str) -> dict[str, Any]:
    return {"Fn::GetAtt": [name, "Arn"]}


def test_rn020_list_event_exams_route_unchanged(template: dict[str, Any]) -> None:
    properties = template["Resources"][FUNCTION]["Properties"]
    api = properties["Events"]["Api"]

    assert properties["Handler"] == "handlers.exams.list_event_exams"
    assert api["Type"] == "HttpApi"
    assert (api["Properties"]["Method"], api["Properties"]["Path"]) == ("GET", "/events/{id}/exams")
    assert api["Properties"]["ApiId"] == {"Ref": "HttpApi"}
    # Behind the API's default Cognito authorizer; the examiner check is in the handler.
    assert "Auth" not in api["Properties"]
    assert set(properties["Events"]) == {"Api"}
    assert "Timeout" not in properties  # the 10 s of every API function
    assert "Environment" not in properties


def test_rn020_list_event_exams_function_with_least_privilege(template: dict[str, Any]) -> None:
    properties = template["Resources"][FUNCTION]["Properties"]

    assert properties["Policies"] == [
        {
            "Statement": [
                {
                    "Effect": "Allow",
                    "Action": "dynamodb:GetItem",
                    "Resource": _arn("EventsTable"),
                },
                {
                    "Effect": "Allow",
                    "Action": "dynamodb:Query",
                    "Resource": _arn("ExamsTable"),
                },
                {
                    "Effect": "Allow",
                    "Action": "dynamodb:BatchGetItem",
                    "Resource": _arn("StudentsTable"),
                },
                # The COUNT of the answers of each exam in progress (#211): the
                # table only, never an index, never a write, and only the count.
                {
                    "Effect": "Allow",
                    "Action": "dynamodb:Query",
                    "Resource": _arn("AnswersTable"),
                    "Condition": {"StringEquals": {"dynamodb:Select": "COUNT"}},
                },
            ]
        }
    ]
