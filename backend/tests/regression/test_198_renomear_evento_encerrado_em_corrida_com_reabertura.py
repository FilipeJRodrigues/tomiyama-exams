"""Renomear evento encerrado, em corrida com reabertura e presença, deixava exame em andamento.

Erro observado (QA do #198, 2026-11-30): o ``PUT /events/{id}`` que reenvia
``status`` ``CLOSED`` para um evento **já encerrado** (renomear um evento
antigo, que o #198 continua aceitando) grava pelo ``save_event``, sem nenhuma
condição sobre a situação gravada nem sobre os exames em andamento. Só a
passagem de ``OPEN`` para ``CLOSED`` vista na leitura do início do pedido
passa pela trava do encerramento (``is_closing`` e ``_close_event``). Se outro
examinador reabre o evento e confirma uma presença entre essa leitura e a
gravação, o "renomear" grava ``CLOSED`` por cima da reabertura e responde 200.
O evento fica encerrado com o exame em andamento, e o aluno fica preso num
exame que ninguém vê no Dia do exame: o erro que o #198 corrige (RN005, RN016).

Esperado: nenhum pedido deixa encerrado um evento com exame em andamento. O
pedido é recusado com 409, com a contagem ("... de 1 aluno primeiro.") ou com
"Outra alteração está em andamento. Tente de novo.". Nada dele é gravado, nem
o nome, e o evento continua aberto com o exame em andamento.

A corrida é simulada logo antes da primeira gravação em ``Events`` do pedido:
a reabertura e a presença passam pelas rotas. Fora da corrida, renomear evento
encerrado continua aceito (``test_198_encerrar_evento_com_exames_em_andamento``
e ``test_event_close_in_progress``).

Issue: #198
"""

import os
from collections.abc import Callable
from dataclasses import replace
from datetime import date
from typing import Any

import pytest
from botocore.client import BaseClient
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
# Encerrado e sem exames: por exemplo, encerrado depois de decidir todos os exames.
EVENT = ExamEvent("event-1", "Exame março/2027", date(2027, 3, 20), EventStatus.CLOSED, NOW, NOW)
CLOSE_REFUSED = (
    "Não é possível encerrar o evento com exames em andamento."
    " Decida ou remova a presença de 1 aluno primeiro."
)
TRY_AGAIN = "Outra alteração está em andamento. Tente de novo."
EVENT_FIELDS = ("id", "name", "exam_date", "created_at", "profile_id")


@pytest.fixture(autouse=True)
def _clock(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    now = [NOW]
    monkeypatch.setattr(dates, "today", lambda: date(2026, 11, 30))
    monkeypatch.setattr(dates, "utc_now_iso", lambda: now[0])
    return now


@pytest.fixture
def student(seeded: None) -> Student:
    """``EVENT`` encerrado, sem exames, e um aluno elegível na data dele."""
    event_repo.create_event(EVENT)
    created = replace(make_student(), id="student-1", full_name="Ana")
    student_repo.create_student(created)
    return created


def _put(body: dict[str, Any]) -> dict[str, Any]:
    return event_handlers.update_event(api_event(EXAMINER, path={"id": EVENT.id}, body=body), None)


def _event_item() -> dict[str, Any]:
    return table(EVENTS_TABLE_ENV).get_item(Key={"id": EVENT.id}, ConsistentRead=True)["Item"]


def _before_first_event_write(
    monkeypatch: pytest.MonkeyPatch, action: Callable[[], None]
) -> list[str]:
    """Run ``action`` right before the first write (any kind) touching ``Events``.

    The request's reads all happen before ``action``; the writes made by
    ``action`` itself go to moto unchanged.
    """
    events_table = os.environ[EVENTS_TABLE_ENV]
    triggered: list[str] = []
    original = BaseClient._make_api_call

    def patched(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        if (
            not triggered
            and operation_name in DYNAMODB_WRITES
            and events_table in dynamodb_tables_of(api_params)
        ):
            triggered.append(operation_name)
            action()
        return original(self, operation_name, api_params)

    monkeypatch.setattr(BaseClient, "_make_api_call", patched)
    return triggered


@pytest.mark.parametrize(
    "body",
    [
        {"name": "Exame março/2027 (antigo)", "status": "CLOSED"},
        {
            "name": "Exame março/2027 (antigo)",
            "exam_date": "2027-03-20",
            "status": "CLOSED",
            "profile_id": "main",
        },
    ],
    ids=["nome-e-situacao", "formulario-completo"],
)
def test_rn016_renaming_closed_event_racing_reopen_and_attendance_never_closes_it(
    student: Student,
    _clock: list[str],
    monkeypatch: pytest.MonkeyPatch,
    body: dict[str, Any],
) -> None:
    raced: list[int] = []

    def reopen_and_attend() -> None:
        # Outro examinador reabre o evento e confirma a presença de Ana.
        reopened = _put({"name": EVENT.name, "status": "OPEN"})
        raced.append(reopened["statusCode"])
        confirmed = exam_handlers.confirm_attendance(
            api_event(EXAMINER, path={"id": EVENT.id}, body={"student_id": student.id}), None
        )
        raced.append(confirmed["statusCode"])

    _clock[0] = LATER
    triggered = _before_first_event_write(monkeypatch, reopen_and_attend)

    response = _put(body)

    assert triggered, "o pedido não gravou nada em Events"
    assert raced == [200, 201], "a reabertura e a presença concorrentes deveriam ter sido gravadas"
    exam = exam_repo.get_exam(EVENT.id, student.id)
    assert exam is not None and exam.status == ExamStatus.IN_PROGRESS
    stored = _event_item()
    assert stored["status"] == "OPEN", "evento encerrado com exame em andamento"
    assert response["statusCode"] == 409, response["body"]
    assert response_json(response)["message"] in (CLOSE_REFUSED, TRY_AGAIN)
    # Nada do pedido: nem o nome novo (a reabertura gravou só o próprio pedido).
    assert stored["name"] == EVENT.name
    assert {field: stored[field] for field in EVENT_FIELDS} == {
        field: EVENT.to_dict()[field] for field in EVENT_FIELDS
    }
