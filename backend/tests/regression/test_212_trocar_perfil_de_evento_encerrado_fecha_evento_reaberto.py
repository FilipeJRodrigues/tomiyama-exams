"""Trocar o perfil de evento encerrado, com leitura antiga, encerrava de novo o evento reaberto.

Erro observado (QA do card #212, 2026-12-03): é o inverso do erro do #212. O
``PUT /events/{id}`` que troca o perfil de um evento **encerrado** e o mantém
encerrado (``status`` ``CLOSED`` no corpo, ou ausente, o que mantém a
situação lida) grava pelo ``change_event_profile``, condicionado só a
``exam_count`` zero ou ausente. A mesma edição sem troca de perfil passa pelo
``_keep_closed`` (#198), que só grava se o evento ainda estiver encerrado.
Se outro examinador reabre o evento entre a leitura e a gravação, a troca de
perfil grava ``CLOSED`` por cima da reabertura e responde 200: o evento é
encerrado de novo sem ninguém pedir, e quem reabriu (para confirmar uma
presença, por exemplo) recebe "evento encerrado" em seguida (RN016).

Esperado: como no renomear evento encerrado (``_keep_closed``), a edição que
lê o evento encerrado e o mantém encerrado só grava se ele ainda estiver
encerrado no instante da gravação. Reaberto nesse meio-tempo: 409 "Outra
alteração está em andamento. Tente de novo.", nada do pedido gravado (nome,
perfil e ``updated_at`` como a reabertura deixou) e o evento continua
``OPEN``. Reabrir trocando o perfil (envia ``OPEN``) continua aceito.

A corrida é simulada logo antes da primeira gravação do pedido em ``Events``:
a reabertura passa pela rota, com o relógio adiantado, e o item gravado por
ela é guardado para comparar com o que fica no fim.

Issue: #212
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
    api_event,
    dynamodb_tables_of,
    make_student,
    response_json,
)

from domain import dates
from domain import requirement_profiles as profile_rules
from domain.events import EventStatus, ExamEvent
from domain.requirement_profiles import MAIN_PROFILE_ID
from domain.students import Student
from domain.users import ADMIN_GROUP, User
from handlers import events as event_handlers
from handlers import exams as exam_handlers
from repository import events as event_repo
from repository import requirement_profiles as profile_repo
from repository import students as student_repo
from repository.tables import EVENTS_TABLE_ENV, table

NOW = "2026-12-03T12:00:00+00:00"
LATER = "2026-12-03T15:00:00+00:00"
RACE = "2026-12-03T14:00:00+00:00"
TODAY = date(2026, 12, 3)
# Encerrado e sem exames: o perfil ainda pode ser trocado.
EVENT = ExamEvent("event-1", "Exame março/2027", date(2027, 3, 20), EventStatus.CLOSED, NOW, NOW)
NEW_NAME = "Exame março/2027 (arquivo)"
TRY_AGAIN = "Outra alteração está em andamento. Tente de novo."
PROFILE_LOCKED = (
    "O perfil de requisitos do evento não pode ser alterado depois que o evento tem exames"
)
# O examinador que reabre o evento no meio do pedido.
OTHER_EXAMINER = User(
    sub="examiner-2", email="examinador2@example.com", groups=frozenset({ADMIN_GROUP})
)


@pytest.fixture(autouse=True)
def _clock(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    now = [NOW]
    monkeypatch.setattr(dates, "today", lambda: TODAY)
    monkeypatch.setattr(dates, "utc_now_iso", lambda: now[0])
    return now


@pytest.fixture
def stored_profile(seeded: None) -> str:
    """Um perfil pronto (sem itens: o evento só confere o status)."""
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


def _profiles(stored_profile: str, to_main: bool) -> tuple[str, str]:
    """``(perfil atual, perfil novo)``: para o principal, o evento começa no gravado."""
    if to_main:
        return stored_profile, MAIN_PROFILE_ID
    return MAIN_PROFILE_ID, stored_profile


def _put(body: dict[str, Any], user: User = EXAMINER) -> dict[str, Any]:
    return event_handlers.update_event(api_event(user, path={"id": EVENT.id}, body=body), None)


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


class _Reopening:
    """A reabertura concorrente: confere 200 e guarda o item que ela gravou."""

    def __init__(self, clock: list[str], then: Callable[[], None] | None = None) -> None:
        self._clock = clock
        self._then = then
        self.status_codes: list[int] = []
        self.item_after: dict[str, Any] | None = None

    def __call__(self) -> None:
        self._clock[0] = RACE
        response = _put({"name": EVENT.name, "status": "OPEN"}, user=OTHER_EXAMINER)
        self.status_codes.append(response["statusCode"])
        if self._then is not None:
            self._then()
        self.item_after = _event_item()


@pytest.mark.parametrize(
    "send_status", [True, False], ids=["status-encerrado-no-corpo", "sem-status-no-corpo"]
)
@pytest.mark.parametrize("to_main", [False, True], ids=["para-perfil-gravado", "para-o-principal"])
def test_rn016_profile_change_with_stale_closed_read_does_not_close_event_reopened_meanwhile(
    stored_profile: str,
    _clock: list[str],
    monkeypatch: pytest.MonkeyPatch,
    to_main: bool,
    send_status: bool,
) -> None:
    current, target = _profiles(stored_profile, to_main)
    event_repo.create_event(replace(EVENT, profile_id=current))
    reopening = _Reopening(_clock)
    _clock[0] = LATER
    fired = _before_first_event_write(monkeypatch, reopening)
    body: dict[str, Any] = {"name": NEW_NAME, "profile_id": target}
    if send_status:
        body["status"] = "CLOSED"

    response = _put(body)

    assert fired, "a corrida não aconteceu: o pedido não gravou nada em Events"
    assert reopening.status_codes == [200], "a reabertura concorrente deveria ter sido gravada"
    assert reopening.item_after is not None and reopening.item_after["status"] == "OPEN"
    stored = _event_item()
    assert stored["status"] == "OPEN", "o evento reaberto foi encerrado de novo pela edição antiga"
    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": TRY_AGAIN}
    # Nada do pedido: o item é o que a reabertura deixou.
    assert stored == reopening.item_after
    assert (stored["name"], stored["profile_id"], stored["updated_at"]) == (
        EVENT.name,
        current,
        RACE,
    )


# --- guardas: o que continua valendo (passam antes e depois da correção) ------------------


@pytest.mark.parametrize("to_main", [False, True], ids=["para-perfil-gravado", "para-o-principal"])
def test_rn016_guard_profile_change_of_closed_event_without_race(
    stored_profile: str, _clock: list[str], to_main: bool
) -> None:
    current, target = _profiles(stored_profile, to_main)
    event_repo.create_event(replace(EVENT, profile_id=current))
    _clock[0] = LATER

    response = _put({"name": NEW_NAME, "status": "CLOSED", "profile_id": target})

    assert response["statusCode"] == 200, response["body"]
    stored = _event_item()
    assert (stored["name"], stored["status"], stored["profile_id"]) == (NEW_NAME, "CLOSED", target)


def test_rn016_guard_reopen_with_profile_change_and_stale_closed_read(
    stored_profile: str, _clock: list[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    # Reabrir é pedido de propósito: vale mesmo se outro já reabriu no meio.
    event_repo.create_event(EVENT)
    reopening = _Reopening(_clock)
    _clock[0] = LATER
    fired = _before_first_event_write(monkeypatch, reopening)

    response = _put({"name": NEW_NAME, "status": "OPEN", "profile_id": stored_profile})

    assert fired and reopening.status_codes == [200]
    assert response["statusCode"] == 200, response["body"]
    stored = _event_item()
    assert (stored["name"], stored["status"], stored["profile_id"]) == (
        NEW_NAME,
        "OPEN",
        stored_profile,
    )


def test_rn016_guard_reopened_with_attendance_meanwhile_keeps_the_profile(
    stored_profile: str, _clock: list[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    # Reaberto e com presença confirmada no meio: a trava do exam_count já recusa
    # a troca (409 do perfil ou "tente de novo"), e nada do pedido é gravado.
    student: Student = replace(make_student(), id="student-1", full_name="Ana")
    student_repo.create_student(student)
    event_repo.create_event(EVENT)

    def attend() -> None:
        response = exam_handlers.confirm_attendance(
            api_event(OTHER_EXAMINER, path={"id": EVENT.id}, body={"student_id": student.id}),
            None,
        )
        assert response["statusCode"] == 201, response["body"]

    reopening = _Reopening(_clock, then=attend)
    _clock[0] = LATER
    fired = _before_first_event_write(monkeypatch, reopening)

    response = _put({"name": NEW_NAME, "status": "CLOSED", "profile_id": stored_profile})

    assert fired and reopening.status_codes == [200]
    assert response["statusCode"] == 409, response["body"]
    assert response_json(response)["message"] in (PROFILE_LOCKED, TRY_AGAIN)
    assert _event_item() == reopening.item_after
