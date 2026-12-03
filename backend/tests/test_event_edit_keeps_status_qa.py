"""Cobertura do QA no #212: corridas da edição que mantém a situação lida (RN016).

O ``PUT /events/{id}`` que mantém a situação lida (renomear evento aberto, ou
trocar o perfil mantendo aberto ou encerrado) só grava se o evento ainda
estiver nessa situação no instante da gravação; a troca de perfil que reabre
ou encerra grava sem essa condição, presa só pelo ``exam_count``. Aqui ficam
as corridas além das regressões (``tests/regression/test_212_*``) e dos
testes do repositório (``test_event_edit_keeps_status.py``):

- o item do evento preso por uma transação enquanto outro examinador encerra
  removendo as presenças (as novas tentativas encontram o evento encerrado);
- limite de capacidade na releitura depois da gravação recusada (503);
- evento apagado no meio (404);
- exames que chegam antes da gravação ou entre a recusa e a releitura (o 409
  do perfil vem antes do "Tente de novo");
- troca de perfil com reabertura ou com encerramento, sob corrida;
- ``status`` ``null`` no corpo (mantém a situação lida).

Cada corrida roda pelas rotas, logo antes da chamada indicada do pedido; as
chamadas da corrida vão ao moto sem disparar de novo.
"""

import os
import uuid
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
    CopyInvocations,
    DynamoStub,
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
from domain.events import EventStatus, ExamEvent
from domain.requirement_profiles import MAIN_PROFILE_ID
from domain.students import Student
from domain.users import ADMIN_GROUP, User
from handlers import events as event_handlers
from handlers import exams as exam_handlers
from repository import events as event_repo
from repository import exams as exam_repo
from repository import requirement_profiles as profile_repo
from repository import students as student_repo
from repository.tables import EVENTS_TABLE_ENV, EXAMS_TABLE_ENV, table

NOW = "2026-12-03T12:00:00+00:00"
LATER = "2026-12-03T15:00:00+00:00"
RACE = "2026-12-03T14:00:00+00:00"
TODAY = date(2026, 12, 3)
EVENT = ExamEvent("event-1", "Exame março/2027", date(2027, 3, 20), EventStatus.OPEN, NOW, NOW)
NEW_NAME = "Exame março/2027 (turma da tarde)"
TRY_AGAIN = "Outra alteração está em andamento. Tente de novo."
PROFILE_LOCKED = (
    "O perfil de requisitos do evento não pode ser alterado depois que o evento tem exames"
)
EVENT_NOT_FOUND = "Evento não encontrado"
HELD = "TransactionConflictException"
OTHER_EXAMINER = User(
    sub="examiner-2", email="examinador2@example.com", groups=frozenset({ADMIN_GROUP})
)

OPEN, CLOSED = EventStatus.OPEN, EventStatus.CLOSED
TO_MAIN = pytest.mark.parametrize(
    "to_main", [False, True], ids=["para-perfil-gravado", "para-o-principal"]
)

Action = Callable[[], None]
Matcher = Callable[[str, dict[str, Any]], bool]

# Enquanto uma corrida roda, as chamadas dela passam direto por todos os ganchos.
_IN_RACE = [False]


@pytest.fixture(autouse=True)
def _clock(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    now = [NOW]
    monkeypatch.setattr(dates, "today", lambda: TODAY)
    monkeypatch.setattr(dates, "utc_now_iso", lambda: now[0])
    return now


@pytest.fixture(autouse=True)
def _no_waits(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("repository.events.time.sleep", lambda _: None)
    monkeypatch.setattr("repository.exams.time.sleep", lambda _: None)


@pytest.fixture
def student(seeded: None, copy_invocations: CopyInvocations) -> Student:
    """Ana, elegível na data do ``EVENT`` (o evento é criado por cada teste)."""
    created = replace(make_student(), id="student-1", full_name="Ana")
    student_repo.create_student(created)
    return created


# --- helpers ----------------------------------------------------------------------------


def _store_profile() -> str:
    profile_id = str(uuid.uuid4())
    profile_repo.create_profile(
        lambda stored: profile_rules.plan_new_profile(
            stored,
            profile_id=profile_id,
            name="Perfil do Sensei",
            source_profile_id=None,
            user_sub=EXAMINER.sub,
            now_iso=NOW,
        )
    )
    assert profile_repo.mark_ready(profile_id, NOW, 0, 0)
    return profile_id


def _profiles(to_main: bool) -> tuple[str, str]:
    """``(perfil atual, perfil novo)``: para o principal, o evento começa no gravado."""
    stored = _store_profile()
    return (stored, MAIN_PROFILE_ID) if to_main else (MAIN_PROFILE_ID, stored)


def _create_event(**changes: Any) -> ExamEvent:
    created = replace(EVENT, **changes)
    event_repo.create_event(created)
    return created


def _put(body: dict[str, Any], user: User = EXAMINER) -> dict[str, Any]:
    return event_handlers.update_event(api_event(user, path={"id": EVENT.id}, body=body), None)


def _attend(student: Student, user: User = OTHER_EXAMINER) -> dict[str, Any]:
    response = exam_handlers.confirm_attendance(
        api_event(user, path={"id": EVENT.id}, body={"student_id": student.id}), None
    )
    assert response["statusCode"] == 201, response["body"]
    return response_json(response)


def _remove(student: Student) -> None:
    response = exam_handlers.remove_attendance(
        api_event(OTHER_EXAMINER, path={"id": EVENT.id, "student_id": student.id}), None
    )
    assert response["statusCode"] == 204, response["body"]


def _ok(response: dict[str, Any], status: int = 200) -> None:
    assert response["statusCode"] == status, response["body"]


def _close_by_put() -> None:
    _ok(_put({"name": EVENT.name, "status": "CLOSED"}, user=OTHER_EXAMINER))


def _reopen() -> None:
    _ok(_put({"name": EVENT.name, "status": "OPEN"}, user=OTHER_EXAMINER))


def _close_by_post(removals: list[dict[str, str]]) -> None:
    _ok(
        event_handlers.close_with_removals(
            api_event(
                OTHER_EXAMINER, path={"id": EVENT.id}, body={"remove_attendance_of": removals}
            ),
            None,
        )
    )


def _delete() -> None:
    _ok(
        event_handlers.delete_event(api_event(OTHER_EXAMINER, path={"id": EVENT.id}), None),
        204,
    )


def _event_item() -> dict[str, Any] | None:
    return table(EVENTS_TABLE_ENV).get_item(Key={"id": EVENT.id}, ConsistentRead=True).get("Item")


def _stored() -> dict[str, Any]:
    item = _event_item()
    assert item is not None, "o evento sumiu"
    return item


def _counters(item: dict[str, Any]) -> tuple[int | None, int | None]:
    def counter(name: str) -> int | None:
        return int(item[name]) if name in item else None

    return counter("exam_count"), counter("exam_removals")


def _events_write(operation: str, api_params: dict[str, Any]) -> bool:
    return operation in DYNAMODB_WRITES and os.environ[EVENTS_TABLE_ENV] in dynamodb_tables_of(
        api_params
    )


def _events_update(operation: str, api_params: dict[str, Any]) -> bool:
    return operation == "UpdateItem" and os.environ[EVENTS_TABLE_ENV] in dynamodb_tables_of(
        api_params
    )


def _exams_query(operation: str, api_params: dict[str, Any]) -> bool:
    return operation == "Query" and api_params.get("TableName") == os.environ[EXAMS_TABLE_ENV]


def _events_get(operation: str, api_params: dict[str, Any]) -> bool:
    return operation == "GetItem" and api_params.get("TableName") == os.environ[EVENTS_TABLE_ENV]


def _run_race(action: Action) -> None:
    _IN_RACE[0] = True
    try:
        action()
    finally:
        _IN_RACE[0] = False


def _hook(
    monkeypatch: pytest.MonkeyPatch,
    matches: Matcher,
    action: Action | None = None,
    *,
    fail_with: str | None = None,
    times: int = 1,
) -> list[str]:
    """Nas ``times`` primeiras chamadas do pedido que ``matches`` aceita: roda ``action``
    (só na primeira) e, com ``fail_with``, falha a chamada com esse código em vez do moto.
    """
    original = BaseClient._make_api_call
    seen: list[str] = []

    def patched(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        if not _IN_RACE[0] and len(seen) < times and matches(operation_name, api_params):
            seen.append(operation_name)
            if action is not None and len(seen) == 1:
                _run_race(action)
            if fail_with is not None:
                raise ClientError({"Error": {"Code": fail_with, "Message": "x"}}, operation_name)
        return original(self, operation_name, api_params)

    monkeypatch.setattr(BaseClient, "_make_api_call", patched)
    return seen


def _hook_reread(monkeypatch: pytest.MonkeyPatch, action: Action) -> list[str]:
    """Roda ``action`` logo antes do primeiro ``GetItem`` em ``Events`` depois da
    primeira gravação do pedido em ``Events`` (a releitura da gravação recusada)."""
    original = BaseClient._make_api_call
    wrote: list[str] = []
    fired: list[str] = []

    def patched(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        if not _IN_RACE[0]:
            if _events_write(operation_name, api_params):
                wrote.append(operation_name)
            elif wrote and not fired and _events_get(operation_name, api_params):
                fired.append(operation_name)
                _run_race(action)
        return original(self, operation_name, api_params)

    monkeypatch.setattr(BaseClient, "_make_api_call", patched)
    return fired


def _assert_refused(response: dict[str, Any], message: str) -> None:
    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": message}


# --- item preso por uma transação enquanto outro encerra -----------------------------------


def test_rn016_rename_held_while_another_closes_removing_attendances_is_409(
    student: Student, _clock: list[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    # A 1ª tentativa do renomear encontra o item preso; nesse meio-tempo outro
    # examinador encerra removendo a presença de Ana (#211). A nova tentativa,
    # com a mesma condição, encontra o evento encerrado: 409, nada gravado.
    _create_event()
    exam = _attend(student, user=EXAMINER)
    after_close: list[dict[str, Any]] = []

    def close() -> None:
        _clock[0] = RACE
        _close_by_post([{"student_id": student.id, "exam_id": exam["id"]}])
        after_close.append(_stored())

    _clock[0] = LATER
    seen = _hook(monkeypatch, _events_update, close, fail_with=HELD)

    response = _put({"name": NEW_NAME, "status": "OPEN"})

    assert seen == ["UpdateItem"]
    _assert_refused(response, TRY_AGAIN)
    assert _stored() == after_close[0]
    assert (_stored()["status"], _stored()["name"]) == ("CLOSED", EVENT.name)
    assert exam_repo.get_exam(EVENT.id, student.id) is None


# --- releitura limitada depois da gravação recusada (503) -----------------------------------


def _close_then_throttle_rereads(
    monkeypatch: pytest.MonkeyPatch, clock: list[str], snapshot: list[Any]
) -> tuple[DynamoStub, list[str]]:
    """Outro examinador encerra logo antes da 1ª gravação; a partir daí todo
    ``GetItem`` em ``Events`` sofre limite de capacidade."""
    stub = throttle_dynamodb(monkeypatch, "GetItem", "EVENTS_TABLE", active=False)

    def close() -> None:
        clock[0] = RACE
        _close_by_put()
        snapshot.append(dynamodb_snapshot())
        stub.active = True

    clock[0] = LATER
    return stub, _hook(monkeypatch, _events_write, close)


def test_rn016_rename_refused_by_a_closing_with_the_reread_throttled_is_503(
    student: Student, _clock: list[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    _create_event()
    snapshot: list[Any] = []
    stub, seen = _close_then_throttle_rereads(monkeypatch, _clock, snapshot)

    response = _put({"name": NEW_NAME, "status": "OPEN"})

    assert seen
    assert_service_busy(response, stub)
    stub.active = False
    assert dynamodb_snapshot() == snapshot[0]


@TO_MAIN
def test_rn016_profile_change_refused_by_a_closing_with_the_reread_throttled_is_503(
    student: Student, _clock: list[str], monkeypatch: pytest.MonkeyPatch, to_main: bool
) -> None:
    current, target = _profiles(to_main)
    _create_event(profile_id=current)
    snapshot: list[Any] = []
    stub, seen = _close_then_throttle_rereads(monkeypatch, _clock, snapshot)

    response = _put({"name": NEW_NAME, "status": "OPEN", "profile_id": target})

    assert seen
    assert_service_busy(response, stub)
    stub.active = False
    assert dynamodb_snapshot() == snapshot[0]


# --- evento apagado no meio (404) -----------------------------------------------------------


@pytest.mark.parametrize("status", [OPEN, CLOSED], ids=["aberto", "encerrado"])
@pytest.mark.parametrize(
    "change", ["renomear", "para-perfil-gravado", "para-o-principal"], ids=lambda c: c
)
def test_rn016_edit_keeping_the_status_of_an_event_deleted_meanwhile_is_404(
    student: Student,
    _clock: list[str],
    monkeypatch: pytest.MonkeyPatch,
    status: EventStatus,
    change: str,
) -> None:
    body: dict[str, Any] = {"name": NEW_NAME}
    current = MAIN_PROFILE_ID
    if change != "renomear":
        current, body["profile_id"] = _profiles(change == "para-o-principal")
    _create_event(status=status, profile_id=current)
    snapshot: list[Any] = []

    def delete() -> None:
        _delete()
        snapshot.append(dynamodb_snapshot())

    seen = _hook(monkeypatch, _events_write, delete)

    response = _put(body)

    assert seen
    assert response["statusCode"] == 404, response["body"]
    assert response_json(response) == {"message": EVENT_NOT_FOUND}
    assert _event_item() is None
    assert dynamodb_snapshot() == snapshot[0]


# --- exames que chegam no meio: o 409 do perfil vem antes do "Tente de novo" -----------------


@TO_MAIN
@pytest.mark.parametrize(
    "when", ["antes-da-gravacao", "entre-a-recusa-e-a-releitura"], ids=lambda w: w
)
def test_rn016_profile_change_keeping_closed_reopened_and_attended_meanwhile_is_the_profile_409(
    student: Student,
    _clock: list[str],
    monkeypatch: pytest.MonkeyPatch,
    to_main: bool,
    when: str,
) -> None:
    # Lido encerrado e mantido encerrado; outro examinador reabre (antes da
    # gravação) e confirma a presença de Ana (antes da gravação, ou entre a
    # recusa e a releitura). Na releitura o evento tem exame: 409 do perfil.
    current, target = _profiles(to_main)
    _create_event(status=CLOSED, profile_id=current)
    after: list[dict[str, Any]] = []

    def reopen() -> None:
        _clock[0] = RACE
        _reopen()
        if when == "antes-da-gravacao":
            _attend(student)
            after.append(_stored())

    def attend() -> None:
        _attend(student)
        after.append(_stored())

    _clock[0] = LATER
    seen = _hook(monkeypatch, _events_write, reopen)
    reread = _hook_reread(monkeypatch, attend) if when != "antes-da-gravacao" else ["-"]

    response = _put({"name": NEW_NAME, "status": "CLOSED", "profile_id": target})

    assert seen and reread
    _assert_refused(response, PROFILE_LOCKED)
    stored = _stored()
    assert stored == after[0]
    assert (stored["status"], stored["name"], stored["profile_id"]) == ("OPEN", EVENT.name, current)
    assert _counters(stored) == (1, None)


# --- troca de perfil com reabertura ou encerramento, sob corrida ----------------------------


@TO_MAIN
def test_rn016_reopen_with_profile_change_after_reopen_and_attendance_meanwhile_is_the_profile_409(
    student: Student, _clock: list[str], monkeypatch: pytest.MonkeyPatch, to_main: bool
) -> None:
    current, target = _profiles(to_main)
    _create_event(status=CLOSED, profile_id=current)
    after: list[dict[str, Any]] = []

    def reopen_and_attend() -> None:
        _clock[0] = RACE
        _reopen()
        _attend(student)
        after.append(_stored())

    _clock[0] = LATER
    seen = _hook(monkeypatch, _events_write, reopen_and_attend)

    response = _put({"name": NEW_NAME, "status": "OPEN", "profile_id": target})

    assert seen
    _assert_refused(response, PROFILE_LOCKED)
    assert _stored() == after[0]
    assert _stored()["profile_id"] == current


@TO_MAIN
def test_rn016_reopen_with_profile_change_after_attendance_came_and_went_is_written(
    student: Student, _clock: list[str], monkeypatch: pytest.MonkeyPatch, to_main: bool
) -> None:
    # Reaberto, presença confirmada e removida no meio: sem exames na gravação,
    # a reabertura com troca de perfil grava; os contadores da remoção ficam.
    current, target = _profiles(to_main)
    _create_event(status=CLOSED, profile_id=current)

    def reopen_attend_and_remove() -> None:
        _clock[0] = RACE
        _reopen()
        _attend(student)
        _remove(student)

    _clock[0] = LATER
    seen = _hook(monkeypatch, _events_write, reopen_attend_and_remove)

    response = _put({"name": NEW_NAME, "status": "OPEN", "profile_id": target})

    assert seen
    _ok(response)
    stored = _stored()
    assert (stored["status"], stored["name"], stored["profile_id"]) == ("OPEN", NEW_NAME, target)
    assert _counters(stored) == (0, 1)


@TO_MAIN
def test_rn016_close_with_profile_change_attended_after_the_exams_check_is_the_profile_409(
    student: Student, _clock: list[str], monkeypatch: pytest.MonkeyPatch, to_main: bool
) -> None:
    # Encerrar trocando o perfil não confere a situação, só o exam_count: uma
    # presença depois da consulta em Exams recusa, e o evento não é encerrado
    # com o exame novo em andamento.
    current, target = _profiles(to_main)
    _create_event(profile_id=current)
    after: list[dict[str, Any]] = []

    def attend() -> None:
        _attend(student)
        after.append(_stored())

    seen = _hook(monkeypatch, _events_write, attend)

    response = _put({"name": NEW_NAME, "status": "CLOSED", "profile_id": target})

    assert seen
    _assert_refused(response, PROFILE_LOCKED)
    stored = _stored()
    assert stored == after[0]
    assert (stored["status"], stored["profile_id"]) == ("OPEN", current)
    exam = exam_repo.get_exam(EVENT.id, student.id)
    assert exam is not None and exam.status.value == "IN_PROGRESS"


@TO_MAIN
def test_rn016_close_with_profile_change_after_another_closed_removing_attendances_is_written(
    student: Student, _clock: list[str], monkeypatch: pytest.MonkeyPatch, to_main: bool
) -> None:
    # Ana em andamento; outro examinador encerra removendo a presença antes da
    # consulta em Exams da troca. Sem exames, o pedido (encerrar trocando o
    # perfil) grava: o evento fica encerrado, com o perfil novo.
    current, target = _profiles(to_main)
    _create_event(profile_id=current)
    exam = _attend(student, user=EXAMINER)

    def close() -> None:
        _clock[0] = RACE
        _close_by_post([{"student_id": student.id, "exam_id": exam["id"]}])

    _clock[0] = LATER
    seen = _hook(monkeypatch, _exams_query, close)

    response = _put({"name": NEW_NAME, "status": "CLOSED", "profile_id": target})

    assert seen
    _ok(response)
    stored = _stored()
    assert (stored["status"], stored["name"], stored["profile_id"]) == ("CLOSED", NEW_NAME, target)
    assert _counters(stored) == (0, 1)


# --- corpo e outras corridas do renomear ---------------------------------------------------


@pytest.mark.parametrize(
    "other",
    [
        pytest.param([_close_by_put], id="encerrado"),
        pytest.param(
            [_close_by_put, lambda: _ok(_put({"name": "Nome do outro"}, user=OTHER_EXAMINER))],
            id="encerrado-e-renomeado",
        ),
    ],
)
def test_rn016_rename_with_null_status_after_a_closing_is_409(
    student: Student, _clock: list[str], monkeypatch: pytest.MonkeyPatch, other: list[Action]
) -> None:
    # ``status`` null mantém a situação lida (aberto): a mesma condição vale.
    _create_event()
    after: list[dict[str, Any]] = []

    def race() -> None:
        _clock[0] = RACE
        for action in other:
            action()
        after.append(_stored())

    _clock[0] = LATER
    seen = _hook(monkeypatch, _events_write, race)

    response = _put({"name": NEW_NAME, "status": None})

    assert seen
    _assert_refused(response, TRY_AGAIN)
    assert _stored() == after[0]
    assert _stored()["status"] == "CLOSED"
