"""QA do #198: as gravações que deixam o evento encerrado, sob transações e corridas.

Cobre o que acontece **entre** as tentativas de ``_guarded_rewrite`` (o
encerramento e o renomear evento encerrado): uma presença, uma reabertura ou
uma exclusão que chega enquanto o item do evento estava preso por uma
transação; o limite de capacidade depois de um conflito, na gravação e na
releitura; o teto da espera somada (dentro dos 10 s da função) e o log. E a
troca de perfil de um evento encerrado, que também grava ``CLOSED``, na mesma
corrida de reabertura e presença: nenhum pedido deixa encerrado um evento com
exame em andamento (RN005, RN016).
"""

import logging
import os
from collections.abc import Callable
from dataclasses import replace
from datetime import date
from typing import Any

import pytest
from botocore.client import BaseClient
from botocore.exceptions import ClientError
from conftest import (
    DYNAMODB_WRITES,
    EXAMINER,
    api_event,
    assert_service_busy,
    dynamodb_snapshot,
    dynamodb_tables_of,
    make_student,
    response_json,
    throttle_dynamodb,
)

from domain import dates
from domain import requirement_profiles as profile_rules
from domain.events import (
    MSG_EVENT_NOT_FOUND,
    MSG_EVENT_PROFILE_LOCKED,
    MSG_EVENT_TRY_AGAIN,
    EventStatus,
    ExamEvent,
)
from domain.exams import ExamStatus
from domain.students import Student
from handlers import events as event_handlers
from handlers import exams as exam_handlers
from repository import events as event_repo
from repository import exams as exam_repo
from repository import requirement_profiles as profile_repo
from repository import students as student_repo
from repository.tables import EVENTS_TABLE_ENV, table

NOW = "2026-11-30T12:00:00+00:00"
EVENT = ExamEvent("event-1", "Exame março/2027", date(2027, 3, 20), EventStatus.OPEN, NOW, NOW)
NEW_NAME = "Exame março/2027 (fim)"
ONE = (
    "Não é possível encerrar o evento com exames em andamento."
    " Decida ou remova a presença de 1 aluno primeiro."
)
HELD = "TransactionConflictException"
THROTTLED = "ProvisionedThroughputExceededException"
PATHS = pytest.mark.parametrize(
    "closed_before", [False, True], ids=["encerrar", "renomear-encerrado"]
)


@pytest.fixture(autouse=True)
def _clock(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(dates, "today", lambda: date(2026, 11, 30))
    monkeypatch.setattr(dates, "utc_now_iso", lambda: NOW)


@pytest.fixture
def sleeps(monkeypatch: pytest.MonkeyPatch) -> list[float]:
    """Record the waits between the attempts instead of sleeping."""
    waited: list[float] = []
    monkeypatch.setattr(event_repo.time, "sleep", waited.append)
    return waited


@pytest.fixture
def ana(seeded: None) -> Student:
    """``EVENT`` open and one eligible student."""
    event_repo.create_event(EVENT)
    student = replace(make_student(), id="student-1", full_name="Ana")
    student_repo.create_student(student)
    return student


def _close_before() -> None:
    event_repo.save_event(replace(EVENT, status=EventStatus.CLOSED))


def _put(body: dict[str, Any]) -> dict[str, Any]:
    return event_handlers.update_event(api_event(EXAMINER, path={"id": EVENT.id}, body=body), None)


def _close() -> dict[str, Any]:
    return _put({"name": NEW_NAME, "status": "CLOSED"})


def _reopen() -> None:
    assert _put({"name": EVENT.name, "status": "OPEN"})["statusCode"] == 200


def _attend(student: Student) -> None:
    response = exam_handlers.confirm_attendance(
        api_event(EXAMINER, path={"id": EVENT.id}, body={"student_id": student.id}), None
    )
    assert response["statusCode"] == 201, response["body"]


def _event_item() -> dict[str, Any] | None:
    return table(EVENTS_TABLE_ENV).get_item(Key={"id": EVENT.id}, ConsistentRead=True).get("Item")


Step = tuple[str | None, Callable[[], None] | None]


def _script_event_updates(monkeypatch: pytest.MonkeyPatch, script: list[Step]) -> list[str]:
    """Answer the request's ``UpdateItem`` calls on ``Events`` following ``script``.

    Each step is ``(code, action)``: ``action`` runs first (another request,
    whose own calls go to moto unchanged), then the call fails with ``code``
    or, when it is None, goes to moto. After the script, moto answers.

    Returns:
        The code each of the request's ``UpdateItem`` calls on ``Events`` got
        (``"moto"`` when it went through).
    """
    events_table = os.environ[EVENTS_TABLE_ENV]
    original = BaseClient._make_api_call
    answered: list[str] = []
    nested = [False]

    def patched(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        if (
            not nested[0]
            and operation_name == "UpdateItem"
            and events_table in dynamodb_tables_of(api_params)
        ):
            step = len(answered)
            code, action = script[step] if step < len(script) else (None, None)
            answered.append(code or "moto")
            if action is not None:
                nested[0] = True
                try:
                    action()
                finally:
                    nested[0] = False
            if code is not None:
                raise ClientError({"Error": {"Code": code, "Message": "x"}}, operation_name)
        return original(self, operation_name, api_params)

    monkeypatch.setattr(BaseClient, "_make_api_call", patched)
    return answered


# --- something lands between the attempts --------------------------------------------


@pytest.mark.parametrize("persists", [False, True], ids=["libera", "continua-preso"])
def test_rn016_attendance_that_held_the_closing_write_is_counted(
    ana: Student, sleeps: list[float], monkeypatch: pytest.MonkeyPatch, persists: bool
) -> None:
    """The transaction holding the event was an attendance: the closing never goes through."""
    rest: list[Step] = [(HELD, None)] * (event_repo._MAX_ATTEMPTS - 1) if persists else []
    answered = _script_event_updates(monkeypatch, [(HELD, lambda: _attend(ana)), *rest])

    response = _close()

    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": ONE}
    stored = _event_item()
    assert stored is not None
    assert (stored["status"], stored["name"]) == ("OPEN", EVENT.name)
    exam = exam_repo.get_exam(EVENT.id, ana.id)
    assert exam is not None and exam.status == ExamStatus.IN_PROGRESS
    # Freed: the second attempt meets the new exam_count; held: every attempt.
    assert answered == ([HELD] * event_repo._MAX_ATTEMPTS if persists else [HELD, "moto"])


def test_rn016_renaming_closed_event_held_then_reopened_with_attendance_is_try_again(
    ana: Student, sleeps: list[float], monkeypatch: pytest.MonkeyPatch
) -> None:
    """Reopened and attended while the rename waited: not closed again over the exam."""
    _close_before()

    def reopen_and_attend() -> None:
        _reopen()
        _attend(ana)

    answered = _script_event_updates(monkeypatch, [(HELD, reopen_and_attend)])

    response = _close()

    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": MSG_EVENT_TRY_AGAIN}
    assert answered == [HELD, "moto"]
    stored = _event_item()
    assert stored is not None
    assert (stored["status"], stored["name"]) == ("OPEN", EVENT.name)
    exam = exam_repo.get_exam(EVENT.id, ana.id)
    assert exam is not None and exam.status == ExamStatus.IN_PROGRESS


@PATHS
def test_rn016_event_deleted_while_the_write_was_held_is_404(
    ana: Student, sleeps: list[float], monkeypatch: pytest.MonkeyPatch, closed_before: bool
) -> None:
    if closed_before:
        _close_before()

    def delete() -> None:
        table(EVENTS_TABLE_ENV).delete_item(Key={"id": EVENT.id})

    answered = _script_event_updates(monkeypatch, [(HELD, delete)])

    response = _close()

    assert response["statusCode"] == 404, response["body"]
    assert response_json(response) == {"message": MSG_EVENT_NOT_FOUND}
    assert answered == [HELD, "moto"]
    assert _event_item() is None


# --- throttling after a conflict --------------------------------------------------------


@PATHS
def test_rn016_write_throttled_after_a_conflict_is_503_and_writes_nothing(
    ana: Student, sleeps: list[float], monkeypatch: pytest.MonkeyPatch, closed_before: bool
) -> None:
    if closed_before:
        _close_before()
    before = dynamodb_snapshot()
    answered = _script_event_updates(monkeypatch, [(HELD, None), (THROTTLED, None)])

    response = _close()

    assert response["statusCode"] == 503, response["body"]
    assert answered == [HELD, THROTTLED]
    assert dynamodb_snapshot() == before


@PATHS
def test_rn016_reread_throttled_after_persistent_conflict_is_503_and_writes_nothing(
    ana: Student, sleeps: list[float], monkeypatch: pytest.MonkeyPatch, closed_before: bool
) -> None:
    if closed_before:
        _close_before()
    before = dynamodb_snapshot()
    reread = throttle_dynamodb(monkeypatch, "GetItem", EVENTS_TABLE_ENV, active=False)

    def switch_on() -> None:
        reread.active = True

    script: list[Step] = [(HELD, None)] * (event_repo._MAX_ATTEMPTS - 1) + [(HELD, switch_on)]
    answered = _script_event_updates(monkeypatch, script)

    response = _close()
    reread.active = False

    assert_service_busy(response, reread)
    assert answered == [HELD] * event_repo._MAX_ATTEMPTS
    assert dynamodb_snapshot() == before


# --- waits and log ----------------------------------------------------------------------


@pytest.mark.parametrize("jitter", [0.0, 0.999999], ids=["sem-jitter", "jitter-maximo"])
def test_rn016_waits_between_attempts_stay_under_a_second(
    ana: Student,
    sleeps: list[float],
    monkeypatch: pytest.MonkeyPatch,
    jitter: float,
) -> None:
    """README: up to 4 attempts, "no máximo cerca de 0,7 s somadas" (timeout 10 s)."""
    monkeypatch.setattr(event_repo.random, "random", lambda: jitter)
    _script_event_updates(monkeypatch, [(HELD, None)] * event_repo._MAX_ATTEMPTS)

    assert _close()["statusCode"] == 409

    assert len(sleeps) == event_repo._MAX_ATTEMPTS - 1
    assert sum(sleeps) <= 0.7
    assert sum(sleeps) >= 0.35 - 1e-9


@PATHS
def test_rn016_log_of_the_retries_is_one_line_per_attempt_with_the_event_only(
    ana: Student,
    sleeps: list[float],
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    closed_before: bool,
) -> None:
    """Nothing in progress, held on every attempt: one INFO line per attempt, no more."""
    if closed_before:
        _close_before()
    _script_event_updates(monkeypatch, [(HELD, None)] * event_repo._MAX_ATTEMPTS)

    with caplog.at_level(logging.INFO, logger=event_repo.logger.name):
        response = _close()

    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": MSG_EVENT_TRY_AGAIN}
    retries = [r for r in caplog.records if r.name == event_repo.logger.name]
    assert len(retries) == event_repo._MAX_ATTEMPTS
    assert all(r.levelno == logging.INFO for r in retries)
    for record in retries:
        message = record.getMessage()
        assert EVENT.id in message
        assert NEW_NAME not in message and ana.full_name not in message


# --- change of profile of a closed event, racing a reopen and an attendance --------------


def _ready_profile() -> None:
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


def _before_first_event_write(
    monkeypatch: pytest.MonkeyPatch, action: Callable[[], None]
) -> list[str]:
    events_table = os.environ[EVENTS_TABLE_ENV]
    triggered: list[str] = []
    original = BaseClient._make_api_call

    def patched(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        if (
            not triggered
            and operation_name in DYNAMODB_WRITES
            and events_table in dynamodb_tables_of(api_params)
        ):
            triggered.append(operation_name)
            action()
        return original(self, operation_name, api_params)

    monkeypatch.setattr(BaseClient, "_make_api_call", patched)
    return triggered


@pytest.mark.parametrize("target", ["profile-1", "main"], ids=["perfil-gravado", "principal"])
def test_rn016_profile_change_of_closed_event_racing_reopen_and_attendance_never_closes_it(
    ana: Student, monkeypatch: pytest.MonkeyPatch, target: str
) -> None:
    """The change of profile also writes ``CLOSED``: its ``exam_count`` condition holds it."""
    _ready_profile()
    _close_before()
    if target == "main":
        # The event uses the stored profile; the edit takes it back to the main one.
        table(EVENTS_TABLE_ENV).update_item(
            Key={"id": EVENT.id},
            UpdateExpression="SET profile_id = :p",
            ExpressionAttributeValues={":p": "profile-1"},
        )

    def reopen_and_attend() -> None:
        _reopen()
        _attend(ana)

    triggered = _before_first_event_write(monkeypatch, reopen_and_attend)

    response = _put({"name": NEW_NAME, "status": "CLOSED", "profile_id": target})

    assert triggered
    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": MSG_EVENT_PROFILE_LOCKED}
    stored = _event_item()
    assert stored is not None
    assert (stored["status"], stored["name"]) == ("OPEN", EVENT.name)
    exam = exam_repo.get_exam(EVENT.id, ana.id)
    assert exam is not None and exam.status == ExamStatus.IN_PROGRESS
