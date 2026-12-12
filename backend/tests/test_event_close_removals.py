"""Closing an event removing the attendances still in progress (RN016, RN020; #211).

Decision of 2026-12-02: ``POST /events/{id}/close`` with
``{"remove_attendance_of": [{"student_id", "exam_id"}, ...]}``, the exact list
of the exams in progress the examiner saw. One transaction closes the event
and removes each listed attendance as in RN020 (the exam deleted, the student
free again, the counters adjusted, the pending removal of its marks), all or
nothing; the marks go in one background run. Decided exams are not touched,
and the common closing (``PUT /events/{id}``) still refuses an event with
exams in progress (#198). Here: the body and the comparison of the lists
(domain), every effect, the refusals in order, who may close, old data, the
503/409 of the policy and the cleanup. The races are in
``test_event_close_removals_races.py``.
"""

import os
from dataclasses import replace
from datetime import date
from typing import Any

import pytest
from botocore.client import BaseClient
from botocore.exceptions import ClientError
from conftest import (
    EXAMINER,
    GUARDIAN,
    MASTER,
    CopyInvocations,
    DynamoStub,
    api_event,
    assert_service_busy,
    before_dynamodb_call,
    belt_id,
    dynamodb_snapshot,
    dynamodb_tables_of,
    leave_batch_unprocessed,
    make_student,
    response_json,
    throttle_dynamodb,
)

from domain import dates
from domain.eligibility import ExamKind
from domain.errors import ConflictError, ValidationError
from domain.event_closing import (
    MAX_ID_LENGTH,
    MAX_REMOVALS_ON_CLOSE,
    MSG_EVENT_ALREADY_CLOSED,
    MSG_IN_PROGRESS_LIST_CHANGED,
    MSG_REMOVALS_INVALID,
    MSG_REMOVALS_REPEATED,
    MSG_REMOVALS_REQUIRED,
    MSG_TOO_MANY_REMOVALS,
    AttendanceToRemove,
    closed_event,
    ensure_open_to_close,
    exams_to_remove,
    parse_removals,
)
from domain.events import MSG_EVENT_NOT_FOUND, MSG_EVENT_TRY_AGAIN, EventStatus, ExamEvent
from domain.exams import MSG_EXAM_NOT_FOUND, Exam, ExamStatus
from domain.requirements import Requirement, RequirementKind
from domain.settings import AcademySettings
from domain.students import Student
from domain.users import ADMIN_GROUP, User
from handlers import events as event_handlers
from handlers import exam_removal_cleanup as cleanup
from handlers import exams as exam_handlers
from handlers import students as student_handlers
from handlers.http import MAX_BODY_BYTES
from repository import answers as answer_repo
from repository import events as event_repo
from repository import requirements as requirement_repo
from repository import settings as settings_repo
from repository import students as student_repo
from repository.tables import (
    ANSWERS_TABLE_ENV,
    EVENTS_TABLE_ENV,
    EXAMS_TABLE_ENV,
    REQUIREMENTS_TABLE_ENV,
    STUDENTS_TABLE_ENV,
    table,
)

NOW = "2026-12-02T12:00:00+00:00"
TODAY = date(2026, 12, 2)
SENSEI = User(sub="sensei-1", email="sensei@example.com", groups=frozenset({ADMIN_GROUP}))
NO_GROUP = User(sub="user-9", email="sem-grupo@example.com", groups=frozenset())
EVENT = ExamEvent("event-a", "Exame março/2027", date(2027, 3, 20), EventStatus.OPEN, NOW, NOW)
OTHER_EVENT = ExamEvent(
    "event-b", "Exame setembro/2027", date(2027, 9, 25), EventStatus.OPEN, NOW, NOW
)
TARGET = belt_id("Cinza/Azul")
ITEMS = tuple(
    Requirement(
        f"t{index}", TARGET, RequirementKind.THEORY, "Vocabulário", f"Item {index}", None, index
    )
    for index in range(1, 4)
)
CLEANUP_FUNCTION = "test-exam-removal-cleanup"
ONE_IN_PROGRESS = (
    "Não é possível encerrar o evento com exames em andamento."
    " Decida ou remova a presença de 1 aluno primeiro."
)
TRY_AGAIN = "Outra alteração está em andamento. Tente de novo."
LIST_CHANGED = "A lista de alunos com exame em andamento mudou. Confira de novo antes de encerrar."


@pytest.fixture(autouse=True)
def _clock(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(dates, "today", lambda: TODAY)
    monkeypatch.setattr(dates, "utc_now_iso", lambda: NOW)
    monkeypatch.setenv(cleanup.ITEMS_PER_SECOND_ENV, "1000")


@pytest.fixture
def invocations(copy_invocations: CopyInvocations) -> CopyInvocations:
    """Every asynchronous ``Invoke``, caught (the cleanup is run by the tests themselves)."""
    return copy_invocations


@pytest.fixture
def students(seeded: None, invocations: CopyInvocations) -> list[Student]:
    """Two open events, the sensei, the items of Cinza/Azul and Ana, Bia and Caio (Cinza)."""
    settings_repo.save_settings(
        AcademySettings(
            academy_name="Associação Tomiyama de Judô",
            sensei_user_id=SENSEI.sub,
            certificate_city="Araraquara",
            updated_at=NOW,
        )
    )
    for exam_event in (EVENT, OTHER_EVENT):
        event_repo.create_event(exam_event)
    for item in ITEMS:
        requirement_repo.create_requirement(item)
    created = []
    for index, name in enumerate(("Ana", "Bia", "Caio"), start=1):
        student = replace(make_student(), id=f"student-{index}", full_name=name)
        student_repo.create_student(student)
        created.append(student)
    return created


# --- helpers ----------------------------------------------------------------------------


def _path(student: Student, event_id: str = EVENT.id) -> dict[str, str]:
    return {"id": event_id, "student_id": student.id}


def _attend(student: Student, event_id: str = EVENT.id) -> dict[str, Any]:
    response = exam_handlers.confirm_attendance(
        api_event(EXAMINER, path={"id": event_id}, body={"student_id": student.id}), None
    )
    assert response["statusCode"] == 201, response["body"]
    return response_json(response)


def _mark(student: Student, requirement_id: str) -> None:
    response = exam_handlers.mark_answer(
        api_event(
            EXAMINER,
            path={**_path(student), "requirement_id": requirement_id},
            body={"correct": True},
        ),
        None,
    )
    assert response["statusCode"] == 200, response["body"]


def _decide(student: Student) -> None:
    response = exam_handlers.decide_exam(
        api_event(SENSEI, path=_path(student), body={"result": "FAILED"}), None
    )
    assert response["statusCode"] == 200, response["body"]


def _listed(*exams: dict[str, Any]) -> list[dict[str, str]]:
    """The body's list for ``exams`` (as ``GET /events/{id}/exams`` shows them)."""
    return [{"student_id": exam["student_id"], "exam_id": exam["id"]} for exam in exams]


def _close(removals: Any, user: User | None = EXAMINER, event_id: str = EVENT.id) -> dict[str, Any]:
    return event_handlers.close_with_removals(
        api_event(user, path={"id": event_id}, body={"remove_attendance_of": removals}), None
    )


def _raw(env: str, key: dict[str, str]) -> dict[str, Any] | None:
    return table(env).get_item(Key=key, ConsistentRead=True).get("Item")


def _event_item(event_id: str = EVENT.id) -> dict[str, Any]:
    item = _raw(EVENTS_TABLE_ENV, {"id": event_id})
    assert item is not None
    return item


def _student_item(student: Student) -> dict[str, Any]:
    item = _raw(STUDENTS_TABLE_ENV, {"id": student.id})
    assert item is not None
    return item


def _exam_item(student: Student, event_id: str = EVENT.id) -> dict[str, Any] | None:
    return _raw(EXAMS_TABLE_ENV, {"event_id": event_id, "student_id": student.id})


def _answer_count(requirement_id: str) -> int:
    item = _raw(REQUIREMENTS_TABLE_ENV, {"id": requirement_id})
    assert item is not None
    return int(item.get("answer_count", 0))


def _pending() -> list[str]:
    return [removal.exam_id for removal in answer_repo.list_pending_removals()]


def _counters() -> tuple[int | None, int | None]:
    item = _event_item()

    def value(name: str) -> int | None:
        return int(item[name]) if name in item else None

    return value("exam_count"), value("exam_removals")


def _legacy_exam(student: Student, exam_id: str = "exam-legacy") -> None:
    """An exam in progress written by hand: no marker on the student, never counted."""
    table(EXAMS_TABLE_ENV).put_item(
        Item={
            "id": exam_id,
            "event_id": EVENT.id,
            "student_id": student.id,
            "target_belt_id": TARGET,
            "kind": "BELT",
            "status": "IN_PROGRESS",
            "created_by": EXAMINER.sub,
            "created_at": NOW,
        }
    )


# --- domain: the body -------------------------------------------------------------------


def _entry(student_id: Any = "student-1", exam_id: Any = "exam-1") -> dict[str, Any]:
    return {"student_id": student_id, "exam_id": exam_id}


def test_rn016_close_removing_messages() -> None:
    assert MSG_REMOVALS_REQUIRED == "Campo obrigatório: Presenças a remover"
    assert MSG_REMOVALS_INVALID == "Presenças a remover: valor inválido"
    assert MSG_REMOVALS_REPEATED == "Presenças a remover: aluno repetido"
    assert MSG_TOO_MANY_REMOVALS == (
        "Não é possível remover mais de 33 presenças ao encerrar o evento."
        " Decida ou remova a presença de alguns alunos primeiro."
    )
    assert MSG_EVENT_ALREADY_CLOSED == "O evento já está encerrado."
    assert MSG_IN_PROGRESS_LIST_CHANGED == LIST_CHANGED
    assert MSG_EVENT_TRY_AGAIN == TRY_AGAIN


@pytest.mark.parametrize("payload", [{}, {"remove_attendance_of": None}], ids=["absent", "null"])
def test_rn016_close_removing_field_is_required(payload: dict[str, Any]) -> None:
    with pytest.raises(ValidationError) as refused:
        parse_removals(payload)
    assert refused.value.message == MSG_REMOVALS_REQUIRED


@pytest.mark.parametrize("value", ["student-1", {"student_id": "x"}, 3, True, 1.5])
def test_rn016_close_removing_field_must_be_a_list(value: Any) -> None:
    with pytest.raises(ValidationError) as refused:
        parse_removals({"remove_attendance_of": value})
    assert refused.value.message == MSG_REMOVALS_INVALID


def test_rn016_close_removing_more_than_33_refused_before_the_items() -> None:
    # Even items that are not objects: the size is checked first.
    for items in ([_entry(f"s{i}", f"e{i}") for i in range(34)], ["x"] * 34):
        with pytest.raises(ValidationError) as refused:
            parse_removals({"remove_attendance_of": items})
        assert refused.value.message == MSG_TOO_MANY_REMOVALS


def test_rn016_close_removing_33_accepted_in_order() -> None:
    items = [_entry(f"s{i}", f"e{i}") for i in range(33)]

    parsed = parse_removals({"remove_attendance_of": items})

    assert parsed == [AttendanceToRemove(f"s{i}", f"e{i}") for i in range(33)]


def test_rn016_close_removing_empty_list_accepted() -> None:
    assert parse_removals({"remove_attendance_of": []}) == []


def test_rn016_close_removing_extra_fields_ignored() -> None:
    payload = {
        "remove_attendance_of": [{**_entry(), "student_name": "Ana", "marked_count": 3}],
        "status": "OPEN",
    }

    assert parse_removals(payload) == [AttendanceToRemove("student-1", "exam-1")]


@pytest.mark.parametrize(
    "item",
    [
        "student-1",
        ["student-1", "exam-1"],
        None,
        7,
        {"exam_id": "exam-1"},
        {"student_id": "student-1"},
        _entry(student_id=None),
        _entry(exam_id=None),
        _entry(student_id=1),
        _entry(exam_id=["exam-1"]),
        _entry(student_id=""),
        _entry(exam_id=""),
        _entry(student_id="   "),
        _entry(exam_id="\t"),
        _entry(student_id="s" * (MAX_ID_LENGTH + 1)),
        _entry(exam_id="e" * (MAX_ID_LENGTH + 1)),
    ],
    ids=[
        "text",
        "list",
        "null",
        "number",
        "no student",
        "no exam",
        "student null",
        "exam null",
        "student number",
        "exam list",
        "student empty",
        "exam empty",
        "student blank",
        "exam blank",
        "student 65",
        "exam 65",
    ],
)
def test_rn016_close_removing_invalid_item(item: Any) -> None:
    with pytest.raises(ValidationError) as refused:
        parse_removals({"remove_attendance_of": [_entry("other", "other-exam"), item]})
    assert refused.value.message == MSG_REMOVALS_INVALID


def test_rn016_close_removing_ids_of_64_characters_accepted_as_sent() -> None:
    student_id, exam_id = "s" * MAX_ID_LENGTH, " e" + "x" * (MAX_ID_LENGTH - 2)

    parsed = parse_removals({"remove_attendance_of": [_entry(student_id, exam_id)]})

    assert MAX_ID_LENGTH == 64
    # Compared exactly with the stored id: not trimmed.
    assert parsed == [AttendanceToRemove(student_id, exam_id)]


def test_rn016_close_removing_repeated_student() -> None:
    items = [_entry("student-1", "exam-1"), _entry("student-2", "exam-2"), _entry("student-1")]

    with pytest.raises(ValidationError) as refused:
        parse_removals({"remove_attendance_of": items})

    assert refused.value.message == MSG_REMOVALS_REPEATED


def test_rn016_close_removing_invalid_item_comes_before_the_repetition() -> None:
    items = [_entry("student-1"), _entry("student-1"), _entry(exam_id="")]

    with pytest.raises(ValidationError) as refused:
        parse_removals({"remove_attendance_of": items})

    assert refused.value.message == MSG_REMOVALS_INVALID


def test_rn016_max_removals_fits_one_transaction() -> None:
    """The event's update plus 3 items per attendance: one TransactWriteItems takes 100."""
    assert MAX_REMOVALS_ON_CLOSE == 33
    assert 1 + 3 * MAX_REMOVALS_ON_CLOSE <= 100 < 1 + 3 * (MAX_REMOVALS_ON_CLOSE + 1)


# --- domain: the event and the list -----------------------------------------------------


def _exam(student_id: str, status: ExamStatus = ExamStatus.IN_PROGRESS) -> Exam:
    return Exam(
        id=f"exam-of-{student_id}",
        event_id=EVENT.id,
        student_id=student_id,
        target_belt_id=TARGET,
        kind=ExamKind.BELT,
        status=status,
        decided_by_id=None,
        decided_at=None,
        notes=None,
        created_by=EXAMINER.sub,
        created_at=NOW,
    )


def _asked(*exams: Exam) -> list[AttendanceToRemove]:
    return [AttendanceToRemove(exam.student_id, exam.id) for exam in exams]


def test_rn016_close_removing_only_an_open_event() -> None:
    ensure_open_to_close(EVENT)
    with pytest.raises(ConflictError) as refused:
        ensure_open_to_close(replace(EVENT, status=EventStatus.CLOSED))
    assert refused.value.message == MSG_EVENT_ALREADY_CLOSED


def test_rn016_close_removing_exact_list_returns_the_exams_in_its_order() -> None:
    ana, bia = _exam("student-1"), _exam("student-2")

    assert exams_to_remove([ana, bia], _asked(bia, ana)) == [bia, ana]


def test_rn016_close_removing_decided_exams_are_ignored() -> None:
    ana = _exam("student-1")
    decided = [_exam("student-2", ExamStatus.APPROVED), _exam("student-3", ExamStatus.FAILED)]

    assert exams_to_remove([*decided, ana], _asked(ana)) == [ana]
    assert exams_to_remove(decided, []) == []


def test_rn016_close_removing_without_exams_and_empty_list() -> None:
    assert exams_to_remove([], []) == []


@pytest.mark.parametrize(
    "requested",
    [
        # An exam in progress left out of the list.
        [AttendanceToRemove("student-1", "exam-of-student-1")],
        [],
        # A student of the list without an exam in this event.
        [
            AttendanceToRemove("student-1", "exam-of-student-1"),
            AttendanceToRemove("student-2", "exam-of-student-2"),
            AttendanceToRemove("student-9", "exam-of-student-9"),
        ],
        # A student of the list whose exam was decided.
        [
            AttendanceToRemove("student-1", "exam-of-student-1"),
            AttendanceToRemove("student-2", "exam-of-student-2"),
            AttendanceToRemove("student-3", "exam-of-student-3"),
        ],
        # Another exam's id (removed and confirmed again).
        [
            AttendanceToRemove("student-1", "exam-of-student-1"),
            AttendanceToRemove("student-2", "exam-older"),
        ],
        # Ids crossed between the students.
        [
            AttendanceToRemove("student-1", "exam-of-student-2"),
            AttendanceToRemove("student-2", "exam-of-student-1"),
        ],
    ],
    ids=["left out", "empty", "no exam", "decided", "other exam id", "crossed"],
)
def test_rn016_close_removing_list_that_differs_is_409(
    requested: list[AttendanceToRemove],
) -> None:
    exams = [_exam("student-1"), _exam("student-2"), _exam("student-3", ExamStatus.APPROVED)]

    with pytest.raises(ConflictError) as refused:
        exams_to_remove(exams, requested)

    assert refused.value.message == LIST_CHANGED


@pytest.mark.parametrize("has_exams", [False, True])
def test_rn016_close_removing_closed_event_keeps_the_rest(has_exams: bool) -> None:
    later = "2026-12-03T08:00:00+00:00"

    closed = closed_event(replace(EVENT, profile_id="profile-1"), later, has_exams=has_exams)

    assert closed == replace(
        EVENT,
        profile_id="profile-1",
        status=EventStatus.CLOSED,
        updated_at=later,
        has_exams=has_exams,
    )


# --- the closing and its effects ---------------------------------------------------------


def test_rn020_close_removing_frees_the_students_and_closes(
    students: list[Student], invocations: CopyInvocations
) -> None:
    ana, bia, caio = students
    ana_exam, bia_exam = _attend(ana), _attend(bia)
    _attend(caio)
    _decide(caio)
    for item in ITEMS[:2]:
        _mark(ana, item.id)
    _mark(bia, ITEMS[0].id)
    caio_exam = _exam_item(caio)

    response = _close(_listed(ana_exam, bia_exam))

    assert response["statusCode"] == 200, response["body"]
    assert response_json(response) == {
        # Caio's decided exam is still there (#144, step 4d-1).
        "event": {**EVENT.to_dict(), "status": "CLOSED", "updated_at": NOW, "has_exams": True},
        "removed_count": 2,
    }
    # The exams are gone; the decided one is untouched.
    assert _exam_item(ana) is None
    assert _exam_item(bia) is None
    assert _exam_item(caio) == caio_exam
    # The students are free (RN005) and their counters discounted once.
    for student in (ana, bia):
        stored = _student_item(student)
        assert "exam_in_progress_id" not in stored
        assert "exam_in_progress_event_id" not in stored
        assert int(stored["exam_count"]) == 0
    assert int(_student_item(caio)["exam_count"]) == 1
    # The event: closed, 3 - 2 exams, 2 removals more; the name is the same.
    stored_event = _event_item()
    assert stored_event["status"] == "CLOSED"
    assert stored_event["name"] == EVENT.name
    assert stored_event["updated_at"] == NOW
    assert _counters() == (1, 2)
    # One pending removal per exam and one cleanup run with both.
    assert sorted(_pending()) == sorted([ana_exam["id"], bia_exam["id"]])
    assert invocations.calls == [
        {
            "FunctionName": CLEANUP_FUNCTION,
            "InvocationType": "Event",
            "Payload": {"exam_ids": [ana_exam["id"], bia_exam["id"]]},
        }
    ]
    pending = answer_repo.list_pending_removals()
    assert {removal.exam_id: removal.removed_by for removal in pending} == {
        ana_exam["id"]: EXAMINER.sub,
        bia_exam["id"]: EXAMINER.sub,
    }


def test_rn020_close_removing_cleanup_deletes_every_mark(
    students: list[Student], invocations: CopyInvocations
) -> None:
    ana, bia, caio = students
    ana_exam, bia_exam = _attend(ana), _attend(bia)
    _attend(caio)
    for item in ITEMS:
        _mark(ana, item.id)
    _mark(bia, ITEMS[0].id)
    _mark(caio, ITEMS[1].id)
    _decide(caio)
    assert [_answer_count(item.id) for item in ITEMS] == [2, 2, 1]

    assert _close(_listed(ana_exam, bia_exam))["statusCode"] == 200
    outcome = cleanup.handler(invocations.calls[-1]["Payload"], None)

    assert outcome["outcome"] == "DONE"
    assert (outcome["exams"], outcome["discarded"]) == (2, 4)
    assert answer_repo.list_answer_ids(ana_exam["id"]) == []
    assert answer_repo.list_answer_ids(bia_exam["id"]) == []
    assert _pending() == []
    # Caio's mark (decided exam) is kept and still counted.
    assert [_answer_count(item.id) for item in ITEMS] == [0, 1, 0]


def test_rn020_close_removing_students_may_attend_elsewhere(students: list[Student]) -> None:
    ana = students[0]
    exam = _attend(ana)

    assert _close(_listed(exam))["statusCode"] == 200

    elsewhere = _attend(ana, OTHER_EVENT.id)
    assert elsewhere["event_id"] == OTHER_EVENT.id
    # The closed event itself refuses the attendance (RN016).
    refused = exam_handlers.confirm_attendance(
        api_event(EXAMINER, path={"id": EVENT.id}, body={"student_id": students[1].id}), None
    )
    assert refused["statusCode"] == 400
    assert response_json(refused) == {"message": "Evento encerrado"}


def test_rn020_close_removing_the_only_exams_lets_the_event_be_deleted(
    students: list[Student],
) -> None:
    exams = [_attend(student) for student in students[:2]]

    assert _close(_listed(*exams))["statusCode"] == 200

    assert _counters() == (0, 2)
    deleted = event_handlers.delete_event(api_event(EXAMINER, path={"id": EVENT.id}), None)
    assert deleted == {"statusCode": 204}


def test_rn020_close_removing_lists_and_sheets_show_the_exams_gone(
    students: list[Student],
) -> None:
    ana, bia, _ = students
    exams = [_attend(ana), _attend(bia)]

    assert _close(_listed(*exams))["statusCode"] == 200

    listed = exam_handlers.list_event_exams(api_event(EXAMINER, path={"id": EVENT.id}), None)
    assert response_json(listed) == []
    sheet = exam_handlers.get_exam_sheet(api_event(EXAMINER, path=_path(ana)), None)
    assert sheet["statusCode"] == 404
    assert response_json(sheet) == {"message": MSG_EXAM_NOT_FOUND}
    views = response_json(student_handlers.list_students(api_event(EXAMINER), None))
    assert {view["id"]: view["exam_in_progress"] for view in views}[ana.id] is None


def _transactions(monkeypatch: pytest.MonkeyPatch) -> list[dict[str, Any]]:
    """Record every ``TransactWriteItems`` (they still reach moto)."""
    calls: list[dict[str, Any]] = []
    original = BaseClient._make_api_call

    def patched(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        if operation_name == "TransactWriteItems":
            calls.append(api_params)
        return original(self, operation_name, api_params)

    monkeypatch.setattr(BaseClient, "_make_api_call", patched)
    return calls


def test_rn016_close_removing_33_in_one_transaction_of_100_items(
    seeded: None, invocations: CopyInvocations, monkeypatch: pytest.MonkeyPatch
) -> None:
    event_repo.create_event(EVENT)
    many = []
    for index in range(MAX_REMOVALS_ON_CLOSE):
        student = replace(make_student(), id=f"student-{index:02d}", full_name=f"Aluno {index:02d}")
        student_repo.create_student(student)
        many.append(_attend(student))
    calls = _transactions(monkeypatch)

    response = _close(_listed(*many))

    assert response["statusCode"] == 200, response["body"]
    assert response_json(response)["removed_count"] == 33
    assert len(calls) == 1
    assert len(calls[0]["TransactItems"]) == 100
    assert _counters() == (0, 33)
    assert _event_item()["status"] == "CLOSED"
    remaining = exam_handlers.list_event_exams(api_event(EXAMINER, path={"id": EVENT.id}), None)
    assert response_json(remaining) == []
    assert len(_pending()) == 33
    assert [call["Payload"] for call in invocations.calls] == [
        {"exam_ids": [exam["id"] for exam in many]}
    ]


def test_rn016_close_removing_the_event_item_is_written_once_without_the_name(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    exams = [_attend(student) for student in students[:2]]
    calls = _transactions(monkeypatch)

    assert _close(_listed(*exams))["statusCode"] == 200

    items = calls[0]["TransactItems"]
    events_table = os.environ[EVENTS_TABLE_ENV]
    events = [item for item in items if item.get("Update", {}).get("TableName") == events_table]
    assert len(events) == 1
    update = events[0]["Update"]
    assert "name" not in update["UpdateExpression"]
    assert "#status = :closed" in update["UpdateExpression"]
    assert "#status = :open" in update["ConditionExpression"]
    # 1 event + 2 x (exam, pending removal, student), each item once.
    assert len(items) == 7
    targets = []
    for item in items:
        (kind, body), *_ = item.items()
        key = body["Item"] if kind == "Put" else body["Key"]
        targets.append((body["TableName"], repr(sorted((name, repr(key[name])) for name in key))))
    assert len(set(targets)) == len(targets)
    assert [next(iter(item)) for item in items] == [
        "Update",
        *(["Delete", "Put", "Update"] * 2),
    ]


def test_rn016_close_removing_empty_list_closes_without_exams_in_progress(
    students: list[Student], invocations: CopyInvocations
) -> None:
    ana = students[0]
    _attend(ana)
    _decide(ana)

    response = _close([])

    assert response["statusCode"] == 200, response["body"]
    assert response_json(response) == {
        # Ana's decided exam is still there (#144, step 4d-1).
        "event": {**EVENT.to_dict(), "status": "CLOSED", "updated_at": NOW, "has_exams": True},
        "removed_count": 0,
    }
    assert _event_item()["status"] == "CLOSED"
    # Nothing removed: the counters stay, no cleanup.
    assert _counters() == (1, None)
    assert _exam_item(ana)["status"] == "FAILED"
    assert invocations.calls == []
    assert _pending() == []


def test_rn016_close_removing_empty_list_of_an_event_without_exams(
    students: list[Student], invocations: CopyInvocations
) -> None:
    response = _close([])

    assert response["statusCode"] == 200, response["body"]
    assert response_json(response)["removed_count"] == 0
    assert _event_item()["status"] == "CLOSED"
    assert _counters() == (None, None)
    assert invocations.calls == []


def test_rn016_close_removing_empty_list_with_an_exam_in_progress_is_409(
    students: list[Student], invocations: CopyInvocations
) -> None:
    _attend(students[0])
    before = dynamodb_snapshot()

    response = _close([])

    assert response["statusCode"] == 409
    assert response_json(response) == {"message": LIST_CHANGED}
    assert dynamodb_snapshot() == before
    assert invocations.calls == []


@pytest.mark.parametrize("user", [EXAMINER, MASTER, SENSEI], ids=["examiner", "master", "sensei"])
def test_rn016_close_removing_any_examiner(students: list[Student], user: User) -> None:
    exam = _attend(students[0])

    response = _close(_listed(exam), user=user)

    assert response["statusCode"] == 200, response["body"]
    assert _event_item()["status"] == "CLOSED"


def test_rn016_close_removing_common_closing_still_refuses(students: list[Student]) -> None:
    """The ``PUT`` is unchanged (decision of 2026-12-02): only this route removes."""
    exam = _attend(students[0])
    before = dynamodb_snapshot()

    refused = event_handlers.update_event(
        api_event(EXAMINER, path={"id": EVENT.id}, body={"name": EVENT.name, "status": "CLOSED"}),
        None,
    )

    assert refused["statusCode"] == 409
    assert response_json(refused) == {"message": ONE_IN_PROGRESS}
    assert dynamodb_snapshot() == before
    assert _close(_listed(exam))["statusCode"] == 200


# --- refusals, in order -----------------------------------------------------------------


def test_rn016_close_removing_without_login_is_401(students: list[Student]) -> None:
    response = _close([], user=None)

    assert response["statusCode"] == 401
    assert response_json(response) == {"message": "Faça login para continuar"}


@pytest.mark.parametrize("user", [GUARDIAN, NO_GROUP], ids=["guardian", "no group"])
def test_rn016_close_removing_not_examiner_is_403_and_writes_nothing(
    students: list[Student], invocations: CopyInvocations, user: User
) -> None:
    exam = _attend(students[0])
    before = dynamodb_snapshot()

    responses = [
        _close(_listed(exam), user=user),
        # Before the event id, invalid or missing, and the body.
        _close("x", user=user, event_id=""),
        _close(_listed(exam), user=user, event_id="nao-existe"),
    ]

    for response in responses:
        assert response["statusCode"] == 403
        assert response_json(response) == {"message": "Esta área é dos examinadores"}
    assert dynamodb_snapshot() == before
    assert invocations.calls == []


@pytest.mark.parametrize(
    "event_id", ["", "x" * 1025, "é" * 513, "nao-existe"], ids=["empty", "long", "utf8", "missing"]
)
def test_rn016_close_removing_invalid_or_missing_event_is_404_before_the_body(
    students: list[Student], event_id: str
) -> None:
    response = _close("não é lista", event_id=event_id)

    assert response["statusCode"] == 404
    assert response_json(response) == {"message": MSG_EVENT_NOT_FOUND}


def test_rn016_close_removing_body_too_large_is_413(students: list[Student]) -> None:
    request = api_event(EXAMINER, path={"id": EVENT.id})
    request["body"] = "x" * (MAX_BODY_BYTES + 1)

    response = event_handlers.close_with_removals(request, None)

    assert response["statusCode"] == 413
    assert response_json(response) == {"message": "Corpo da requisição grande demais"}


@pytest.mark.parametrize("body", [None, "[]", "null", '"texto"', "{"], ids=str)
def test_rn016_close_removing_body_not_an_object_is_400(
    students: list[Student], body: str | None
) -> None:
    request = api_event(EXAMINER, path={"id": EVENT.id})
    request["body"] = body

    response = event_handlers.close_with_removals(request, None)

    assert response["statusCode"] == 400
    assert response_json(response) == {
        "message": "Corpo da requisição inválido: envie um objeto JSON"
    }


@pytest.mark.parametrize(
    ("removals", "message"),
    [
        (None, MSG_REMOVALS_REQUIRED),
        ("student-1", MSG_REMOVALS_INVALID),
        ([_entry(f"s{i}", f"e{i}") for i in range(34)], MSG_TOO_MANY_REMOVALS),
        ([{"student_id": "student-1"}], MSG_REMOVALS_INVALID),
        ([_entry("student-1", "e1"), _entry("student-1", "e2")], MSG_REMOVALS_REPEATED),
    ],
    ids=["null", "not a list", "34", "no exam id", "repeated"],
)
def test_rn016_close_removing_invalid_list_is_400_and_writes_nothing(
    students: list[Student], invocations: CopyInvocations, removals: Any, message: str
) -> None:
    _attend(students[0])
    before = dynamodb_snapshot()

    response = _close(removals)

    assert response["statusCode"] == 400
    assert response_json(response) == {"message": message}
    assert dynamodb_snapshot() == before
    assert invocations.calls == []


def test_rn016_close_removing_missing_field_is_400(students: list[Student]) -> None:
    response = event_handlers.close_with_removals(
        api_event(EXAMINER, path={"id": EVENT.id}, body={"remove": []}), None
    )

    assert response["statusCode"] == 400
    assert response_json(response) == {"message": MSG_REMOVALS_REQUIRED}


def test_rn016_close_removing_invalid_body_comes_before_the_closed_event(
    students: list[Student],
) -> None:
    assert _close([])["statusCode"] == 200

    response = _close("x")

    assert response["statusCode"] == 400
    assert response_json(response) == {"message": MSG_REMOVALS_INVALID}


@pytest.mark.parametrize("listed", [False, True], ids=["empty list", "the old exam listed"])
def test_rn016_close_removing_closed_event_is_409_and_writes_nothing(
    students: list[Student], invocations: CopyInvocations, listed: bool
) -> None:
    """Already closed (here by hand, with an exam left from before #198): never removes."""
    exam = _attend(students[0])
    table(EVENTS_TABLE_ENV).update_item(
        Key={"id": EVENT.id},
        UpdateExpression="SET #status = :closed",
        ExpressionAttributeNames={"#status": "status"},
        ExpressionAttributeValues={":closed": "CLOSED"},
    )
    before = dynamodb_snapshot()

    response = _close(_listed(exam) if listed else [])

    assert response["statusCode"] == 409
    assert response_json(response) == {"message": MSG_EVENT_ALREADY_CLOSED}
    assert dynamodb_snapshot() == before
    assert invocations.calls == []


def test_rn016_close_removing_list_mismatches_are_409_and_write_nothing(
    students: list[Student], invocations: CopyInvocations
) -> None:
    ana, bia, caio = students
    ana_exam, bia_exam, caio_exam = _attend(ana), _attend(bia), _attend(caio)
    _decide(caio)
    before = dynamodb_snapshot()

    cases = [
        _listed(ana_exam),  # Bia left out
        _listed(ana_exam, bia_exam, caio_exam),  # Caio decided
        [*_listed(ana_exam, bia_exam), {"student_id": "student-9", "exam_id": "x"}],  # no exam
        [*_listed(ana_exam), {"student_id": bia.id, "exam_id": ana_exam["id"]}],  # other id
    ]

    for removals in cases:
        response = _close(removals)
        assert response["statusCode"] == 409, removals
        assert response_json(response) == {"message": LIST_CHANGED}
    assert dynamodb_snapshot() == before
    assert invocations.calls == []
    assert _close(_listed(ana_exam, bia_exam))["statusCode"] == 200


def test_rn016_close_removing_student_of_another_event_is_409(students: list[Student]) -> None:
    ana, bia, _ = students
    ana_exam = _attend(ana)
    elsewhere = _attend(bia, OTHER_EVENT.id)

    response = _close([*_listed(ana_exam), *_listed(elsewhere)])

    assert response["statusCode"] == 409
    assert response_json(response) == {"message": LIST_CHANGED}
    assert _exam_item(bia, OTHER_EVENT.id) is not None
    assert _event_item()["status"] == "OPEN"


# --- old data -----------------------------------------------------------------------------


def test_rn020_close_removing_old_exam_never_makes_counters_negative(
    students: list[Student], invocations: CopyInvocations, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An exam written by hand: no marker, not counted in the event nor in the student."""
    ana = students[0]
    _legacy_exam(ana)
    calls = _transactions(monkeypatch)

    response = _close([{"student_id": ana.id, "exam_id": "exam-legacy"}])

    assert response["statusCode"] == 200, response["body"]
    assert _exam_item(ana) is None
    assert _counters() == (0, 1)
    assert "exam_count" not in _student_item(ana)
    # Nothing to change in the student: only the event, the exam and the pending removal.
    assert len(calls[0]["TransactItems"]) == 3
    assert _pending() == ["exam-legacy"]


def test_rn020_close_removing_counter_below_the_removals_stops_at_zero(
    students: list[Student],
) -> None:
    """One exam counted and one written by hand: ``exam_count`` 1, two removed, never -1."""
    ana, bia, _ = students
    ana_exam = _attend(ana)
    _legacy_exam(bia)
    assert _counters() == (1, None)

    response = _close([*_listed(ana_exam), {"student_id": bia.id, "exam_id": "exam-legacy"}])

    assert response["statusCode"] == 200, response["body"]
    assert _counters() == (0, 2)
    assert int(_student_item(ana)["exam_count"]) == 0
    assert "exam_count" not in _student_item(bia)


def test_rn020_close_removing_marker_of_another_exam_is_kept(students: list[Student]) -> None:
    """Old exam without marker in the event; the student's marker is of an exam elsewhere."""
    ana = students[0]
    _legacy_exam(ana)
    elsewhere = _attend(ana, OTHER_EVENT.id)

    response = _close([{"student_id": ana.id, "exam_id": "exam-legacy"}])

    assert response["statusCode"] == 200, response["body"]
    stored = _student_item(ana)
    assert stored["exam_in_progress_id"] == elsewhere["id"]
    assert stored["exam_in_progress_event_id"] == OTHER_EVENT.id
    # As in the removal of one attendance ("Dados antigos" in the README): the
    # counter, above zero, is discounted for the old exam it never counted, and
    # stays one below the real number; never negative.
    assert int(stored["exam_count"]) == 0


# --- capacity and conflicts (nothing written) ---------------------------------------------


@pytest.mark.parametrize(
    ("operation", "env"),
    [
        ("GetItem", EVENTS_TABLE_ENV),
        ("Query", EXAMS_TABLE_ENV),
        ("BatchGetItem", STUDENTS_TABLE_ENV),
        ("TransactWriteItems", EXAMS_TABLE_ENV),
    ],
    ids=["event", "exams", "students", "transaction"],
)
def test_rn016_close_removing_throttled_call_is_503_and_writes_nothing(
    students: list[Student],
    invocations: CopyInvocations,
    monkeypatch: pytest.MonkeyPatch,
    operation: str,
    env: str,
) -> None:
    exam = _attend(students[0])
    before = dynamodb_snapshot()
    stub = throttle_dynamodb(monkeypatch, operation, env)

    response = _close(_listed(exam))

    stub.active = False
    assert_service_busy(response, stub)
    assert len(stub.calls) == 1  # botocore already retried the whole request
    assert dynamodb_snapshot() == before
    assert invocations.calls == []


def test_rn016_close_removing_unprocessed_students_are_503(
    students: list[Student], invocations: CopyInvocations, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("time.sleep", lambda _: None)
    exam = _attend(students[0])
    before = dynamodb_snapshot()
    stub = leave_batch_unprocessed(monkeypatch, STUDENTS_TABLE_ENV, times=None)

    response = _close(_listed(exam))

    stub.active = False
    assert_service_busy(response, stub)
    # The retries of the unprocessed keys stay strongly consistent.
    assert all(
        call["RequestItems"]["test-students"].get("ConsistentRead") is True for call in stub.calls
    )
    assert dynamodb_snapshot() == before
    assert invocations.calls == []


@pytest.mark.parametrize("reason", ["ThrottlingError", "ProvisionedThroughputExceeded"])
def test_rn016_close_removing_throttled_inside_the_transaction_is_retried_then_503(
    students: list[Student],
    invocations: CopyInvocations,
    monkeypatch: pytest.MonkeyPatch,
    reason: str,
) -> None:
    exam = _attend(students[0])
    before = dynamodb_snapshot()
    monkeypatch.setattr("repository.exams.time.sleep", lambda _: None)
    stub = throttle_dynamodb(
        monkeypatch, "TransactWriteItems", EXAMS_TABLE_ENV, cancellation_reason=reason
    )

    response = _close(_listed(exam))

    stub.active = False
    assert_service_busy(response, stub)
    assert len(stub.calls) == 4
    assert dynamodb_snapshot() == before
    assert invocations.calls == []


def _closing_transaction(api_params: dict[str, Any]) -> bool:
    return any(
        ":closed" in entry.get("Update", {}).get("ExpressionAttributeValues", {})
        and entry["Update"]["TableName"] == os.environ[EVENTS_TABLE_ENV]
        for entry in api_params.get("TransactItems", [])
    )


def _conflicting_closings(monkeypatch: pytest.MonkeyPatch, times: int | None) -> DynamoStub:
    """Cancel the closing transaction ``times`` times (None: always), the event item held."""
    stub = DynamoStub(max_calls=10)
    original = BaseClient._make_api_call

    def patched(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        if (
            operation_name == "TransactWriteItems"
            and os.environ[EVENTS_TABLE_ENV] in dynamodb_tables_of(api_params)
            and _closing_transaction(api_params)
            and (times is None or len(stub.calls) < times)
        ):
            stub.answer(api_params)
            # Only the event's update is held (a marking's check on the event, say).
            reasons = [{"Code": "None"} for _ in api_params["TransactItems"]]
            reasons[0] = {"Code": "TransactionConflict"}
            raise ClientError(
                {
                    "Error": {"Code": "TransactionCanceledException", "Message": "conflict"},
                    "CancellationReasons": reasons,
                },
                operation_name,
            )
        return original(self, operation_name, api_params)

    monkeypatch.setattr(BaseClient, "_make_api_call", patched)
    return stub


def test_rn016_close_removing_persistent_conflict_is_409_and_writes_nothing(
    students: list[Student], invocations: CopyInvocations, monkeypatch: pytest.MonkeyPatch
) -> None:
    exam = _attend(students[0])
    before = dynamodb_snapshot()
    monkeypatch.setattr("repository.exams.time.sleep", lambda _: None)
    stub = _conflicting_closings(monkeypatch, None)

    response = _close(_listed(exam))

    assert len(stub.calls) == 4
    assert response["statusCode"] == 409
    assert response_json(response) == {"message": TRY_AGAIN}
    assert dynamodb_snapshot() == before
    assert invocations.calls == []


def test_rn016_close_removing_passing_conflict_is_retried(
    students: list[Student], invocations: CopyInvocations, monkeypatch: pytest.MonkeyPatch
) -> None:
    exam = _attend(students[0])
    waits: list[float] = []
    monkeypatch.setattr("repository.exams.time.sleep", waits.append)
    stub = _conflicting_closings(monkeypatch, 2)

    response = _close(_listed(exam))

    assert len(stub.calls) == 2
    assert response["statusCode"] == 200, response["body"]
    assert len(waits) == 2 and waits[0] < waits[1]  # growing waits
    assert _counters() == (0, 1)
    assert len(invocations.calls) == 1


def test_rn016_close_removing_throttled_reread_after_a_refusal_is_503(
    students: list[Student], invocations: CopyInvocations, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An attendance lands just before the closing's write; the re-read is then throttled."""
    ana, bia, _ = students
    exam = _attend(ana)
    stub = throttle_dynamodb(monkeypatch, "GetItem", EVENTS_TABLE_ENV, active=False)

    def attend_then_throttle() -> None:
        stub.active = False
        _attend(bia)
        stub.active = True

    triggered = before_dynamodb_call(
        monkeypatch, "TransactWriteItems", ANSWERS_TABLE_ENV, attend_then_throttle
    )
    response = _close(_listed(exam))

    stub.active = False
    assert triggered
    assert_service_busy(response, stub)
    assert _event_item()["status"] == "OPEN"
    assert _exam_item(ana)["status"] == "IN_PROGRESS"
    assert _counters() == (2, None)
    assert _pending() == []
    assert invocations.calls == []


# --- the cleanup ---------------------------------------------------------------------------


def test_rn020_close_removing_cleanup_that_cannot_start_still_answers_200(
    students: list[Student], invocations: CopyInvocations
) -> None:
    ana, bia, _ = students
    exams = [_attend(ana), _attend(bia)]
    _mark(ana, ITEMS[0].id)
    invocations.error_code = "ServiceException"

    response = _close(_listed(*exams))

    assert response["statusCode"] == 200, response["body"]
    assert _event_item()["status"] == "CLOSED"
    # The pending removals stay: a run started by hand (or by a later removal) finishes them.
    assert sorted(_pending()) == sorted(exam["id"] for exam in exams)
    assert _answer_count(ITEMS[0].id) == 1
    outcome = cleanup.clean_removed_exams(
        None, now_iso=NOW, items_per_second=1000, sleep=lambda _: None
    )
    assert (outcome["exams"], outcome["discarded"]) == (2, 1)
    assert _answer_count(ITEMS[0].id) == 0
    assert _pending() == []
