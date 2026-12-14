"""Trocar o evento para o perfil principal ou excluí-lo com o item preso por transação: 500 (RN016).

Erro observado (#200; reproduzido pelo qa no #198 e no #212): a presença
(``ADD exam_count``, RN005), a remoção da presença (RN020) e a marcação (que
confere o evento aberto, RN006) gravam ou conferem o item do evento numa
transação. Enquanto ela está em curso, uma gravação simples no mesmo item
recebe ``TransactionConflictException``, que o botocore não repete. Duas
gravações de ``repository/events.py`` ainda não tratam esse erro:

- ``_change_profile``, ramo do perfil principal (``PUT /events/{id}`` com
  ``"profile_id": "main"`` num evento de perfil gravado, mantendo a
  situação, encerrando ou reabrindo): ``update_item`` simples;
- ``delete_event`` (``DELETE /events/{id}``): ``delete_item`` simples.

Nos dois, ``raise_if_throttled`` relança o conflito, e a resposta é 500 "Erro
interno. Tente de novo.". Nada é gravado; só a resposta está errada.

Esperado, como já fazem as outras edições do evento (#198, #210, #212) e como
promete a "Ordem das recusas do ``PUT /events/{id}``" do README: a gravação é
repetida algumas vezes, com a mesma condição e espera curta. Se o conflito
persistir, 409 "Outra alteração está em andamento. Tente de novo." e nada
gravado. Se ele sumir numa nova tentativa, a rota responde como responderia
sem ele: 200/204 com a gravação feita, ou a recusa normal quando a condição
falha na nova tentativa (a presença que segurava o item deixa o evento com
exame: 409 do perfil travado ou "Evento possui exames registrados"; o evento
apagado no meio: 404).

O moto não simula o conflito: ``hold_dynamodb`` (conftest) responde com ele às
gravações em ``Events``. O número de tentativas e a espera são do backend; o
teste só distingue "conflito sempre" de "conflito 1 ou 2 vezes", e não dorme
(``time.sleep`` trocado por uma lista).

As duas últimas seções são guardas do que já repete (renomear evento aberto,
#210/#212, e trocar para um perfil gravado, na transação), para nada regredir.

Issue: #200
"""

import time
from dataclasses import replace
from datetime import date
from typing import Any

import pytest
from conftest import (
    EXAMINER,
    api_event,
    dynamodb_snapshot,
    hold_dynamodb,
    make_student,
    response_json,
)

from domain import dates
from domain import requirement_profiles as profile_rules
from domain.events import (
    MSG_EVENT_HAS_EXAMS,
    MSG_EVENT_NOT_FOUND,
    MSG_EVENT_PROFILE_LOCKED,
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

NOW = "2026-12-14T12:00:00+00:00"
PROFILE = "profile-1"
EVENT = ExamEvent("event-1", "Exame março/2027", date(2027, 3, 20), EventStatus.OPEN, NOW, NOW)
NEW_NAME = "Exame março/2027 (editado)"
TRY_AGAIN = "Outra alteração está em andamento. Tente de novo."

# Troca do perfil gravado para o principal, nos quatro caminhos do ``PUT``:
# (situação gravada antes, corpo). Sem ``name``, o nome gravado fica (#221).
TO_MAIN = pytest.mark.parametrize(
    ("status_before", "body"),
    [
        (EventStatus.OPEN, {"profile_id": "main"}),
        # O caso do card: encerrar e voltar para o principal.
        (EventStatus.OPEN, {"status": "CLOSED", "profile_id": "main"}),
        (EventStatus.CLOSED, {"name": NEW_NAME, "status": "CLOSED", "profile_id": "main"}),
        (
            EventStatus.CLOSED,
            {"name": NEW_NAME, "exam_date": "2027-03-20", "status": "OPEN", "profile_id": "main"},
        ),
    ],
    ids=["mantem-aberto", "encerra", "mantem-encerrado", "reabre"],
)
FREED_AFTER = pytest.mark.parametrize("times", [1, 2], ids=["solta-na-2a", "solta-na-3a"])


@pytest.fixture(autouse=True)
def _clock(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(dates, "today", lambda: date(2026, 12, 14))
    monkeypatch.setattr(dates, "utc_now_iso", lambda: NOW)


@pytest.fixture(autouse=True)
def waits(monkeypatch: pytest.MonkeyPatch) -> list[float]:
    """Record the waits between the attempts instead of sleeping."""
    waited: list[float] = []
    monkeypatch.setattr(time, "sleep", waited.append)
    return waited


@pytest.fixture
def ana(seeded: None) -> Student:
    """A ready stored profile and an eligible student; the event comes from each test."""
    profile_repo.create_profile(
        lambda stored: profile_rules.plan_new_profile(
            stored,
            profile_id=PROFILE,
            name="Perfil do Sensei",
            source_profile_id=None,
            user_sub=EXAMINER.sub,
            now_iso=NOW,
        )
    )
    assert profile_repo.mark_ready(PROFILE, NOW, 0, 0)
    student = replace(make_student(), id="student-1", full_name="Ana")
    student_repo.create_student(student)
    return student


def _create(status: EventStatus = EventStatus.OPEN, profile_id: str = PROFILE) -> None:
    event_repo.create_event(replace(EVENT, status=status, profile_id=profile_id))


def _put(body: dict[str, Any]) -> dict[str, Any]:
    return event_handlers.update_event(api_event(EXAMINER, path={"id": EVENT.id}, body=body), None)


def _delete() -> dict[str, Any]:
    return event_handlers.delete_event(api_event(EXAMINER, path={"id": EVENT.id}), None)


def _event_item() -> dict[str, Any] | None:
    return table(EVENTS_TABLE_ENV).get_item(Key={"id": EVENT.id}, ConsistentRead=True).get("Item")


def _attend(student: Student) -> None:
    """The attendance whose transaction held the event item, through its route."""
    response = exam_handlers.confirm_attendance(
        api_event(EXAMINER, path={"id": EVENT.id}, body={"student_id": student.id}), None
    )
    assert response["statusCode"] == 201, response["body"]


def _assert_in_progress(student: Student) -> None:
    exam = exam_repo.get_exam(EVENT.id, student.id)
    assert exam is not None and exam.status == ExamStatus.IN_PROGRESS


# --- PUT /events/{id}: troca para o perfil principal -----------------------------------


@TO_MAIN
def test_rn016_change_to_main_profile_held_until_the_end_is_409_and_writes_nothing(
    ana: Student,
    monkeypatch: pytest.MonkeyPatch,
    status_before: EventStatus,
    body: dict[str, Any],
) -> None:
    _create(status_before)
    before = dynamodb_snapshot()
    held = hold_dynamodb(monkeypatch, EVENTS_TABLE_ENV, times=None)

    response = _put(body)

    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": TRY_AGAIN}
    assert len(held.calls) > 1, "a gravação presa pela transação não foi repetida"
    assert dynamodb_snapshot() == before


@TO_MAIN
@FREED_AFTER
def test_rn016_change_to_main_profile_freed_on_a_new_attempt_is_written(
    ana: Student,
    monkeypatch: pytest.MonkeyPatch,
    status_before: EventStatus,
    body: dict[str, Any],
    times: int,
) -> None:
    _create(status_before)
    held = hold_dynamodb(monkeypatch, EVENTS_TABLE_ENV, times=times)

    response = _put(body)

    assert response["statusCode"] == 200, response["body"]
    assert len(held.calls) == times
    expected = {
        "profile_id": "main",
        "status": body.get("status", status_before.value),
        "name": body.get("name", EVENT.name),
    }
    stored = _event_item()
    assert stored is not None
    assert {field: stored[field] for field in expected} == expected
    assert {field: response_json(response)[field] for field in expected} == expected


@pytest.mark.parametrize(
    "body",
    [{"profile_id": "main"}, {"status": "CLOSED", "profile_id": "main"}],
    ids=["mantem-aberto", "encerra"],
)
def test_rn016_change_to_main_profile_held_by_an_attendance_is_the_profile_lock(
    ana: Student, monkeypatch: pytest.MonkeyPatch, body: dict[str, Any]
) -> None:
    """The transaction that held the event was an attendance: the retry meets the exam."""
    _create()
    held = hold_dynamodb(monkeypatch, EVENTS_TABLE_ENV, times=1, before=lambda: _attend(ana))

    response = _put(body)

    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": MSG_EVENT_PROFILE_LOCKED}
    assert len(held.calls) == 1
    stored = _event_item()
    assert stored is not None
    assert (stored["profile_id"], stored["status"]) == (PROFILE, "OPEN")
    _assert_in_progress(ana)


def test_rn016_change_to_main_profile_of_an_event_deleted_while_held_is_404(
    ana: Student, monkeypatch: pytest.MonkeyPatch
) -> None:
    _create()

    def delete() -> None:
        table(EVENTS_TABLE_ENV).delete_item(Key={"id": EVENT.id})

    hold_dynamodb(monkeypatch, EVENTS_TABLE_ENV, times=1, before=delete)

    response = _put({"profile_id": "main"})

    assert response["statusCode"] == 404, response["body"]
    assert response_json(response) == {"message": MSG_EVENT_NOT_FOUND}
    assert _event_item() is None


# --- DELETE /events/{id} --------------------------------------------------------------


def test_rn016_delete_held_until_the_end_is_409_and_keeps_the_event(
    ana: Student, monkeypatch: pytest.MonkeyPatch
) -> None:
    _create(profile_id="main")
    before = dynamodb_snapshot()
    held = hold_dynamodb(monkeypatch, EVENTS_TABLE_ENV, times=None)

    response = _delete()

    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": TRY_AGAIN}
    assert len(held.calls) > 1, "a exclusão presa pela transação não foi repetida"
    assert dynamodb_snapshot() == before


@FREED_AFTER
def test_rn016_delete_freed_on_a_new_attempt_is_204(
    ana: Student, monkeypatch: pytest.MonkeyPatch, times: int
) -> None:
    _create(profile_id="main")
    held = hold_dynamodb(monkeypatch, EVENTS_TABLE_ENV, times=times)

    response = _delete()

    assert response["statusCode"] == 204, response.get("body")
    assert len(held.calls) == times
    assert _event_item() is None


def test_rn016_delete_held_by_an_attendance_is_refused_for_the_exam(
    ana: Student, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The transaction that held the event was an attendance: the retry meets ``exam_count``."""
    _create(profile_id="main")
    held = hold_dynamodb(monkeypatch, EVENTS_TABLE_ENV, times=1, before=lambda: _attend(ana))

    response = _delete()

    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": MSG_EVENT_HAS_EXAMS}
    assert len(held.calls) == 1
    assert _event_item() is not None
    _assert_in_progress(ana)


# --- guardas: o que já repete o conflito (#210, #212 e a transação do perfil gravado) ---


@pytest.mark.parametrize("times", [None, 1], ids=["preso-sempre", "solta-na-2a"])
def test_rn016_rename_open_event_held_by_a_transaction_still_retries(
    ana: Student, monkeypatch: pytest.MonkeyPatch, times: int | None
) -> None:
    _create(profile_id="main")
    before = dynamodb_snapshot()
    hold_dynamodb(monkeypatch, EVENTS_TABLE_ENV, times=times)

    response = _put({"name": NEW_NAME})

    stored = _event_item()
    assert stored is not None
    if times is None:
        assert response["statusCode"] == 409, response["body"]
        assert response_json(response) == {"message": TRY_AGAIN}
        assert dynamodb_snapshot() == before
    else:
        assert response["statusCode"] == 200, response["body"]
        assert stored["name"] == NEW_NAME


@pytest.mark.parametrize("times", [None, 1], ids=["preso-sempre", "solta-na-2a"])
def test_rn016_change_to_stored_profile_held_by_a_transaction_still_retries(
    ana: Student, monkeypatch: pytest.MonkeyPatch, times: int | None
) -> None:
    """The change to a stored profile is a transaction: its conflict was already retried."""
    _create(profile_id="main")
    before = dynamodb_snapshot()
    hold_dynamodb(monkeypatch, EVENTS_TABLE_ENV, times=times)

    response = _put({"profile_id": PROFILE})

    stored = _event_item()
    assert stored is not None
    if times is None:
        assert response["statusCode"] == 409, response["body"]
        assert response_json(response) == {"message": TRY_AGAIN}
        assert dynamodb_snapshot() == before
    else:
        assert response["statusCode"] == 200, response["body"]
        assert stored["profile_id"] == PROFILE
