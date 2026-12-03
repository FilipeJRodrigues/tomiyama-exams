"""Editar evento aberto com leitura antiga reabria o evento recém-encerrado (RN016).

Erro observado (card #212, 2026-12-03): o ``PUT /events/{id}`` lê o evento no
começo do pedido e escolhe a gravação por essa leitura. Uma edição que mantém
o evento aberto (era ``OPEN`` na leitura e continua ``OPEN``: renomear, ou
trocar o perfil de um evento sem exames) grava pelo ``save_event``, condicionado
só a ``attribute_exists(id)``, ou pelo ``change_event_profile``, condicionado só
a ``exam_count`` zero ou ausente. Nenhuma das duas confere a situação gravada.
Se outro examinador encerra o evento entre a leitura e a gravação (pelo ``PUT``
com ``status`` ``CLOSED`` ou pelo ``POST /events/{id}/close`` do #211), a
edição grava ``status`` ``OPEN`` por cima do encerramento e responde 200: o
evento é reaberto sem ninguém pedir e volta a aceitar presença e marcação
(RN016). O encerramento que remove as presenças pendentes (#211) deixa o
``exam_count`` em 0, então até a troca de perfil de um evento que tinha exame
em andamento passa a reabri-lo.

Esperado: uma edição que lê o evento aberto e o mantém aberto só grava se ele
ainda estiver aberto no instante da gravação. Encerrado nesse meio-tempo: 409
"Outra alteração está em andamento. Tente de novo.", nada do pedido gravado
(nome, perfil e ``updated_at`` como o encerramento deixou) e o evento continua
``CLOSED``. Reabrir de propósito (era ``CLOSED`` na leitura, envia ``OPEN``)
continua aceito, sem condição sobre a situação, e as outras edições também
(guardas no fim do arquivo).

A corrida é simulada logo antes da primeira gravação do pedido em ``Events``
(ou, na troca de perfil com remoção das presenças, logo antes da consulta em
``Exams`` que a troca faz, porque antes dela o exame ainda existe): o
encerramento passa pelas rotas, com o relógio adiantado, e o item do evento
gravado por ele é guardado para comparar com o que fica no fim.

Issue: #212
"""

import os
import uuid
from collections.abc import Callable
from dataclasses import replace
from datetime import date
from typing import Any

import pytest
from botocore.client import BaseClient
from conftest import (
    DYNAMODB_WRITES,
    EXAMINER,
    CopyInvocations,
    api_event,
    dynamodb_tables_of,
    make_student,
    response_json,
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
# O examinador que encerra o evento no meio do pedido.
OTHER_EXAMINER = User(
    sub="examiner-2", email="examinador2@example.com", groups=frozenset({ADMIN_GROUP})
)

Action = Callable[[], None]
Matcher = Callable[[str, dict[str, Any]], bool]


@pytest.fixture(autouse=True)
def _clock(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    now = [NOW]
    monkeypatch.setattr(dates, "today", lambda: TODAY)
    monkeypatch.setattr(dates, "utc_now_iso", lambda: now[0])
    return now


@pytest.fixture
def student(seeded: None, copy_invocations: CopyInvocations) -> Student:
    """Um aluno elegível na data do ``EVENT`` (o evento é criado por cada teste).

    ``copy_invocations`` segura o ``Invoke`` da limpeza das marcações que o
    encerramento com remoção dispara (#211).
    """
    created = replace(make_student(), id="student-1", full_name="Ana")
    student_repo.create_student(created)
    return created


# --- helpers ----------------------------------------------------------------------------


def _store_profile(name: str) -> str:
    """Grava um perfil pronto (sem itens: o evento só confere o status)."""
    profile_id = str(uuid.uuid4())
    profile_repo.create_profile(
        lambda stored: profile_rules.plan_new_profile(
            stored,
            profile_id=profile_id,
            name=name,
            source_profile_id=None,
            user_sub=EXAMINER.sub,
            now_iso=NOW,
        )
    )
    assert profile_repo.mark_ready(profile_id, NOW, 0, 0)
    return profile_id


def _create_event(**changes: Any) -> ExamEvent:
    created = replace(EVENT, **changes)
    event_repo.create_event(created)
    return created


def _put(body: dict[str, Any], user: User = EXAMINER) -> dict[str, Any]:
    return event_handlers.update_event(api_event(user, path={"id": EVENT.id}, body=body), None)


def _attend(student: Student) -> dict[str, Any]:
    response = exam_handlers.confirm_attendance(
        api_event(EXAMINER, path={"id": EVENT.id}, body={"student_id": student.id}), None
    )
    assert response["statusCode"] == 201, response["body"]
    return response_json(response)


def _close_by_put() -> dict[str, Any]:
    return _put({"name": EVENT.name, "status": "CLOSED"}, user=OTHER_EXAMINER)


def _close_by_post(removals: list[dict[str, str]]) -> dict[str, Any]:
    return event_handlers.close_with_removals(
        api_event(OTHER_EXAMINER, path={"id": EVENT.id}, body={"remove_attendance_of": removals}),
        None,
    )


def _event_item() -> dict[str, Any]:
    item = table(EVENTS_TABLE_ENV).get_item(Key={"id": EVENT.id}, ConsistentRead=True).get("Item")
    assert item is not None, "o evento sumiu"
    return item


def _events_write(operation: str, api_params: dict[str, Any]) -> bool:
    """Qualquer gravação que toque ``Events`` (``UpdateItem``, transação, ...)."""
    return operation in DYNAMODB_WRITES and os.environ[EVENTS_TABLE_ENV] in dynamodb_tables_of(
        api_params
    )


def _exams_query(operation: str, api_params: dict[str, Any]) -> bool:
    """A consulta em ``Exams`` pela chave do evento (a da troca de perfil)."""
    return operation == "Query" and api_params.get("TableName") == os.environ[EXAMS_TABLE_ENV]


def _race(monkeypatch: pytest.MonkeyPatch, matches: Matcher, action: Action) -> list[str]:
    """Roda ``action`` uma vez, logo antes da primeira chamada que ``matches`` aceita.

    As chamadas de ``action`` vão ao moto sem disparar de novo.
    """
    original = BaseClient._make_api_call
    fired: list[str] = []

    def patched(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        if not fired and matches(operation_name, api_params):
            fired.append(operation_name)
            action()
        return original(self, operation_name, api_params)

    monkeypatch.setattr(BaseClient, "_make_api_call", patched)
    return fired


class _Closing:
    """O encerramento concorrente: roda ``close``, confere 200 e guarda o item gravado."""

    def __init__(self, clock: list[str], close: Callable[[], dict[str, Any]]) -> None:
        self._clock = clock
        self._close = close
        self.status_codes: list[int] = []
        self.item_after: dict[str, Any] | None = None

    def __call__(self) -> None:
        self._clock[0] = RACE
        response = self._close()
        self.status_codes.append(response["statusCode"])
        self.item_after = _event_item()


def _assert_nothing_written(response: dict[str, Any], fired: list[str], closing: _Closing) -> None:
    assert fired, "a corrida não aconteceu: o pedido não chegou ao ponto da simulação"
    assert closing.status_codes == [200], "o encerramento concorrente deveria ter sido gravado"
    assert closing.item_after is not None and closing.item_after["status"] == "CLOSED"
    stored = _event_item()
    assert stored["status"] == "CLOSED", "o evento encerrado foi reaberto pela edição antiga"
    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": TRY_AGAIN}
    # Nada do pedido: o item é o que o encerramento deixou (nome, perfil,
    # updated_at e contadores).
    assert stored == closing.item_after
    assert stored["updated_at"] == RACE


# --- o erro: edição que mantém o evento aberto, com o evento encerrado no meio -----------


RENAME_BODIES = [
    pytest.param({"name": NEW_NAME, "status": "OPEN"}, id="formulario-da-tela"),
    pytest.param(
        {"name": NEW_NAME, "exam_date": "2027-03-20", "status": "OPEN", "profile_id": "main"},
        id="todos-os-campos",
    ),
    pytest.param({"name": NEW_NAME}, id="so-o-nome"),
]


@pytest.mark.parametrize("body", RENAME_BODIES)
def test_rn016_rename_with_stale_open_read_does_not_reopen_event_closed_by_put(
    student: Student, _clock: list[str], monkeypatch: pytest.MonkeyPatch, body: dict[str, Any]
) -> None:
    _create_event()
    closing = _Closing(_clock, _close_by_put)
    _clock[0] = LATER
    fired = _race(monkeypatch, _events_write, closing)

    response = _put(body)

    _assert_nothing_written(response, fired, closing)
    assert _event_item()["name"] == EVENT.name


@pytest.mark.parametrize("to_main", [False, True], ids=["para-perfil-gravado", "para-o-principal"])
def test_rn016_profile_change_with_stale_open_read_does_not_reopen_event_closed_by_put(
    student: Student, _clock: list[str], monkeypatch: pytest.MonkeyPatch, to_main: bool
) -> None:
    stored_profile = _store_profile("Perfil do Sensei")
    # Para o principal: o evento começa no perfil gravado (e vice-versa).
    current, target = (
        (stored_profile, MAIN_PROFILE_ID) if to_main else (MAIN_PROFILE_ID, stored_profile)
    )
    _create_event(profile_id=current)
    closing = _Closing(_clock, _close_by_put)
    _clock[0] = LATER
    fired = _race(monkeypatch, _events_write, closing)

    response = _put({"name": NEW_NAME, "status": "OPEN", "profile_id": target})

    _assert_nothing_written(response, fired, closing)
    stored = _event_item()
    assert (stored["name"], stored["profile_id"]) == (EVENT.name, current)


def test_rn016_rename_with_stale_open_read_does_not_reopen_event_closed_by_post_close(
    student: Student, _clock: list[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    # O evento sem exames é encerrado pelo POST /events/{id}/close com a lista vazia.
    _create_event()
    closing = _Closing(_clock, lambda: _close_by_post([]))
    _clock[0] = LATER
    fired = _race(monkeypatch, _events_write, closing)

    response = _put({"name": NEW_NAME, "status": "OPEN"})

    _assert_nothing_written(response, fired, closing)
    assert _event_item()["name"] == EVENT.name


def test_rn016_rename_with_stale_open_read_does_not_reopen_event_closed_removing_attendances(
    student: Student, _clock: list[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    # Ana está em andamento; o outro examinador encerra removendo a presença dela (#211).
    _create_event()
    exam = _attend(student)
    closing = _Closing(
        _clock,
        lambda: _close_by_post([{"student_id": student.id, "exam_id": exam["id"]}]),
    )
    _clock[0] = LATER
    fired = _race(monkeypatch, _events_write, closing)

    response = _put({"name": NEW_NAME, "status": "OPEN"})

    _assert_nothing_written(response, fired, closing)
    assert exam_repo.get_exam(EVENT.id, student.id) is None, "a presença foi removida"
    stored = _event_item()
    assert (int(stored["exam_count"]), int(stored["exam_removals"])) == (0, 1)


@pytest.mark.parametrize("to_main", [False, True], ids=["para-perfil-gravado", "para-o-principal"])
def test_rn016_profile_change_with_stale_open_read_does_not_reopen_event_closed_with_removals(
    student: Student, _clock: list[str], monkeypatch: pytest.MonkeyPatch, to_main: bool
) -> None:
    # Com a remoção, o exam_count volta a 0 e a trava da troca de perfil deixa de
    # segurar a edição. O encerramento cai antes da consulta em Exams da troca
    # (depois dela o exame ainda existiria e a resposta seria o 409 do perfil).
    stored_profile = _store_profile("Perfil do Sensei")
    current, target = (
        (stored_profile, MAIN_PROFILE_ID) if to_main else (MAIN_PROFILE_ID, stored_profile)
    )
    _create_event(profile_id=current)
    exam = _attend(student)
    closing = _Closing(
        _clock,
        lambda: _close_by_post([{"student_id": student.id, "exam_id": exam["id"]}]),
    )
    _clock[0] = LATER
    fired = _race(monkeypatch, _exams_query, closing)

    response = _put({"name": NEW_NAME, "status": "OPEN", "profile_id": target})

    _assert_nothing_written(response, fired, closing)
    stored = _event_item()
    assert (stored["name"], stored["profile_id"]) == (EVENT.name, current)


# --- guardas: o que continua valendo (passam antes e depois da correção) ------------------


def test_rn016_guard_rename_open_event_without_race(student: Student, _clock: list[str]) -> None:
    _create_event()
    _clock[0] = LATER

    response = _put({"name": NEW_NAME, "status": "OPEN"})

    assert response["statusCode"] == 200, response["body"]
    stored = _event_item()
    assert (stored["name"], stored["status"], stored["updated_at"]) == (NEW_NAME, "OPEN", LATER)


def test_rn016_guard_rename_open_event_with_exam_in_progress(
    student: Student, _clock: list[str]
) -> None:
    _create_event()
    _attend(student)
    _clock[0] = LATER

    response = _put({"name": NEW_NAME, "status": "OPEN"})

    assert response["statusCode"] == 200, response["body"]
    stored = _event_item()
    assert (stored["name"], stored["status"], int(stored["exam_count"])) == (NEW_NAME, "OPEN", 1)


@pytest.mark.parametrize("to_main", [False, True], ids=["para-perfil-gravado", "para-o-principal"])
def test_rn016_guard_profile_change_of_open_event_without_race(
    student: Student, _clock: list[str], to_main: bool
) -> None:
    stored_profile = _store_profile("Perfil do Sensei")
    current, target = (
        (stored_profile, MAIN_PROFILE_ID) if to_main else (MAIN_PROFILE_ID, stored_profile)
    )
    _create_event(profile_id=current)
    _clock[0] = LATER

    response = _put({"name": NEW_NAME, "status": "OPEN", "profile_id": target})

    assert response["statusCode"] == 200, response["body"]
    stored = _event_item()
    assert (stored["name"], stored["status"], stored["profile_id"]) == (NEW_NAME, "OPEN", target)


def test_rn016_guard_reopen_closed_event_on_purpose(student: Student, _clock: list[str]) -> None:
    _create_event(status=EventStatus.CLOSED)
    _clock[0] = LATER

    response = _put({"name": NEW_NAME, "status": "OPEN"})

    assert response["statusCode"] == 200, response["body"]
    assert response_json(response)["status"] == "OPEN"
    stored = _event_item()
    assert (stored["name"], stored["status"], stored["updated_at"]) == (NEW_NAME, "OPEN", LATER)


def test_rn016_guard_reopen_with_profile_change_on_purpose(
    student: Student, _clock: list[str]
) -> None:
    profile_id = _store_profile("Perfil do Sensei")
    _create_event(status=EventStatus.CLOSED)
    _clock[0] = LATER

    response = _put({"name": NEW_NAME, "status": "OPEN", "profile_id": profile_id})

    assert response["statusCode"] == 200, response["body"]
    stored = _event_item()
    assert (stored["status"], stored["profile_id"]) == ("OPEN", profile_id)


@pytest.mark.parametrize(
    "other_edit",
    [
        pytest.param({"name": EVENT.name, "status": "OPEN"}, id="outro-reabriu"),
        pytest.param({"name": "Exame antigo", "status": "CLOSED"}, id="outro-renomeou-encerrado"),
    ],
)
def test_rn016_guard_reopen_with_stale_closed_read_is_accepted(
    student: Student,
    _clock: list[str],
    monkeypatch: pytest.MonkeyPatch,
    other_edit: dict[str, Any],
) -> None:
    # Reabrir é pedido de propósito: não depende da situação no instante da gravação.
    _create_event(status=EventStatus.CLOSED)
    raced: list[int] = []

    def other() -> None:
        _clock[0] = RACE
        raced.append(_put(other_edit, user=OTHER_EXAMINER)["statusCode"])

    _clock[0] = LATER
    fired = _race(monkeypatch, _events_write, other)

    response = _put({"name": NEW_NAME, "status": "OPEN"})

    assert fired and raced == [200]
    assert response["statusCode"] == 200, response["body"]
    stored = _event_item()
    assert (stored["name"], stored["status"], stored["updated_at"]) == (NEW_NAME, "OPEN", LATER)


def test_rn016_guard_rename_with_stale_open_read_after_close_and_reopen_is_accepted(
    student: Student, _clock: list[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    # Encerrado e reaberto no meio: no instante da gravação o evento está aberto,
    # então a edição que o mantém aberto grava (vale a situação gravada, não a lida).
    _create_event()
    raced: list[int] = []

    def close_and_reopen() -> None:
        _clock[0] = RACE
        raced.append(_close_by_put()["statusCode"])
        raced.append(
            _put({"name": EVENT.name, "status": "OPEN"}, user=OTHER_EXAMINER)["statusCode"]
        )

    _clock[0] = LATER
    fired = _race(monkeypatch, _events_write, close_and_reopen)

    response = _put({"name": NEW_NAME, "status": "OPEN"})

    assert fired and raced == [200, 200]
    assert response["statusCode"] == 200, response["body"]
    stored = _event_item()
    assert (stored["name"], stored["status"], stored["updated_at"]) == (NEW_NAME, "OPEN", LATER)


def test_rn016_guard_rename_closed_event_keeping_it_closed(
    student: Student, _clock: list[str]
) -> None:
    _create_event(status=EventStatus.CLOSED)
    _clock[0] = LATER

    response = _put({"name": NEW_NAME, "status": "CLOSED"})

    assert response["statusCode"] == 200, response["body"]
    stored = _event_item()
    assert (stored["name"], stored["status"], stored["updated_at"]) == (NEW_NAME, "CLOSED", LATER)


def test_rn016_guard_close_open_event_without_exams(student: Student, _clock: list[str]) -> None:
    _create_event()
    _clock[0] = LATER

    response = _put({"name": EVENT.name, "status": "CLOSED"})

    assert response["statusCode"] == 200, response["body"]
    stored = _event_item()
    assert (stored["status"], stored["updated_at"]) == ("CLOSED", LATER)
