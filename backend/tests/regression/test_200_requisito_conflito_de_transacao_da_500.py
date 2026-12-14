"""Editar ou excluir um requisito durante uma marcação no mesmo item: 500 (RN017, RN006).

Erro observado (#200, achado pelo qa fora da lista inicial do card): a
marcação (RN006, ``repository/answers.py``) grava o requisito
(``ADD answer_count`` na primeira resposta e ao desmarcar) ou o confere
(``ConditionCheck`` na troca de uma marca) numa transação. Enquanto ela está
em curso, uma gravação simples no mesmo item recebe
``TransactionConflictException``, que o botocore não repete.
``repository/requirements.py`` repete esse erro só nas gravações de deploy e
de segundo plano (``retry_throttled``); as das rotas não o tratam:

- ``save_requirement`` (``PUT /requirements/{id}``): ``update_item`` simples;
- ``delete_requirement`` (``DELETE /requirements/{id}``): ``delete_item`` simples.

``raise_if_throttled`` relança o conflito, e a resposta é 500 "Erro interno.
Tente de novo.". Nada é gravado; só a resposta está errada. É a mesma causa do
#200, num dia de exame (a marcação e a edição da ficha ao mesmo tempo).

Esperado, como nas outras rotas do #200: a gravação é repetida algumas vezes,
com a mesma condição e espera curta. Se o conflito persistir, 409 "Outra
alteração está em andamento. Tente de novo." e nada gravado. Se ele sumir numa
nova tentativa, a rota responde como responderia sem ele: 200/204 com a
gravação feita (sem desfazer o ``answer_count`` da marcação), ou a recusa
normal quando a condição falha na nova tentativa (a primeira resposta gravada
no meio: 409 da faixa travada, RN017, ou "Requisito possui respostas
registradas").

Atenção: ``tests/test_requirement_profiles_qa_retest.py::
test_rn017_route_write_is_not_retried_on_conflict_and_throttling_is_still_503``
(caso ``TransactionConflictException-500``, de 2026-11-13, anterior ao #200)
fixa o 500 e uma só chamada no ``PUT``. Os dois não passam juntos: se o
requisito entrar no #200, aquele caso muda de propósito (veja o README desta
pasta).

O moto não simula o conflito: ``hold_dynamodb`` (conftest) responde com ele às
gravações em ``Requirements``. O teste só distingue "conflito sempre" de
"conflito 1 ou 2 vezes", e não dorme (``time.sleep`` trocado por uma lista).

Issue: #200
"""

import time
from typing import Any

import pytest
from conftest import (
    EXAMINER,
    MASTER,
    SCENARIO_EVENT_ID,
    SCENARIO_REQUIREMENT,
    SCENARIO_STUDENT_ID,
    api_event,
    belt_id,
    dynamodb_snapshot,
    hold_dynamodb,
    response_json,
    scenario_requirement_body,
)

from domain.requirements import MSG_REQUIREMENT_HAS_ANSWERS, MSG_REQUIREMENT_LOCKED
from handlers import exams as exam_handlers
from handlers import requirements as requirement_handlers
from repository.tables import ANSWER_COUNT, REQUIREMENTS_TABLE_ENV, table

TRY_AGAIN = "Outra alteração está em andamento. Tente de novo."
NEW_DESCRIPTION = "Item t1 (editado)"
FREED_AFTER = pytest.mark.parametrize("times", [1, 2], ids=["solta-na-2a", "solta-na-3a"])


@pytest.fixture(autouse=True)
def waits(monkeypatch: pytest.MonkeyPatch) -> list[float]:
    """Record the waits between the attempts instead of sleeping."""
    waited: list[float] = []
    monkeypatch.setattr(time, "sleep", waited.append)
    return waited


def _put(**changes: Any) -> dict[str, Any]:
    return requirement_handlers.update_requirement(
        api_event(
            MASTER,
            path={"id": SCENARIO_REQUIREMENT.id},
            body=scenario_requirement_body(**changes),
        ),
        None,
    )


def _delete() -> dict[str, Any]:
    return requirement_handlers.delete_requirement(
        api_event(MASTER, path={"id": SCENARIO_REQUIREMENT.id}), None
    )


def _stored() -> dict[str, Any] | None:
    return (
        table(REQUIREMENTS_TABLE_ENV)
        .get_item(Key={"id": SCENARIO_REQUIREMENT.id}, ConsistentRead=True)
        .get("Item")
    )


def _mark() -> None:
    """The first answer of Ana's exam for the item, whose transaction held it (RN006)."""
    path = {
        "id": SCENARIO_EVENT_ID,
        "student_id": SCENARIO_STUDENT_ID,
        "requirement_id": SCENARIO_REQUIREMENT.id,
    }
    response = exam_handlers.mark_answer(
        api_event(EXAMINER, path=path, body={"correct": True}), None
    )
    assert response["statusCode"] == 200, response["body"]


# --- PUT /requirements/{id} ------------------------------------------------------------


def test_rn017_edit_held_until_the_end_is_409_and_writes_nothing(
    exam_scenario: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    before = dynamodb_snapshot()
    held = hold_dynamodb(monkeypatch, REQUIREMENTS_TABLE_ENV, times=None)

    response = _put(description=NEW_DESCRIPTION)

    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": TRY_AGAIN}
    assert len(held.calls) > 1, "a gravação presa pela transação não foi repetida"
    assert dynamodb_snapshot() == before


@FREED_AFTER
def test_rn017_edit_freed_on_a_new_attempt_is_written(
    exam_scenario: None, monkeypatch: pytest.MonkeyPatch, times: int
) -> None:
    held = hold_dynamodb(monkeypatch, REQUIREMENTS_TABLE_ENV, times=times)

    response = _put(description=NEW_DESCRIPTION)

    assert response["statusCode"] == 200, response["body"]
    assert len(held.calls) == times
    stored = _stored()
    assert stored is not None and stored["description"] == NEW_DESCRIPTION


def test_rn017_edit_held_by_a_marking_keeps_its_answer_count(
    exam_scenario: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The edit lands after the first answer: written, without undoing ``answer_count``."""
    held = hold_dynamodb(monkeypatch, REQUIREMENTS_TABLE_ENV, times=1, before=_mark)

    response = _put(description=NEW_DESCRIPTION)

    assert response["statusCode"] == 200, response["body"]
    assert len(held.calls) == 1
    stored = _stored()
    assert stored is not None
    assert (stored["description"], int(stored[ANSWER_COUNT])) == (NEW_DESCRIPTION, 1)


def test_rn017_belt_change_held_by_the_first_answer_is_the_lock(
    exam_scenario: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The transaction that held the item was its first answer: the retry meets the lock."""
    held = hold_dynamodb(monkeypatch, REQUIREMENTS_TABLE_ENV, times=1, before=_mark)

    response = _put(belt_id=belt_id("Azul"))

    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": MSG_REQUIREMENT_LOCKED}
    assert len(held.calls) == 1
    stored = _stored()
    assert stored is not None
    assert (stored["belt_id"], int(stored[ANSWER_COUNT])) == (SCENARIO_REQUIREMENT.belt_id, 1)


# --- DELETE /requirements/{id} ---------------------------------------------------------


def test_rn017_delete_held_until_the_end_is_409_and_keeps_the_item(
    exam_scenario: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    before = dynamodb_snapshot()
    held = hold_dynamodb(monkeypatch, REQUIREMENTS_TABLE_ENV, times=None)

    response = _delete()

    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": TRY_AGAIN}
    assert len(held.calls) > 1, "a exclusão presa pela transação não foi repetida"
    assert dynamodb_snapshot() == before


@FREED_AFTER
def test_rn017_delete_freed_on_a_new_attempt_is_204(
    exam_scenario: None, monkeypatch: pytest.MonkeyPatch, times: int
) -> None:
    held = hold_dynamodb(monkeypatch, REQUIREMENTS_TABLE_ENV, times=times)

    response = _delete()

    assert response["statusCode"] == 204, response.get("body")
    assert len(held.calls) == times
    assert _stored() is None


def test_rn017_delete_held_by_the_first_answer_is_refused_for_the_answer(
    exam_scenario: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The transaction that held the item was its first answer: the retry meets ``answer_count``."""
    held = hold_dynamodb(monkeypatch, REQUIREMENTS_TABLE_ENV, times=1, before=_mark)

    response = _delete()

    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": MSG_REQUIREMENT_HAS_ANSWERS}
    assert len(held.calls) == 1
    stored = _stored()
    assert stored is not None and int(stored[ANSWER_COUNT]) == 1
