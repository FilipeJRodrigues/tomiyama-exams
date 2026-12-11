"""Encerrar ou reabrir pela janela gravava o nome antigo por cima da renomeação (RN016).

Erro observado (card #221): a janela de Encerrar/Reabrir do frontend envia
``PUT /events/{id}`` com ``name`` igual ao nome da lista em cache, porque o
``name`` é obrigatório no ``PUT`` (``domain.events.update_event`` usa
``validation.required_str``). Se outro examinador renomeou o evento e a lista
não foi relida, encerrar ou reabrir grava o nome antigo por cima do novo
(perda de atualização). E, mesmo que o frontend deixasse de enviar o nome, todas
as gravações do ``PUT`` (``save_event``, ``save_open_event``,
``save_closed_event``, ``close_event`` e as trocas de perfil) reescrevem todos os
campos do evento, nome incluído (``_rewrite_arguments``; só o ``profile_id`` fica
de fora): uma renomeação gravada entre a leitura e a gravação do pedido também
seria desfeita.

Esperado (decisão do responsável de 2026-12-11, opção (a) do card): ``name`` no
``PUT /events/{id}`` passa a ser opcional. Ausente ou ``null``, mantém o nome
gravado, e a gravação não escreve o atributo ``name``: a renomeação feita por
outro examinador entre a leitura e a gravação também é mantida. ``name`` vazio
ou só com espaços continua 400 "Campo obrigatório: Nome", e acima do limite
(80 caracteres, ``domain.events.MAX_NAME``) o 400 de sempre. Com ``name``
presente, nada muda. As outras regras do ``PUT`` continuam: ``status`` opcional
(#212), encerrar com exames em andamento → 409 (#198), condições da situação
gravada (#212), troca de perfil (#144) e a ordem das recusas (README, "Ordem das
recusas do ``PUT /events/{id}``").

A corrida é simulada como nos testes do #212: logo antes da primeira gravação
do pedido em ``Events``, o outro examinador renomeia o evento pela rota, com o
relógio adiantado.

Issue: #221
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
    GUARDIAN,
    api_event,
    dynamodb_snapshot,
    dynamodb_tables_of,
    make_student,
    response_json,
)

from domain import dates
from domain import requirement_profiles as profile_rules
from domain.events import MAX_NAME, EventStatus, ExamEvent
from domain.requirement_profiles import MAIN_PROFILE_ID
from domain.students import Student
from domain.users import ADMIN_GROUP, User
from handlers import events as event_handlers
from handlers import exams as exam_handlers
from repository import events as event_repo
from repository import requirement_profiles as profile_repo
from repository import students as student_repo
from repository.tables import EVENTS_TABLE_ENV, table

NOW = "2026-12-11T12:00:00+00:00"
LATER = "2026-12-11T15:00:00+00:00"
RACE = "2026-12-11T14:00:00+00:00"
TODAY = date(2026, 12, 11)
OPEN, CLOSED = EventStatus.OPEN, EventStatus.CLOSED
# O nome que a lista do frontend tinha em cache (o da criação).
EVENT = ExamEvent("event-1", "Exame março/2027", date(2027, 3, 20), OPEN, NOW, NOW)
# O nome que o outro examinador gravou.
RENAMED = "Exame março/2027 (turma da tarde)"
NAME_REQUIRED = "Campo obrigatório: Nome"
NAME_INVALID = "Nome: valor inválido"
NAME_TOO_LONG = f"Nome: máximo de {MAX_NAME} caracteres"
CLOSE_IN_PROGRESS = (
    "Não é possível encerrar o evento com exames em andamento."
    " Decida ou remova a presença de 1 aluno primeiro."
)
# O examinador que renomeia o evento antes ou no meio do pedido.
OTHER_EXAMINER = User(
    sub="examiner-2", email="examinador2@example.com", groups=frozenset({ADMIN_GROUP})
)

TO_MAIN = pytest.mark.parametrize(
    "to_main", [False, True], ids=["para-perfil-gravado", "para-o-principal"]
)


@pytest.fixture(autouse=True)
def _clock(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    now = [NOW]
    monkeypatch.setattr(dates, "today", lambda: TODAY)
    monkeypatch.setattr(dates, "utc_now_iso", lambda: now[0])
    return now


@pytest.fixture(autouse=True)
def _tables(seeded: None) -> None:
    """Tabelas do moto com as faixas carregadas (o aluno do exame em andamento usa uma)."""


# --- helpers ----------------------------------------------------------------------------


def _store_profile() -> str:
    """Grava um perfil pronto (sem itens: o evento só confere o status)."""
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


def _create_event(status: EventStatus = OPEN, profile_id: str = MAIN_PROFILE_ID) -> None:
    event_repo.create_event(replace(EVENT, status=status, profile_id=profile_id))


def _put(body: Any, user: User | None = EXAMINER, event_id: str = EVENT.id) -> dict[str, Any]:
    return event_handlers.update_event(api_event(user, path={"id": event_id}, body=body), None)


def _rename_by_other() -> None:
    """O outro examinador renomeia o evento pela rota, mantendo a situação gravada."""
    response = _put({"name": RENAMED}, user=OTHER_EXAMINER)
    assert response["statusCode"] == 200, f"a renomeação do outro examinador: {response['body']}"


def _attend() -> None:
    student: Student = replace(make_student(), id="student-1", full_name="Ana")
    student_repo.create_student(student)
    response = exam_handlers.confirm_attendance(
        api_event(EXAMINER, path={"id": EVENT.id}, body={"student_id": student.id}), None
    )
    assert response["statusCode"] == 201, response["body"]


def _event_item() -> dict[str, Any]:
    item = table(EVENTS_TABLE_ENV).get_item(Key={"id": EVENT.id}, ConsistentRead=True).get("Item")
    assert item is not None, "o evento sumiu"
    return item


def _before_first_event_write(
    monkeypatch: pytest.MonkeyPatch, action: Callable[[], None]
) -> list[str]:
    """Roda ``action`` uma vez, logo antes da primeira gravação (qualquer uma) em ``Events``.

    As chamadas de ``action`` vão ao moto sem disparar de novo.
    """
    events_table = os.environ[EVENTS_TABLE_ENV]
    original = BaseClient._make_api_call
    fired: list[str] = []

    def patched(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        if (
            not fired
            and operation_name in DYNAMODB_WRITES
            and events_table in dynamodb_tables_of(api_params)
        ):
            fired.append(operation_name)
            action()
        return original(self, operation_name, api_params)

    monkeypatch.setattr(BaseClient, "_make_api_call", patched)
    return fired


class _RenamingMeanwhile:
    """A renomeação concorrente: roda com o relógio em ``RACE`` e guarda o nome gravado."""

    def __init__(self, clock: list[str]) -> None:
        self._clock = clock
        self.name_after: str | None = None

    def __call__(self) -> None:
        self._clock[0] = RACE
        _rename_by_other()
        self.name_after = _event_item()["name"]


def _assert_ok(response: dict[str, Any], status: EventStatus) -> dict[str, Any]:
    assert response["statusCode"] == 200, response["body"]
    body = response_json(response)
    assert body["status"] == status.value
    return body


# --- o erro: sem ``name``, o PUT é recusado (a janela precisa reenviar o nome antigo) -----


SEM_NOME_ENCERRAR = [
    pytest.param({"status": "CLOSED"}, id="so-a-situacao"),
    pytest.param({"name": None, "status": "CLOSED"}, id="nome-null"),
]
SEM_NOME_REABRIR = [
    pytest.param({"status": "OPEN"}, id="so-a-situacao"),
    pytest.param({"name": None, "status": "OPEN"}, id="nome-null"),
]


@pytest.mark.parametrize("body", SEM_NOME_ENCERRAR)
def test_rn016_close_without_name_keeps_the_stored_rename(
    _clock: list[str], body: dict[str, Any]
) -> None:
    # Evento aberto sem exames, renomeado por outro examinador depois que a lista foi lida.
    _create_event(OPEN)
    _rename_by_other()
    _clock[0] = LATER

    response = _put(body)

    answered = _assert_ok(response, CLOSED)
    assert answered["name"] == RENAMED
    stored = _event_item()
    assert (stored["name"], stored["status"], stored["updated_at"]) == (RENAMED, "CLOSED", LATER)


@pytest.mark.parametrize("body", SEM_NOME_REABRIR)
def test_rn016_reopen_without_name_keeps_the_stored_rename(
    _clock: list[str], body: dict[str, Any]
) -> None:
    _create_event(CLOSED)
    _rename_by_other()
    _clock[0] = LATER

    response = _put(body)

    answered = _assert_ok(response, OPEN)
    assert answered["name"] == RENAMED
    stored = _event_item()
    assert (stored["name"], stored["status"], stored["updated_at"]) == (RENAMED, "OPEN", LATER)


RACE_CASES = [
    pytest.param(OPEN, {"status": "CLOSED"}, CLOSED, id="encerrar"),
    pytest.param(CLOSED, {"status": "OPEN"}, OPEN, id="reabrir"),
    pytest.param(OPEN, {"status": "OPEN"}, OPEN, id="manter-aberto"),
    pytest.param(CLOSED, {"status": "CLOSED"}, CLOSED, id="manter-encerrado"),
    pytest.param(OPEN, {"name": None, "status": "CLOSED"}, CLOSED, id="encerrar-nome-null"),
    pytest.param(OPEN, {}, OPEN, id="corpo-vazio-aberto"),
    pytest.param(CLOSED, {}, CLOSED, id="corpo-vazio-encerrado"),
]


@pytest.mark.parametrize(("initial", "body", "final"), RACE_CASES)
def test_rn016_edit_without_name_keeps_rename_made_between_read_and_write(
    _clock: list[str],
    monkeypatch: pytest.MonkeyPatch,
    initial: EventStatus,
    body: dict[str, Any],
    final: EventStatus,
) -> None:
    # O pedido lê o evento com o nome antigo; antes de gravar, outro examinador o renomeia.
    _create_event(initial)
    renaming = _RenamingMeanwhile(_clock)
    _clock[0] = LATER
    fired = _before_first_event_write(monkeypatch, renaming)

    response = _put(body)

    _assert_ok(response, final)
    assert fired, "a corrida não aconteceu: o pedido não gravou nada em Events"
    assert renaming.name_after == RENAMED
    stored = _event_item()
    assert stored["name"] == RENAMED, "o nome lido no começo do pedido desfez a renomeação"
    assert stored["status"] == final.value


@pytest.mark.parametrize("initial", [OPEN, CLOSED], ids=["aberto", "encerrado"])
def test_rn016_empty_body_changes_neither_name_nor_status(
    _clock: list[str], initial: EventStatus
) -> None:
    _create_event(initial)
    _clock[0] = LATER

    response = _put({})

    answered = _assert_ok(response, initial)
    assert answered["name"] == EVENT.name
    stored = _event_item()
    assert (stored["name"], stored["status"]) == (EVENT.name, initial.value)


@TO_MAIN
def test_rn016_profile_change_without_name_keeps_the_name(_clock: list[str], to_main: bool) -> None:
    current, target = _profiles(to_main)
    _create_event(OPEN, current)
    _rename_by_other()
    _clock[0] = LATER

    response = _put({"profile_id": target})

    answered = _assert_ok(response, OPEN)
    assert (answered["name"], answered["profile_id"]) == (RENAMED, target)
    stored = _event_item()
    assert (stored["name"], stored["status"], stored["profile_id"]) == (RENAMED, "OPEN", target)


PROFILE_RACE_CASES = [
    # change_event_profile (mantém a situação lida).
    pytest.param({}, OPEN, id="so-o-perfil"),
    # change_event_profile_and_status (evento sem exames encerrado junto com a troca).
    pytest.param({"status": "CLOSED"}, CLOSED, id="perfil-e-encerrar"),
]


@pytest.mark.parametrize(("extra", "final"), PROFILE_RACE_CASES)
@TO_MAIN
def test_rn016_profile_change_without_name_keeps_rename_made_between_read_and_write(
    _clock: list[str],
    monkeypatch: pytest.MonkeyPatch,
    to_main: bool,
    extra: dict[str, Any],
    final: EventStatus,
) -> None:
    current, target = _profiles(to_main)
    _create_event(OPEN, current)
    renaming = _RenamingMeanwhile(_clock)
    _clock[0] = LATER
    fired = _before_first_event_write(monkeypatch, renaming)

    response = _put({"profile_id": target, **extra})

    answered = _assert_ok(response, final)
    assert answered["profile_id"] == target
    assert fired, "a corrida não aconteceu: o pedido não gravou nada em Events"
    assert renaming.name_after == RENAMED
    stored = _event_item()
    assert stored["name"] == RENAMED, "o nome lido no começo do pedido desfez a renomeação"
    assert (stored["status"], stored["profile_id"]) == (final.value, target)


def test_rn016_close_without_name_with_exam_in_progress_is_refused_with_the_exams_409(
    _clock: list[str],
) -> None:
    # A recusa do #198 continua valendo sem o nome no corpo (e não vira um 400 do nome).
    _create_event(OPEN)
    _attend()
    before = dynamodb_snapshot()
    _clock[0] = LATER

    response = _put({"status": "CLOSED"})

    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": CLOSE_IN_PROGRESS}
    assert dynamodb_snapshot() == before


@pytest.mark.parametrize(
    ("body", "message"),
    [
        pytest.param({"status": "ARQUIVADO"}, "Situação: valor inválido", id="situacao-invalida"),
        pytest.param(
            {"exam_date": "2027-03-21", "status": "CLOSED"},
            "A data do evento não pode ser alterada",
            id="data-alterada",
        ),
    ],
)
def test_rn016_without_name_the_other_fields_are_still_checked(
    body: dict[str, Any], message: str
) -> None:
    # Sem o nome, o 400 é o do campo errado (hoje o do nome encobre os outros).
    _create_event(OPEN)
    before = dynamodb_snapshot()

    response = _put(body)

    assert response["statusCode"] == 400, response["body"]
    assert response_json(response) == {"message": message}
    assert dynamodb_snapshot() == before


# --- guardas: o que continua valendo (passam antes e depois da correção) ------------------


@pytest.mark.parametrize(
    ("body", "message"),
    [
        pytest.param({"name": ""}, NAME_REQUIRED, id="vazio"),
        pytest.param({"name": "   "}, NAME_REQUIRED, id="so-espacos"),
        pytest.param({"name": "", "status": "CLOSED"}, NAME_REQUIRED, id="vazio-encerrando"),
        pytest.param({"name": "   ", "status": "CLOSED"}, NAME_REQUIRED, id="espacos-encerrando"),
        pytest.param({"name": "x" * (MAX_NAME + 1)}, NAME_TOO_LONG, id="acima-do-limite"),
        pytest.param(
            {"name": "x" * (MAX_NAME + 1), "status": "CLOSED"},
            NAME_TOO_LONG,
            id="acima-do-limite-encerrando",
        ),
        pytest.param({"name": 123}, NAME_INVALID, id="numero"),
        pytest.param({"name": ["Exame"], "status": "CLOSED"}, NAME_INVALID, id="lista"),
    ],
)
def test_rn016_guard_blank_long_or_wrong_type_name_is_still_refused(
    _clock: list[str], body: dict[str, Any], message: str
) -> None:
    _create_event(OPEN)
    before = dynamodb_snapshot()
    _clock[0] = LATER

    response = _put(body)

    assert response["statusCode"] == 400, response["body"]
    assert response_json(response) == {"message": message}
    assert dynamodb_snapshot() == before


@pytest.mark.parametrize("initial", [OPEN, CLOSED], ids=["aberto", "encerrado"])
def test_rn016_guard_rename_only_keeps_the_status(_clock: list[str], initial: EventStatus) -> None:
    _create_event(initial)
    _clock[0] = LATER

    response = _put({"name": "Novo"})

    answered = _assert_ok(response, initial)
    assert answered["name"] == "Novo"
    stored = _event_item()
    assert (stored["name"], stored["status"], stored["updated_at"]) == (
        "Novo",
        initial.value,
        LATER,
    )


def test_rn016_guard_name_at_the_limit_is_accepted(_clock: list[str]) -> None:
    _create_event(OPEN)

    response = _put({"name": "x" * MAX_NAME, "status": "CLOSED"})

    _assert_ok(response, CLOSED)
    assert _event_item()["name"] == "x" * MAX_NAME


def test_rn016_guard_close_with_name_still_writes_the_name_sent(
    _clock: list[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    # Com o nome no corpo, nada muda: o nome enviado é gravado, mesmo que outro
    # examinador tenha renomeado o evento no meio (a última gravação vale).
    _create_event(OPEN)
    renaming = _RenamingMeanwhile(_clock)
    _clock[0] = LATER
    fired = _before_first_event_write(monkeypatch, renaming)

    response = _put({"name": "Nome enviado", "status": "CLOSED"})

    _assert_ok(response, CLOSED)
    assert fired and renaming.name_after == RENAMED
    stored = _event_item()
    assert (stored["name"], stored["status"]) == ("Nome enviado", "CLOSED")


def test_rn016_guard_close_with_name_and_exam_in_progress_is_refused(_clock: list[str]) -> None:
    _create_event(OPEN)
    _attend()
    before = dynamodb_snapshot()
    _clock[0] = LATER

    response = _put({"name": EVENT.name, "status": "CLOSED"})

    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": CLOSE_IN_PROGRESS}
    assert dynamodb_snapshot() == before


@pytest.mark.parametrize(
    ("user", "event_id", "status_code"),
    [
        pytest.param(None, EVENT.id, 401, id="sem-login"),
        pytest.param(GUARDIAN, EVENT.id, 403, id="responsavel"),
        pytest.param(EXAMINER, "nao-existe", 404, id="evento-inexistente"),
    ],
)
def test_rn016_guard_refusals_before_the_body_without_name(
    user: User | None, event_id: str, status_code: int
) -> None:
    _create_event(OPEN)
    before = dynamodb_snapshot()

    response = _put({"status": "CLOSED"}, user=user, event_id=event_id)

    assert response["statusCode"] == status_code, response["body"]
    assert dynamodb_snapshot() == before
