"""Editar ou excluir um aluno com o item preso por transação: 500 (RN013, RN018).

Erro observado (#200; reproduzido pelo qa no #199 com stub): a presença
(``ADD exam_count`` e a marca do exame em andamento, RN005), a decisão do
sensei (a graduação nova e a marca removida, RN008/RN009), a remoção da
presença (RN020) e o encerramento que remove presenças (#211) gravam o item
do aluno numa transação. Enquanto ela está em curso, uma gravação simples no
mesmo item recebe ``TransactionConflictException``, que o botocore não
repete. ``repository/students.py`` não trata esse erro em:

- ``save_student`` (``PUT /students/{id}``, do examinador e do responsável,
  com ou sem mudança de graduação): ``update_item`` simples;
- ``delete_student`` (``DELETE /students/{id}``): ``delete_item`` simples.

``raise_if_throttled`` relança o conflito, e a resposta é 500 "Erro interno.
Tente de novo.". Nada é gravado; só a resposta está errada.

Esperado: a gravação é repetida algumas vezes, com a mesma condição e espera
curta. Se o conflito persistir, 409 "Outra alteração está em andamento. Tente
de novo." e nada gravado. Se ele sumir numa nova tentativa, a rota responde
como responderia sem ele: 200/204 com a gravação feita (e o que a transação
gravou continua lá: ``exam_count`` e a marca), ou a recusa normal quando a
condição falha na nova tentativa. Se a transação que segurava o aluno era uma
presença, a mudança de graduação do responsável recebe o 403 do RN013, a do
examinador o 409 do exame em andamento (RN005), e a exclusão o 409 do RN018.

O moto não simula o conflito: ``hold_dynamodb`` (conftest) responde com ele às
gravações em ``Students``. O número de tentativas e a espera são do backend; o
teste só distingue "conflito sempre" de "conflito 1 ou 2 vezes", e não dorme
(``time.sleep`` trocado por uma lista).

Issue: #200
"""

import time
from dataclasses import replace
from datetime import date
from typing import Any

import pytest
from conftest import (
    EXAMINER,
    GUARDIAN,
    api_event,
    dynamodb_snapshot,
    hold_dynamodb,
    make_student,
    response_json,
)

from domain import dates
from domain.events import EventStatus, ExamEvent
from domain.exams import ExamStatus
from domain.students import (
    MSG_GRADUATION_IN_PROGRESS,
    MSG_GRADUATION_LOCKED,
    MSG_STUDENT_HAS_EXAMS,
    MSG_STUDENT_NOT_FOUND,
    Student,
)
from domain.users import User
from handlers import exams as exam_handlers
from handlers import students as student_handlers
from repository import events as event_repo
from repository import exams as exam_repo
from repository import students as student_repo
from repository.tables import EXAM_COUNT, EXAM_IN_PROGRESS, STUDENTS_TABLE_ENV, table

NOW = "2026-12-14T12:00:00+00:00"
EVENT = ExamEvent("event-1", "Exame março/2027", date(2027, 3, 20), EventStatus.OPEN, NOW, NOW)
TRY_AGAIN = "Outra alteração está em andamento. Tente de novo."
NEW_NAME = "Ana Maria"
# Uma data de faixa anterior: muda a graduação (RN013) e continua elegível.
NEW_BELT_SINCE = "2026-03-01"

EDITS = pytest.mark.parametrize(
    ("user", "changes"),
    [
        (EXAMINER, {"full_name": NEW_NAME}),
        (EXAMINER, {"current_belt_since": NEW_BELT_SINCE}),
        (GUARDIAN, {"full_name": NEW_NAME}),
        (GUARDIAN, {"current_belt_since": NEW_BELT_SINCE}),
    ],
    ids=["examinador-nome", "examinador-graduacao", "responsavel-nome", "responsavel-graduacao"],
)
USERS = pytest.mark.parametrize("user", [EXAMINER, GUARDIAN], ids=["examinador", "responsavel"])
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
    """The guardian's student, eligible in the open ``EVENT`` and without exams."""
    event_repo.create_event(EVENT)
    student = replace(make_student(), id="student-1", full_name="Ana")
    student_repo.create_student(student)
    return student


def _body(student: Student, **changes: Any) -> dict[str, Any]:
    body = {
        "full_name": student.full_name,
        "birth_date": student.birth_date.isoformat(),
        "current_belt_id": student.current_belt_id,
        "current_belt_since": student.current_belt_since.isoformat(),
        "stripes": student.stripes,
        "federation_id": student.federation_id,
        "active": student.active,
    }
    return {**body, **changes}


def _put(user: User, student: Student, changes: dict[str, Any]) -> dict[str, Any]:
    return student_handlers.update_student(
        api_event(user, path={"id": student.id}, body=_body(student, **changes)), None
    )


def _delete(user: User, student: Student) -> dict[str, Any]:
    return student_handlers.delete_student(api_event(user, path={"id": student.id}), None)


def _stored(student: Student) -> dict[str, Any] | None:
    return (
        table(STUDENTS_TABLE_ENV).get_item(Key={"id": student.id}, ConsistentRead=True).get("Item")
    )


def _attend(student: Student) -> None:
    """The attendance whose transaction held the student item, through its route."""
    response = exam_handlers.confirm_attendance(
        api_event(EXAMINER, path={"id": EVENT.id}, body={"student_id": student.id}), None
    )
    assert response["statusCode"] == 201, response["body"]


def _assert_in_progress(student: Student) -> None:
    exam = exam_repo.get_exam(EVENT.id, student.id)
    assert exam is not None and exam.status == ExamStatus.IN_PROGRESS
    stored = _stored(student)
    assert stored is not None
    assert stored.get(EXAM_IN_PROGRESS) == exam.id
    assert int(stored[EXAM_COUNT]) == 1


# --- PUT /students/{id} ----------------------------------------------------------------


@EDITS
def test_rn013_edit_held_until_the_end_is_409_and_writes_nothing(
    ana: Student, monkeypatch: pytest.MonkeyPatch, user: User, changes: dict[str, Any]
) -> None:
    before = dynamodb_snapshot()
    held = hold_dynamodb(monkeypatch, STUDENTS_TABLE_ENV, times=None)

    response = _put(user, ana, changes)

    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": TRY_AGAIN}
    assert len(held.calls) > 1, "a gravação presa pela transação não foi repetida"
    assert dynamodb_snapshot() == before


@EDITS
@FREED_AFTER
def test_rn013_edit_freed_on_a_new_attempt_is_written(
    ana: Student,
    monkeypatch: pytest.MonkeyPatch,
    user: User,
    changes: dict[str, Any],
    times: int,
) -> None:
    held = hold_dynamodb(monkeypatch, STUDENTS_TABLE_ENV, times=times)

    response = _put(user, ana, changes)

    assert response["statusCode"] == 200, response["body"]
    assert len(held.calls) == times
    stored = _stored(ana)
    assert stored is not None
    assert {field: stored[field] for field in changes} == changes
    assert {field: response_json(response)[field] for field in changes} == changes


@USERS
def test_rn013_edit_of_the_name_held_by_an_attendance_keeps_the_exam(
    ana: Student, monkeypatch: pytest.MonkeyPatch, user: User
) -> None:
    """The edit lands after the attendance: written, without undoing its counter and marker."""
    held = hold_dynamodb(monkeypatch, STUDENTS_TABLE_ENV, times=1, before=lambda: _attend(ana))

    response = _put(user, ana, {"full_name": NEW_NAME})

    assert response["statusCode"] == 200, response["body"]
    assert len(held.calls) == 1
    stored = _stored(ana)
    assert stored is not None and stored["full_name"] == NEW_NAME
    _assert_in_progress(ana)


@pytest.mark.parametrize(
    ("user", "status", "message"),
    [
        (GUARDIAN, 403, MSG_GRADUATION_LOCKED),
        (EXAMINER, 409, MSG_GRADUATION_IN_PROGRESS),
    ],
    ids=["responsavel", "examinador"],
)
def test_rn013_graduation_change_held_by_an_attendance_is_the_normal_refusal(
    ana: Student,
    monkeypatch: pytest.MonkeyPatch,
    user: User,
    status: int,
    message: str,
) -> None:
    """The transaction that held the student was an attendance: the retry meets the exam."""
    held = hold_dynamodb(monkeypatch, STUDENTS_TABLE_ENV, times=1, before=lambda: _attend(ana))

    response = _put(user, ana, {"current_belt_since": NEW_BELT_SINCE})

    assert response["statusCode"] == status, response["body"]
    assert response_json(response) == {"message": message}
    assert len(held.calls) == 1
    stored = _stored(ana)
    assert stored is not None
    assert stored["current_belt_since"] == ana.current_belt_since.isoformat()
    _assert_in_progress(ana)


def test_rn013_edit_of_a_student_deleted_while_held_is_404(
    ana: Student, monkeypatch: pytest.MonkeyPatch
) -> None:
    def delete() -> None:
        table(STUDENTS_TABLE_ENV).delete_item(Key={"id": ana.id})

    hold_dynamodb(monkeypatch, STUDENTS_TABLE_ENV, times=1, before=delete)

    response = _put(GUARDIAN, ana, {"full_name": NEW_NAME})

    assert response["statusCode"] == 404, response["body"]
    assert response_json(response) == {"message": MSG_STUDENT_NOT_FOUND}
    assert _stored(ana) is None


# --- DELETE /students/{id} -------------------------------------------------------------


@USERS
def test_rn018_delete_held_until_the_end_is_409_and_keeps_the_student(
    ana: Student, monkeypatch: pytest.MonkeyPatch, user: User
) -> None:
    before = dynamodb_snapshot()
    held = hold_dynamodb(monkeypatch, STUDENTS_TABLE_ENV, times=None)

    response = _delete(user, ana)

    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": TRY_AGAIN}
    assert len(held.calls) > 1, "a exclusão presa pela transação não foi repetida"
    assert dynamodb_snapshot() == before


@USERS
@FREED_AFTER
def test_rn018_delete_freed_on_a_new_attempt_is_204(
    ana: Student, monkeypatch: pytest.MonkeyPatch, user: User, times: int
) -> None:
    held = hold_dynamodb(monkeypatch, STUDENTS_TABLE_ENV, times=times)

    response = _delete(user, ana)

    assert response["statusCode"] == 204, response.get("body")
    assert len(held.calls) == times
    assert _stored(ana) is None


@USERS
def test_rn018_delete_held_by_an_attendance_is_refused_for_the_exam(
    ana: Student, monkeypatch: pytest.MonkeyPatch, user: User
) -> None:
    """The transaction that held the student was an attendance: the retry meets ``exam_count``."""
    held = hold_dynamodb(monkeypatch, STUDENTS_TABLE_ENV, times=1, before=lambda: _attend(ana))

    response = _delete(user, ana)

    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": MSG_STUDENT_HAS_EXAMS}
    assert len(held.calls) == 1
    _assert_in_progress(ana)
