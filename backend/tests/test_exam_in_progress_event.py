"""The exam in progress names its event (RN005, decision of 2026-11-30, #198).

The attendance writes, with the ``exam_in_progress_id`` marker, the id of the
exam's event (``exam_in_progress_event_id``); the decision removes both. The
attendance refused by the marker names that event, with its date as
``dd/mm/aaaa``, and ``GET /students`` carries ``exam_in_progress`` for each
student. Markers written before #198 (only the exam's id) are resolved from
the ``by_student`` index, one query per such student; a marker whose exam or
event no longer exists gets the message without the event.
"""

import os
from collections import Counter
from dataclasses import replace
from datetime import date
from typing import Any

import pytest
from botocore.client import BaseClient
from conftest import (
    EXAMINER,
    GUARDIAN,
    OTHER_GUARDIAN_SUB,
    api_event,
    belt_id,
    dynamodb_tables_of,
    make_student,
    response_json,
)

from domain import dates
from domain.eligibility import ExamKind
from domain.events import EventStatus, ExamEvent
from domain.exams import (
    MSG_IN_PROGRESS_ELSEWHERE,
    Exam,
    ExamStatus,
    InProgressMarker,
    count_in_progress,
    in_progress_elsewhere_message,
    in_progress_view,
)
from domain.settings import AcademySettings
from domain.students import Student
from domain.users import ADMIN_GROUP, User
from handlers import exams as exam_handlers
from handlers import students as student_handlers
from repository import events as event_repo
from repository import exams as exam_repo
from repository import settings as settings_repo
from repository import students as student_repo
from repository.tables import (
    EVENTS_TABLE_ENV,
    EXAM_IN_PROGRESS,
    EXAM_IN_PROGRESS_EVENT,
    STUDENTS_TABLE_ENV,
    table,
)

NOW = "2026-11-30T12:00:00+00:00"
SENSEI = User(sub="sensei-1", email="sensei@example.com", groups=frozenset({ADMIN_GROUP}))
MARCH = ExamEvent("event-march", "Exame março/2027", date(2027, 3, 1), EventStatus.OPEN, NOW, NOW)
JUNE = ExamEvent("event-june", "Exame junho/2027", date(2027, 6, 19), EventStatus.OPEN, NOW, NOW)
NAMED_MARCH = (
    "O aluno já tem um exame em andamento no evento Exame março/2027 (01/03/2027)."
    " Decida esse exame ou remova a presença primeiro."
)


@pytest.fixture(autouse=True)
def _clock(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(dates, "today", lambda: date(2026, 11, 30))
    monkeypatch.setattr(dates, "utc_now_iso", lambda: NOW)


def _new_student(student_id: str, name: str, owner_id: str = GUARDIAN.sub) -> Student:
    created = replace(make_student(owner_id=owner_id), id=student_id, full_name=name)
    student_repo.create_student(created)
    return created


@pytest.fixture
def students(seeded: None) -> dict[str, Student]:
    """MARCH and JUNE open, the sensei set; Ana and Bia (guardian 1), Caio (guardian 2)."""
    settings_repo.save_settings(
        AcademySettings(
            academy_name="Associação Tomiyama de Judô",
            sensei_user_id=SENSEI.sub,
            certificate_city="Araraquara",
            updated_at=NOW,
        )
    )
    event_repo.create_event(MARCH)
    event_repo.create_event(JUNE)
    return {
        "Ana": _new_student("student-ana", "Ana"),
        "Bia": _new_student("student-bia", "Bia"),
        "Caio": _new_student("student-caio", "Caio", owner_id=OTHER_GUARDIAN_SUB),
    }


def _confirm(event_id: str, student: Student) -> dict[str, Any]:
    return exam_handlers.confirm_attendance(
        api_event(EXAMINER, path={"id": event_id}, body={"student_id": student.id}), None
    )


def _attend(event_id: str, student: Student) -> str:
    response = _confirm(event_id, student)
    assert response["statusCode"] == 201, response["body"]
    return response_json(response)["id"]


def _decide(event_id: str, student: Student, result: str = "FAILED") -> None:
    response = exam_handlers.decide_exam(
        api_event(SENSEI, path={"id": event_id, "student_id": student.id}, body={"result": result}),
        None,
    )
    assert response["statusCode"] == 200, response["body"]


def _student_item(student_id: str) -> dict[str, Any]:
    return table(STUDENTS_TABLE_ENV).get_item(Key={"id": student_id}, ConsistentRead=True)["Item"]


def _set_marker(student_id: str, exam_id: str, event_id: str | None = None) -> None:
    """Write the marker raw: with ``event_id`` None, as the attendance did before #198."""
    update = "SET #marker = :exam_id"
    names = {"#marker": EXAM_IN_PROGRESS}
    values: dict[str, Any] = {":exam_id": exam_id}
    if event_id is not None:
        update += ", #event = :event_id"
        names["#event"] = EXAM_IN_PROGRESS_EVENT
        values[":event_id"] = event_id
    table(STUDENTS_TABLE_ENV).update_item(
        Key={"id": student_id},
        UpdateExpression=update,
        ExpressionAttributeNames=names,
        ExpressionAttributeValues=values,
    )


def _to_legacy(student_id: str) -> None:
    """Drop the event id of the marker, as markers written before #198 are."""
    table(STUDENTS_TABLE_ENV).update_item(
        Key={"id": student_id}, UpdateExpression=f"REMOVE {EXAM_IN_PROGRESS_EVENT}"
    )


def _list(user: User = EXAMINER) -> dict[str, dict[str, Any]]:
    response = student_handlers.list_students(api_event(user), None)
    assert response["statusCode"] == 200, response["body"]
    return {view["full_name"]: view for view in response_json(response)}


def _record_dynamodb_calls(monkeypatch: pytest.MonkeyPatch) -> list[tuple[str, str, str]]:
    """Record ``(operation, tables, index)`` of every DynamoDB call, in order."""
    calls: list[tuple[str, str, str]] = []
    original = BaseClient._make_api_call

    def recording(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        if self.meta.service_model.service_name == "dynamodb":
            tables = ",".join(sorted(dynamodb_tables_of(api_params)))
            calls.append((operation_name, tables, api_params.get("IndexName", "")))
        return original(self, operation_name, api_params)

    monkeypatch.setattr(BaseClient, "_make_api_call", recording)
    return calls


# --- domain -------------------------------------------------------------------------


def test_rn005_dates_format_br_pads_day_and_month() -> None:
    assert dates.format_br(date(2026, 9, 5)) == "05/09/2026"
    assert dates.format_br(date(2027, 12, 31)) == "31/12/2027"


def test_rn005_message_names_the_event_or_falls_back() -> None:
    assert in_progress_elsewhere_message(MARCH) == NAMED_MARCH
    assert in_progress_elsewhere_message(None) == MSG_IN_PROGRESS_ELSEWHERE


def test_rn005_view_is_null_without_marker_and_filled_with_one() -> None:
    marker = InProgressMarker("exam-1", MARCH.id)

    assert in_progress_view(None, None) is None
    assert in_progress_view(marker, MARCH) == {
        "exam_id": "exam-1",
        "event_id": MARCH.id,
        "event_name": "Exame março/2027",
        "event_date": "2027-03-01",
    }
    # Event not found: the student is still held; the event's fields, its id
    # included, are null.
    assert in_progress_view(marker, None) == {
        "exam_id": "exam-1",
        "event_id": None,
        "event_name": None,
        "event_date": None,
    }


def _exam(status: ExamStatus) -> Exam:
    return Exam(
        id=f"exam-{status}",
        event_id=MARCH.id,
        student_id="student-1",
        target_belt_id=belt_id("Cinza/Azul"),
        kind=ExamKind.BELT,
        status=status,
        decided_by_id=None,
        decided_at=None,
        notes=None,
        created_by=EXAMINER.sub,
        created_at=NOW,
    )


def test_rn005_count_in_progress_counts_only_undecided_exams() -> None:
    exams = [_exam(ExamStatus.IN_PROGRESS), _exam(ExamStatus.APPROVED), _exam(ExamStatus.FAILED)]

    assert count_in_progress([]) == 0
    assert count_in_progress(exams) == 1
    assert count_in_progress(exams + [_exam(ExamStatus.IN_PROGRESS)]) == 2


# --- the marker carries the event ------------------------------------------------------


def test_rn005_attendance_writes_the_event_with_the_marker_and_decision_removes_both(
    students: dict[str, Student],
) -> None:
    exam_id = _attend(MARCH.id, students["Ana"])
    stored = _student_item(students["Ana"].id)
    assert (stored[EXAM_IN_PROGRESS], stored[EXAM_IN_PROGRESS_EVENT]) == (exam_id, MARCH.id)

    _decide(MARCH.id, students["Ana"])

    stored = _student_item(students["Ana"].id)
    assert EXAM_IN_PROGRESS not in stored
    assert EXAM_IN_PROGRESS_EVENT not in stored


# --- the refused attendance names the event ----------------------------------------------


def test_rn005_free_student_is_confirmed_and_held_student_gets_the_event(
    students: dict[str, Student],
) -> None:
    assert _confirm(MARCH.id, students["Ana"])["statusCode"] == 201
    before = _student_item(students["Ana"].id)

    response = _confirm(JUNE.id, students["Ana"])

    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": NAMED_MARCH}
    assert exam_repo.get_exam(JUNE.id, students["Ana"].id) is None
    assert _student_item(students["Ana"].id) == before
    # Freed by the decision, the student is confirmed in the other event.
    _decide(MARCH.id, students["Ana"])
    assert _confirm(JUNE.id, students["Ana"])["statusCode"] == 201


def test_rn005_refusal_uses_the_current_name_of_the_event(students: dict[str, Student]) -> None:
    _attend(MARCH.id, students["Ana"])
    event_repo.save_event(replace(MARCH, name="Exame de março (turma A)"))

    response = _confirm(JUNE.id, students["Ana"])

    assert response_json(response)["message"] == (
        "O aluno já tem um exame em andamento no evento Exame de março (turma A) (01/03/2027)."
        " Decida esse exame ou remova a presença primeiro."
    )


def test_rn005_old_marker_is_resolved_from_the_students_exams(
    students: dict[str, Student],
) -> None:
    _attend(MARCH.id, students["Ana"])
    _to_legacy(students["Ana"].id)

    response = _confirm(JUNE.id, students["Ana"])

    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": NAMED_MARCH}


@pytest.mark.parametrize(
    "dangling",
    [
        "exame-de-marcador-antigo-sumiu",
        "exame-sumiu",
        "outro-exame-no-evento",
        "evento-sumiu",
    ],
)
def test_rn005_marker_to_missing_exam_or_event_falls_back_to_the_old_message(
    students: dict[str, Student], dangling: str
) -> None:
    ana = students["Ana"]
    if dangling == "exame-de-marcador-antigo-sumiu":
        _set_marker(ana.id, "exam-gone")
    elif dangling == "exame-sumiu":
        _set_marker(ana.id, "exam-gone", MARCH.id)
    elif dangling == "outro-exame-no-evento":
        _attend(MARCH.id, ana)
        _set_marker(ana.id, "exam-other", MARCH.id)
    else:
        # The exam stays; only the event is gone (deleted by hand: the route refuses it).
        _attend(MARCH.id, ana)
        table(EVENTS_TABLE_ENV).delete_item(Key={"id": MARCH.id})
    before = _student_item(ana.id)

    response = _confirm(JUNE.id, ana)

    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": MSG_IN_PROGRESS_ELSEWHERE}
    assert exam_repo.get_exam(JUNE.id, ana.id) is None
    assert _student_item(ana.id) == before


def test_rn005_refusal_rereads_the_exam_and_event_strongly(
    students: dict[str, Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    _attend(MARCH.id, students["Ana"])
    calls: list[dict[str, Any]] = []
    original = BaseClient._make_api_call

    def recording(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        if operation_name == "GetItem":
            calls.append(dict(api_params))
        return original(self, operation_name, api_params)

    monkeypatch.setattr(BaseClient, "_make_api_call", recording)

    _confirm(JUNE.id, students["Ana"])

    rereads = [
        call
        for call in calls
        if call["Key"] in ({"id": MARCH.id}, {"event_id": MARCH.id, "student_id": "student-ana"})
    ]
    assert len(rereads) == 2, rereads
    assert all(call.get("ConsistentRead") is True for call in rereads)


# --- GET /students carries exam_in_progress ------------------------------------------------


def test_rn005_list_carries_the_exam_in_progress_and_null(students: dict[str, Student]) -> None:
    exam_id = _attend(JUNE.id, students["Bia"])

    views = _list()

    assert views["Ana"]["exam_in_progress"] is None
    assert views["Bia"]["exam_in_progress"] == {
        "exam_id": exam_id,
        "event_id": JUNE.id,
        "event_name": JUNE.name,
        "event_date": "2027-06-19",
    }


def test_rn005_guardian_sees_the_field_only_on_own_students(
    students: dict[str, Student],
) -> None:
    ana = _attend(MARCH.id, students["Ana"])
    _attend(MARCH.id, students["Caio"])

    views = _list(GUARDIAN)

    # Caio belongs to the other guardian: not listed, as before.
    assert sorted(views) == ["Ana", "Bia"]
    assert views["Ana"]["exam_in_progress"]["exam_id"] == ana
    assert views["Bia"]["exam_in_progress"] is None


def test_rn005_field_only_in_the_list(students: dict[str, Student]) -> None:
    _attend(MARCH.id, students["Ana"])
    path = {"id": students["Ana"].id}

    for user in (EXAMINER, GUARDIAN):
        detail = student_handlers.get_student(api_event(user, path=path), None)
        assert detail["statusCode"] == 200, detail["body"]
        assert "exam_in_progress" not in response_json(detail)


def test_rn005_list_with_marker_to_missing_event_keeps_the_student_held(
    students: dict[str, Student],
) -> None:
    _set_marker(students["Ana"].id, "exam-gone", "event-gone")
    _set_marker(students["Bia"].id, "exam-gone")

    views = _list()

    assert views["Ana"]["exam_in_progress"] == {
        "exam_id": "exam-gone",
        "event_id": None,
        "event_name": None,
        "event_date": None,
    }
    assert views["Bia"]["exam_in_progress"] == {
        "exam_id": "exam-gone",
        "event_id": None,
        "event_name": None,
        "event_date": None,
    }


def test_rn005_list_reads_one_batch_of_events_and_no_index_for_new_markers(
    students: dict[str, Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    for name in ("Ana", "Bia", "Caio"):
        _attend(MARCH.id if name != "Bia" else JUNE.id, students[name])
    calls = _record_dynamodb_calls(monkeypatch)

    _list()

    counted = Counter(calls)
    events = os.environ["EVENTS_TABLE"]
    exams = os.environ["EXAMS_TABLE"]
    assert counted[("BatchGetItem", events, "")] == 1
    assert not [call for call in calls if call[1] == exams]
    assert not [call for call in calls if call[0] == "GetItem"]


def test_rn005_list_without_markers_reads_no_event(
    students: dict[str, Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    calls = _record_dynamodb_calls(monkeypatch)

    views = _list()

    assert all(view["exam_in_progress"] is None for view in views.values())
    assert not [call for call in calls if call[1] in (os.environ["EVENTS_TABLE"],)]


def test_rn005_list_reads_the_index_once_per_old_marker_only(
    students: dict[str, Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    ana = _attend(MARCH.id, students["Ana"])
    bia = _attend(JUNE.id, students["Bia"])
    _attend(MARCH.id, students["Caio"])
    _to_legacy(students["Ana"].id)
    _to_legacy(students["Bia"].id)
    calls = _record_dynamodb_calls(monkeypatch)

    views = _list()

    index_queries = [
        call for call in calls if call == ("Query", os.environ["EXAMS_TABLE"], "by_student")
    ]
    assert len(index_queries) == 2
    assert views["Ana"]["exam_in_progress"]["exam_id"] == ana
    assert views["Ana"]["exam_in_progress"]["event_id"] == MARCH.id
    assert views["Bia"]["exam_in_progress"]["exam_id"] == bia
    assert views["Bia"]["exam_in_progress"]["event_name"] == JUNE.name
    assert views["Caio"]["exam_in_progress"]["event_id"] == MARCH.id


def test_rn005_dangling_event_attribute_without_marker_is_ignored(
    students: dict[str, Student],
) -> None:
    """Only the exam id makes a marker: an event id left alone holds nobody."""
    table(STUDENTS_TABLE_ENV).update_item(
        Key={"id": students["Ana"].id},
        UpdateExpression="SET #event = :event_id",
        ExpressionAttributeNames={"#event": EXAM_IN_PROGRESS_EVENT},
        ExpressionAttributeValues={":event_id": MARCH.id},
    )

    assert _list()["Ana"]["exam_in_progress"] is None
    assert _confirm(JUNE.id, students["Ana"])["statusCode"] == 201
    stored = _student_item(students["Ana"].id)
    assert stored[EXAM_IN_PROGRESS_EVENT] == JUNE.id
