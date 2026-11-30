"""Encerrar um evento com exames em andamento deixava alunos presos (RN005, RN008a, RN016).

Erro observado (2026-11-30): o ``PUT /events/{id}`` com ``status`` ``CLOSED``
encerrava o evento mesmo com exames ``IN_PROGRESS``. O aluno ficava com o
marcador ``exam_in_progress_id`` (RN005) num evento que ninguém mais via no Dia
do exame, e toda presença dele em outro evento era recusada com 409.

Esperado (decisão do responsável, 2026-11-30; muda o RN016 e o RN008a):

- encerrar um evento com algum exame em andamento responde 409 e nada é
  gravado, nem a situação nem os outros campos do mesmo pedido:
  "Não é possível encerrar o evento com exames em andamento. Decida ou remova a
  presença de 1 aluno primeiro." (ou "... de N alunos primeiro.", com N > 1);
  só os exames em andamento contam, não os decididos;
- vale em corrida: uma presença confirmada entre a leitura e a gravação do
  encerramento não deixa o evento encerrado com exame em andamento, e a
  resposta é o mesmo 409, com a contagem certa mesmo que uma consulta eventual
  em ``Exams`` ainda não mostre o exame recém-gravado (``_lag_exam_queries``: o
  moto é sempre consistente; mesma classe de erro do #78);
- continuam valendo: encerrar evento sem exames ou só com exames decididos,
  editar o nome de evento aberto com exames em andamento, reabrir (inclusive
  evento já encerrado com exames em andamento, dados antigos) e o sensei
  decidir esses exames no evento encerrado (RN008a para os dados antigos).

A tela encerra pelo ``PUT /events/{id}`` com ``{"name", "status"}``; o
formulário de edição manda também ``exam_date`` e ``profile_id``.

Issue: #198
"""

import os
from collections.abc import Callable
from datetime import date
from typing import Any

import pytest
from conftest import (
    DYNAMODB_WRITES,
    EXAMINER,
    api_event,
    belt_id,
    dynamodb_tables_of,
    make_student,
    response_json,
)

from domain import dates
from domain.events import EventStatus, ExamEvent
from domain.exams import ExamStatus
from domain.settings import AcademySettings
from domain.students import Student
from domain.users import ADMIN_GROUP, User
from handlers import events as event_handlers
from handlers import exams as exam_handlers
from repository import events as event_repo
from repository import exams as exam_repo
from repository import settings as settings_repo
from repository import students as student_repo
from repository.tables import EVENTS_TABLE_ENV, EXAMS_TABLE_ENV, STUDENTS_TABLE_ENV, table

NOW = "2026-11-30T12:00:00+00:00"
LATER = "2026-11-30T15:00:00+00:00"
SENSEI = User(sub="sensei-1", email="sensei@example.com", groups=frozenset({ADMIN_GROUP}))
EVENT = ExamEvent("event-1", "Exame março/2027", date(2027, 3, 20), EventStatus.OPEN, NOW, NOW)
OTHER_EVENT = ExamEvent(
    "event-2", "Exame junho/2027", date(2027, 6, 19), EventStatus.OPEN, NOW, NOW
)
NAMES = ("Ana", "Bia", "Caio", "Davi")
# The event's model fields as stored (``ExamEvent.to_dict``); counters left out.
EVENT_FIELDS = ("id", "name", "exam_date", "status", "created_at", "updated_at", "profile_id")


def _refused(count: int) -> str:
    who = "1 aluno" if count == 1 else f"{count} alunos"
    return (
        "Não é possível encerrar o evento com exames em andamento."
        f" Decida ou remova a presença de {who} primeiro."
    )


@pytest.fixture(autouse=True)
def _clock(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """Fixed clock; the edits of the event happen at ``LATER``."""
    now = [NOW]
    monkeypatch.setattr(dates, "today", lambda: date(2026, 11, 30))
    monkeypatch.setattr(dates, "utc_now_iso", lambda: now[0])
    return now


@pytest.fixture
def students(seeded: None) -> list[Student]:
    """``EVENT`` and ``OTHER_EVENT`` open, the sensei set and four eligible students."""
    settings_repo.save_settings(
        AcademySettings(
            academy_name="Associação Tomiyama de Judô",
            sensei_user_id=SENSEI.sub,
            certificate_city="Araraquara",
            updated_at=NOW,
        )
    )
    event_repo.create_event(EVENT)
    event_repo.create_event(OTHER_EVENT)
    created = []
    for index, name in enumerate(NAMES, start=1):
        student = make_student()
        student = Student(**{**vars(student), "id": f"student-{index}", "full_name": name})
        student_repo.create_student(student)
        created.append(student)
    return created


def _confirm(event_id: str, student: Student) -> dict[str, Any]:
    return exam_handlers.confirm_attendance(
        api_event(EXAMINER, path={"id": event_id}, body={"student_id": student.id}), None
    )


def _attend(event_id: str, student: Student) -> None:
    response = _confirm(event_id, student)
    assert response["statusCode"] == 201, response["body"]


def _decide(event_id: str, student: Student, result: str = "FAILED") -> None:
    response = exam_handlers.decide_exam(
        api_event(SENSEI, path={"id": event_id, "student_id": student.id}, body={"result": result}),
        None,
    )
    assert response["statusCode"] == 200, response["body"]


def _put(event_id: str, body: dict[str, Any]) -> dict[str, Any]:
    return event_handlers.update_event(api_event(EXAMINER, path={"id": event_id}, body=body), None)


def _screen_close(exam_event: ExamEvent) -> dict[str, Any]:
    """The "Encerrar" button: the stored name and the other status."""
    return _put(exam_event.id, {"name": exam_event.name, "status": "CLOSED"})


def _form_close(exam_event: ExamEvent, name: str) -> dict[str, Any]:
    """The edit form: every field, with another name and the status ``CLOSED``."""
    return _put(
        exam_event.id,
        {
            "name": name,
            "exam_date": exam_event.exam_date.isoformat(),
            "status": "CLOSED",
            "profile_id": exam_event.profile_id,
        },
    )


def _event_item(event_id: str) -> dict[str, Any]:
    return table(EVENTS_TABLE_ENV).get_item(Key={"id": event_id}, ConsistentRead=True)["Item"]


def _assert_refused_and_unchanged(
    response: dict[str, Any], count: int, before: dict[str, Any]
) -> None:
    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": _refused(count)}
    assert _event_item(EVENT.id) == before


def _close_as_before_198(event_id: str) -> None:
    """Close the event straight in the table, as ``PUT /events/{id}`` allowed until #198."""
    table(EVENTS_TABLE_ENV).update_item(
        Key={"id": event_id},
        UpdateExpression="SET #status = :closed",
        ExpressionAttributeNames={"#status": "status"},
        ExpressionAttributeValues={":closed": EventStatus.CLOSED.value},
    )


def _legacy_exam_in_progress(student: Student, exam_event: ExamEvent) -> None:
    """Write, raw, an exam in progress and its marker as the attendance stored them until #198."""
    exam_id = f"exam-legacy-{student.id}"
    table(EXAMS_TABLE_ENV).put_item(
        Item={
            "id": exam_id,
            "event_id": exam_event.id,
            "student_id": student.id,
            "target_belt_id": belt_id("Cinza/Azul"),
            "kind": "BELT",
            "status": "IN_PROGRESS",
            "created_by": EXAMINER.sub,
            "created_at": NOW,
            "source_belt_id": student.current_belt_id,
            "source_belt_since": student.current_belt_since.isoformat(),
            "source_stripes": student.stripes,
        }
    )
    for env_var, key in ((EVENTS_TABLE_ENV, exam_event.id), (STUDENTS_TABLE_ENV, student.id)):
        table(env_var).update_item(
            Key={"id": key},
            UpdateExpression="ADD exam_count :one",
            ExpressionAttributeValues={":one": 1},
        )
    table(STUDENTS_TABLE_ENV).update_item(
        Key={"id": student.id},
        UpdateExpression="SET exam_in_progress_id = :exam_id",
        ExpressionAttributeValues={":exam_id": exam_id},
    )


def _before_first_event_write(
    monkeypatch: pytest.MonkeyPatch, action: Callable[[], None]
) -> list[dict[str, Any]]:
    """Run ``action`` right before the first write (any kind) touching ``Events``.

    Whatever the write of the closing is (``UpdateItem``, ``PutItem`` or a
    transaction), the handler's reads all happen before ``action``: only the
    write sees the concurrent attendance.
    """
    from botocore.client import BaseClient

    events_table = os.environ[EVENTS_TABLE_ENV]
    triggered: list[dict[str, Any]] = []
    original = BaseClient._make_api_call

    def patched(self: BaseClient, operation_name: str, api_params: dict[str, Any]) -> Any:
        if (
            not triggered
            and operation_name in DYNAMODB_WRITES
            and events_table in dynamodb_tables_of(api_params)
        ):
            triggered.append({"operation": operation_name, **api_params})
            action()
        return original(self, operation_name, api_params)

    monkeypatch.setattr(BaseClient, "_make_api_call", patched)
    return triggered


def _lag_exam_queries(monkeypatch: pytest.MonkeyPatch) -> list[dict[str, Any]]:
    """Make ``Exams`` queries without ``ConsistentRead=True`` miss the exams written from now on.

    A ``Query`` on a GSI is always eventually consistent, and one on the table
    without ``ConsistentRead`` may be too: for about a second after a write,
    DynamoDB may still not return the new item. The exams written (``PutItem``
    or the ``Put`` of a transaction) after this call are left out of those
    answers; strongly consistent queries, ``GetItem`` and other tables go to
    moto unchanged.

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


# --- New: closing with exams in progress is refused ------------------------------------


def test_rn016_close_with_one_exam_in_progress_is_409_and_writes_nothing(
    students: list[Student], _clock: list[str]
) -> None:
    _attend(EVENT.id, students[0])
    before = _event_item(EVENT.id)
    _clock[0] = LATER

    _assert_refused_and_unchanged(_screen_close(EVENT), 1, before)
    # The edit form's request: neither the new name nor the status is written.
    _assert_refused_and_unchanged(_form_close(EVENT, "Exame março/2027 (editado)"), 1, before)
    assert exam_repo.get_exam(EVENT.id, students[0].id).status == ExamStatus.IN_PROGRESS


@pytest.mark.parametrize("count", [2, 4])
def test_rn016_close_with_several_exams_in_progress_is_409_and_writes_nothing(
    students: list[Student], _clock: list[str], count: int
) -> None:
    for student in students[:count]:
        _attend(EVENT.id, student)
    before = _event_item(EVENT.id)
    _clock[0] = LATER

    _assert_refused_and_unchanged(_screen_close(EVENT), count, before)
    _assert_refused_and_unchanged(_form_close(EVENT, "Exame março/2027 (editado)"), count, before)


@pytest.mark.parametrize(("confirmed", "decided"), [(2, 1), (4, 1), (4, 3)])
def test_rn016_close_counts_only_the_exams_in_progress(
    students: list[Student], _clock: list[str], confirmed: int, decided: int
) -> None:
    for student in students[:confirmed]:
        _attend(EVENT.id, student)
    for index, student in enumerate(students[:decided]):
        _decide(EVENT.id, student, "APPROVED" if index % 2 else "FAILED")
    before = _event_item(EVENT.id)
    _clock[0] = LATER

    _assert_refused_and_unchanged(_screen_close(EVENT), confirmed - decided, before)


@pytest.mark.parametrize(
    "eventual_behind", [False, True], ids=["leituras-em-dia", "consultas-eventuais-atrasadas"]
)
def test_rn016_close_racing_with_attendance_never_leaves_an_exam_in_progress(
    students: list[Student],
    _clock: list[str],
    monkeypatch: pytest.MonkeyPatch,
    eventual_behind: bool,
) -> None:
    """The attendance lands between the closing's reads and its write."""
    before = _event_item(EVENT.id)
    _clock[0] = LATER
    if eventual_behind:
        _lag_exam_queries(monkeypatch)
    raced: list[int] = []
    triggered = _before_first_event_write(
        monkeypatch, lambda: raced.append(_confirm(EVENT.id, students[0])["statusCode"])
    )

    response = _form_close(EVENT, "Exame março/2027 (editado)")

    assert triggered, "o encerramento não gravou nada em Events"
    assert raced == [201], "a presença concorrente deveria ter sido gravada"
    if eventual_behind:
        # The simulation is on: an eventual query does not show the new exam yet.
        assert exam_repo.list_by_event(EVENT.id) == []
    exam = exam_repo.get_exam(EVENT.id, students[0].id)
    assert exam is not None and exam.status == ExamStatus.IN_PROGRESS
    stored = _event_item(EVENT.id)
    assert stored["status"] == "OPEN", "evento encerrado com exame em andamento"
    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": _refused(1)}
    # Neither the name nor the status of the request (the attendance's counters may change).
    assert {field: stored[field] for field in EVENT_FIELDS} == {
        field: before[field] for field in EVENT_FIELDS
    }


# --- Still valid: closing without exams in progress, editing, reopening, deciding -----


def test_rn016_close_without_exams_still_works(students: list[Student], _clock: list[str]) -> None:
    _clock[0] = LATER
    response = _form_close(EVENT, "Exame março/2027 (encerrado)")

    assert response["statusCode"] == 200, response["body"]
    assert response_json(response)["status"] == "CLOSED"
    stored = _event_item(EVENT.id)
    assert (stored["status"], stored["name"], stored["updated_at"]) == (
        "CLOSED",
        "Exame março/2027 (encerrado)",
        LATER,
    )


def test_rn016_close_with_only_decided_exams_still_works(
    students: list[Student], _clock: list[str]
) -> None:
    for student in students[:2]:
        _attend(EVENT.id, student)
    _decide(EVENT.id, students[0], "APPROVED")
    _decide(EVENT.id, students[1], "FAILED")
    _clock[0] = LATER

    response = _screen_close(EVENT)

    assert response["statusCode"] == 200, response["body"]
    stored = _event_item(EVENT.id)
    assert stored["status"] == "CLOSED"
    assert stored["exam_count"] == 2


def test_rn016_edit_of_open_event_with_exams_in_progress_still_works(
    students: list[Student], _clock: list[str]
) -> None:
    _attend(EVENT.id, students[0])
    _clock[0] = LATER

    response = _put(
        EVENT.id,
        {
            "name": "Exame março/2027 (turma B)",
            "exam_date": EVENT.exam_date.isoformat(),
            "status": "OPEN",
            "profile_id": EVENT.profile_id,
        },
    )

    assert response["statusCode"] == 200, response["body"]
    stored = _event_item(EVENT.id)
    assert (stored["status"], stored["name"]) == ("OPEN", "Exame março/2027 (turma B)")


@pytest.mark.parametrize("legacy", [False, True], ids=["presenca-pela-rota", "gravado-antes-198"])
def test_rn016_reopen_closed_event_with_exams_in_progress_still_works(
    students: list[Student], _clock: list[str], legacy: bool
) -> None:
    """Old data: an event closed with an exam in progress before #198 can be reopened."""
    if legacy:
        _legacy_exam_in_progress(students[0], EVENT)
    else:
        _attend(EVENT.id, students[0])
    _close_as_before_198(EVENT.id)
    _clock[0] = LATER

    response = _put(EVENT.id, {"name": EVENT.name, "status": "OPEN"})

    assert response["statusCode"] == 200, response["body"]
    assert _event_item(EVENT.id)["status"] == "OPEN"
    assert exam_repo.get_exam(EVENT.id, students[0].id).status == ExamStatus.IN_PROGRESS
    # Reopened, it takes attendance again.
    _attend(EVENT.id, students[1])


@pytest.mark.parametrize("result", ["APPROVED", "FAILED"])
@pytest.mark.parametrize("legacy", [False, True], ids=["presenca-pela-rota", "gravado-antes-198"])
def test_rn008a_sensei_decides_in_progress_exam_of_old_closed_event(
    students: list[Student], _clock: list[str], legacy: bool, result: str
) -> None:
    """Old data: the sensei still decides the exam, and that frees the student (RN005)."""
    if legacy:
        _legacy_exam_in_progress(students[0], EVENT)
    else:
        _attend(EVENT.id, students[0])
    _close_as_before_198(EVENT.id)
    _clock[0] = LATER

    _decide(EVENT.id, students[0], result)

    assert exam_repo.get_exam(EVENT.id, students[0].id).status == ExamStatus(result)
    key = {"id": students[0].id}
    assert "exam_in_progress_id" not in table(STUDENTS_TABLE_ENV).get_item(Key=key)["Item"]
    assert _event_item(EVENT.id)["status"] == "CLOSED"
    if result == "FAILED":
        # Same graduation, still eligible: free for the other event. (Approved, the
        # student has a new belt and is not eligible again three months later.)
        _attend(OTHER_EVENT.id, students[0])
