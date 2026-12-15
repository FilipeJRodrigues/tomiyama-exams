"""QA (#200, #153): what the routes held by a transaction do beyond the regression tests.

- **Budget per route.** With the item held on every attempt, each route tries
  its write exactly ``HELD_WRITE_ATTEMPTS`` times, waits at most about 0.7 s
  in all (jitter at its maximum) and writes nothing: no route chains two
  loops of retries (e.g. the change of profile and its re-read, the closing
  and its recount).
- **Conflict, then throttling.** The retry that meets throttling answers 503
  at once, without more attempts, and nothing is written.
- **What the transaction wrote is kept** (RN009): a decision that approves
  the student while the guardian's edit is held keeps the new graduation;
  a decision that checks the sensei while ``PUT /settings`` is held keeps
  the sensei.
- **Item deleted while held** (RN017, #153): the retry of ``PUT
  /requirements/{id}`` answers the usual 404 and recreates nothing.
- **Logo replaced while held** (RN012): the stored metadata stays the old
  one, as the README says ("se havia, o GET continua com os metadados
  antigos").
- **Permissions come first** (RN013): a guardian of another student, or a
  guardian on an examiner route, is refused before any write is tried.
- **LGPD**: the retries of ``DELETE /students/{id}`` log the id, never the name.
"""

import base64
import logging
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

import pytest
from conftest import (
    EXAMINER,
    GUARDIAN,
    MASTER,
    OTHER_GUARDIAN,
    SCENARIO_EMPTY_EVENT_ID,
    SCENARIO_EVENT_ID,
    SCENARIO_OTHER_STUDENT_ID,
    SCENARIO_REQUIREMENT,
    SCENARIO_SENSEI,
    SCENARIO_STUDENT_ID,
    api_event,
    dynamodb_snapshot,
    hold_dynamodb,
    response_json,
    scenario_requirement_body,
    throttle_dynamodb,
)

from domain import requirement_profiles as profile_rules
from domain.errors import MSG_SERVICE_BUSY
from domain.events import EventStatus, ExamEvent
from domain.settings import SETTINGS_ID
from domain.users import Examiner
from handlers import events as event_handlers
from handlers import exams as exam_handlers
from handlers import logos as logo_handlers
from handlers import requirements as requirement_handlers
from handlers import settings as settings_handlers
from handlers import students as student_handlers
from repository import events as event_repo
from repository import requirement_profiles as profile_repo
from repository import students as student_repo
from repository import tables
from repository.tables import (
    EVENTS_TABLE_ENV,
    EXAM_COUNT,
    EXAM_IN_PROGRESS,
    HELD_WRITE_ATTEMPTS,
    REQUIREMENTS_TABLE_ENV,
    SETTINGS_TABLE_ENV,
    STUDENTS_TABLE_ENV,
    table,
)

TRY_AGAIN = "Outra alteração está em andamento. Tente de novo."
PROFILE = "profile-qa"
PROFILE_EVENT_ID = "event-profile"
PNG = b"\x89PNG\r\n\x1a\n" + b"\x00\x00\x00\rIHDR" + b"\x01" * 40
OTHER_PNG = b"\x89PNG\r\n\x1a\n" + b"\x00\x00\x00\rIHDR" + b"\x02" * 80


@pytest.fixture
def sleeps(monkeypatch: pytest.MonkeyPatch) -> list[float]:
    """Record the waits instead of sleeping, with the jitter at its maximum."""
    waited: list[float] = []
    monkeypatch.setattr(time, "sleep", waited.append)
    monkeypatch.setattr(tables.random, "random", lambda: 0.999999)
    return waited


@pytest.fixture
def scenario(exam_scenario: None, images_bucket: str, monkeypatch: pytest.MonkeyPatch) -> None:
    """``exam_scenario`` plus a ready stored profile, an event that uses it, and the bucket.

    The pool lists the scenario's sensei as an active examiner, so the master's
    ``PUT /settings`` passes its check without Cognito.
    """
    profile_repo.create_profile(
        lambda stored: profile_rules.plan_new_profile(
            stored,
            profile_id=PROFILE,
            name="Perfil QA",
            source_profile_id=None,
            user_sub=EXAMINER.sub,
            now_iso="2026-11-01T12:00:00+00:00",
        )
    )
    assert profile_repo.mark_ready(PROFILE, "2026-11-01T12:00:00+00:00", 0, 0)
    event_repo.create_event(
        ExamEvent(
            PROFILE_EVENT_ID,
            "Exame com perfil",
            event_repo.get_event(SCENARIO_EMPTY_EVENT_ID).exam_date,  # type: ignore[union-attr]
            EventStatus.OPEN,
            "2026-11-01T12:00:00+00:00",
            "2026-11-01T12:00:00+00:00",
            profile_id=PROFILE,
        )
    )
    sensei = Examiner(id=SCENARIO_SENSEI.sub, email=None, name=None, enabled=True)
    monkeypatch.setattr(settings_handlers.user_repo, "list_examiners", lambda: [sensei])


# --- the routes ---------------------------------------------------------------------------


def _put_event(event_id: str, body: dict[str, Any]) -> dict[str, Any]:
    return event_handlers.update_event(api_event(EXAMINER, path={"id": event_id}, body=body), None)


def _close_empty_event() -> None:
    assert _put_event(SCENARIO_EMPTY_EVENT_ID, {"status": "CLOSED"})["statusCode"] == 200


def _student_body(student_id: str, **changes: Any) -> dict[str, Any]:
    student = student_repo.get_student(student_id)
    assert student is not None
    body = {
        "full_name": student.full_name,
        "birth_date": student.birth_date.isoformat(),
        "current_belt_id": student.current_belt_id,
        "current_belt_since": student.current_belt_since.isoformat(),
        "stripes": student.stripes,
        "federation_id": student.federation_id,
        "active": student.active,
    }
    return {**body, **changes}


def _put_student(user: Any, student_id: str, **changes: Any) -> dict[str, Any]:
    return student_handlers.update_student(
        api_event(user, path={"id": student_id}, body=_student_body(student_id, **changes)), None
    )


def _put_settings(user: Any) -> dict[str, Any]:
    body = {
        "academy_name": "Associação Tomiyama de Judô (editada)",
        "sensei_user_id": SCENARIO_SENSEI.sub,
        "certificate_city": "Araraquara",
    }
    return settings_handlers.update_settings(api_event(user, body=body), None)


def _put_logo(data: bytes = PNG) -> dict[str, Any]:
    body = {"content_type": "image/png", "data": base64.b64encode(data).decode("ascii")}
    return logo_handlers.put_logo(api_event(EXAMINER, body=body, path={"slot": "primary"}), None)


def _delete_logo() -> dict[str, Any]:
    return logo_handlers.delete_logo(api_event(EXAMINER, path={"slot": "primary"}), None)


def _requirement_route(name: str) -> Callable[[], dict[str, Any]]:
    if name == "PUT":
        return lambda: requirement_handlers.update_requirement(
            api_event(
                MASTER,
                path={"id": SCENARIO_REQUIREMENT.id},
                body=scenario_requirement_body(description="Item t1 (editado)"),
            ),
            None,
        )
    return lambda: requirement_handlers.delete_requirement(
        api_event(MASTER, path={"id": SCENARIO_REQUIREMENT.id}), None
    )


@dataclass(frozen=True)
class HeldRoute:
    """A route of #200/#153, the table its write goes to, and what runs before the hold."""

    call: Callable[[], dict[str, Any]]
    table_env: str
    setup: Callable[[], None] | None = None


ROUTES: dict[str, HeldRoute] = {
    "PUT /events renomear aberto": HeldRoute(
        lambda: _put_event(SCENARIO_EMPTY_EVENT_ID, {"name": "Novo nome"}), EVENTS_TABLE_ENV
    ),
    "PUT /events encerrar": HeldRoute(
        lambda: _put_event(SCENARIO_EMPTY_EVENT_ID, {"status": "CLOSED"}), EVENTS_TABLE_ENV
    ),
    "PUT /events renomear encerrado": HeldRoute(
        lambda: _put_event(SCENARIO_EMPTY_EVENT_ID, {"name": "Novo nome"}),
        EVENTS_TABLE_ENV,
        _close_empty_event,
    ),
    "PUT /events reabrir": HeldRoute(
        lambda: _put_event(SCENARIO_EMPTY_EVENT_ID, {"status": "OPEN"}),
        EVENTS_TABLE_ENV,
        _close_empty_event,
    ),
    "PUT /events perfil principal": HeldRoute(
        lambda: _put_event(PROFILE_EVENT_ID, {"profile_id": "main"}), EVENTS_TABLE_ENV
    ),
    "PUT /events perfil principal e encerra": HeldRoute(
        lambda: _put_event(PROFILE_EVENT_ID, {"profile_id": "main", "status": "CLOSED"}),
        EVENTS_TABLE_ENV,
    ),
    "PUT /events perfil gravado": HeldRoute(
        lambda: _put_event(SCENARIO_EMPTY_EVENT_ID, {"profile_id": PROFILE}), EVENTS_TABLE_ENV
    ),
    "DELETE /events": HeldRoute(
        lambda: event_handlers.delete_event(
            api_event(EXAMINER, path={"id": SCENARIO_EMPTY_EVENT_ID}), None
        ),
        EVENTS_TABLE_ENV,
    ),
    "PUT /students examinador": HeldRoute(
        lambda: _put_student(EXAMINER, SCENARIO_OTHER_STUDENT_ID, full_name="Bia Maria"),
        STUDENTS_TABLE_ENV,
    ),
    "PUT /students responsavel graduacao": HeldRoute(
        lambda: _put_student(GUARDIAN, SCENARIO_OTHER_STUDENT_ID, stripes=1),
        STUDENTS_TABLE_ENV,
    ),
    "DELETE /students": HeldRoute(
        lambda: student_handlers.delete_student(
            api_event(GUARDIAN, path={"id": SCENARIO_OTHER_STUDENT_ID}), None
        ),
        STUDENTS_TABLE_ENV,
    ),
    "PUT /settings master": HeldRoute(lambda: _put_settings(MASTER), SETTINGS_TABLE_ENV),
    "PUT /settings examinador": HeldRoute(lambda: _put_settings(EXAMINER), SETTINGS_TABLE_ENV),
    "PUT /settings/logos": HeldRoute(_put_logo, SETTINGS_TABLE_ENV),
    "DELETE /settings/logos": HeldRoute(
        _delete_logo, SETTINGS_TABLE_ENV, lambda: _assert_status(_put_logo(), 200)
    ),
    "PUT /requirements": HeldRoute(_requirement_route("PUT"), REQUIREMENTS_TABLE_ENV),
    "DELETE /requirements": HeldRoute(_requirement_route("DELETE"), REQUIREMENTS_TABLE_ENV),
}


def _assert_status(response: dict[str, Any], status: int) -> None:
    assert response["statusCode"] == status, response.get("body")


@pytest.mark.parametrize("name", list(ROUTES))
def test_held_on_every_attempt_each_route_tries_the_budget_once_and_writes_nothing(
    scenario: None, sleeps: list[float], monkeypatch: pytest.MonkeyPatch, name: str
) -> None:
    """One loop of retries per request: 4 writes, 3 waits, at most ~0.7 s, 409, nothing written."""
    route = ROUTES[name]
    if route.setup is not None:
        route.setup()
    sleeps.clear()
    before = dynamodb_snapshot()
    held = hold_dynamodb(monkeypatch, route.table_env, times=None)

    response = route.call()

    _assert_status(response, 409)
    assert response_json(response) == {"message": TRY_AGAIN}
    assert len(held.calls) == HELD_WRITE_ATTEMPTS
    assert len(sleeps) == HELD_WRITE_ATTEMPTS - 1
    assert sum(sleeps) <= 0.7
    held.active = False
    assert dynamodb_snapshot() == before


@pytest.mark.parametrize("name", list(ROUTES))
def test_held_once_then_throttled_is_503_without_more_attempts(
    scenario: None, sleeps: list[float], monkeypatch: pytest.MonkeyPatch, name: str
) -> None:
    """The retry that meets throttling stops there: 503 and nothing written."""
    route = ROUTES[name]
    if route.setup is not None:
        route.setup()
    before = dynamodb_snapshot()
    throttled = throttle_dynamodb(
        monkeypatch,
        ("PutItem", "UpdateItem", "DeleteItem", "TransactWriteItems"),
        route.table_env,
    )
    held = hold_dynamodb(monkeypatch, route.table_env, times=1)

    response = route.call()

    _assert_status(response, 503)
    assert response_json(response) == {"message": MSG_SERVICE_BUSY}
    assert (len(held.calls), len(throttled.calls)) == (1, 1)
    held.active = throttled.active = False
    assert dynamodb_snapshot() == before


# --- what the transaction that held the item wrote is kept --------------------------------


def _decide_ana() -> None:
    response = exam_handlers.decide_exam(
        api_event(
            SCENARIO_SENSEI,
            path={"id": SCENARIO_EVENT_ID, "student_id": SCENARIO_STUDENT_ID},
            body={"result": "APPROVED"},
        ),
        None,
    )
    assert response["statusCode"] == 200, response["body"]


def test_rn009_guardian_edit_held_by_the_approval_keeps_the_new_graduation(
    scenario: None, sleeps: list[float], monkeypatch: pytest.MonkeyPatch
) -> None:
    """The decision that held Ana approves her; the name edit passes without undoing it."""
    before = student_repo.get_student(SCENARIO_STUDENT_ID)
    assert before is not None
    body = _student_body(SCENARIO_STUDENT_ID, full_name="Ana Maria")
    held = hold_dynamodb(monkeypatch, STUDENTS_TABLE_ENV, times=1, before=_decide_ana)

    response = student_handlers.update_student(
        api_event(GUARDIAN, path={"id": SCENARIO_STUDENT_ID}, body=body), None
    )

    _assert_status(response, 200)
    assert len(held.calls) == 1
    stored = table(STUDENTS_TABLE_ENV).get_item(Key={"id": SCENARIO_STUDENT_ID})["Item"]
    assert stored["full_name"] == "Ana Maria"
    assert stored["current_belt_id"] != before.current_belt_id  # the approval stays
    assert response_json(response)["current_belt_id"] == stored["current_belt_id"]
    assert EXAM_IN_PROGRESS not in stored
    assert int(stored[EXAM_COUNT]) == 1


def test_rn008_settings_held_by_the_decision_keep_the_sensei(
    scenario: None, sleeps: list[float], monkeypatch: pytest.MonkeyPatch
) -> None:
    """The decision that checked the sensei held the record; the examiner's save then passes."""
    held = hold_dynamodb(monkeypatch, SETTINGS_TABLE_ENV, times=1, before=_decide_ana)

    response = _put_settings(EXAMINER)

    _assert_status(response, 200)
    assert len(held.calls) == 1
    stored = table(SETTINGS_TABLE_ENV).get_item(Key={"id": SETTINGS_ID})["Item"]
    assert stored["sensei_user_id"] == SCENARIO_SENSEI.sub
    assert stored["academy_name"] == "Associação Tomiyama de Judô (editada)"


def test_rn017_requirement_deleted_while_its_edit_was_held_is_404(
    scenario: None, sleeps: list[float], monkeypatch: pytest.MonkeyPatch
) -> None:
    """The retry meets the item deleted meanwhile: the usual 404, nothing recreated (#153)."""

    def delete() -> None:
        table(REQUIREMENTS_TABLE_ENV).delete_item(Key={"id": SCENARIO_REQUIREMENT.id})

    held = hold_dynamodb(monkeypatch, REQUIREMENTS_TABLE_ENV, times=1, before=delete)

    response = _requirement_route("PUT")()

    _assert_status(response, 404)
    assert response_json(response) == {"message": "Requisito não encontrado"}
    assert len(held.calls) == 1
    item = table(REQUIREMENTS_TABLE_ENV).get_item(Key={"id": SCENARIO_REQUIREMENT.id})
    assert "Item" not in item


# --- logo replaced while held (RN012) -----------------------------------------------------


def test_rn012_logo_replaced_while_held_keeps_the_old_metadata(
    scenario: None, sleeps: list[float], monkeypatch: pytest.MonkeyPatch
) -> None:
    _assert_status(_put_logo(PNG), 200)
    old = table(SETTINGS_TABLE_ENV).get_item(Key={"id": SETTINGS_ID})["Item"]["logo_primary"]
    hold_dynamodb(monkeypatch, SETTINGS_TABLE_ENV, times=None)

    response = _put_logo(OTHER_PNG)

    _assert_status(response, 409)
    assert response_json(response) == {"message": TRY_AGAIN}
    stored = table(SETTINGS_TABLE_ENV).get_item(Key={"id": SETTINGS_ID})["Item"]
    assert stored["logo_primary"] == old
    got = logo_handlers.get_logo(api_event(EXAMINER, path={"slot": "primary"}), None)
    _assert_status(got, 200)
    assert response_json(got)["size"] == len(PNG)


# --- permissions come before the write (RN013) --------------------------------------------


@pytest.mark.parametrize(
    ("call", "table_env", "status"),
    [
        (
            lambda: _put_student(OTHER_GUARDIAN, SCENARIO_OTHER_STUDENT_ID, full_name="X"),
            STUDENTS_TABLE_ENV,
            404,
        ),
        (
            lambda: student_handlers.delete_student(
                api_event(OTHER_GUARDIAN, path={"id": SCENARIO_OTHER_STUDENT_ID}), None
            ),
            STUDENTS_TABLE_ENV,
            404,
        ),
        (
            lambda: event_handlers.update_event(
                api_event(GUARDIAN, path={"id": SCENARIO_EMPTY_EVENT_ID}, body={"name": "X"}),
                None,
            ),
            EVENTS_TABLE_ENV,
            403,
        ),
        (
            lambda: event_handlers.delete_event(
                api_event(GUARDIAN, path={"id": SCENARIO_EMPTY_EVENT_ID}), None
            ),
            EVENTS_TABLE_ENV,
            403,
        ),
        (lambda: _put_settings(GUARDIAN), SETTINGS_TABLE_ENV, 403),
        (
            lambda: logo_handlers.delete_logo(api_event(GUARDIAN, path={"slot": "primary"}), None),
            SETTINGS_TABLE_ENV,
            403,
        ),
    ],
    ids=[
        "PUT-aluno-de-outro",
        "DELETE-aluno-de-outro",
        "PUT-evento-responsavel",
        "DELETE-evento-responsavel",
        "PUT-settings-responsavel",
        "DELETE-logo-responsavel",
    ],
)
def test_rn013_refused_before_any_write_is_tried(
    scenario: None,
    sleeps: list[float],
    monkeypatch: pytest.MonkeyPatch,
    call: Callable[[], dict[str, Any]],
    table_env: str,
    status: int,
) -> None:
    held = hold_dynamodb(monkeypatch, table_env, times=None)

    response = call()

    _assert_status(response, status)
    assert held.calls == []
    assert sleeps == []


# --- LGPD -----------------------------------------------------------------------------------


def test_rn018_held_delete_logs_the_id_and_never_the_name(
    scenario: None,
    sleeps: list[float],
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    hold_dynamodb(monkeypatch, STUDENTS_TABLE_ENV, times=None)

    with caplog.at_level(logging.INFO):
        response = student_handlers.delete_student(
            api_event(GUARDIAN, path={"id": SCENARIO_OTHER_STUDENT_ID}), None
        )

    _assert_status(response, 409)
    retries = [r for r in caplog.records if r.name == student_repo.logger.name]
    assert len(retries) == HELD_WRITE_ATTEMPTS
    assert all(SCENARIO_OTHER_STUDENT_ID in r.getMessage() for r in retries)
    assert "Bia" not in caplog.text
