"""A lista de alunos não dizia que o aluno estava preso num exame em andamento (RN005).

Erro observado (2026-11-30): no Dia do exame do único evento aberto, a tela
chama ``GET /students?active=true&reference_date=<data do evento>`` e mostrava
um aluno "Elegível" com "Confirmar presença", mas a presença era recusada com
409, porque o aluno tinha um exame em andamento num evento **encerrado** (o
marcador ``exam_in_progress_id``, RN005). A lista não trazia nada disso, então a
tela não tinha como avisar.

Esperado (decisão do responsável, 2026-11-30): cada aluno de ``GET /students``
traz ``exam_in_progress``: ``null`` sem marcador, ou

    {"exam_id": "...", "event_id": "...", "event_name": "...", "event_date": "AAAA-MM-DD"}

quando o aluno tem exame em andamento, em qualquer evento (aberto, encerrado ou
o mesmo da tela; a tela distingue pelo ``event_id``). Depois da decisão volta a
``null``. ``reference_date`` e os outros filtros continuam iguais.

Os dados de antes da correção (o exame e o marcador gravados como a presença os
gravava até o #198, num evento encerrado pela rota antiga) também aparecem: é o
caso do aluno preso que o responsável achou.

Issue: #198
"""

from dataclasses import replace
from datetime import date
from typing import Any

import pytest
from conftest import EXAMINER, api_event, belt_id, make_student, response_json

from domain import dates, eligibility
from domain.belts import SEED_BELTS
from domain.events import EventStatus, ExamEvent
from domain.settings import AcademySettings
from domain.students import Student
from domain.users import ADMIN_GROUP, User
from handlers import exams as exam_handlers
from handlers import students as student_handlers
from repository import events as event_repo
from repository import exams as exam_repo
from repository import settings as settings_repo
from repository import students as student_repo
from repository.tables import EVENTS_TABLE_ENV, EXAMS_TABLE_ENV, STUDENTS_TABLE_ENV, table

NOW = "2026-11-30T12:00:00+00:00"
SENSEI = User(sub="sensei-1", email="sensei@example.com", groups=frozenset({ADMIN_GROUP}))

HOLDING = ExamEvent(
    "event-setembro", "Exame setembro/2026", date(2026, 9, 5), EventStatus.OPEN, NOW, NOW
)
TODAY_EVENT = ExamEvent(
    "event-dezembro", "Exame dezembro/2026", date(2026, 12, 5), EventStatus.OPEN, NOW, NOW
)
FIELD = "exam_in_progress"


@pytest.fixture(autouse=True)
def _fixed_clock(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(dates, "today", lambda: date(2026, 11, 30))
    monkeypatch.setattr(dates, "utc_now_iso", lambda: NOW)


def _student(student_id: str, name: str, **changes: Any) -> Student:
    # Since January: eligible (6 months) on both events.
    changes.setdefault("since", date(2026, 1, 10))
    created = replace(make_student(**changes), id=student_id, full_name=name)
    student_repo.create_student(created)
    return created


@pytest.fixture
def students(seeded: None) -> dict[str, Student]:
    """Ana, Bia and Caio (Cinza, eligible on both events); Davi inactive; Eva Branca/Cinza."""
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
    return {
        "Ana": _student("student-ana", "Ana"),
        "Bia": _student("student-bia", "Bia"),
        "Caio": _student("student-caio", "Caio"),
        "Davi": _student("student-davi", "Davi", active=False),
        "Eva": _student("student-eva", "Eva", belt_name="Branca/Cinza"),
    }


def _confirm(event_id: str, student_id: str) -> str:
    response = exam_handlers.confirm_attendance(
        api_event(EXAMINER, path={"id": event_id}, body={"student_id": student_id}), None
    )
    assert response["statusCode"] == 201, response["body"]
    return response_json(response)["id"]


def _fail(event_id: str, student_id: str) -> None:
    response = exam_handlers.decide_exam(
        api_event(
            SENSEI, path={"id": event_id, "student_id": student_id}, body={"result": "FAILED"}
        ),
        None,
    )
    assert response["statusCode"] == 200, response["body"]


def _close_as_before_198(event_id: str) -> None:
    """Close the event straight in the table, as ``PUT /events/{id}`` allowed until #198."""
    table(EVENTS_TABLE_ENV).update_item(
        Key={"id": event_id},
        UpdateExpression="SET #status = :closed",
        ExpressionAttributeNames={"#status": "status"},
        ExpressionAttributeValues={":closed": EventStatus.CLOSED.value},
    )


def _legacy_exam_in_progress(student: Student, exam_event: ExamEvent) -> str:
    """Write, raw, an exam in progress and its marker as the attendance stored them until #198."""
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


def _list(query: dict[str, str] | None = None) -> dict[str, dict[str, Any]]:
    response = student_handlers.list_students(api_event(EXAMINER, query=query), None)
    assert response["statusCode"] == 200, response["body"]
    return {view["full_name"]: view for view in response_json(response)}


def _in_progress(exam_id: str, exam_event: ExamEvent) -> dict[str, str]:
    return {
        "exam_id": exam_id,
        "event_id": exam_event.id,
        "event_name": exam_event.name,
        "event_date": exam_event.exam_date.isoformat(),
    }


def _field(view: dict[str, Any]) -> Any:
    assert FIELD in view, f"{FIELD} ausente em {sorted(view)}"
    return view[FIELD]


def test_rn005_student_list_carries_the_exam_in_progress_or_null(
    students: dict[str, Student],
) -> None:
    ana = _confirm(TODAY_EVENT.id, students["Ana"].id)
    _confirm(HOLDING.id, students["Caio"].id)
    _fail(HOLDING.id, students["Caio"].id)

    views = _list()

    # Same event as the screen's: still filled (the screen tells it by event_id).
    assert _field(views["Ana"]) == _in_progress(ana, TODAY_EVENT)
    assert _field(views["Bia"]) is None
    # Decided: the marker is gone, and so is the field.
    assert _field(views["Caio"]) is None
    for name in ("Davi", "Eva"):
        assert _field(views[name]) is None


def test_rn005_student_list_shows_the_student_held_by_a_closed_event(
    students: dict[str, Student],
) -> None:
    """The reported case, as the exam day screen asks for the list."""
    held = _confirm(HOLDING.id, students["Ana"].id)
    _close_as_before_198(HOLDING.id)

    views = _list({"active": "true", "reference_date": TODAY_EVENT.exam_date.isoformat()})

    assert _field(views["Ana"]) == _in_progress(held, HOLDING)
    assert _field(views["Bia"]) is None


def test_rn005_student_list_with_data_stored_before_198(students: dict[str, Student]) -> None:
    held = _legacy_exam_in_progress(students["Ana"], HOLDING)
    _close_as_before_198(HOLDING.id)

    views = _list({"active": "true", "reference_date": TODAY_EVENT.exam_date.isoformat()})

    assert _field(views["Ana"]) == _in_progress(held, HOLDING)
    assert _field(views["Bia"]) is None


def test_rn005_student_list_after_the_decision_is_null_again(
    students: dict[str, Student],
) -> None:
    _confirm(HOLDING.id, students["Ana"].id)
    _close_as_before_198(HOLDING.id)
    # RN008a: the sensei still decides in the closed event, and that frees the student.
    _fail(HOLDING.id, students["Ana"].id)

    assert _field(_list()["Ana"]) is None
    assert exam_repo.get_exam(HOLDING.id, students["Ana"].id) is not None


def test_rn005_student_list_filters_and_reference_date_unchanged(
    students: dict[str, Student],
) -> None:
    held = _confirm(HOLDING.id, students["Ana"].id)
    reference = TODAY_EVENT.exam_date
    query = {"active": "true", "belt_id": belt_id("Cinza"), "reference_date": reference.isoformat()}

    views = _list(query)

    # Davi is inactive, Eva has another belt: the filters work as before.
    assert sorted(views) == ["Ana", "Bia", "Caio"]
    cinza = next(item for item in SEED_BELTS if item.id == belt_id("Cinza"))
    for name, view in views.items():
        student = students[name]
        expected = {
            **student.to_dict(),
            "current_belt_name": cinza.name,
            "age": dates.full_years(student.birth_date, reference),
            "eligibility": eligibility.evaluate(student, SEED_BELTS, reference).to_dict(),
        }
        assert {key: value for key, value in view.items() if key != FIELD} == expected
    assert _field(views["Ana"]) == _in_progress(held, HOLDING)
    assert _field(views["Bia"]) is None
    assert _field(views["Caio"]) is None
