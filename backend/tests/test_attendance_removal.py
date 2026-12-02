"""Removal of an attendance confirmed by mistake (RN020, decision of 2026-11-30, #199).

``DELETE /events/{id}/exams/{student_id}``, no body, 204. Any examiner; only an
exam in progress (RN010), with or without marks, in an open or (since #210,
decision of 2026-12-02) a closed event; the closed event is covered in
``test_attendance_removal_closed_event.py``. One
transaction deletes the exam, frees the student (the marker and its event,
``exam_count`` - 1), adjusts the event (``exam_count`` - 1, ``exam_removals``
+ 1) and records the exam's pending removal; the marks and their
``answer_count`` go in the background (``handlers.exam_removal_cleanup``),
started by the route. Here: who and when, the refusals in order, every effect
on the student, the event and the counters, and the 503/409 of the policy.
The races are in ``test_attendance_removal_races.py``.
"""

import os
from dataclasses import replace
from datetime import date
from typing import Any

import pytest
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
    make_student,
    response_json,
    throttle_dynamodb,
)

from domain import dates
from domain import requirement_profiles as profile_rules
from domain.eligibility import ExamKind
from domain.errors import ConflictError
from domain.events import MSG_EVENT_PROFILE_LOCKED, EventStatus, ExamEvent
from domain.exams import (
    MSG_EVENT_NOT_FOUND,
    MSG_EXAM_DECIDED,
    MSG_EXAM_NOT_FOUND,
    MSG_REMOVAL_TRY_AGAIN,
    Exam,
    ExamStatus,
    ensure_can_remove,
)
from domain.requirements import Requirement, RequirementKind
from domain.settings import AcademySettings
from domain.students import MSG_GRADUATION_IN_PROGRESS, MSG_GRADUATION_LOCKED, Student
from domain.users import ADMIN_GROUP, User
from handlers import events as event_handlers
from handlers import exam_removal_cleanup as cleanup
from handlers import exams as exam_handlers
from handlers import students as student_handlers
from repository import answers as answer_repo
from repository import events as event_repo
from repository import requirement_profiles as profile_repo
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

NOW = "2026-11-30T12:00:00+00:00"
TODAY = date(2026, 11, 30)
SENSEI = User(sub="sensei-1", email="sensei@example.com", groups=frozenset({ADMIN_GROUP}))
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


@pytest.fixture(autouse=True)
def _clock(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(dates, "today", lambda: TODAY)
    monkeypatch.setattr(dates, "utc_now_iso", lambda: NOW)
    # The background cleanup run by the tests does not wait between deletes.
    monkeypatch.setenv(cleanup.ITEMS_PER_SECOND_ENV, "1000")


@pytest.fixture
def invocations(copy_invocations: CopyInvocations) -> CopyInvocations:
    """Every asynchronous ``Invoke``, caught (the cleanup is run by the tests themselves)."""
    return copy_invocations


@pytest.fixture
def students(seeded: None, invocations: CopyInvocations) -> list[Student]:
    """Two open events, the sensei set, the items of Cinza/Azul and Ana and Bia (Cinza)."""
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
    for index, name in enumerate(("Ana", "Bia"), start=1):
        student = replace(make_student(), id=f"student-{index}", full_name=name)
        student_repo.create_student(student)
        created.append(student)
    return created


def _path(student: Student, event_id: str = EVENT.id) -> dict[str, str]:
    return {"id": event_id, "student_id": student.id}


def _attend(student: Student, event_id: str = EVENT.id) -> dict[str, Any]:
    response = exam_handlers.confirm_attendance(
        api_event(EXAMINER, path={"id": event_id}, body={"student_id": student.id}), None
    )
    assert response["statusCode"] == 201, response["body"]
    return response_json(response)


def _remove(
    student: Student, event_id: str = EVENT.id, user: User | None = EXAMINER
) -> dict[str, Any]:
    return exam_handlers.remove_attendance(api_event(user, path=_path(student, event_id)), None)


def _mark(student: Student, requirement_id: str, event_id: str = EVENT.id) -> None:
    response = exam_handlers.mark_answer(
        api_event(
            EXAMINER,
            path={**_path(student, event_id), "requirement_id": requirement_id},
            body={"correct": True},
        ),
        None,
    )
    assert response["statusCode"] == 200, response["body"]


def _decide(student: Student, event_id: str = EVENT.id) -> None:
    response = exam_handlers.decide_exam(
        api_event(SENSEI, path=_path(student, event_id), body={"result": "FAILED"}), None
    )
    assert response["statusCode"] == 200, response["body"]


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


def _answer_count(requirement_id: str) -> int:
    item = _raw(REQUIREMENTS_TABLE_ENV, {"id": requirement_id})
    assert item is not None
    return int(item.get("answer_count", 0))


def _answers_of(exam_id: str) -> list[str]:
    return answer_repo.list_answer_ids(exam_id)


def _run_cleanup(exam_id: str | None) -> dict[str, Any]:
    return cleanup.clean_removed_exams(
        exam_id, now_iso=NOW, items_per_second=1000, sleep=lambda _: None
    )


def _graduation_body(student: Student, **changes: Any) -> dict[str, Any]:
    body = {
        "full_name": student.full_name,
        "birth_date": student.birth_date.isoformat(),
        "current_belt_id": student.current_belt_id,
        "current_belt_since": student.current_belt_since.isoformat(),
        "stripes": student.stripes,
        "active": True,
    }
    return {**body, **changes}


# --- domain -------------------------------------------------------------------------


def _exam(status: ExamStatus = ExamStatus.IN_PROGRESS) -> Exam:
    return Exam(
        id="exam-1",
        event_id=EVENT.id,
        student_id="student-1",
        target_belt_id=TARGET,
        kind=ExamKind.BELT,
        status=status,
        decided_by_id=None,
        decided_at=None,
        notes=None,
        created_by=EXAMINER.sub,
        created_at=NOW,
    )


def test_rn020_exam_in_progress_of_an_open_event_may_be_removed() -> None:
    ensure_can_remove(_exam(), EVENT)


@pytest.mark.parametrize("status", [ExamStatus.APPROVED, ExamStatus.FAILED])
def test_rn020_decided_exam_is_refused_even_in_a_closed_event(status: ExamStatus) -> None:
    for exam_event in (EVENT, replace(EVENT, status=EventStatus.CLOSED)):
        with pytest.raises(ConflictError) as refused:
            ensure_can_remove(_exam(status), exam_event)
        assert refused.value.message == MSG_EXAM_DECIDED == "Exame já decidido"


def test_rn020_exam_in_progress_of_a_closed_event_may_be_removed() -> None:
    """Decision of 2026-12-02 (#210): the closed event no longer refuses the removal."""
    ensure_can_remove(_exam(), replace(EVENT, status=EventStatus.CLOSED))


# --- the removal and its effects ------------------------------------------------------


@pytest.mark.parametrize("user", [EXAMINER, MASTER, SENSEI], ids=["examiner", "master", "sensei"])
def test_rn020_any_examiner_removes_the_attendance(
    students: list[Student], invocations: CopyInvocations, user: User
) -> None:
    exam = _attend(students[0])

    response = _remove(students[0], user=user)

    assert response == {"statusCode": 204}
    assert _raw(EXAMS_TABLE_ENV, {"event_id": EVENT.id, "student_id": students[0].id}) is None
    sheet = exam_handlers.get_exam_sheet(api_event(EXAMINER, path=_path(students[0])), None)
    assert sheet["statusCode"] == 404
    assert response_json(sheet) == {"message": MSG_EXAM_NOT_FOUND}
    listed = exam_handlers.list_event_exams(api_event(EXAMINER, path={"id": EVENT.id}), None)
    assert response_json(listed) == []
    # The cleanup of the marks was started for this exam.
    assert invocations.calls == [
        {
            "FunctionName": CLEANUP_FUNCTION,
            "InvocationType": "Event",
            "Payload": {"exam_id": exam["id"]},
        }
    ]


def test_rn020_marker_and_its_event_leave_the_student(students: list[Student]) -> None:
    _attend(students[0])
    assert _student_item(students[0])["exam_in_progress_event_id"] == EVENT.id

    _remove(students[0])

    stored = _student_item(students[0])
    assert "exam_in_progress_id" not in stored
    assert "exam_in_progress_event_id" not in stored
    listed = response_json(student_handlers.list_students(api_event(EXAMINER), None))
    assert {view["id"]: view["exam_in_progress"] for view in listed} == {
        students[0].id: None,
        students[1].id: None,
    }


def test_rn020_counters_of_the_event_and_the_student(students: list[Student]) -> None:
    _attend(students[0])
    _attend(students[1])
    assert int(_event_item()["exam_count"]) == 2

    _remove(students[0])

    event_item = _event_item()
    assert int(event_item["exam_count"]) == 1
    assert int(event_item["exam_removals"]) == 1
    assert int(_student_item(students[0])["exam_count"]) == 0
    assert int(_student_item(students[1])["exam_count"]) == 1
    # Bia's exam is untouched.
    assert _raw(EXAMS_TABLE_ENV, {"event_id": EVENT.id, "student_id": students[1].id})


def test_rn020_marks_are_deleted_in_the_background_and_discounted(
    students: list[Student], invocations: CopyInvocations
) -> None:
    exam = _attend(students[0])
    _attend(students[1])
    for item in ITEMS:
        _mark(students[0], item.id)
    _mark(students[1], ITEMS[0].id)
    assert [_answer_count(item.id) for item in ITEMS] == [2, 1, 1]

    assert _remove(students[0]) == {"statusCode": 204}

    # Until the cleanup runs, the marks of the removed exam are left, listed
    # in its pending removal; nothing reads them (the exam is gone).
    assert len(_answers_of(exam["id"])) == 3
    assert [removal.exam_id for removal in answer_repo.list_pending_removals()] == [exam["id"]]
    assert invocations.calls[-1]["Payload"] == {"exam_id": exam["id"]}

    outcome = cleanup.handler(invocations.calls[-1]["Payload"], None)

    assert outcome == {"outcome": "DONE", "exams": 1, "discarded": 3, "gone": 0, "uncounted": 0}
    assert _answers_of(exam["id"]) == []
    assert answer_repo.list_pending_removals() == []
    # Bia's mark of t1 is kept and still counted.
    assert [_answer_count(item.id) for item in ITEMS] == [1, 0, 0]
    bia_sheet = response_json(
        exam_handlers.get_exam_sheet(api_event(EXAMINER, path=_path(students[1])), None)
    )
    assert [item["answer"] is not None for item in bia_sheet["items"]] == [True, False, False]


def test_rn020_attending_again_starts_a_clean_sheet_even_before_the_cleanup(
    students: list[Student],
) -> None:
    old = _attend(students[0])
    _mark(students[0], ITEMS[0].id)
    _remove(students[0])

    new = _attend(students[0])

    assert new["id"] != old["id"]
    sheet = response_json(
        exam_handlers.get_exam_sheet(api_event(EXAMINER, path=_path(students[0])), None)
    )
    assert sheet["exam"]["status"] == "IN_PROGRESS"
    assert all(item["answer"] is None for item in sheet["items"])
    assert sheet["summary"]["THEORY"]["marked"] == 0


def test_rn020_attendance_in_another_event_is_accepted(students: list[Student]) -> None:
    _attend(students[0])
    refused = exam_handlers.confirm_attendance(
        api_event(EXAMINER, path={"id": OTHER_EVENT.id}, body={"student_id": students[0].id}),
        None,
    )
    assert refused["statusCode"] == 409

    _remove(students[0])

    exam = _attend(students[0], OTHER_EVENT.id)
    assert exam["event_id"] == OTHER_EVENT.id
    assert _student_item(students[0])["exam_in_progress_event_id"] == OTHER_EVENT.id


def test_rn020_graduation_is_editable_again(students: list[Student]) -> None:
    _attend(students[0])
    body = _graduation_body(students[0], current_belt_since="2026-03-01")

    def edit() -> dict[str, Any]:
        return student_handlers.update_student(
            api_event(EXAMINER, path={"id": students[0].id}, body=body), None
        )

    locked = edit()
    _remove(students[0])
    edited = edit()

    assert locked["statusCode"] == 409
    assert response_json(locked) == {"message": MSG_GRADUATION_IN_PROGRESS}
    assert edited["statusCode"] == 200, edited["body"]
    assert _student_item(students[0])["current_belt_since"] == "2026-03-01"


def test_rn020_guardian_graduation_lock_lifts_when_it_was_the_only_exam(
    students: list[Student],
) -> None:
    """RN013: "after the first exam"; with no exam left, the guardian edits again."""
    _attend(students[0])
    body = _graduation_body(students[0], stripes=1)

    def edit() -> dict[str, Any]:
        return student_handlers.update_student(
            api_event(GUARDIAN, path={"id": students[0].id}, body=body), None
        )

    locked = edit()
    _remove(students[0])
    edited = edit()

    assert locked["statusCode"] == 403
    assert response_json(locked) == {"message": MSG_GRADUATION_LOCKED}
    assert edited["statusCode"] == 200, edited["body"]
    assert int(_student_item(students[0])["stripes"]) == 1


def test_rn020_guardian_graduation_lock_stays_with_another_exam(students: list[Student]) -> None:
    _attend(students[0], OTHER_EVENT.id)
    _decide(students[0], OTHER_EVENT.id)
    _attend(students[0])
    _remove(students[0])

    response = student_handlers.update_student(
        api_event(
            GUARDIAN, path={"id": students[0].id}, body=_graduation_body(students[0], stripes=1)
        ),
        None,
    )

    assert int(_student_item(students[0])["exam_count"]) == 1
    assert response["statusCode"] == 403
    assert response_json(response) == {"message": MSG_GRADUATION_LOCKED}


def test_rn020_event_and_student_may_be_deleted_when_it_was_the_only_exam(
    students: list[Student],
) -> None:
    _attend(students[0])
    _remove(students[0])

    deleted_event = event_handlers.delete_event(api_event(EXAMINER, path={"id": EVENT.id}), None)
    deleted_student = student_handlers.delete_student(
        api_event(GUARDIAN, path={"id": students[0].id}), None
    )

    assert deleted_event == {"statusCode": 204}
    assert deleted_student == {"statusCode": 204}
    assert _raw(EVENTS_TABLE_ENV, {"id": EVENT.id}) is None
    assert _raw(STUDENTS_TABLE_ENV, {"id": students[0].id}) is None


def test_rn020_event_profile_may_change_again(students: list[Student]) -> None:
    profile_repo.create_profile(
        lambda stored: profile_rules.plan_new_profile(
            stored,
            profile_id="profile-1",
            name="Perfil do Sensei",
            source_profile_id=None,
            user_sub=EXAMINER.sub,
            now_iso=NOW,
        )
    )
    assert profile_repo.mark_ready("profile-1", NOW, 0, 0)
    body = {"name": EVENT.name, "exam_date": "2027-03-20", "profile_id": "profile-1"}

    def change() -> dict[str, Any]:
        return event_handlers.update_event(
            api_event(EXAMINER, path={"id": EVENT.id}, body=body), None
        )

    _attend(students[0])
    locked = change()
    _remove(students[0])
    changed = change()

    assert locked["statusCode"] == 409
    assert response_json(locked) == {"message": MSG_EVENT_PROFILE_LOCKED}
    assert changed["statusCode"] == 200, changed["body"]
    assert _event_item()["profile_id"] == "profile-1"


def test_rn020_event_may_be_closed_after_the_removal(students: list[Student]) -> None:
    body = {"name": EVENT.name, "status": "CLOSED"}

    def close() -> dict[str, Any]:
        return event_handlers.update_event(
            api_event(EXAMINER, path={"id": EVENT.id}, body=body), None
        )

    _attend(students[0])
    refused = close()
    _remove(students[0])
    closed = close()

    assert refused["statusCode"] == 409
    assert response_json(refused) == {"message": ONE_IN_PROGRESS}
    assert closed["statusCode"] == 200, closed["body"]
    assert _event_item()["status"] == "CLOSED"


def test_rn020_notices_come_back_as_before_the_attendance(students: list[Student]) -> None:
    """RN019: the exam in progress in A hid the notice of B; without it, both come back."""

    def notices() -> list[str]:
        response = student_handlers.list_student_exam_notices(
            api_event(GUARDIAN, path={"id": students[0].id}), None
        )
        assert response["statusCode"] == 200, response["body"]
        return [notice["event_id"] for notice in response_json(response)]

    before = notices()
    _attend(students[0])
    during = notices()
    _remove(students[0])
    after = notices()

    assert before == after == [EVENT.id, OTHER_EVENT.id]
    assert during == [EVENT.id]


# --- refusals, in order -----------------------------------------------------------------


def test_rn020_guardian_is_refused_with_403_and_nothing_is_written(students: list[Student]) -> None:
    _attend(students[0])
    before = dynamodb_snapshot()

    response = _remove(students[0], user=GUARDIAN)
    invalid = exam_handlers.remove_attendance(
        api_event(GUARDIAN, path={"id": "", "student_id": ""}), None
    )

    for refused in (response, invalid):
        assert refused["statusCode"] == 403
        assert response_json(refused) == {"message": "Esta área é dos examinadores"}
    assert dynamodb_snapshot() == before


def test_rn020_without_login_is_401(students: list[Student]) -> None:
    response = _remove(students[0], user=None)

    assert response["statusCode"] == 401


def test_rn020_closed_event_is_204_without_reopening(
    students: list[Student], invocations: CopyInvocations
) -> None:
    """An exam left in progress in an event closed before #198 (decision of 2026-12-02, #210).

    Until #210 this answered 400 "Evento encerrado" and the event had to be
    reopened; now the removal goes through and the event stays closed.
    """
    exam = _attend(students[0])
    table(EVENTS_TABLE_ENV).update_item(
        Key={"id": EVENT.id},
        UpdateExpression="SET #status = :closed",
        ExpressionAttributeNames={"#status": "status"},
        ExpressionAttributeValues={":closed": "CLOSED"},
    )

    response = _remove(students[0])

    assert response == {"statusCode": 204}
    assert _raw(EXAMS_TABLE_ENV, {"event_id": EVENT.id, "student_id": students[0].id}) is None
    event_item = _event_item()
    assert event_item["status"] == "CLOSED"
    assert (int(event_item["exam_count"]), int(event_item["exam_removals"])) == (0, 1)
    assert "exam_in_progress_id" not in _student_item(students[0])
    assert [call["Payload"] for call in invocations.calls] == [{"exam_id": exam["id"]}]


@pytest.mark.parametrize("closed", [False, True], ids=["open", "closed"])
def test_rn020_decided_exam_is_409_and_nothing_is_written(
    students: list[Student], invocations: CopyInvocations, closed: bool
) -> None:
    _attend(students[0])
    _decide(students[0])
    if closed:
        event_handlers.update_event(
            api_event(
                EXAMINER, path={"id": EVENT.id}, body={"name": EVENT.name, "status": "CLOSED"}
            ),
            None,
        )
    before = dynamodb_snapshot()
    calls_before = len(invocations.calls)

    response = _remove(students[0])

    assert response["statusCode"] == 409
    assert response_json(response) == {"message": "Exame já decidido"}
    assert dynamodb_snapshot() == before
    assert len(invocations.calls) == calls_before


def test_rn020_missing_exam_is_404(students: list[Student], invocations: CopyInvocations) -> None:
    _attend(students[0])
    before = dynamodb_snapshot()

    response = _remove(students[1])

    assert response["statusCode"] == 404
    assert response_json(response) == {"message": "Exame não encontrado"}
    assert dynamodb_snapshot() == before
    assert invocations.calls == []


def test_rn020_missing_event_is_404_before_the_exam(students: list[Student]) -> None:
    response = _remove(students[0], event_id="nao-existe")

    assert response["statusCode"] == 404
    assert response_json(response) == {"message": "Evento não encontrado"}


def test_rn020_second_removal_is_404(students: list[Student]) -> None:
    _attend(students[0])
    assert _remove(students[0]) == {"statusCode": 204}
    before = dynamodb_snapshot()

    again = _remove(students[0])

    assert again["statusCode"] == 404
    assert response_json(again) == {"message": MSG_EXAM_NOT_FOUND}
    assert dynamodb_snapshot() == before


@pytest.mark.parametrize(
    ("path", "message"),
    [
        ({"id": "", "student_id": "student-1"}, MSG_EVENT_NOT_FOUND),
        ({"id": "x" * 1025, "student_id": "student-1"}, MSG_EVENT_NOT_FOUND),
        ({"id": EVENT.id, "student_id": ""}, MSG_EXAM_NOT_FOUND),
        ({"id": EVENT.id, "student_id": "é" * 513}, MSG_EXAM_NOT_FOUND),
    ],
    ids=["empty event", "long event", "empty student", "long student"],
)
def test_rn020_invalid_path_id_is_404_with_the_resource_message(
    students: list[Student], path: dict[str, str], message: str
) -> None:
    response = exam_handlers.remove_attendance(api_event(EXAMINER, path=path), None)

    assert response["statusCode"] == 404
    assert response_json(response) == {"message": message}


def test_rn020_old_exam_without_counters_never_makes_them_negative(
    students: list[Student],
) -> None:
    """An exam written by hand, with no marker and not counted: the counters stay at 0."""
    table(EXAMS_TABLE_ENV).put_item(
        Item={
            "id": "exam-legacy",
            "event_id": EVENT.id,
            "student_id": students[0].id,
            "target_belt_id": TARGET,
            "kind": "BELT",
            "status": "IN_PROGRESS",
            "created_by": EXAMINER.sub,
            "created_at": NOW,
        }
    )

    response = _remove(students[0])

    assert response == {"statusCode": 204}
    event_item = _event_item()
    assert int(event_item.get("exam_count", 0)) == 0
    assert int(event_item["exam_removals"]) == 1
    assert "exam_count" not in _student_item(students[0])
    assert _raw(EXAMS_TABLE_ENV, {"event_id": EVENT.id, "student_id": students[0].id}) is None


def test_rn020_marker_of_another_exam_is_kept(students: list[Student]) -> None:
    """Old exam without marker in A; the marker is of the exam in B, which keeps it."""
    table(EXAMS_TABLE_ENV).put_item(
        Item={
            "id": "exam-legacy",
            "event_id": EVENT.id,
            "student_id": students[0].id,
            "target_belt_id": TARGET,
            "kind": "BELT",
            "status": "IN_PROGRESS",
            "created_by": EXAMINER.sub,
            "created_at": NOW,
        }
    )
    in_b = _attend(students[0], OTHER_EVENT.id)

    response = _remove(students[0])

    assert response == {"statusCode": 204}
    stored = _student_item(students[0])
    assert stored["exam_in_progress_id"] == in_b["id"]
    assert stored["exam_in_progress_event_id"] == OTHER_EVENT.id


# --- capacity and conflicts (nothing written) -------------------------------------------


@pytest.mark.parametrize("env", [EVENTS_TABLE_ENV, EXAMS_TABLE_ENV, STUDENTS_TABLE_ENV])
def test_rn020_throttled_read_is_503_and_nothing_is_written(
    students: list[Student],
    invocations: CopyInvocations,
    monkeypatch: pytest.MonkeyPatch,
    env: str,
) -> None:
    _attend(students[0])
    before = dynamodb_snapshot()
    stub = throttle_dynamodb(monkeypatch, "GetItem", env)

    response = _remove(students[0])

    stub.active = False
    assert_service_busy(response, stub)
    assert dynamodb_snapshot() == before
    assert invocations.calls == []


def test_rn020_throttled_transaction_is_503_and_nothing_is_written(
    students: list[Student], invocations: CopyInvocations, monkeypatch: pytest.MonkeyPatch
) -> None:
    _attend(students[0])
    before = dynamodb_snapshot()
    stub = throttle_dynamodb(monkeypatch, "TransactWriteItems", EXAMS_TABLE_ENV)

    response = _remove(students[0])

    stub.active = False
    assert_service_busy(response, stub)
    assert len(stub.calls) == 1  # botocore already retried the whole request
    assert dynamodb_snapshot() == before
    assert invocations.calls == []


@pytest.mark.parametrize("reason", ["ThrottlingError", "ProvisionedThroughputExceeded"])
def test_rn020_throttled_inside_the_transaction_is_retried_then_503(
    students: list[Student],
    invocations: CopyInvocations,
    monkeypatch: pytest.MonkeyPatch,
    reason: str,
) -> None:
    _attend(students[0])
    before = dynamodb_snapshot()
    monkeypatch.setattr("repository.exams.time.sleep", lambda _: None)
    stub = throttle_dynamodb(
        monkeypatch, "TransactWriteItems", EXAMS_TABLE_ENV, cancellation_reason=reason
    )

    response = _remove(students[0])

    stub.active = False
    assert_service_busy(response, stub)
    assert len(stub.calls) == 4
    assert dynamodb_snapshot() == before
    assert invocations.calls == []


def _conflicting_transactions(monkeypatch: pytest.MonkeyPatch, times: int | None) -> DynamoStub:
    """Cancel the removal transaction with ``TransactionConflict`` ``times`` times (None: all)."""
    from botocore.client import BaseClient
    from botocore.exceptions import ClientError

    stub = DynamoStub(max_calls=10)
    exams_table = os.environ[EXAMS_TABLE_ENV]
    original = BaseClient._make_api_call

    def patched(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        if (
            operation_name == "TransactWriteItems"
            and exams_table in dynamodb_tables_of(api_params)
            and any("Delete" in entry for entry in api_params["TransactItems"])
            and (times is None or len(stub.calls) < times)
        ):
            stub.answer(api_params)
            raise ClientError(
                {
                    "Error": {"Code": "TransactionCanceledException", "Message": "conflict"},
                    "CancellationReasons": [
                        {"Code": "TransactionConflict"} for _ in api_params["TransactItems"]
                    ],
                },
                operation_name,
            )
        return original(self, operation_name, api_params)

    monkeypatch.setattr(BaseClient, "_make_api_call", patched)
    return stub


def test_rn020_persistent_transaction_conflict_is_409_and_nothing_is_written(
    students: list[Student], invocations: CopyInvocations, monkeypatch: pytest.MonkeyPatch
) -> None:
    _attend(students[0])
    before = dynamodb_snapshot()
    monkeypatch.setattr("repository.exams.time.sleep", lambda _: None)
    stub = _conflicting_transactions(monkeypatch, None)

    response = _remove(students[0])

    assert len(stub.calls) == 4
    assert response["statusCode"] == 409
    assert response_json(response) == {"message": MSG_REMOVAL_TRY_AGAIN}
    assert MSG_REMOVAL_TRY_AGAIN == "Outra alteração deste exame está em andamento. Tente de novo."
    assert dynamodb_snapshot() == before
    assert invocations.calls == []


def test_rn020_passing_transaction_conflict_is_retried(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    _attend(students[0])
    monkeypatch.setattr("repository.exams.time.sleep", lambda _: None)
    stub = _conflicting_transactions(monkeypatch, 2)

    response = _remove(students[0])

    assert len(stub.calls) == 2
    assert response == {"statusCode": 204}
    assert int(_event_item()["exam_count"]) == 0


def test_rn020_throttled_reread_after_a_refusal_is_503(
    students: list[Student], invocations: CopyInvocations, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The decision lands just before the removal's write; the re-read is then throttled."""
    _attend(students[0])
    stub = throttle_dynamodb(monkeypatch, "GetItem", EXAMS_TABLE_ENV, active=False)

    def decide_then_throttle() -> None:
        stub.active = False
        _decide(students[0])
        stub.active = True

    triggered = before_dynamodb_call(
        monkeypatch, "TransactWriteItems", ANSWERS_TABLE_ENV, decide_then_throttle
    )
    response = _remove(students[0])

    stub.active = False
    assert triggered
    assert_service_busy(response, stub)
    exam = _raw(EXAMS_TABLE_ENV, {"event_id": EVENT.id, "student_id": students[0].id})
    assert exam is not None and exam["status"] == "FAILED"
    assert "exam_removals" not in _event_item()
    assert answer_repo.list_pending_removals() == []
    assert invocations.calls == []


def test_rn020_cleanup_that_cannot_start_still_answers_204(
    students: list[Student], invocations: CopyInvocations
) -> None:
    exam = _attend(students[0])
    _mark(students[0], ITEMS[0].id)
    invocations.error_code = "ServiceException"

    response = _remove(students[0])

    assert response == {"statusCode": 204}
    assert "exam_in_progress_id" not in _student_item(students[0])
    # The pending removal stays: a run started by hand (or by a later removal) finishes it.
    assert [removal.exam_id for removal in answer_repo.list_pending_removals()] == [exam["id"]]
    assert _answer_count(ITEMS[0].id) == 1
    assert _run_cleanup(None)["discarded"] == 1
    assert _answer_count(ITEMS[0].id) == 0
    assert answer_repo.list_pending_removals() == []
