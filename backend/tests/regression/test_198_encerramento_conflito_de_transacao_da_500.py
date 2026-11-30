"""Encerrar o evento durante a transação de uma presença respondia 500 (RN016).

Erro observado (QA do #198, 2026-11-30): a gravação do encerramento
(``repository.events.close_event``) é um ``UpdateItem`` no item do evento. A
transação da presença também grava esse item (``ADD exam_count``, RN005).
Enquanto ela está em andamento, o DynamoDB recusa o ``UpdateItem`` com
``TransactionConflictException``, que o botocore não repete (veja
``RETRYABLE_WRITE_ERRORS`` em ``repository/tables.py``, já usado nas gravações
de requisito que a marcação prende). O ``close_event`` só trata
``ConditionalCheckFailedException`` e o limite de capacidade; o conflito subia
até o ``api_handler``, e a resposta era 500 "Erro interno. Tente de novo.",
justamente no caso que o #198 cobre: encerramento em corrida com presença.

Esperado: 409, sem gravar nada do pedido, com o evento aberto e o exame em
andamento. A mensagem é a contagem nova ("... de 1 aluno primeiro.", porque a
presença foi gravada) ou "Outra alteração está em andamento. Tente de novo.".

O moto não simula o conflito. O teste responde com ele à primeira gravação do
pedido em ``Events``, depois de gravar pela rota a presença que segurava o item:
ela termina antes de o pedido ser repetido ou relido. Se a gravação do
encerramento passar a ser uma transação, o conflito chega como
``TransactionCanceledException`` com o motivo ``TransactionConflict``.

Issue: #198
"""

import os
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
    dynamodb_tables_of,
    make_student,
    response_json,
)

from domain import dates
from domain.events import EventStatus, ExamEvent
from domain.exams import ExamStatus
from domain.students import Student
from handlers import events as event_handlers
from handlers import exams as exam_handlers
from repository import events as event_repo
from repository import exams as exam_repo
from repository import students as student_repo
from repository.tables import EVENTS_TABLE_ENV, table

NOW = "2026-11-30T12:00:00+00:00"
LATER = "2026-11-30T15:00:00+00:00"
EVENT = ExamEvent("event-1", "Exame março/2027", date(2027, 3, 20), EventStatus.OPEN, NOW, NOW)
CLOSE_REFUSED = (
    "Não é possível encerrar o evento com exames em andamento."
    " Decida ou remova a presença de 1 aluno primeiro."
)
TRY_AGAIN = "Outra alteração está em andamento. Tente de novo."
EVENT_FIELDS = ("id", "name", "exam_date", "status", "created_at", "updated_at", "profile_id")


@pytest.fixture(autouse=True)
def _clock(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    now = [NOW]
    monkeypatch.setattr(dates, "today", lambda: date(2026, 11, 30))
    monkeypatch.setattr(dates, "utc_now_iso", lambda: now[0])
    return now


@pytest.fixture
def student(seeded: None) -> Student:
    """``EVENT`` aberto, sem exames, e um aluno elegível na data dele."""
    event_repo.create_event(EVENT)
    created = replace(make_student(), id="student-1", full_name="Ana")
    student_repo.create_student(created)
    return created


def _event_item() -> dict[str, Any]:
    return table(EVENTS_TABLE_ENV).get_item(Key={"id": EVENT.id}, ConsistentRead=True)["Item"]


def _conflict(operation_name: str, api_params: dict[str, Any]) -> ClientError:
    """The answer of DynamoDB to a write on an item held by a transaction in progress."""
    if operation_name == "TransactWriteItems":
        items = api_params.get("TransactItems") or []
        return ClientError(
            {
                "Error": {"Code": "TransactionCanceledException", "Message": "conflict"},
                "CancellationReasons": [{"Code": "TransactionConflict"} for _ in items],
            },
            operation_name,
        )
    return ClientError(
        {"Error": {"Code": "TransactionConflictException", "Message": "conflict"}},
        operation_name,
    )


@pytest.mark.parametrize(
    "body",
    [
        {"name": EVENT.name, "status": "CLOSED"},
        {
            "name": "Exame março/2027 (editado)",
            "exam_date": "2027-03-20",
            "status": "CLOSED",
            "profile_id": "main",
        },
    ],
    ids=["botao-encerrar", "formulario-completo"],
)
def test_rn016_closing_while_attendance_transaction_holds_the_event_is_409_not_500(
    student: Student,
    _clock: list[str],
    monkeypatch: pytest.MonkeyPatch,
    body: dict[str, Any],
) -> None:
    before = _event_item()
    events_table = os.environ[EVENTS_TABLE_ENV]
    original = BaseClient._make_api_call
    attended: list[int] = []

    def holding(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        if (
            not attended
            and operation_name in DYNAMODB_WRITES
            and events_table in dynamodb_tables_of(api_params)
        ):
            attended.append(0)
            # The attendance's transaction holds the event item, then commits.
            confirmed = exam_handlers.confirm_attendance(
                api_event(EXAMINER, path={"id": EVENT.id}, body={"student_id": student.id}), None
            )
            attended[0] = confirmed["statusCode"]
            raise _conflict(operation_name, api_params)
        return original(self, operation_name, api_params)

    monkeypatch.setattr(BaseClient, "_make_api_call", holding)
    _clock[0] = LATER

    response = event_handlers.update_event(
        api_event(EXAMINER, path={"id": EVENT.id}, body=body), None
    )

    assert attended == [201], "a presença concorrente deveria ter sido gravada"
    exam = exam_repo.get_exam(EVENT.id, student.id)
    assert exam is not None and exam.status == ExamStatus.IN_PROGRESS
    stored = _event_item()
    assert stored["status"] == "OPEN", "evento encerrado com exame em andamento"
    assert response["statusCode"] == 409, response["body"]
    assert response_json(response)["message"] in (CLOSE_REFUSED, TRY_AGAIN)
    # Nada do pedido (só o contador da presença muda).
    assert {field: stored[field] for field in EVENT_FIELDS} == {
        field: before[field] for field in EVENT_FIELDS
    }
