"""``exam_in_progress`` trazia o ``event_id`` de um evento que não existe mais (RN005).

Erro observado (QA do #198, 2026-11-30): o ``backend/README.md`` (seção "Exame
em andamento na lista") e o contrato do #198 dizem que, quando o marcador do
aluno aponta para um evento que não existe mais, ``GET /students`` traz
``exam_in_progress`` com o que se sabe (``exam_id``) e ``null`` em
``event_id``, ``event_name`` e ``event_date``. A rota devolvia o ``event_id``
gravado no marcador, o id do evento que não existe, com nome e data ``null``.
A tela, que separa pelo ``event_id`` o evento dela de outro evento, recebia um
id que não leva a nenhum evento.

Esperado: ``{"exam_id": ..., "event_id": null, "event_name": null,
"event_date": null}``, para o examinador e para o responsável dono do aluno;
o aluno continua aparecendo como preso. Só acontece com dado apagado à mão (a
rota não exclui evento com exames).

Issue: #198
"""

from dataclasses import replace
from datetime import date
from typing import Any

import pytest
from conftest import EXAMINER, GUARDIAN, api_event, make_student, response_json

from domain import dates
from domain.events import EventStatus, ExamEvent
from domain.students import Student
from domain.users import User
from handlers import exams as exam_handlers
from handlers import students as student_handlers
from repository import events as event_repo
from repository import students as student_repo
from repository.tables import EVENTS_TABLE_ENV, STUDENTS_TABLE_ENV, table

NOW = "2026-11-30T12:00:00+00:00"
EVENT = ExamEvent("event-1", "Exame março/2027", date(2027, 3, 20), EventStatus.OPEN, NOW, NOW)


@pytest.fixture(autouse=True)
def _clock(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(dates, "today", lambda: date(2026, 11, 30))
    monkeypatch.setattr(dates, "utc_now_iso", lambda: NOW)


@pytest.fixture
def ana(seeded: None) -> Student:
    """Ana, do responsável ``GUARDIAN``, elegível no ``EVENT`` aberto."""
    event_repo.create_event(EVENT)
    created = replace(make_student(), id="student-ana", full_name="Ana")
    student_repo.create_student(created)
    return created


def _attendance_then_event_deleted(ana: Student) -> str:
    """Presença pela rota; depois o evento é apagado à mão (a rota recusa)."""
    response = exam_handlers.confirm_attendance(
        api_event(EXAMINER, path={"id": EVENT.id}, body={"student_id": ana.id}), None
    )
    assert response["statusCode"] == 201, response["body"]
    table(EVENTS_TABLE_ENV).delete_item(Key={"id": EVENT.id})
    return response_json(response)["id"]


def _marker_to_missing_event_and_exam(ana: Student) -> str:
    """Marcador gravado à mão para um exame e um evento que não existem."""
    table(STUDENTS_TABLE_ENV).update_item(
        Key={"id": ana.id},
        UpdateExpression="SET exam_in_progress_id = :exam, exam_in_progress_event_id = :event",
        ExpressionAttributeValues={":exam": "exam-gone", ":event": "event-gone"},
    )
    return "exam-gone"


def _view(user: User, student_id: str) -> dict[str, Any]:
    response = student_handlers.list_students(api_event(user), None)
    assert response["statusCode"] == 200, response["body"]
    return next(view for view in response_json(response) if view["id"] == student_id)


@pytest.mark.parametrize("user", [EXAMINER, GUARDIAN], ids=["examinador", "responsavel"])
@pytest.mark.parametrize(
    "arrange",
    [_attendance_then_event_deleted, _marker_to_missing_event_and_exam],
    ids=["evento-apagado", "marcador-sem-exame-nem-evento"],
)
def test_rn005_marker_to_missing_event_lists_null_event_id(
    ana: Student, user: User, arrange: Any
) -> None:
    exam_id = arrange(ana)

    view = _view(user, ana.id)

    assert view["exam_in_progress"] == {
        "exam_id": exam_id,
        "event_id": None,
        "event_name": None,
        "event_date": None,
    }
