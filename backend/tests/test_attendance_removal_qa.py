"""Removal of an attendance (RN020, #199): what the QA of the card added to the coverage.

Complements ``test_attendance_removal.py`` and ``test_attendance_removal_races.py``
with what they did not reach:

- the cleanup only ever deletes answers of an exam with a pending removal,
  whatever event it gets (a live exam's id, the reserved partition, none);
- an attendance removed twice in the same event, with marks each time;
- the cleanup after the event closed, and after the event and the student
  were deleted (both allowed once the removal freed them);
- the requirement's ``DELETE`` (409) and a profile's deletion (``BLOCKED``)
  held by the answers left to the cleanup, and freed after it, as the README
  says ("Remoção de presença (RN020)");
- the history and the event routes after a removal (``exam_removals`` is
  never shown);
- old data: a marker written before #198, an event without ``exam_count``, a
  pending removal with an unreadable ``removed_at``;
- the order of the refusals (missing exam in a closed event is 404) and a
  new exam decided normally after the removal.
"""

from dataclasses import replace
from datetime import date
from typing import Any

import pytest
from conftest import (
    EXAMINER,
    GUARDIAN,
    MASTER,
    CopyInvocations,
    api_event,
    belt_id,
    make_student,
    response_json,
)

from domain import dates
from domain import requirement_profiles as profile_rules
from domain.events import EventStatus, ExamEvent
from domain.exams import MSG_EXAM_NOT_FOUND
from domain.requirements import Requirement, RequirementKind
from domain.settings import AcademySettings
from domain.students import Student
from domain.users import ADMIN_GROUP, User
from handlers import events as event_handlers
from handlers import exam_removal_cleanup as cleanup
from handlers import exams as exam_handlers
from handlers import requirement_profile_delete as profile_delete
from handlers import requirement_profiles as profile_handlers
from handlers import requirements as requirement_handlers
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
    REQUIREMENTS_TABLE_ENV,
    STUDENTS_TABLE_ENV,
    table,
)

NOW = "2026-11-30T12:00:00+00:00"
# More than COPY_STALL_SECONDS (15 min) after NOW: a deletion with no sign of life is stalled.
STALLED = "2026-11-30T12:16:00+00:00"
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
PROFILE_ID = "profile-1"


@pytest.fixture(autouse=True)
def _clock(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(dates, "today", lambda: TODAY)
    monkeypatch.setattr(dates, "utc_now_iso", lambda: NOW)
    monkeypatch.setenv(cleanup.ITEMS_PER_SECOND_ENV, "1000")


@pytest.fixture
def students(seeded: None, copy_invocations: CopyInvocations) -> list[Student]:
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


def _remove(student: Student, event_id: str = EVENT.id) -> dict[str, Any]:
    return exam_handlers.remove_attendance(api_event(EXAMINER, path=_path(student, event_id)), None)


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


def _decide(student: Student, event_id: str, result: str) -> dict[str, Any]:
    return exam_handlers.decide_exam(
        api_event(SENSEI, path=_path(student, event_id), body={"result": result}), None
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


def _answer_counts(items: tuple[Requirement, ...] = ITEMS) -> list[int]:
    counts = []
    for item in items:
        stored = _raw(REQUIREMENTS_TABLE_ENV, {"id": item.id})
        assert stored is not None
        counts.append(int(stored.get("answer_count", 0)))
    return counts


def _pending() -> list[str]:
    return sorted(removal.exam_id for removal in answer_repo.list_pending_removals())


def _run_cleanup(exam_id: str | None) -> dict[str, Any]:
    return cleanup.clean_removed_exams(
        exam_id, now_iso=NOW, items_per_second=1000, sleep=lambda _: None
    )


def _close(event_id: str = EVENT.id) -> dict[str, Any]:
    return event_handlers.update_event(
        api_event(EXAMINER, path={"id": event_id}, body={"name": EVENT.name, "status": "CLOSED"}),
        None,
    )


# --- the cleanup only deletes answers of removed exams ------------------------------------


def test_rn020_cleanup_never_touches_an_exam_without_pending_removal(
    students: list[Student],
) -> None:
    """Whatever event the cleanup gets, Ana's live exam keeps its marks and counters."""
    ana, bia = students
    ana_exam = _attend(ana)
    for item in ITEMS:
        _mark(ana, item.id)
    bia_exam = _attend(bia)
    _mark(bia, ITEMS[0].id)
    assert _remove(bia) == {"statusCode": 204}

    # The id of a live exam, the reserved partition itself and a run by hand.
    for payload in ({"exam_id": ana_exam["id"]}, {"exam_id": answer_repo.REMOVALS_PARTITION}, {}):
        assert cleanup.handler(payload, None)["outcome"] == "DONE"
    assert cleanup.handler({"exam_id": bia_exam["id"]}, None)["exams"] == 0

    assert sorted(answer_repo.list_answer_ids(ana_exam["id"])) == [item.id for item in ITEMS]
    assert _answer_counts() == [1, 1, 1]
    assert answer_repo.list_answer_ids(bia_exam["id"]) == []
    assert _pending() == []
    sheet = response_json(exam_handlers.get_exam_sheet(api_event(EXAMINER, path=_path(ana)), None))
    assert sheet["summary"]["THEORY"]["marked"] == 3


# --- removed twice in the same event --------------------------------------------------------


def test_rn020_attending_and_removing_twice_in_the_same_event(students: list[Student]) -> None:
    ana = students[0]
    first = _attend(ana)
    _mark(ana, ITEMS[0].id)
    assert _remove(ana) == {"statusCode": 204}
    second = _attend(ana)
    _mark(ana, ITEMS[0].id)
    _mark(ana, ITEMS[1].id)

    assert _remove(ana) == {"statusCode": 204}

    stored = _event_item()
    assert (int(stored["exam_count"]), int(stored["exam_removals"])) == (0, 2)
    assert int(_student_item(ana)["exam_count"]) == 0
    assert _pending() == sorted([first["id"], second["id"]])
    assert _answer_counts() == [2, 1, 0]

    outcome = cleanup.handler({}, None)

    assert outcome == {"outcome": "DONE", "exams": 2, "discarded": 3, "gone": 0, "uncounted": 0}
    assert _answer_counts() == [0, 0, 0]
    assert table(ANSWERS_TABLE_ENV).scan()["Items"] == []


# --- the cleanup after the event closed, or the event and the student deleted ------------------


def test_rn020_event_closes_with_the_cleanup_pending_and_the_cleanup_runs_after(
    students: list[Student],
) -> None:
    ana = students[0]
    exam = _attend(ana)
    _mark(ana, ITEMS[0].id)
    assert _remove(ana) == {"statusCode": 204}

    closed = _close()

    assert closed["statusCode"] == 200, closed["body"]
    # The marks of the removed exam are not "in progress": the cleanup ignores the event.
    assert _run_cleanup(exam["id"])["discarded"] == 1
    assert _answer_counts() == [0, 0, 0]
    assert _pending() == []


def test_rn020_cleanup_finishes_after_the_event_and_the_student_are_deleted(
    students: list[Student],
) -> None:
    ana = students[0]
    exam = _attend(ana)
    _mark(ana, ITEMS[0].id)
    assert _remove(ana) == {"statusCode": 204}
    deleted_event = event_handlers.delete_event(api_event(EXAMINER, path={"id": EVENT.id}), None)
    deleted_student = student_handlers.delete_student(
        api_event(GUARDIAN, path={"id": ana.id}), None
    )
    assert deleted_event == deleted_student == {"statusCode": 204}

    outcome = _run_cleanup(exam["id"])

    assert outcome["discarded"] == 1
    # No answer (with the student's id) is left behind.
    assert table(ANSWERS_TABLE_ENV).scan()["Items"] == []
    assert _answer_counts() == [0, 0, 0]


# --- what the answers left to the cleanup still hold -------------------------------------------


def test_rn020_requirement_delete_is_409_until_the_cleanup(students: list[Student]) -> None:
    ana = students[0]
    exam = _attend(ana)
    _mark(ana, ITEMS[2].id)
    assert _remove(ana) == {"statusCode": 204}

    def delete() -> dict[str, Any]:
        return requirement_handlers.delete_requirement(
            api_event(MASTER, path={"id": ITEMS[2].id}), None
        )

    refused = delete()
    _run_cleanup(exam["id"])
    deleted = delete()

    assert refused["statusCode"] == 409, refused["body"]
    assert response_json(refused) == {"message": "Requisito possui respostas registradas"}
    assert deleted == {"statusCode": 204}


def test_rn020_profile_deletion_blocked_by_the_pending_cleanup_resumes_once_stalled(
    students: list[Student], copy_invocations: CopyInvocations, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Event of profile P: mark P's item, remove the attendance, move the event back, delete P.

    The deletion meets the item still counted (cleanup pending) and ends
    ``BLOCKED``. After the cleanup, repeating the ``DELETE`` resumes it once
    the deletion is stalled (no sign of life for 15 min), as every stalled
    deletion of a profile (#144); before that it answers 202 with the state.
    """
    profile_repo.create_profile(
        lambda stored: profile_rules.plan_new_profile(
            stored,
            profile_id=PROFILE_ID,
            name="Perfil do Sensei",
            source_profile_id=None,
            user_sub=EXAMINER.sub,
            now_iso=NOW,
        )
    )
    assert profile_repo.mark_ready(PROFILE_ID, NOW, 0, 0)
    item = Requirement(
        "p1", TARGET, RequirementKind.THEORY, "Vocabulário", "Item do perfil", None, 1, PROFILE_ID
    )
    requirement_repo.create_requirement(item)
    body = {"name": EVENT.name, "exam_date": "2027-03-20", "profile_id": PROFILE_ID}

    def set_profile(profile_id: str) -> None:
        response = event_handlers.update_event(
            api_event(EXAMINER, path={"id": EVENT.id}, body={**body, "profile_id": profile_id}),
            None,
        )
        assert response["statusCode"] == 200, response["body"]

    def delete_profile() -> dict[str, Any]:
        response = profile_handlers.delete_profile(
            api_event(EXAMINER, path={"id": PROFILE_ID}), None
        )
        assert response["statusCode"] == 202, response["body"]
        return response_json(response)

    def run_deletion() -> dict[str, Any]:
        return profile_delete.delete_profile_items(
            PROFILE_ID, items_per_second=1000, settle_seconds=0, sleep=lambda _: None
        )

    set_profile(PROFILE_ID)
    ana = students[0]
    exam = _attend(ana)
    _mark(ana, item.id)
    assert _remove(ana) == {"statusCode": 204}
    set_profile("main")  # allowed again: the event has no exam left (#144)
    delete_profile()

    assert run_deletion()["outcome"] == "BLOCKED"
    assert _answer_counts((item,)) == [1]

    assert _run_cleanup(exam["id"])["discarded"] == 1
    assert _answer_counts((item,)) == [0]
    starts = len(copy_invocations.calls)
    right_after = delete_profile()
    assert (right_after["status"], right_after["delete_stalled"]) == ("DELETING", False)
    assert len(copy_invocations.calls) == starts  # not resumed yet

    monkeypatch.setattr(dates, "utc_now_iso", lambda: STALLED)
    delete_profile()

    assert len(copy_invocations.calls) == starts + 1  # resumed
    assert run_deletion()["outcome"] == "DELETED"
    assert _raw(REQUIREMENTS_TABLE_ENV, {"id": item.id}) is None


# --- responses after a removal -------------------------------------------------------------------


def test_rn020_removed_exam_leaves_the_history_and_the_counters_stay_hidden(
    students: list[Student],
) -> None:
    ana = students[0]
    _attend(ana, OTHER_EVENT.id)
    assert _decide(ana, OTHER_EVENT.id, "FAILED")["statusCode"] == 200
    _attend(ana)
    assert _remove(ana) == {"statusCode": 204}

    history = response_json(
        student_handlers.list_student_exams(api_event(EXAMINER, path={"id": ana.id}), None)
    )
    listed = response_json(event_handlers.list_events(api_event(EXAMINER), None))
    one = response_json(event_handlers.get_event(api_event(EXAMINER, path={"id": EVENT.id}), None))

    assert [exam["event_id"] for exam in history] == [OTHER_EVENT.id]
    assert "exam_removals" in _event_item()
    for view in (*listed, one):
        assert "exam_removals" not in view
        assert "exam_count" not in view


def test_rn020_new_exam_after_the_removal_is_decided_normally(students: list[Student]) -> None:
    ana = students[0]
    _attend(ana)
    assert _remove(ana) == {"statusCode": 204}
    _attend(ana)

    decided = _decide(ana, EVENT.id, "APPROVED")

    assert decided["statusCode"] == 200, decided["body"]
    stored = _student_item(ana)
    assert stored["current_belt_id"] == TARGET
    assert int(stored["exam_count"]) == 1
    assert "exam_in_progress_id" not in stored


def test_rn020_missing_exam_in_a_closed_event_is_404(students: list[Student]) -> None:
    """A missing exam is 404 in a closed event too (the closed event refuses nothing since #210)."""
    ana, bia = students
    _attend(ana)
    table(EVENTS_TABLE_ENV).update_item(
        Key={"id": EVENT.id},
        UpdateExpression="SET #status = :closed",
        ExpressionAttributeNames={"#status": "status"},
        ExpressionAttributeValues={":closed": "CLOSED"},
    )

    response = _remove(bia)

    assert response["statusCode"] == 404
    assert response_json(response) == {"message": MSG_EXAM_NOT_FOUND}


# --- old data -------------------------------------------------------------------------------------


def test_rn020_marker_written_before_198_is_removed(students: list[Student]) -> None:
    """A marker with only the exam's id (no event) and a student without ``exam_count``."""
    ana = students[0]
    _attend(ana)
    table(STUDENTS_TABLE_ENV).update_item(
        Key={"id": ana.id}, UpdateExpression="REMOVE exam_in_progress_event_id, exam_count"
    )

    assert _remove(ana) == {"statusCode": 204}

    stored = _student_item(ana)
    assert "exam_in_progress_id" not in stored
    assert "exam_count" not in stored  # never created, never negative


def test_rn020_event_without_exam_count_still_counts_the_removal(students: list[Student]) -> None:
    ana = students[0]
    _attend(ana)
    table(EVENTS_TABLE_ENV).update_item(Key={"id": EVENT.id}, UpdateExpression="REMOVE exam_count")

    assert _remove(ana) == {"statusCode": 204}

    stored = _event_item()
    assert "exam_count" not in stored
    assert int(stored["exam_removals"]) == 1
    assert int(_student_item(ana)["exam_count"]) == 0


def test_rn020_pending_removal_with_unreadable_date_is_taken_as_stale(
    students: list[Student],
) -> None:
    ana, bia = students
    first = _attend(ana)
    _mark(ana, ITEMS[0].id)
    assert _remove(ana) == {"statusCode": 204}
    table(ANSWERS_TABLE_ENV).update_item(
        Key={"exam_id": answer_repo.REMOVALS_PARTITION, "requirement_id": first["id"]},
        UpdateExpression="SET removed_at = :unreadable",
        ExpressionAttributeValues={":unreadable": "ontem"},
    )
    second = _attend(bia)
    assert _remove(bia) == {"statusCode": 204}

    outcome = _run_cleanup(second["id"])

    assert (outcome["exams"], outcome["discarded"]) == (2, 1)
    assert _pending() == []
