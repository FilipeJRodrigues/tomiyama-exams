"""A recusa da presença não dizia em qual evento estava o exame que prendia o aluno (RN005).

Erro observado (2026-11-30): no Dia do exame do único evento aberto, um aluno
aparecia "Elegível" com "Confirmar presença", e o ``POST /events/{id}/exams``
respondia 409 "O aluno já tem um exame em andamento em outro evento.". O exame
que prendia o aluno era de um evento **encerrado** (o RN008a deixava encerrar
sem decidir, e o RN005 só deixa um exame em andamento por vez, pelo marcador
``exam_in_progress_id`` do aluno). O responsável não tinha como saber qual era
o evento.

Esperado (decisão do responsável, 2026-11-30): o 409 nomeia o evento, com a
data do evento (``exam_date``) em dd/mm/aaaa, e nada é gravado:

    O aluno já tem um exame em andamento no evento {nome} ({dd/mm/aaaa}).
    Decida esse exame ou remova a presença primeiro.

Vale também no caminho da corrida, em que a condição da transação falha e o
motivo é relido. Nesse caminho o exame que prende o aluno acabou de ser gravado,
então a releitura não pode depender de uma consulta eventual que ainda não o
mostra (como o índice ``by_student``, que não aceita leitura forte; mesma classe
de erro do #78). O moto é sempre consistente, por isso ``_lag_exam_queries``
faz as consultas em ``Exams`` sem ``ConsistentRead=True`` não verem os exames
gravados depois dela. No mesmo evento, "Presença já confirmada neste evento"
continua com precedência, com e sem corrida.

Os dados de antes da correção (o exame em andamento e o marcador gravados como
a presença os gravava até o #198, num evento encerrado pela rota antiga) também
precisam da mensagem nova: é o caso do aluno preso que o responsável achou.

Issue: #198
"""

import os
from collections.abc import Callable
from datetime import date
from typing import Any

import pytest
from conftest import EXAMINER, api_event, belt_id, dynamodb_tables_of, make_student, response_json

from domain import dates
from domain.events import EventStatus, ExamEvent
from domain.settings import AcademySettings
from domain.students import Student
from domain.users import ADMIN_GROUP, User
from handlers import exams as exam_handlers
from repository import events as event_repo
from repository import exams as exam_repo
from repository import settings as settings_repo
from repository import students as student_repo
from repository.tables import EVENTS_TABLE_ENV, EXAMS_TABLE_ENV, STUDENTS_TABLE_ENV, table

NOW = "2026-11-30T12:00:00+00:00"
SENSEI = User(sub="sensei-1", email="sensei@example.com", groups=frozenset({ADMIN_GROUP}))

# The event that holds the exam: the day and the month have one digit, so the
# message must pad them ("05/09/2026").
HOLDING = ExamEvent(
    "event-setembro", "Exame setembro/2026", date(2026, 9, 5), EventStatus.OPEN, NOW, NOW
)
TODAY_EVENT = ExamEvent(
    "event-dezembro", "Exame dezembro/2026", date(2026, 12, 5), EventStatus.OPEN, NOW, NOW
)
NAMED = (
    "O aluno já tem um exame em andamento no evento Exame setembro/2026 (05/09/2026)."
    " Decida esse exame ou remova a presença primeiro."
)
ALREADY = "Presença já confirmada neste evento"
BELT_SINCE = date(2026, 1, 10)


@pytest.fixture(autouse=True)
def _fixed_clock(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(dates, "today", lambda: date(2026, 11, 30))
    monkeypatch.setattr(dates, "utc_now_iso", lambda: NOW)


@pytest.fixture
def student(seeded: None) -> Student:
    settings_repo.save_settings(
        AcademySettings(
            academy_name="Associação Tomiyama de Judô",
            sensei_user_id=SENSEI.sub,
            certificate_city="Araraquara",
            updated_at=NOW,
        )
    )
    event_repo.create_event(HOLDING)
    event_repo.create_event(TODAY_EVENT)
    # Cinza since January: eligible (6 months) on both events.
    created = make_student(since=BELT_SINCE)
    student_repo.create_student(created)
    return created


def _confirm(event_id: str, student_id: str) -> dict[str, Any]:
    return exam_handlers.confirm_attendance(
        api_event(EXAMINER, path={"id": event_id}, body={"student_id": student_id}), None
    )


def _item(env_var: str, key: dict[str, str]) -> dict[str, Any] | None:
    return table(env_var).get_item(Key=key, ConsistentRead=True).get("Item")


def _close_as_before_198(event_id: str) -> None:
    """Close the event straight in the table, as ``PUT /events/{id}`` allowed until #198."""
    table(EVENTS_TABLE_ENV).update_item(
        Key={"id": event_id},
        UpdateExpression="SET #status = :closed",
        ExpressionAttributeNames={"#status": "status"},
        ExpressionAttributeValues={":closed": EventStatus.CLOSED.value},
    )


def _legacy_exam_in_progress(student: Student, exam_event: ExamEvent) -> str:
    """Write, raw, an exam in progress and its marker as the attendance stored them until #198.

    The exam item has the fields of ``Exam.to_dict`` of that version (no
    ``None``), the event and the student carry ``exam_count`` 1 and the student
    carries ``exam_in_progress_id`` with the exam's id, nothing else.
    """
    exam_id = "exam-legacy-1"
    table(EXAMS_TABLE_ENV).put_item(
        Item={
            "id": exam_id,
            "event_id": exam_event.id,
            "student_id": student.id,
            "target_belt_id": belt_id("Cinza/Azul"),
            "kind": "BELT",
            "status": "IN_PROGRESS",
            "created_by": EXAMINER.sub,
            "created_at": "2026-09-05T13:00:00+00:00",
            "source_belt_id": student.current_belt_id,
            "source_belt_since": student.current_belt_since.isoformat(),
            "source_stripes": student.stripes,
        }
    )
    for env_var, key in ((EVENTS_TABLE_ENV, exam_event.id), (STUDENTS_TABLE_ENV, student.id)):
        table(env_var).update_item(
            Key={"id": key},
            UpdateExpression="SET exam_count = :one",
            ExpressionAttributeValues={":one": 1},
        )
    table(STUDENTS_TABLE_ENV).update_item(
        Key={"id": student.id},
        UpdateExpression="SET exam_in_progress_id = :exam_id",
        ExpressionAttributeValues={":exam_id": exam_id},
    )
    return exam_id


def _assert_named_refusal_wrote_nothing(
    response: dict[str, Any], student: Student, student_before: dict[str, Any] | None
) -> None:
    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": NAMED}
    assert exam_repo.get_exam(TODAY_EVENT.id, student.id) is None
    assert "exam_count" not in (_item(EVENTS_TABLE_ENV, {"id": TODAY_EVENT.id}) or {})
    assert _item(STUDENTS_TABLE_ENV, {"id": student.id}) == student_before


def _before_first_transaction_on_exams(
    monkeypatch: pytest.MonkeyPatch, action: Callable[[], None]
) -> list[dict[str, Any]]:
    """Run ``action`` right before the first ``TransactWriteItems`` touching ``Exams``.

    The handler's reads all happen before ``action``: only the transaction (and
    the re-read of the reason it was refused) sees the concurrent write.
    """
    from botocore.client import BaseClient

    exams_table = os.environ[EXAMS_TABLE_ENV]
    triggered: list[dict[str, Any]] = []
    original = BaseClient._make_api_call

    def patched(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        if (
            not triggered
            and operation_name == "TransactWriteItems"
            and exams_table in dynamodb_tables_of(api_params)
        ):
            triggered.append(dict(api_params))
            action()
        return original(self, operation_name, api_params)

    monkeypatch.setattr(BaseClient, "_make_api_call", patched)
    return triggered


def _lag_exam_queries(monkeypatch: pytest.MonkeyPatch) -> list[dict[str, Any]]:
    """Make ``Exams`` queries without ``ConsistentRead=True`` miss the exams written from now on.

    A ``Query`` on a GSI (``by_student``) is always eventually consistent, and
    one on the table without ``ConsistentRead`` may be too: for about a second
    after a write, DynamoDB may still not return the new item. The exams
    written (``PutItem`` or the ``Put`` of a transaction) after this call are
    left out of those answers; strongly consistent queries, ``GetItem`` and
    other tables go to moto unchanged.

    Returns:
        The parameters of every ``Query`` on ``Exams``, in call order.
    """
    from botocore.client import BaseClient

    exams_table = os.environ[EXAMS_TABLE_ENV]
    written: set[tuple[str, str]] = set()
    queries: list[dict[str, Any]] = []
    original = BaseClient._make_api_call

    def puts(operation_name: str, api_params: dict[str, Any]) -> list[dict[str, Any]]:
        if operation_name == "PutItem":
            entries = [api_params]
        elif operation_name == "TransactWriteItems":
            entries = [entry["Put"] for entry in api_params["TransactItems"] if "Put" in entry]
        else:
            return []
        return [entry["Item"] for entry in entries if entry.get("TableName") == exams_table]

    def lagging(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        response = original(self, operation_name, api_params)
        if operation_name == "Query" and api_params.get("TableName") == exams_table:
            queries.append(dict(api_params))
            if api_params.get("ConsistentRead") is not True:
                items = [
                    item
                    for item in response.get("Items", [])
                    if (item["event_id"], item["student_id"]) not in written
                ]
                response = {**response, "Items": items, "Count": len(items)}
        # Reached only when the write landed: a refused condition raises above.
        written.update(
            (item["event_id"], item["student_id"]) for item in puts(operation_name, api_params)
        )
        return response

    monkeypatch.setattr(BaseClient, "_make_api_call", lagging)
    return queries


# --- The refusal names the event and its date ----------------------------------------


def test_rn005_refusal_names_the_open_event_of_the_exam_in_progress(student: Student) -> None:
    assert _confirm(HOLDING.id, student.id)["statusCode"] == 201
    before = _item(STUDENTS_TABLE_ENV, {"id": student.id})

    response = _confirm(TODAY_EVENT.id, student.id)

    _assert_named_refusal_wrote_nothing(response, student, before)


def test_rn005_refusal_names_the_closed_event_that_holds_the_student(student: Student) -> None:
    """The reported case: the only open event refuses because of a closed one."""
    assert _confirm(HOLDING.id, student.id)["statusCode"] == 201
    _close_as_before_198(HOLDING.id)
    before = _item(STUDENTS_TABLE_ENV, {"id": student.id})

    response = _confirm(TODAY_EVENT.id, student.id)

    _assert_named_refusal_wrote_nothing(response, student, before)


def test_rn005_refusal_names_the_event_with_data_stored_before_198(student: Student) -> None:
    """The exam and the marker as the attendance wrote them before the fix, event closed."""
    _legacy_exam_in_progress(student, HOLDING)
    _close_as_before_198(HOLDING.id)
    before = _item(STUDENTS_TABLE_ENV, {"id": student.id})

    response = _confirm(TODAY_EVENT.id, student.id)

    _assert_named_refusal_wrote_nothing(response, student, before)


def test_rn005_race_refusal_rereads_and_names_the_event(
    student: Student, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The other attendance lands between the handler's reads and the transaction."""
    raced: list[int] = []
    triggered = _before_first_transaction_on_exams(
        monkeypatch, lambda: raced.append(_confirm(HOLDING.id, student.id)["statusCode"])
    )

    response = _confirm(TODAY_EVENT.id, student.id)

    assert triggered, "a transação da presença não foi enviada"
    assert raced == [201], "a presença concorrente deveria ter sido gravada"
    held = exam_repo.get_exam(HOLDING.id, student.id)
    assert held is not None
    stored = _item(STUDENTS_TABLE_ENV, {"id": student.id})
    assert stored is not None
    assert stored["exam_in_progress_id"] == held.id
    _assert_named_refusal_wrote_nothing(response, student, stored)


def test_rn005_race_refusal_names_the_event_with_eventual_queries_behind(
    student: Student, monkeypatch: pytest.MonkeyPatch
) -> None:
    """In the race, the exam that holds the student was written a moment before the re-read."""
    _lag_exam_queries(monkeypatch)
    raced: list[int] = []
    _before_first_transaction_on_exams(
        monkeypatch, lambda: raced.append(_confirm(HOLDING.id, student.id)["statusCode"])
    )

    response = _confirm(TODAY_EVENT.id, student.id)

    assert raced == [201], "a presença concorrente deveria ter sido gravada"
    # The simulation is on: the index still does not show the exam that holds the student.
    assert exam_repo.list_by_student(student.id) == []
    stored = _item(STUDENTS_TABLE_ENV, {"id": student.id})
    _assert_named_refusal_wrote_nothing(response, student, stored)


# --- "Presença já confirmada neste evento" keeps precedence in the same event ---------


def test_rn005_same_event_is_still_already_confirmed(student: Student) -> None:
    assert _confirm(HOLDING.id, student.id)["statusCode"] == 201

    response = _confirm(HOLDING.id, student.id)

    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": ALREADY}


def test_rn005_same_event_race_is_still_already_confirmed(
    student: Student, monkeypatch: pytest.MonkeyPatch
) -> None:
    raced: list[int] = []
    _before_first_transaction_on_exams(
        monkeypatch, lambda: raced.append(_confirm(HOLDING.id, student.id)["statusCode"])
    )

    response = _confirm(HOLDING.id, student.id)

    assert raced == [201]
    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": ALREADY}
    assert len(exam_repo.list_by_event(HOLDING.id)) == 1
