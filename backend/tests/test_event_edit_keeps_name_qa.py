"""Cobertura do QA no #221: o ``name`` opcional no ``PUT /events/{id}`` (RN016).

Decisão do responsável de 2026-12-11: sem ``name`` (ausente ou ``null``), o
nome gravado é mantido e nenhuma gravação do pedido escreve o atributo. Aqui
ficam os casos além da regressão (``tests/regression/test_221_*``) e dos
testes do domínio e do repositório (``test_event_edit_keeps_name.py``):

- ``name`` de tipos estranhos (``false``, ``true``, ``0``, ``0.0``, ``{}``,
  ``[]``) pela rota: 400 "Nome: valor inválido" e nada gravado;
- a ordem das recusas sem o nome (``status``, ``exam_date``, ``profile_id``,
  perfil inexistente, evento com exames) e com o nome de tipo errado;
- o corpo que não é objeto continua 400 (só ``{}`` vale como edição vazia);
- a rota chama cada gravação sem ``keep_name`` quando o nome vem no corpo, e
  com ``keep_name=True`` quando não vem (``_name_option``);
- corridas com o ``POST /events/{id}/close`` (#211) e com a remoção de
  presença (#210): o nome e os contadores gravados pelos outros pedidos ficam;
- a nova tentativa da gravação presa por uma transação também deixa o nome
  de fora;
- um nome antigo acima do limite atual não impede encerrar sem o nome.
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
from repository.tables import EVENTS_TABLE_ENV, EXAM_COUNT, EXAM_REMOVALS, table

NOW = "2026-12-11T12:00:00+00:00"
LATER = "2026-12-11T15:00:00+00:00"
RACE = "2026-12-11T14:00:00+00:00"
TODAY = date(2026, 12, 11)
OPEN, CLOSED = EventStatus.OPEN, EventStatus.CLOSED
EVENT = ExamEvent("event-1", "Exame março/2027", date(2027, 3, 20), OPEN, NOW, NOW)
RENAMED = "Exame março/2027 (turma da tarde)"
NAME_INVALID = "Nome: valor inválido"
TRY_AGAIN = "Outra alteração está em andamento. Tente de novo."
CLOSE_IN_PROGRESS = (
    "Não é possível encerrar o evento com exames em andamento."
    " Decida ou remova a presença de 1 aluno primeiro."
)
PROFILE_LOCKED = (
    "O perfil de requisitos do evento não pode ser alterado depois que o evento tem exames"
)
INVALID_BODY = "Corpo da requisição inválido: envie um objeto JSON"
OTHER_EXAMINER = User(
    sub="examiner-2", email="examinador2@example.com", groups=frozenset({ADMIN_GROUP})
)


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


def _create_event(status: EventStatus = OPEN, **changes: Any) -> None:
    event_repo.create_event(replace(EVENT, status=status, **changes))


def _put(body: Any, user: User = EXAMINER) -> dict[str, Any]:
    return event_handlers.update_event(api_event(user, path={"id": EVENT.id}, body=body), None)


def _ok(response: dict[str, Any], status_code: int = 200) -> dict[str, Any]:
    assert response["statusCode"] == status_code, response["body"]
    return response_json(response) if response.get("body") else {}


def _refused(response: dict[str, Any], status_code: int, message: str) -> None:
    assert response["statusCode"] == status_code, response["body"]
    assert response_json(response) == {"message": message}


def _attend(student: Student) -> str:
    """Confirma a presença de ``student`` pela rota; devolve o id do exame."""
    response = exam_handlers.confirm_attendance(
        api_event(OTHER_EXAMINER, path={"id": EVENT.id}, body={"student_id": student.id}), None
    )
    return str(_ok(response, 201)["id"])


def _remove(student: Student) -> None:
    response = exam_handlers.remove_attendance(
        api_event(OTHER_EXAMINER, path={"id": EVENT.id, "student_id": student.id}), None
    )
    _ok(response, 204)


def _rename_by_other() -> None:
    _ok(_put({"name": RENAMED}, user=OTHER_EXAMINER))


def _close_by_post(removals: list[dict[str, str]]) -> None:
    _ok(
        event_handlers.close_with_removals(
            api_event(
                OTHER_EXAMINER, path={"id": EVENT.id}, body={"remove_attendance_of": removals}
            ),
            None,
        )
    )


def _stored() -> dict[str, Any]:
    item = table(EVENTS_TABLE_ENV).get_item(Key={"id": EVENT.id}, ConsistentRead=True).get("Item")
    assert item is not None, "o evento sumiu"
    return item


def _force_status(status: EventStatus) -> None:
    """Grava a situação direto na tabela (evento encerrado de antes do #198, com exames)."""
    table(EVENTS_TABLE_ENV).update_item(
        Key={"id": EVENT.id},
        UpdateExpression="SET #s = :s",
        ExpressionAttributeNames={"#s": "status"},
        ExpressionAttributeValues={":s": status.value},
    )


def _before_first_event_write(
    monkeypatch: pytest.MonkeyPatch, clock: list[str], action: Callable[[], None]
) -> list[str]:
    """Roda ``action`` (com o relógio em ``RACE``) logo antes da 1ª gravação em ``Events``."""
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
            saved = clock[0]
            clock[0] = RACE
            action()
            clock[0] = saved
        return original(self, operation_name, api_params)

    monkeypatch.setattr(BaseClient, "_make_api_call", patched)
    return fired


# --- tipos estranhos no ``name``: 400, nada gravado ----------------------------------------


@pytest.mark.parametrize(
    "body",
    [
        pytest.param({"name": False}, id="false"),
        pytest.param({"name": True, "status": "CLOSED"}, id="true-encerrando"),
        pytest.param({"name": 0}, id="zero"),
        pytest.param({"name": 0.0, "status": "OPEN"}, id="zero-float"),
        pytest.param({"name": {}}, id="objeto-vazio"),
        pytest.param({"name": []}, id="lista-vazia"),
        pytest.param({"name": {"pt": "Exame"}, "status": "CLOSED"}, id="objeto"),
    ],
)
@pytest.mark.parametrize("initial", [OPEN, CLOSED], ids=["aberto", "encerrado"])
def test_rn016_update_name_of_another_type_is_refused_without_writing(
    seeded: None, _clock: list[str], initial: EventStatus, body: dict[str, Any]
) -> None:
    # ``false``, ``0`` e ``{}`` não são "sem nome": só a ausência e o ``null`` mantêm o nome.
    _create_event(initial)
    before = dynamodb_snapshot()
    _clock[0] = LATER

    _refused(_put(body), 400, NAME_INVALID)
    assert dynamodb_snapshot() == before


# --- ordem das recusas -------------------------------------------------------------------


@pytest.mark.parametrize(
    ("body", "message"),
    [
        pytest.param(
            {"name": False, "status": "ARQUIVADO", "exam_date": "2027-01-01"},
            NAME_INVALID,
            id="nome-de-outro-tipo-antes-da-situacao",
        ),
        pytest.param(
            {"name": None, "status": "ARQUIVADO", "exam_date": "2027-01-01", "profile_id": 7},
            "Situação: valor inválido",
            id="nome-null-situacao-antes-da-data",
        ),
        pytest.param(
            {"exam_date": "2027-01-01", "profile_id": 7},
            "A data do evento não pode ser alterada",
            id="data-antes-do-perfil",
        ),
        pytest.param(
            {"exam_date": "20270320"},
            "Data do exame: data inválida (use AAAA-MM-DD)",
            id="data-mal-formada",
        ),
        pytest.param(
            {"status": "CLOSED", "profile_id": 7}, "Perfil: valor inválido", id="perfil-tipo"
        ),
        pytest.param(
            {"profile_id": "p" * 65}, "Perfil: máximo de 64 caracteres", id="perfil-longo"
        ),
    ],
)
def test_rn016_update_without_name_refusal_order(
    seeded: None, body: dict[str, Any], message: str
) -> None:
    _create_event(OPEN)
    before = dynamodb_snapshot()

    _refused(_put(body), 400, message)
    assert dynamodb_snapshot() == before


def test_rn016_update_without_name_unknown_profile_is_404_before_the_exams_409(
    student: Student,
) -> None:
    # Perfil inexistente (404) vem antes do evento com exames (409) e do encerramento.
    _create_event(OPEN)
    _attend(student)
    before = dynamodb_snapshot()

    _refused(
        _put({"profile_id": "nao-existe", "status": "CLOSED"}),
        404,
        "Perfil de requisitos não encontrado",
    )
    assert dynamodb_snapshot() == before


def test_rn016_update_without_name_profile_change_and_closing_with_exams_is_the_profile_409(
    student: Student,
) -> None:
    profile_id = _store_profile()
    _create_event(OPEN)
    _attend(student)
    before = dynamodb_snapshot()

    _refused(_put({"profile_id": profile_id, "status": "CLOSED"}), 409, PROFILE_LOCKED)
    assert dynamodb_snapshot() == before


@pytest.mark.parametrize(
    "body",
    [
        pytest.param(None, id="sem-corpo"),
        pytest.param([], id="lista"),
        pytest.param("CLOSED", id="texto"),
        pytest.param(0, id="numero"),
    ],
)
def test_rn016_update_body_not_an_object_is_still_400(seeded: None, body: Any) -> None:
    # Só ``{}`` é a edição vazia (200); um corpo que não é objeto continua recusado.
    _create_event(OPEN)
    before = dynamodb_snapshot()

    _refused(_put(body), 400, INVALID_BODY)
    assert dynamodb_snapshot() == before


# --- a rota chama cada gravação com ``keep_name`` só quando o nome não vem ----------------


# (gravação trocada pelo registrador, situação inicial, corpo sem o nome, perfil novo)
WRITE_CASES = [
    pytest.param("save_open_event", OPEN, {}, None, id="save_open_event"),
    pytest.param("save_closed_event", CLOSED, {}, None, id="save_closed_event"),
    pytest.param("close_event", OPEN, {"status": "CLOSED"}, None, id="close_event"),
    pytest.param("save_event", CLOSED, {"status": "OPEN"}, None, id="save_event"),
    pytest.param("change_event_profile", OPEN, {}, _store_profile, id="change_event_profile"),
    pytest.param(
        "change_event_profile_and_status",
        OPEN,
        {"status": "CLOSED"},
        _store_profile,
        id="change_event_profile_and_status",
    ),
]


@pytest.mark.parametrize(("write", "initial", "body", "profile"), WRITE_CASES)
@pytest.mark.parametrize("with_name", [False, True], ids=["sem-nome", "com-nome"])
def test_rn016_update_calls_the_write_with_keep_name_only_without_name(
    seeded: None,
    monkeypatch: pytest.MonkeyPatch,
    write: str,
    initial: EventStatus,
    body: dict[str, Any],
    profile: Callable[[], str] | None,
    with_name: bool,
) -> None:
    _create_event(initial)
    sent = dict(body)
    if profile is not None:
        sent["profile_id"] = profile()
    if with_name:
        sent["name"] = "Novo"
    calls: list[tuple[tuple[Any, ...], dict[str, Any]]] = []

    def recorder(*args: Any, **kwargs: Any) -> bool:
        calls.append((args, kwargs))
        return True

    monkeypatch.setattr(event_repo, write, recorder)

    answered = _ok(_put(sent))

    assert len(calls) == 1, f"{write} chamada {len(calls)} vezes"
    args, kwargs = calls[0]
    assert kwargs == ({} if with_name else {"keep_name": True})
    assert args[0].name == ("Novo" if with_name else EVENT.name)
    assert answered["name"] == ("Novo" if with_name else EVENT.name)


# --- corridas com o ``POST /events/{id}/close`` (#211) -------------------------------------


def test_rn016_empty_edit_of_open_event_closed_by_post_meanwhile_is_409_and_keeps_it_closed(
    seeded: None, _clock: list[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    # ``PUT {}`` mantém a situação lida (aberto): o evento encerrado no meio não reabre.
    _create_event(OPEN)
    _clock[0] = LATER
    fired = _before_first_event_write(monkeypatch, _clock, lambda: _close_by_post([]))

    _refused(_put({}), 409, TRY_AGAIN)

    assert fired
    stored = _stored()
    assert (stored["name"], stored["status"], stored["updated_at"]) == (
        EVENT.name,
        "CLOSED",
        RACE,
    )


def test_rn016_close_without_name_after_rename_and_post_close_meanwhile_keeps_the_rename(
    seeded: None, _clock: list[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    # Outro examinador renomeia e encerra pelo POST entre a leitura e a gravação do
    # ``PUT {"status": "CLOSED"}``: os contadores não mudaram, o encerramento grava de
    # novo a situação e o nome renomeado fica.
    _create_event(OPEN)
    _clock[0] = LATER

    def rename_and_close() -> None:
        _rename_by_other()
        _close_by_post([])

    fired = _before_first_event_write(monkeypatch, _clock, rename_and_close)

    answered = _ok(_put({"status": "CLOSED"}))

    assert fired
    assert answered["status"] == "CLOSED"
    stored = _stored()
    assert (stored["name"], stored["status"]) == (RENAMED, "CLOSED")


def test_rn016_post_close_keeps_a_rename_made_between_its_read_and_its_write(
    student: Student, _clock: list[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    # ``closing_update_item`` não grava o nome: a renomeação no meio do encerramento fica.
    _create_event(OPEN)
    exam_id = _attend(student)
    _clock[0] = LATER
    fired = _before_first_event_write(monkeypatch, _clock, _rename_by_other)

    _close_by_post([{"student_id": student.id, "exam_id": exam_id}])

    assert fired
    stored = _stored()
    assert (stored["name"], stored["status"]) == (RENAMED, "CLOSED")


# --- corridas com a remoção de presença (#210) --------------------------------------------


@pytest.mark.parametrize(
    ("initial", "body", "final"),
    [
        pytest.param(CLOSED, {"status": "OPEN"}, OPEN, id="reabrir"),
        pytest.param(CLOSED, {"status": "CLOSED"}, CLOSED, id="manter-encerrado"),
        pytest.param(CLOSED, {}, CLOSED, id="corpo-vazio-encerrado"),
        pytest.param(OPEN, {}, OPEN, id="corpo-vazio-aberto"),
    ],
)
def test_rn016_edit_without_name_keeps_rename_and_counters_of_a_removal_meanwhile(
    student: Student,
    _clock: list[str],
    monkeypatch: pytest.MonkeyPatch,
    initial: EventStatus,
    body: dict[str, Any],
    final: EventStatus,
) -> None:
    # Um exame em andamento (num evento encerrado, de antes do #198); entre a leitura e a
    # gravação do pedido, outro examinador renomeia o evento e remove a presença (RN020).
    _create_event(OPEN)
    _attend(student)
    if initial is CLOSED:
        _force_status(CLOSED)
    _clock[0] = LATER

    def rename_and_remove() -> None:
        _rename_by_other()
        _remove(student)

    fired = _before_first_event_write(monkeypatch, _clock, rename_and_remove)

    answered = _ok(_put(body))

    assert fired
    assert answered["status"] == final.value
    stored = _stored()
    assert (stored["name"], stored["status"], stored["updated_at"]) == (
        RENAMED,
        final.value,
        LATER,
    )
    assert (int(stored[EXAM_COUNT]), int(stored[EXAM_REMOVALS])) == (0, 1)


@pytest.mark.parametrize(
    ("remove_too", "message"),
    [
        pytest.param(False, CLOSE_IN_PROGRESS, id="presenca-no-meio"),
        pytest.param(True, TRY_AGAIN, id="presenca-e-remocao-no-meio"),
    ],
)
def test_rn016_close_without_name_with_attendance_meanwhile_is_refused_and_keeps_the_rename(
    student: Student,
    _clock: list[str],
    monkeypatch: pytest.MonkeyPatch,
    remove_too: bool,
    message: str,
) -> None:
    # Entre a contagem dos exames e a gravação do encerramento, outro examinador
    # confirma uma presença (e, no 2º caso, a remove: o ABA do #199) e renomeia o
    # evento. Os contadores mudaram: o encerramento é recusado, nada dele é gravado,
    # e o nome e os contadores dos outros pedidos ficam.
    _create_event(OPEN)
    _clock[0] = LATER

    def attend_and_rename() -> None:
        _attend(student)
        if remove_too:
            _remove(student)
        _rename_by_other()

    fired = _before_first_event_write(monkeypatch, _clock, attend_and_rename)

    _refused(_put({"status": "CLOSED"}), 409, message)

    assert fired
    stored = _stored()
    assert (stored["name"], stored["status"], stored["updated_at"]) == (RENAMED, "OPEN", RACE)
    removals = stored.get(EXAM_REMOVALS)
    counters = (int(stored[EXAM_COUNT]), None if removals is None else int(removals))
    assert counters == ((0, 1) if remove_too else (1, None))


# --- a nova tentativa da gravação presa por uma transação também deixa o nome de fora ------


@pytest.mark.parametrize(
    ("initial", "body", "final"),
    [
        pytest.param(CLOSED, {"status": "OPEN"}, OPEN, id="reabrir-save_event"),
        pytest.param(OPEN, {"status": "CLOSED"}, CLOSED, id="encerrar-close_event"),
        pytest.param(OPEN, {}, OPEN, id="manter-aberto-save_open_event"),
        pytest.param(CLOSED, {}, CLOSED, id="manter-encerrado-save_closed_event"),
    ],
)
def test_rn016_retry_of_a_held_write_without_name_still_leaves_the_name_out(
    seeded: None,
    _clock: list[str],
    monkeypatch: pytest.MonkeyPatch,
    initial: EventStatus,
    body: dict[str, Any],
    final: EventStatus,
) -> None:
    _create_event(initial)
    _clock[0] = LATER
    events_table = os.environ[EVENTS_TABLE_ENV]
    original = BaseClient._make_api_call
    updates: list[dict[str, Any]] = []

    def patched(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        if operation_name == "UpdateItem" and api_params.get("TableName") == events_table:
            updates.append(dict(api_params))
            if len(updates) == 1:
                # Antes de recusar, outro examinador renomeia (o item ficou livre depois).
                monkeypatch.setattr(BaseClient, "_make_api_call", original)
                _clock[0] = RACE
                _rename_by_other()
                _clock[0] = LATER
                monkeypatch.setattr(BaseClient, "_make_api_call", patched)
                raise ClientError(
                    {"Error": {"Code": "TransactionConflictException", "Message": "held"}},
                    operation_name,
                )
        return original(self, operation_name, api_params)

    monkeypatch.setattr(BaseClient, "_make_api_call", patched)

    answered = _ok(_put(body))

    assert len(updates) == 2, updates
    for update in updates:
        assert "name" not in update["ExpressionAttributeNames"].values(), update
        assert "REMOVE" not in update["UpdateExpression"], update
    assert answered["status"] == final.value
    stored = _stored()
    assert (stored["name"], stored["status"], stored["updated_at"]) == (
        RENAMED,
        final.value,
        LATER,
    )


# --- nome antigo acima do limite atual ----------------------------------------------------


@pytest.mark.parametrize(
    ("initial", "body", "final"),
    [
        pytest.param(OPEN, {"status": "CLOSED"}, CLOSED, id="encerrar"),
        pytest.param(CLOSED, {"status": "OPEN"}, OPEN, id="reabrir"),
    ],
)
def test_rn016_status_only_edit_of_event_with_a_name_above_the_limit_keeps_it(
    seeded: None, initial: EventStatus, body: dict[str, Any], final: EventStatus
) -> None:
    # Um nome gravado fora da regra atual não é conferido nem reescrito quando não vem.
    legacy = " " + "x" * (MAX_NAME + 5)
    _create_event(initial, name=legacy)

    answered = _ok(_put(body))

    assert (answered["name"], answered["status"]) == (legacy, final.value)
    stored = _stored()
    assert (stored["name"], stored["status"]) == (legacy, final.value)
    assert stored.get("profile_id", MAIN_PROFILE_ID) == MAIN_PROFILE_ID
