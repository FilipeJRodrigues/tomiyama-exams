"""QA do #210: remoção de presença em evento encerrado (RN020, RN008a, RN016).

Cobre o que o arquivo do ``backend`` (``test_attendance_removal_closed_event.py``)
não testa:

- o evento encerrado e reaberto várias vezes, com remoções, decisões e presenças
  no meio: os contadores, a contagem do 409 e a exclusão no fim;
- a guarda ABA do encerramento quando o ``exam_removals`` já existe porque a
  remoção foi feita no evento encerrado (o ramo ``#removals = :removals`` da
  condição, e não o ``attribute_not_exists``);
- dados antigos no evento encerrado: exame que o contador não contou, aluno sem o
  marcador (ou com o marcador de outro evento), evento sem ``exam_count``;
- duas remoções do mesmo exame no evento encerrado;
- a trava de graduação do responsável (RN013) liberada pela remoção no encerrado;
- ``save_event`` (reabrir, renomear evento aberto) depois da troca para
  ``_update_retrying_held``: os mesmos campos gravados de antes, o 404 do evento
  apagado entre as tentativas, o 503 depois de um conflito, outro erro sem
  tradução, e o cenário do #200 (a transação de uma **presença** prende o item
  enquanto o evento aberto é renomeado).
"""

import os
from collections.abc import Callable
from dataclasses import replace
from datetime import date
from typing import Any

import pytest
from botocore.client import BaseClient
from botocore.exceptions import ClientError
from conftest import (
    EXAMINER,
    GUARDIAN,
    CopyInvocations,
    api_event,
    belt_id,
    dynamodb_snapshot,
    dynamodb_tables_of,
    make_student,
    response_json,
)

from domain import dates
from domain.events import (
    MSG_EVENT_HAS_EXAMS,
    MSG_EVENT_NOT_FOUND,
    MSG_EVENT_TRY_AGAIN,
    EventStatus,
    ExamEvent,
)
from domain.exams import MSG_EXAM_NOT_FOUND
from domain.settings import AcademySettings
from domain.students import MSG_GRADUATION_LOCKED, Student
from domain.users import ADMIN_GROUP, User
from handlers import events as event_handlers
from handlers import exams as exam_handlers
from handlers import students as student_handlers
from repository import events as event_repo
from repository import settings as settings_repo
from repository import students as student_repo
from repository.tables import EVENTS_TABLE_ENV, EXAMS_TABLE_ENV, STUDENTS_TABLE_ENV, table

NOW = "2026-12-02T12:00:00+00:00"
TODAY = date(2026, 12, 2)
SENSEI = User(sub="sensei-1", email="sensei@example.com", groups=frozenset({ADMIN_GROUP}))
EVENT = ExamEvent("event-a", "Exame março/2027", date(2027, 3, 20), EventStatus.OPEN, NOW, NOW)
OTHER_EVENT = ExamEvent(
    "event-b", "Exame setembro/2027", date(2027, 9, 25), EventStatus.OPEN, NOW, NOW
)
TARGET = belt_id("Cinza/Azul")
NEW_NAME = "Exame março/2027 (fim)"
HELD = "TransactionConflictException"
THROTTLED = "ProvisionedThroughputExceededException"


def _in_progress(count: int) -> str:
    alunos = "1 aluno" if count == 1 else f"{count} alunos"
    return (
        "Não é possível encerrar o evento com exames em andamento."
        f" Decida ou remova a presença de {alunos} primeiro."
    )


@pytest.fixture(autouse=True)
def _clock(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(dates, "today", lambda: TODAY)
    monkeypatch.setattr(dates, "utc_now_iso", lambda: NOW)


@pytest.fixture
def no_waits(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("repository.events.time.sleep", lambda _: None)
    monkeypatch.setattr("repository.exams.time.sleep", lambda _: None)


@pytest.fixture
def students(seeded: None, copy_invocations: CopyInvocations) -> list[Student]:
    """Dois eventos abertos, o sensei configurado e Ana, Bia e Caio (Cinza)."""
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
    created = []
    for index, name in enumerate(("Ana", "Bia", "Caio"), start=1):
        student = replace(make_student(), id=f"student-{index}", full_name=name)
        student_repo.create_student(student)
        created.append(student)
    return created


# --- helpers ------------------------------------------------------------------------------


def _path(student: Student, event_id: str = EVENT.id) -> dict[str, str]:
    return {"id": event_id, "student_id": student.id}


def _attend_route(student: Student, event_id: str = EVENT.id) -> dict[str, Any]:
    return exam_handlers.confirm_attendance(
        api_event(EXAMINER, path={"id": event_id}, body={"student_id": student.id}), None
    )


def _attend(student: Student, event_id: str = EVENT.id) -> dict[str, Any]:
    response = _attend_route(student, event_id)
    assert response["statusCode"] == 201, response["body"]
    return response_json(response)


def _remove(student: Student, event_id: str = EVENT.id) -> dict[str, Any]:
    return exam_handlers.remove_attendance(api_event(EXAMINER, path=_path(student, event_id)), None)


def _decide(student: Student, result: str = "FAILED") -> dict[str, Any]:
    response = exam_handlers.decide_exam(
        api_event(SENSEI, path=_path(student), body={"result": result}), None
    )
    assert response["statusCode"] == 200, response["body"]
    return response


def _put(body: dict[str, Any]) -> dict[str, Any]:
    return event_handlers.update_event(api_event(EXAMINER, path={"id": EVENT.id}, body=body), None)


def _reopen() -> dict[str, Any]:
    return _put({"name": EVENT.name, "status": "OPEN"})


def _close() -> dict[str, Any]:
    return _put({"name": EVENT.name, "status": "CLOSED"})


def _delete_event() -> dict[str, Any]:
    return event_handlers.delete_event(api_event(EXAMINER, path={"id": EVENT.id}), None)


def _close_by_hand() -> None:
    """Encerra ``EVENT`` com exames em andamento, como antes do #198."""
    table(EVENTS_TABLE_ENV).update_item(
        Key={"id": EVENT.id},
        UpdateExpression="SET #status = :closed",
        ExpressionAttributeNames={"#status": "status"},
        ExpressionAttributeValues={":closed": "CLOSED"},
    )


def _raw(env: str, key: dict[str, str]) -> dict[str, Any] | None:
    return table(env).get_item(Key=key, ConsistentRead=True).get("Item")


def _event_item() -> dict[str, Any]:
    item = _raw(EVENTS_TABLE_ENV, {"id": EVENT.id})
    assert item is not None
    return item


def _counters() -> tuple[int | None, int | None]:
    item = _event_item()

    def counter(name: str) -> int | None:
        return int(item[name]) if name in item else None

    return counter("exam_count"), counter("exam_removals")


def _student_item(student: Student) -> dict[str, Any]:
    item = _raw(STUDENTS_TABLE_ENV, {"id": student.id})
    assert item is not None
    return item


def _exam_item(student: Student, event_id: str = EVENT.id) -> dict[str, Any] | None:
    return _raw(EXAMS_TABLE_ENV, {"event_id": event_id, "student_id": student.id})


def _legacy_exam(student: Student, exam_id: str = "exam-legacy") -> None:
    """Exame gravado à mão, sem marcador no aluno e sem contar nos contadores."""
    table(EXAMS_TABLE_ENV).put_item(
        Item={
            "id": exam_id,
            "event_id": EVENT.id,
            "student_id": student.id,
            "target_belt_id": TARGET,
            "kind": "BELT",
            "status": "IN_PROGRESS",
            "created_by": EXAMINER.sub,
            "created_at": NOW,
        }
    )


def _inject_before(
    monkeypatch: pytest.MonkeyPatch,
    matches: Callable[[str, dict[str, Any]], bool],
    action: Callable[[], None],
) -> None:
    """Roda ``action`` uma vez, logo antes da primeira chamada que ``matches`` aceita."""
    original = BaseClient._make_api_call
    state = {"fired": False, "running": False}

    def patched(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        if not state["fired"] and not state["running"] and matches(operation_name, api_params):
            state["fired"] = True
            state["running"] = True
            try:
                action()
            finally:
                state["running"] = False
        return original(self, operation_name, api_params)

    monkeypatch.setattr(BaseClient, "_make_api_call", patched)


def _closing_count(operation: str, api_params: dict[str, Any]) -> bool:
    return (
        operation == "Query"
        and api_params.get("TableName") == os.environ[EXAMS_TABLE_ENV]
        and api_params.get("ConsistentRead") is True
        and "IndexName" not in api_params
    )


def _event_write(operation: str, api_params: dict[str, Any]) -> bool:
    return operation == "UpdateItem" and api_params.get("TableName") == os.environ[EVENTS_TABLE_ENV]


def _removal_transaction(operation: str, api_params: dict[str, Any]) -> bool:
    name = os.environ[EXAMS_TABLE_ENV]
    return operation == "TransactWriteItems" and any(
        "Delete" in entry and entry["Delete"]["TableName"] == name
        for entry in api_params.get("TransactItems", [])
    )


Step = tuple[str | None, Callable[[], None] | None]


def _script_event_updates(
    monkeypatch: pytest.MonkeyPatch, script: list[Step]
) -> tuple[list[str], list[dict[str, Any]]]:
    """Responde os ``UpdateItem`` do pedido em ``Events`` seguindo ``script``.

    Cada passo é ``(code, action)``: ``action`` roda antes (outro pedido, cujas
    chamadas vão ao moto) e a chamada falha com ``code`` ou, com None, vai ao moto.

    Returns:
        O código que cada ``UpdateItem`` do pedido recebeu e os parâmetros de cada um.
    """
    events_table = os.environ[EVENTS_TABLE_ENV]
    original = BaseClient._make_api_call
    answered: list[str] = []
    params: list[dict[str, Any]] = []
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
            params.append(dict(api_params))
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
    return answered, params


# --- encerrado e reaberto várias vezes ----------------------------------------------------------


def test_rn020_closed_and_reopened_many_times_with_removals_keeps_the_counters(
    students: list[Student],
) -> None:
    ana, bia, caio = students
    for student in students:
        _attend(student)
    _close_by_hand()
    assert _counters() == (3, None)

    # 1º ciclo: remove Ana no encerrado, renomeia o encerrado, reabre.
    assert _remove(ana) == {"statusCode": 204}
    assert _counters() == (2, 1)
    assert _put({"name": NEW_NAME, "status": "CLOSED"})["statusCode"] == 200
    assert _reopen()["statusCode"] == 200
    refused = _close()
    assert refused["statusCode"] == 409
    assert response_json(refused) == {"message": _in_progress(2)}

    # 2º ciclo: remove Bia no aberto, decide Caio, encerra, reabre.
    assert _remove(bia) == {"statusCode": 204}
    refused = _close()
    assert response_json(refused) == {"message": _in_progress(1)}
    _decide(caio)
    assert _close()["statusCode"] == 200
    assert _event_item()["status"] == "CLOSED"
    assert _reopen()["statusCode"] == 200

    # 3º ciclo: Ana volta (exame novo), é removida no evento encerrado de novo à mão.
    again = _attend(ana)
    assert _counters() == (2, 2)
    _close_by_hand()
    assert _remove(ana) == {"statusCode": 204}
    assert _exam_item(ana) is None
    assert _counters() == (1, 3)
    assert "exam_in_progress_id" not in _student_item(ana)
    assert again["id"]

    # Fim: o evento encerrado continua encerrado; Caio decidido bloqueia a exclusão.
    assert _event_item()["status"] == "CLOSED"
    assert _reopen()["statusCode"] == 200
    assert _close()["statusCode"] == 200
    blocked = _delete_event()
    assert blocked["statusCode"] == 409
    assert response_json(blocked) == {"message": MSG_EVENT_HAS_EXAMS}
    assert int(_student_item(ana)["exam_count"]) == 0
    assert int(_student_item(bia)["exam_count"]) == 0
    assert int(_student_item(caio)["exam_count"]) == 1


def test_rn016_aba_guard_with_removals_counted_in_the_closed_event(
    students: list[Student], monkeypatch: pytest.MonkeyPatch
) -> None:
    """``exam_removals`` já existe (remoção no encerrado): a condição usa o valor, não a ausência.

    Lidos (1, 1) com Bia em andamento; antes da contagem Bia é removida (0, 2);
    antes da gravação Caio é confirmado (1, 2). O ``exam_count`` volta ao lido,
    mas o ``exam_removals`` não: o encerramento é recusado com a contagem nova.
    """
    ana, bia, caio = students
    _attend(ana)
    _attend(bia)
    _close_by_hand()
    assert _remove(ana) == {"statusCode": 204}
    assert _reopen()["statusCode"] == 200
    assert _counters() == (1, 1)

    original = BaseClient._make_api_call
    fired = {"count": False, "write": False}
    running = [False]

    def patched(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        if not running[0]:
            if not fired["count"] and _closing_count(operation_name, api_params):
                fired["count"] = True
                running[0] = True
                try:
                    assert _remove(bia) == {"statusCode": 204}
                finally:
                    running[0] = False
            elif fired["count"] and not fired["write"] and _event_write(operation_name, api_params):
                fired["write"] = True
                running[0] = True
                try:
                    _attend(caio)
                finally:
                    running[0] = False
        return original(self, operation_name, api_params)

    monkeypatch.setattr(BaseClient, "_make_api_call", patched)

    response = _close()

    assert fired == {"count": True, "write": True}
    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": _in_progress(1)}
    assert _event_item()["status"] == "OPEN"
    assert _counters() == (1, 2)
    assert _exam_item(caio)["status"] == "IN_PROGRESS"


@pytest.mark.parametrize("new_attendance", [False, True], ids=["so-remocao", "com-presenca-nova"])
def test_rn016_closing_meets_a_removal_made_in_the_closed_event_meanwhile(
    students: list[Student], monkeypatch: pytest.MonkeyPatch, new_attendance: bool
) -> None:
    """Corrida longa: o encerramento leu (1, None) e contou zero em andamento (Bia decidida).

    Antes da gravação: Ana é confirmada, o evento é encerrado à mão, Ana é removida
    no encerrado e o evento é reaberto (e, numa variante, Caio é confirmado). O
    ``exam_count`` volta ao lido (1) sem Caio; só o ``exam_removals`` mudou, e ele
    precisa recusar a gravação.
    """
    ana, bia, caio = students
    _attend(bia)
    _decide(bia)

    def meanwhile() -> None:
        _attend(ana)
        _close_by_hand()
        assert _remove(ana) == {"statusCode": 204}
        assert _reopen()["statusCode"] == 200
        if new_attendance:
            _attend(caio)

    _inject_before(monkeypatch, _event_write, meanwhile)

    response = _close()

    assert response["statusCode"] == 409, response["body"]
    expected = _in_progress(1) if new_attendance else MSG_EVENT_TRY_AGAIN
    assert response_json(response) == {"message": expected}
    assert _event_item()["status"] == "OPEN"
    assert _counters() == ((2, 1) if new_attendance else (1, 1))
    if not new_attendance:
        # Repetido, encerra.
        assert _close()["statusCode"] == 200


# --- dados antigos no evento encerrado ----------------------------------------------------------


def test_rn020_closed_event_legacy_exam_not_counted_never_goes_negative(
    students: list[Student], no_waits: None
) -> None:
    ana = students[0]
    _legacy_exam(ana)
    _close_by_hand()
    assert _counters() == (None, None)

    assert _remove(ana) == {"statusCode": 204}

    assert _exam_item(ana) is None
    assert _counters() == (None, 1)
    assert "exam_count" not in _student_item(ana)
    # Sem exames: reabre, encerra e exclui.
    assert _reopen()["statusCode"] == 200
    assert _close()["statusCode"] == 200
    assert _delete_event() == {"statusCode": 204}


def test_rn020_closed_event_legacy_exam_with_zero_counter_and_counted_exam(
    students: list[Student], no_waits: None
) -> None:
    """``exam_count`` em 0 com um exame antigo, mais Bia contada: nenhum contador negativo."""
    ana, bia, _ = students
    _legacy_exam(ana)
    _close_by_hand()
    # Bia contada num evento encerrado só por dado antigo: grava-se como a API gravaria.
    _reopen()
    _attend(bia)
    _close_by_hand()
    assert _counters() == (1, None)

    assert _remove(ana) == {"statusCode": 204}
    assert _remove(bia) == {"statusCode": 204}

    # A primeira remoção desconta o 1 de Bia (o exame antigo nunca foi contado):
    # o contador fica uma unidade abaixo do real, como o README admite, e não negativo.
    count, removals = _counters()
    assert count == 0
    assert removals == 2
    assert _exam_item(ana) is None and _exam_item(bia) is None


def test_rn020_closed_event_legacy_exam_keeps_the_marker_of_the_other_event(
    students: list[Student],
) -> None:
    ana = students[0]
    _legacy_exam(ana)
    _close_by_hand()
    in_b = _attend(ana, OTHER_EVENT.id)

    assert _remove(ana) == {"statusCode": 204}

    stored = _student_item(ana)
    assert stored["exam_in_progress_id"] == in_b["id"]
    assert stored["exam_in_progress_event_id"] == OTHER_EVENT.id
    # README, "Dados antigos": o exame à mão nunca foi contado, então o contador
    # fica uma unidade abaixo do real (0, com o exame de B), nunca negativo.
    assert int(stored["exam_count"]) == 0
    assert _exam_item(ana, OTHER_EVENT.id)["status"] == "IN_PROGRESS"


def test_rn020_closed_event_marker_without_event_id_from_before_198(
    students: list[Student],
) -> None:
    """Marcador antigo (só o id do exame), como nos alunos presos de antes do #198."""
    ana = students[0]
    exam = _attend(ana)
    table(STUDENTS_TABLE_ENV).update_item(
        Key={"id": ana.id}, UpdateExpression="REMOVE exam_in_progress_event_id"
    )
    _close_by_hand()

    assert _remove(ana) == {"statusCode": 204}

    stored = _student_item(ana)
    assert "exam_in_progress_id" not in stored
    assert "exam_in_progress_event_id" not in stored
    assert int(stored["exam_count"]) == 0
    assert _exam_item(ana) is None
    assert exam["id"]
    # Livre: presença em outro evento aberto.
    assert _attend(ana, OTHER_EVENT.id)["event_id"] == OTHER_EVENT.id


# --- remoções simultâneas e efeitos no aluno ----------------------------------------------------


def test_rn020_two_removals_of_the_same_exam_in_a_closed_event(
    students: list[Student], monkeypatch: pytest.MonkeyPatch, copy_invocations: CopyInvocations
) -> None:
    ana, bia, _ = students
    exam = _attend(ana)
    _attend(bia)
    _close_by_hand()
    first: list[dict[str, Any]] = []
    _inject_before(monkeypatch, _removal_transaction, lambda: first.append(_remove(ana)))

    second = _remove(ana)

    assert first == [{"statusCode": 204}]
    assert second["statusCode"] == 404
    assert response_json(second) == {"message": MSG_EXAM_NOT_FOUND}
    assert _counters() == (1, 1)
    assert int(_student_item(ana)["exam_count"]) == 0
    assert [call["Payload"] for call in copy_invocations.calls] == [{"exam_id": exam["id"]}]


def test_rn013_guardian_lock_lifts_after_removal_in_a_closed_event(
    students: list[Student],
) -> None:
    ana = students[0]
    _attend(ana)
    _close_by_hand()
    body = {
        "full_name": ana.full_name,
        "birth_date": ana.birth_date.isoformat(),
        "current_belt_id": ana.current_belt_id,
        "current_belt_since": ana.current_belt_since.isoformat(),
        "stripes": 1,
        "active": True,
    }

    def edit() -> dict[str, Any]:
        return student_handlers.update_student(
            api_event(GUARDIAN, path={"id": ana.id}, body=body), None
        )

    locked = edit()
    assert _remove(ana) == {"statusCode": 204}
    edited = edit()

    assert locked["statusCode"] == 403
    assert response_json(locked) == {"message": MSG_GRADUATION_LOCKED}
    assert edited["statusCode"] == 200, edited["body"]
    assert int(_student_item(ana)["stripes"]) == 1


def test_rn020_closed_event_removal_keeps_name_dates_and_updated_at(
    students: list[Student],
) -> None:
    """A remoção mexe só nos contadores do evento: nome, data, situação e ``updated_at`` ficam."""
    _attend(students[0])
    _close_by_hand()
    before = {
        key: value
        for key, value in _event_item().items()
        if key not in ("exam_count", "exam_removals")
    }

    assert _remove(students[0]) == {"statusCode": 204}

    after = {
        key: value
        for key, value in _event_item().items()
        if key not in ("exam_count", "exam_removals")
    }
    assert after == before


# --- save_event com _update_retrying_held -------------------------------------------------------


@pytest.mark.parametrize(
    "body", [{"status": "OPEN"}, {"name": NEW_NAME}], ids=["reabrir", "renomear-aberto"]
)
def test_rn016_save_event_writes_the_same_fields_as_before(
    students: list[Student], monkeypatch: pytest.MonkeyPatch, body: dict[str, Any]
) -> None:
    """``SET`` só dos campos do evento, sem ``profile_id`` nem contadores.

    Na reabertura, a condição continua só ``attribute_exists(id)``, como antes
    do #210: reabrir é pedido de propósito. Na edição de evento aberto, desde o
    #212, a condição também exige que o evento ainda esteja ``OPEN`` (um evento
    encerrado no meio não é reaberto pela edição); o ``#status`` só aparece na
    condição, não no ``SET``.
    """
    _attend(students[0])
    reopening = body.get("status") == "OPEN"
    if reopening:
        _close_by_hand()
    answered, params = _script_event_updates(monkeypatch, [])

    response = _put({"name": EVENT.name, **body})

    assert response["statusCode"] == 200, response["body"]
    assert answered == ["moto"]
    written = params[0]
    names = dict(written["ExpressionAttributeNames"])
    if reopening:
        assert written["ConditionExpression"] == "attribute_exists(id)"
    else:
        assert written["ConditionExpression"] == "attribute_exists(id) AND #status = :open"
        assert names.pop("#status") == "status"
        assert written["ExpressionAttributeValues"][":open"] == "OPEN"
        assert "#status" not in written["UpdateExpression"]
    assert sorted(names.values()) == sorted(
        ["name", "exam_date", "status", "created_at", "updated_at"]
    )
    assert "REMOVE" not in written["UpdateExpression"]
    assert written["Key"] == {"id": EVENT.id}


@pytest.mark.parametrize("closed_before", [True, False], ids=["reabrir", "renomear-aberto"])
def test_rn016_save_event_held_then_deleted_is_404(
    students: list[Student], monkeypatch: pytest.MonkeyPatch, no_waits: None, closed_before: bool
) -> None:
    if closed_before:
        _close_by_hand()

    def delete() -> None:
        table(EVENTS_TABLE_ENV).delete_item(Key={"id": EVENT.id})

    answered, _ = _script_event_updates(monkeypatch, [(HELD, delete)])

    response = _reopen() if closed_before else _put({"name": NEW_NAME})

    assert response["statusCode"] == 404, response["body"]
    assert response_json(response) == {"message": MSG_EVENT_NOT_FOUND}
    assert answered == [HELD, "moto"]
    assert _raw(EVENTS_TABLE_ENV, {"id": EVENT.id}) is None


@pytest.mark.parametrize("closed_before", [True, False], ids=["reabrir", "renomear-aberto"])
def test_rn016_save_event_throttled_after_a_conflict_is_503_and_writes_nothing(
    students: list[Student], monkeypatch: pytest.MonkeyPatch, no_waits: None, closed_before: bool
) -> None:
    if closed_before:
        _close_by_hand()
    before = dynamodb_snapshot()
    answered, _ = _script_event_updates(monkeypatch, [(HELD, None), (THROTTLED, None)])

    response = _reopen() if closed_before else _put({"name": NEW_NAME})

    assert response["statusCode"] == 503, response["body"]
    assert response_json(response) == {
        "message": "Sistema ocupado no momento. Tente de novo em instantes."
    }
    assert answered == [HELD, THROTTLED]
    assert dynamodb_snapshot() == before


def test_rn016_save_event_other_error_after_a_conflict_is_not_translated(
    students: list[Student], monkeypatch: pytest.MonkeyPatch, no_waits: None
) -> None:
    """Outro erro do DynamoDB continua 500 (como antes), sem gravar nada."""
    before = dynamodb_snapshot()
    answered, _ = _script_event_updates(monkeypatch, [(HELD, None), ("ValidationException", None)])

    response = _put({"name": NEW_NAME})

    assert response["statusCode"] == 500, response["body"]
    assert answered == [HELD, "ValidationException"]
    assert dynamodb_snapshot() == before


def test_rn016_save_event_held_three_times_then_written(
    students: list[Student], monkeypatch: pytest.MonkeyPatch, no_waits: None
) -> None:
    answered, _ = _script_event_updates(
        monkeypatch, [(HELD, None)] * (event_repo._MAX_ATTEMPTS - 1)
    )

    response = _put({"name": NEW_NAME})

    assert response["statusCode"] == 200, response["body"]
    assert answered == [HELD] * (event_repo._MAX_ATTEMPTS - 1) + ["moto"]
    assert _event_item()["name"] == NEW_NAME


@pytest.mark.parametrize("persists", [False, True], ids=["libera", "continua-preso"])
def test_200_renaming_open_event_held_by_an_attendance_never_500(
    students: list[Student], monkeypatch: pytest.MonkeyPatch, no_waits: None, persists: bool
) -> None:
    """O cenário do #200: a transação de uma presença prende o item do evento aberto."""
    ana = students[0]
    rest: list[Step] = [(HELD, None)] * (event_repo._MAX_ATTEMPTS - 1) if persists else []
    answered, _ = _script_event_updates(monkeypatch, [(HELD, lambda: _attend(ana)), *rest])

    response = _put({"name": NEW_NAME})

    assert _exam_item(ana)["status"] == "IN_PROGRESS"
    assert _counters() == (1, None)
    if persists:
        assert response["statusCode"] == 409, response["body"]
        assert response_json(response) == {"message": MSG_EVENT_TRY_AGAIN}
        assert _event_item()["name"] == EVENT.name
        assert answered == [HELD] * event_repo._MAX_ATTEMPTS
    else:
        assert response["statusCode"] == 200, response["body"]
        assert _event_item()["name"] == NEW_NAME
        assert answered == [HELD, "moto"]
