"""Single-item writes of the routes held by a transaction (#200): ``write_retrying_held``.

A ``PutItem``/``UpdateItem``/``DeleteItem`` on an item that a transaction holds
gets ``TransactionConflictException``, which botocore does not retry. The
helper tries the same write again a few times, with short waits, and turns a
conflict that persists into 409 "Outra alteração está em andamento. Tente de
novo."; throttling stays a 503 at once and every other error is unchanged.
The routes that use it are covered in ``tests/regression/test_200_*``.
"""

import logging
import time
from dataclasses import replace
from datetime import date
from typing import Any

import pytest
from botocore.exceptions import ClientError
from conftest import EXAMINER, GUARDIAN, api_event, hold_dynamodb, make_student, response_json

from domain import dates
from domain.errors import (
    MSG_SERVICE_BUSY,
    MSG_TRY_AGAIN,
    ChangeInProgressError,
    ConflictError,
    ServiceUnavailableError,
)
from domain.events import MSG_EVENT_TRY_AGAIN
from domain.students import Student
from handlers import students as student_handlers
from repository import students as student_repo
from repository import tables
from repository.tables import (
    HELD_WRITE_ATTEMPTS,
    STUDENTS_TABLE_ENV,
    TRANSACTION_CONFLICT,
    write_retrying_held,
)

HELD = TRANSACTION_CONFLICT
TRY_AGAIN = "Outra alteração está em andamento. Tente de novo."


def _error(code: str) -> ClientError:
    return ClientError({"Error": {"Code": code, "Message": "x"}}, "UpdateItem")


class _Write:
    """A write that fails with each error of ``script`` in order, then returns ``"ok"``."""

    def __init__(self, script: list[Exception]) -> None:
        self.script = script
        self.calls = 0

    def __call__(self) -> str:
        self.calls += 1
        if self.calls <= len(self.script):
            raise self.script[self.calls - 1]
        return "ok"


@pytest.fixture
def sleeps(monkeypatch: pytest.MonkeyPatch) -> list[float]:
    """Record the waits between the attempts instead of sleeping."""
    waited: list[float] = []
    monkeypatch.setattr(time, "sleep", waited.append)
    return waited


# --- the message ------------------------------------------------------------------------


def test_try_again_message_is_one_constant_shared_with_the_events() -> None:
    assert MSG_TRY_AGAIN == TRY_AGAIN
    assert MSG_EVENT_TRY_AGAIN == MSG_TRY_AGAIN
    error = ChangeInProgressError()
    assert isinstance(error, ConflictError)
    assert (error.status_code, error.message) == (409, TRY_AGAIN)


# --- attempts ---------------------------------------------------------------------------


def test_write_that_passes_at_once_is_not_repeated(sleeps: list[float]) -> None:
    write = _Write([])

    assert write_retrying_held(write, "Test write") == "ok"

    assert (write.calls, sleeps) == (1, [])


@pytest.mark.parametrize("conflicts", range(1, HELD_WRITE_ATTEMPTS))
def test_conflict_that_ends_on_a_new_attempt_returns_the_write(
    sleeps: list[float], conflicts: int
) -> None:
    write = _Write([_error(HELD)] * conflicts)

    assert write_retrying_held(write, "Test write") == "ok"

    assert write.calls == conflicts + 1
    assert len(sleeps) == conflicts


def test_conflict_on_every_attempt_is_409_try_again(sleeps: list[float]) -> None:
    write = _Write([_error(HELD)] * (HELD_WRITE_ATTEMPTS + 5))

    with pytest.raises(ChangeInProgressError) as raised:
        write_retrying_held(write, "Test write")

    assert raised.value.message == TRY_AGAIN
    assert raised.value.status_code == 409
    assert isinstance(raised.value.__cause__, ClientError)
    assert write.calls == HELD_WRITE_ATTEMPTS == 4
    # No wait after the last attempt.
    assert len(sleeps) == HELD_WRITE_ATTEMPTS - 1


@pytest.mark.parametrize("jitter", [0.0, 0.999999], ids=["sem-jitter", "jitter-maximo"])
def test_waits_grow_and_stay_under_the_budget(
    sleeps: list[float], monkeypatch: pytest.MonkeyPatch, jitter: float
) -> None:
    """0.05-0.1 s, 0.1-0.2 s and 0.2-0.4 s: about 0.7 s at most, inside the 10 s timeout."""
    monkeypatch.setattr(tables.random, "random", lambda: jitter)

    with pytest.raises(ChangeInProgressError):
        write_retrying_held(_Write([_error(HELD)] * HELD_WRITE_ATTEMPTS), "Test write")

    assert sleeps == sorted(sleeps)
    for attempt, waited in enumerate(sleeps):
        low = tables.HELD_WRITE_BACKOFF_SECONDS * 2**attempt
        assert low - 1e-9 <= waited <= 2 * low
    assert 0.35 - 1e-9 <= sum(sleeps) <= 0.7


# --- what is not retried ----------------------------------------------------------------


@pytest.mark.parametrize(
    "code",
    ["ProvisionedThroughputExceededException", "ThrottlingException", "RequestLimitExceeded"],
)
@pytest.mark.parametrize("conflicts", [0, 1], ids=["direto", "depois-de-um-conflito"])
def test_throttling_is_503_at_once(sleeps: list[float], code: str, conflicts: int) -> None:
    write = _Write([_error(HELD)] * conflicts + [_error(code)])

    with pytest.raises(ServiceUnavailableError) as raised:
        write_retrying_held(write, "Test write")

    assert raised.value.message == MSG_SERVICE_BUSY
    assert write.calls == conflicts + 1  # throttling is never tried again here


@pytest.mark.parametrize("conflicts", [0, 1, HELD_WRITE_ATTEMPTS - 1])
def test_failed_condition_is_raised_unchanged_on_any_attempt(
    sleeps: list[float], conflicts: int
) -> None:
    """The caller tells why its condition failed, also after the transaction that held it."""
    failed = _error("ConditionalCheckFailedException")
    write = _Write([_error(HELD)] * conflicts + [failed])

    with pytest.raises(ClientError) as raised:
        write_retrying_held(write, "Test write")

    assert raised.value is failed
    assert write.calls == conflicts + 1


@pytest.mark.parametrize(
    "error",
    [_error("ValidationException"), _error("TransactionCanceledException"), RuntimeError("x")],
    ids=["validation", "transaction-cancelled", "not-a-client-error"],
)
def test_other_errors_are_raised_unchanged_without_a_retry(
    sleeps: list[float], error: Exception
) -> None:
    write = _Write([error])

    with pytest.raises(type(error)) as raised:
        write_retrying_held(write, "Test write")

    assert raised.value is error
    assert (write.calls, sleeps) == (1, [])


# --- log --------------------------------------------------------------------------------


def test_each_conflict_is_one_info_line_in_the_callers_logger(
    sleeps: list[float], caplog: pytest.LogCaptureFixture
) -> None:
    caller = logging.getLogger("tests.held_write_caller")
    with caplog.at_level(logging.INFO, logger=caller.name):
        with pytest.raises(ChangeInProgressError):
            write_retrying_held(
                _Write([_error(HELD)] * HELD_WRITE_ATTEMPTS), "Test write on item-1", log=caller
            )

    lines = [record for record in caplog.records if record.name == caller.name]
    assert [record.levelno for record in lines] == [logging.INFO] * HELD_WRITE_ATTEMPTS
    assert all("Test write on item-1" in record.getMessage() for record in lines)


@pytest.fixture
def ana(seeded: None, monkeypatch: pytest.MonkeyPatch) -> Student:
    monkeypatch.setattr(dates, "today", lambda: date(2026, 12, 14))
    student = replace(make_student(), id="student-1", full_name="Ana Sigilosa")
    student_repo.create_student(student)
    return student


@pytest.mark.parametrize("user", [EXAMINER, GUARDIAN], ids=["examinador", "responsavel"])
def test_rn013_held_student_edit_logs_the_id_and_never_the_name(
    ana: Student,
    sleeps: list[float],
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    user: Any,
) -> None:
    """LGPD: the retries name the student by id only, as the rest of the log."""
    hold_dynamodb(monkeypatch, STUDENTS_TABLE_ENV, times=None)
    body = {
        "full_name": "Ana Maria Sigilosa",
        "birth_date": ana.birth_date.isoformat(),
        "current_belt_id": ana.current_belt_id,
        "current_belt_since": ana.current_belt_since.isoformat(),
        "stripes": ana.stripes,
        "federation_id": ana.federation_id,
        "active": ana.active,
    }

    with caplog.at_level(logging.INFO):
        response = student_handlers.update_student(
            api_event(user, path={"id": ana.id}, body=body), None
        )

    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": TRY_AGAIN}
    retries = [r for r in caplog.records if r.name == student_repo.logger.name]
    assert len(retries) == HELD_WRITE_ATTEMPTS
    assert all(ana.id in r.getMessage() for r in retries)
    assert "Sigilosa" not in caplog.text
