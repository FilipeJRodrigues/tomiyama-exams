"""One background cleanup for several removed exams (RN020, card #211).

Closing an event removing the attendances of its exams in progress (#211)
removes N exams at once; one run of the cleanup per exam, in parallel, would
take the write capacity of ``Answers`` from the marking in dev (and each
``Invoke`` may take up to ~7 s). So the request starts ONE run
(``answer_repo.start_cleanup_many``) with ``{"exam_ids": [...]}``, which
cleans the exams one after the other at the cleanup's pace. The run still
accepts ``{"exam_id": "..."}`` (``DELETE /events/{id}/exams/{student_id}``,
and the events already queued during a deploy) and, by hand, ``{}``; any
other event is ``INVALID_EVENT``. As before, a run also takes the pending
removals 15 minutes old or more.
"""

import logging
from dataclasses import replace
from datetime import date
from typing import Any

import pytest
from botocore.client import BaseClient
from conftest import (
    EXAMINER,
    CopyInvocations,
    api_event,
    belt_id,
    make_student,
    response_json,
)

from domain import dates
from domain.events import EventStatus, ExamEvent
from domain.requirements import Requirement, RequirementKind
from domain.students import Student
from handlers import exam_removal_cleanup as cleanup
from handlers import exams as exam_handlers
from repository import answers as answer_repo
from repository import events as event_repo
from repository import requirements as requirement_repo
from repository import students as student_repo
from repository.answers import CLEANUP_FUNCTION_ENV
from repository.tables import REQUIREMENTS_TABLE_ENV, DeadlineExceededError, table

NOW = "2026-12-02T12:00:00+00:00"
STALE = "2026-12-02T12:15:00+00:00"  # exactly STALE_AFTER_SECONDS after NOW
TODAY = date(2026, 12, 2)
EVENT = ExamEvent("event-a", "Exame março/2027", date(2027, 3, 20), EventStatus.OPEN, NOW, NOW)
TARGET = belt_id("Cinza/Azul")
ITEMS = tuple(
    Requirement(
        f"item-{index}", TARGET, RequirementKind.THEORY, "Vocabulário", f"Item {index}", None, index
    )
    for index in range(1, 4)
)
CLEANUP_FUNCTION = "test-exam-removal-cleanup"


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
    """An open event, the items of Cinza/Azul and Ana, Bia and Caio (Cinza)."""
    event_repo.create_event(EVENT)
    for item in ITEMS:
        requirement_repo.create_requirement(item)
    created = []
    for index, name in enumerate(("Ana", "Bia", "Caio"), start=1):
        student = replace(make_student(), id=f"student-{index}", full_name=name)
        student_repo.create_student(student)
        created.append(student)
    return created


# --- helpers ----------------------------------------------------------------------------


def _path(student: Student) -> dict[str, str]:
    return {"id": EVENT.id, "student_id": student.id}


def _attend_and_mark(student: Student, items: tuple[Requirement, ...]) -> str:
    response = exam_handlers.confirm_attendance(
        api_event(EXAMINER, path={"id": EVENT.id}, body={"student_id": student.id}), None
    )
    assert response["statusCode"] == 201, response["body"]
    for item in items:
        marked = exam_handlers.mark_answer(
            api_event(
                EXAMINER, path={**_path(student), "requirement_id": item.id}, body={"correct": True}
            ),
            None,
        )
        assert marked["statusCode"] == 200, marked["body"]
    return response_json(response)["id"]


def _remove(student: Student) -> None:
    response = exam_handlers.remove_attendance(api_event(EXAMINER, path=_path(student)), None)
    assert response == {"statusCode": 204}


def _answer_counts() -> list[int]:
    counts = []
    for item in ITEMS:
        stored = table(REQUIREMENTS_TABLE_ENV).get_item(Key={"id": item.id}, ConsistentRead=True)
        counts.append(int(stored["Item"].get("answer_count", 0)))
    return counts


def _pending() -> set[str]:
    return {removal.exam_id for removal in answer_repo.list_pending_removals()}


def _removed_three(students: list[Student]) -> tuple[str, str, str]:
    """Ana (3 marks), Bia (2) and Caio (1) attend, are marked and removed; nothing cleaned yet."""
    ana, bia, caio = students
    exam_ids = (
        _attend_and_mark(ana, ITEMS),
        _attend_and_mark(bia, ITEMS[:2]),
        _attend_and_mark(caio, ITEMS[:1]),
    )
    assert _answer_counts() == [3, 2, 1]
    for student in students:
        _remove(student)
    assert _pending() == set(exam_ids)
    return exam_ids


class FakeClock:
    """Monotonic clock moved only by ``sleep``."""

    def __init__(self) -> None:
        self.now = 0.0

    def __call__(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.now += seconds


# --- the run with exam_ids ----------------------------------------------------------------


def test_rn020_cleanup_accepts_exam_ids(students: list[Student]) -> None:
    ana_exam, bia_exam, caio_exam = _removed_three(students)

    outcome = cleanup.handler({"exam_ids": [ana_exam, bia_exam]}, None)

    # Only the exams of the event (a run by hand would have taken Caio's too).
    assert outcome == {"outcome": "DONE", "exams": 2, "discarded": 5, "gone": 0, "uncounted": 0}
    assert answer_repo.list_answer_ids(ana_exam) == []
    assert answer_repo.list_answer_ids(bia_exam) == []
    # Caio's removal is recent and not in the list: its mark waits for its own run, still counted.
    assert _pending() == {caio_exam}
    assert answer_repo.list_answer_ids(caio_exam) == [ITEMS[0].id]
    assert _answer_counts() == [1, 0, 0]


def test_rn020_cleanup_exam_ids_never_touches_an_exam_in_progress(
    students: list[Student],
) -> None:
    ana, bia, caio = students
    ana_exam = _attend_and_mark(ana, ITEMS)
    bia_exam = _attend_and_mark(bia, ITEMS[:2])
    caio_exam = _attend_and_mark(caio, ITEMS[:1])  # still in progress
    _remove(ana)
    _remove(bia)

    # Even listed by mistake, an exam without a pending removal is not cleaned.
    outcome = cleanup.handler({"exam_ids": [ana_exam, bia_exam, caio_exam]}, None)

    assert outcome == {"outcome": "DONE", "exams": 2, "discarded": 5, "gone": 0, "uncounted": 0}
    assert _pending() == set()
    assert answer_repo.list_answer_ids(caio_exam) == [ITEMS[0].id]
    assert _answer_counts() == [1, 0, 0]


def test_rn020_cleanup_exam_ids_also_takes_the_stale_and_leaves_the_recent(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    ana_exam, bia_exam, caio_exam = _removed_three(students)

    first = cleanup.clean_removed_exams(
        [ana_exam, bia_exam], now_iso=NOW, items_per_second=1000, sleep=lambda _: None
    )

    assert first == {"outcome": "DONE", "exams": 2, "discarded": 5, "gone": 0, "uncounted": 0}
    # Caio's removal is recent and has its own run: left to it.
    assert _pending() == {caio_exam}
    assert _answer_counts() == [1, 0, 0]

    # A later run for other exams takes it once it is STALE_AFTER_SECONDS old.
    monkeypatch.setattr(dates, "utc_now_iso", lambda: STALE)
    later = cleanup.handler({"exam_ids": ["exame-de-outra-remocao"]}, None)

    assert later == {"outcome": "DONE", "exams": 1, "discarded": 1, "gone": 0, "uncounted": 0}
    assert _pending() == set()
    assert _answer_counts() == [0, 0, 0]


def test_rn020_cleanup_exam_ids_repeated_or_already_clean(students: list[Student]) -> None:
    ana_exam, bia_exam, caio_exam = _removed_three(students)
    assert cleanup.handler({"exam_id": caio_exam}, None)["exams"] == 1  # its own run, done

    outcome = cleanup.handler(
        {"exam_ids": [ana_exam, ana_exam, caio_exam, "exame-desconhecido", bia_exam]}, None
    )

    # Each pending removal once; an exam already clean (or unknown) is not an error.
    assert outcome == {"outcome": "DONE", "exams": 2, "discarded": 5, "gone": 0, "uncounted": 0}
    assert _pending() == set()
    assert _answer_counts() == [0, 0, 0]


def test_rn020_cleanup_exam_ids_stopped_midway_resumes_without_discounting_twice(
    students: list[Student],
) -> None:
    """The run stops at its deadline amid the exams; Lambda's retry (same event) ends it."""
    exam_ids = list(_removed_three(students))
    clock = FakeClock()

    with pytest.raises(DeadlineExceededError):
        cleanup.clean_removed_exams(
            exam_ids, now_iso=NOW, items_per_second=1, sleep=clock.sleep, clock=clock, deadline=2.5
        )

    # Three answers deleted (at 0, 1 and 2 s) and discounted, three left and still counted.
    left = {exam_id: answer_repo.list_answer_ids(exam_id) for exam_id in exam_ids}
    assert sum(len(ids) for ids in left.values()) == 3
    assert sum(_answer_counts()) == 3
    # Every exam with answers left keeps its pending removal.
    assert {exam_id for exam_id, ids in left.items() if ids} <= _pending()

    outcome = cleanup.handler({"exam_ids": exam_ids}, None)

    assert outcome["outcome"] == "DONE"
    assert (outcome["discarded"], outcome["gone"], outcome["uncounted"]) == (3, 0, 0)
    assert _pending() == set()
    assert _answer_counts() == [0, 0, 0]
    assert all(answer_repo.list_answer_ids(exam_id) == [] for exam_id in exam_ids)


def test_rn020_cleanup_still_accepts_exam_id_and_a_run_by_hand(students: list[Student]) -> None:
    ana_exam, bia_exam, caio_exam = _removed_three(students)

    assert cleanup.handler({"exam_id": ana_exam}, None)["exams"] == 1
    assert _pending() == {bia_exam, caio_exam}
    assert cleanup.handler({}, None) == {
        "outcome": "DONE",
        "exams": 2,
        "discarded": 3,
        "gone": 0,
        "uncounted": 0,
    }
    assert _pending() == set()


@pytest.mark.parametrize(
    "invalid",
    [
        {"exam_ids": []},
        {"exam_ids": [""]},
        {"exam_ids": ["exam", 7]},
        {"exam_ids": "exam"},
        {"exam_ids": ["exam"], "exam_id": "exam"},
    ],
)
def test_rn020_cleanup_invalid_exam_ids_reads_and_deletes_nothing(
    students: list[Student], monkeypatch: pytest.MonkeyPatch, invalid: dict[str, Any]
) -> None:
    exam_ids = _removed_three(students)
    calls: list[str] = []
    original = BaseClient._make_api_call

    def recording(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        calls.append(operation_name)
        return original(self, operation_name, api_params)

    monkeypatch.setattr(BaseClient, "_make_api_call", recording)

    assert cleanup.handler(invalid, None) == {"outcome": "INVALID_EVENT"}

    monkeypatch.setattr(BaseClient, "_make_api_call", original)
    assert calls == []
    assert _pending() == set(exam_ids)
    assert _answer_counts() == [3, 2, 1]


# --- start_cleanup_many -------------------------------------------------------------------


def test_rn020_start_cleanup_many_queues_one_run_with_exam_ids(
    students: list[Student], invocations: CopyInvocations
) -> None:
    ana_exam, bia_exam, caio_exam = _removed_three(students)
    before = len(invocations.calls)

    started = answer_repo.start_cleanup_many([bia_exam, ana_exam, bia_exam, caio_exam])

    assert started is True
    # One Invoke, asynchronous, with each exam once, in order.
    assert invocations.calls[before:] == [
        {
            "FunctionName": CLEANUP_FUNCTION,
            "InvocationType": "Event",
            "Payload": {"exam_ids": [bia_exam, ana_exam, caio_exam]},
        }
    ]
    # The event it queues is the one the cleanup accepts.
    outcome = cleanup.handler(invocations.calls[-1]["Payload"], None)
    assert outcome == {"outcome": "DONE", "exams": 3, "discarded": 6, "gone": 0, "uncounted": 0}
    assert _pending() == set()


def test_rn020_start_cleanup_many_with_no_exams_starts_nothing(
    students: list[Student], invocations: CopyInvocations
) -> None:
    assert answer_repo.start_cleanup_many([]) is True
    assert invocations.calls == []


def test_rn020_start_cleanup_still_queues_one_exam_id(
    students: list[Student], invocations: CopyInvocations
) -> None:
    assert answer_repo.start_cleanup("exam-1") is True
    assert [call["Payload"] for call in invocations.calls] == [{"exam_id": "exam-1"}]


def test_rn020_start_cleanup_many_that_fails_is_logged_and_left_for_the_next_run(
    students: list[Student], invocations: CopyInvocations, caplog: pytest.LogCaptureFixture
) -> None:
    ana_exam, bia_exam, caio_exam = _removed_three(students)
    invocations.error_code = "ServiceException"

    with caplog.at_level(logging.ERROR, logger="repository.background"):
        started = answer_repo.start_cleanup_many([ana_exam, bia_exam])

    assert started is False
    assert any(
        record.getMessage().startswith("Could not start the cleanup of the answers of 2 exams")
        and ana_exam in record.getMessage()
        for record in caplog.records
    )
    # Nothing was cleaned: the pending removals stay for the next run (or one by hand).
    assert _pending() == {ana_exam, bia_exam, caio_exam}
    assert _answer_counts() == [3, 2, 1]
    invocations.error_code = None
    assert cleanup.handler({}, None)["exams"] == 3
    assert _answer_counts() == [0, 0, 0]


def test_rn020_start_cleanup_many_without_the_function_name_returns_false(
    students: list[Student], invocations: CopyInvocations, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv(CLEANUP_FUNCTION_ENV)

    assert answer_repo.start_cleanup_many(["exam-1", "exam-2"]) is False
    assert invocations.calls == []
