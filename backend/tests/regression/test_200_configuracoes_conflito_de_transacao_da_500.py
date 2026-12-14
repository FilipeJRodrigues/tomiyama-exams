"""Salvar as configurações ou trocar/remover um logo com o registro preso por transação: 500.

Erro observado (#200): o registro das configurações (``Settings``,
``id = "academy"``) é conferido (``ConditionCheck`` do sensei) pela transação
da decisão do exame (RN008, ``repository/exams.py``) e pela das assinaturas do
certificado (``repository/signatures.py``). Enquanto uma delas está em curso,
uma gravação simples no mesmo item recebe ``TransactionConflictException``,
que o botocore não repete. ``repository/settings.py`` não trata esse erro em:

- ``save_settings`` (``PUT /settings``, do admin master e dos outros
  examinadores): ``update_item`` simples;
- ``set_image_meta`` (``PUT /settings/logos/{slot}``, RN012) e
  ``remove_image_meta`` (``DELETE /settings/logos/{slot}``): ``update_item``
  simples no mesmo registro.

``_raise_busy`` só traduz o limite de capacidade e relança o conflito, e a
resposta é 500 "Erro interno. Tente de novo.". Nada é gravado no registro.

Esperado: a gravação é repetida algumas vezes, com a mesma condição e espera
curta. Se o conflito persistir, 409 "Outra alteração está em andamento. Tente
de novo." e o registro das configurações fica como estava (no logo: sem os
metadados novos, ou com os antigos e o arquivo ainda no S3 na remoção). Se ele
sumir numa nova tentativa, a rota responde como responderia sem ele: 200/204
com a gravação feita, ou a recusa normal quando a condição falha na nova
tentativa (o sensei trocado pelo master no meio: 403 para quem não é master).

O moto não simula o conflito: ``hold_dynamodb`` (conftest) responde com ele às
gravações em ``Settings``. O número de tentativas e a espera são do backend; o
teste só distingue "conflito sempre" de "conflito 1 ou 2 vezes", e não dorme
(``time.sleep`` trocado por uma lista).

Issue: #200
"""

import base64
import os
import time
from typing import Any

import boto3
import pytest
from botocore.exceptions import ClientError
from conftest import (
    EXAMINER,
    MASTER,
    api_event,
    dynamodb_snapshot,
    hold_dynamodb,
    response_json,
)

from domain import dates
from domain.settings import MSG_ONLY_MASTER_CHOOSES_SENSEI, SETTINGS_ID, AcademySettings
from domain.users import User
from handlers import logos as logo_handlers
from handlers import settings as settings_handlers
from repository import settings as settings_repo
from repository.tables import SETTINGS_TABLE_ENV, table

NOW = "2026-12-14T12:00:00+00:00"
TRY_AGAIN = "Outra alteração está em andamento. Tente de novo."
ACADEMY = "Associação Tomiyama de Judô"
NEW_ACADEMY = "Associação Tomiyama de Judô (editada)"
PNG_BYTES = b"\x89PNG\r\n\x1a\n" + b"\x00\x00\x00\rIHDR" + b"\x01" * 40
LOGO_KEY = "logos/primary"
LOGO_ATTRIBUTE = "logo_primary"

USERS = pytest.mark.parametrize("user", [MASTER, EXAMINER], ids=["master", "examinador"])
FREED_AFTER = pytest.mark.parametrize("times", [1, 2], ids=["solta-na-2a", "solta-na-3a"])


@pytest.fixture(autouse=True)
def _clock(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(dates, "utc_now_iso", lambda: NOW)


@pytest.fixture(autouse=True)
def waits(monkeypatch: pytest.MonkeyPatch) -> list[float]:
    """Record the waits between the attempts instead of sleeping."""
    waited: list[float] = []
    monkeypatch.setattr(time, "sleep", waited.append)
    return waited


@pytest.fixture
def academy(images_bucket: str) -> None:
    """The settings record saved once, without sensei (so no Cognito call), and the bucket."""
    settings_repo.save_settings(
        AcademySettings(
            academy_name=ACADEMY,
            sensei_user_id=None,
            certificate_city="Araraquara",
            updated_at="2026-12-01T12:00:00+00:00",
        )
    )


def _record() -> dict[str, Any] | None:
    return (
        table(SETTINGS_TABLE_ENV).get_item(Key={"id": SETTINGS_ID}, ConsistentRead=True).get("Item")
    )


def _put_settings(user: User) -> dict[str, Any]:
    body = {"academy_name": NEW_ACADEMY, "certificate_city": "Araraquara"}
    return settings_handlers.update_settings(api_event(user, body=body), None)


def _put_logo() -> dict[str, Any]:
    body = {"content_type": "image/png", "data": base64.b64encode(PNG_BYTES).decode("ascii")}
    return logo_handlers.put_logo(api_event(EXAMINER, body=body, path={"slot": "primary"}), None)


def _delete_logo() -> dict[str, Any]:
    return logo_handlers.delete_logo(api_event(EXAMINER, path={"slot": "primary"}), None)


def _get_logo() -> dict[str, Any]:
    return logo_handlers.get_logo(api_event(EXAMINER, path={"slot": "primary"}), None)


def _logo_object() -> bytes | None:
    try:
        response = boto3.client("s3").get_object(Bucket=os.environ["IMAGES_BUCKET"], Key=LOGO_KEY)
    except ClientError as exc:
        if exc.response["Error"]["Code"] == "NoSuchKey":
            return None
        raise
    return response["Body"].read()


# --- PUT /settings ---------------------------------------------------------------------


@USERS
def test_settings_save_held_until_the_end_is_409_and_writes_nothing(
    academy: None, monkeypatch: pytest.MonkeyPatch, user: User
) -> None:
    before = dynamodb_snapshot()
    held = hold_dynamodb(monkeypatch, SETTINGS_TABLE_ENV, times=None)

    response = _put_settings(user)

    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": TRY_AGAIN}
    assert len(held.calls) > 1, "a gravação presa pela transação não foi repetida"
    assert dynamodb_snapshot() == before


@USERS
@FREED_AFTER
def test_settings_save_freed_on_a_new_attempt_is_written(
    academy: None, monkeypatch: pytest.MonkeyPatch, user: User, times: int
) -> None:
    held = hold_dynamodb(monkeypatch, SETTINGS_TABLE_ENV, times=times)

    response = _put_settings(user)

    assert response["statusCode"] == 200, response["body"]
    assert len(held.calls) == times
    assert response_json(response)["academy_name"] == NEW_ACADEMY
    stored = _record()
    assert stored is not None and stored["academy_name"] == NEW_ACADEMY


def test_settings_save_of_an_examiner_after_the_master_chose_a_sensei_while_held_is_403(
    academy: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The retry meets the sensei the master chose meanwhile: the examiner's own refusal."""

    def master_chooses_sensei() -> None:
        table(SETTINGS_TABLE_ENV).update_item(
            Key={"id": SETTINGS_ID},
            UpdateExpression="SET sensei_user_id = :sensei",
            ExpressionAttributeValues={":sensei": "sensei-1"},
        )

    held = hold_dynamodb(monkeypatch, SETTINGS_TABLE_ENV, times=1, before=master_chooses_sensei)

    response = _put_settings(EXAMINER)

    assert response["statusCode"] == 403, response["body"]
    assert response_json(response) == {"message": MSG_ONLY_MASTER_CHOOSES_SENSEI}
    assert len(held.calls) == 1
    stored = _record()
    assert stored is not None
    assert (stored["academy_name"], stored["sensei_user_id"]) == (ACADEMY, "sensei-1")


# --- PUT /settings/logos/{slot} (RN012) ------------------------------------------------


def test_rn012_logo_upload_held_until_the_end_is_409_and_keeps_the_record(
    academy: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    before = dynamodb_snapshot()
    held = hold_dynamodb(monkeypatch, SETTINGS_TABLE_ENV, times=None)

    response = _put_logo()

    assert response["statusCode"] == 409, response["body"]
    assert response_json(response) == {"message": TRY_AGAIN}
    assert len(held.calls) > 1, "a gravação presa pela transação não foi repetida"
    assert dynamodb_snapshot() == before
    # The object written first stays invisible to the API (see handlers/logos.py).
    assert _get_logo()["statusCode"] == 404


@FREED_AFTER
def test_rn012_logo_upload_freed_on_a_new_attempt_is_stored(
    academy: None, monkeypatch: pytest.MonkeyPatch, times: int
) -> None:
    held = hold_dynamodb(monkeypatch, SETTINGS_TABLE_ENV, times=times)

    response = _put_logo()

    assert response["statusCode"] == 200, response["body"]
    assert len(held.calls) == times
    stored = _record()
    assert stored is not None
    assert stored[LOGO_ATTRIBUTE]["content_type"] == "image/png"
    assert _logo_object() == PNG_BYTES


# --- DELETE /settings/logos/{slot} (RN012) ---------------------------------------------


def test_rn012_logo_removal_held_until_the_end_is_409_and_keeps_the_logo(
    academy: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    assert _put_logo()["statusCode"] == 200
    before = dynamodb_snapshot()
    held = hold_dynamodb(monkeypatch, SETTINGS_TABLE_ENV, times=None)

    response = _delete_logo()

    assert response["statusCode"] == 409, response.get("body")
    assert response_json(response) == {"message": TRY_AGAIN}
    assert len(held.calls) > 1, "a gravação presa pela transação não foi repetida"
    assert dynamodb_snapshot() == before
    assert _logo_object() == PNG_BYTES


@FREED_AFTER
def test_rn012_logo_removal_freed_on_a_new_attempt_is_204(
    academy: None, monkeypatch: pytest.MonkeyPatch, times: int
) -> None:
    assert _put_logo()["statusCode"] == 200
    held = hold_dynamodb(monkeypatch, SETTINGS_TABLE_ENV, times=times)

    response = _delete_logo()

    assert response["statusCode"] == 204, response.get("body")
    assert len(held.calls) == times
    stored = _record()
    assert stored is not None and LOGO_ATTRIBUTE not in stored
    assert _logo_object() is None
