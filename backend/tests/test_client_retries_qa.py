"""Cobertura do qa do #202: novas tentativas do botocore em cada função do template.

``test_client_retries.py`` confere o ``Config`` pela variável ``CLIENT_RETRIES``
e o template pela presença dela; a regressão ``test_202_*`` confere as rotas.
Aqui, o que ficava entre os dois:

- cada função do template, com o ambiente dela (``Globals`` + função), cria os
  clientes do DynamoDB e do Cognito com as novas tentativas certas: as de
  900 s no modo legado de antes, as demais com o limite;
- nas 4 funções longas, o DynamoDB continua com as 10 tentativas e os 25,55 s
  de espera do modo legado, que a margem de 60 s delas pressupõe;
- o SAM junta o ``Environment`` do ``Globals`` (as tabelas) ao das funções
  longas, inclusive a ``SeedFunction``, que antes do #202 não tinha um;
- num contêiner quente, com o limite persistente em muitas requisições
  seguidas, a cota de novas tentativas do modo standard (500 fichas por
  cliente) se esgota e o botocore para de repetir: cada chamada continua
  dentro do orçamento (no máximo 3 tentativas e 3 s) e responde 503;
- os clientes do S3 e do Lambda não mudam com ``CLIENT_RETRIES``.
"""

import json
import time
from collections.abc import Iterator
from functools import cache
from io import BytesIO
from pathlib import Path
from typing import Any

import boto3
import pytest
from botocore.awsrequest import AWSResponse
from cfnlint.decode import decode
from cfnlint.template import Template
from cfnlint.template.transforms._language_extensions import language_extension
from conftest import SCENARIO_ROUTES, response_json
from samtranslator.metrics.metrics import Metrics
from samtranslator.parser.parser import Parser
from samtranslator.translator.translator import Translator

from domain.errors import MSG_SERVICE_BUSY, ServiceUnavailableError
from repository import background, client_retries, images, tables
from repository import users as user_repo

TEMPLATE = Path(__file__).resolve().parents[2] / "infra" / "template.yaml"
REGION = "us-east-2"

LIMITED = {"mode": "standard", "total_max_attempts": client_retries.MAX_ATTEMPTS}
LONG_TIMEOUT = 900
TABLE_ENVS = (
    tables.BELTS_TABLE_ENV,
    tables.STUDENTS_TABLE_ENV,
    tables.EXAMS_TABLE_ENV,
    tables.REQUIREMENTS_TABLE_ENV,
    tables.SETTINGS_TABLE_ENV,
    tables.EVENTS_TABLE_ENV,
    tables.ANSWERS_TABLE_ENV,
)
# Modo legado no DynamoDB (``data/_retry.json``): 10 tentativas, base fixa de 0,05 s.
LEGACY_DYNAMODB_ATTEMPTS = 10
LEGACY_DYNAMODB_WAITS = [0.05 * 2**retry for retry in range(LEGACY_DYNAMODB_ATTEMPTS - 1)]
THROTTLED = "com.amazonaws.dynamodb.v20120810#ProvisionedThroughputExceededException"


@cache
def _template() -> dict[str, Any]:
    parsed, errors = decode(str(TEMPLATE))
    assert not errors, errors
    return parsed


def _functions() -> dict[str, dict[str, Any]]:
    return {
        name: resource["Properties"]
        for name, resource in _template()["Resources"].items()
        if resource["Type"] == "AWS::Serverless::Function"
    }


def _timeout(properties: dict[str, Any]) -> int:
    return properties.get("Timeout", _template()["Globals"]["Function"]["Timeout"])


LONG_FUNCTIONS = sorted(
    name for name, properties in _functions().items() if _timeout(properties) == LONG_TIMEOUT
)


def _literal_environment(name: str) -> dict[str, str]:
    """Variáveis literais da função ``name`` na Lambda: as do ``Globals`` e as dela."""
    variables = {
        **_template()["Globals"]["Function"].get("Environment", {}).get("Variables", {}),
        **_functions()[name].get("Environment", {}).get("Variables", {}),
    }
    return {key: str(value) for key, value in variables.items() if isinstance(value, str | int)}


def _as_in_lambda(monkeypatch: pytest.MonkeyPatch, tmp_path: Path, name: str) -> None:
    """Clientes nascidos como na função ``name``: sessão nova, sem config local, ambiente dela."""
    for variable in (
        "AWS_RETRY_MODE",
        "AWS_MAX_ATTEMPTS",
        "AWS_PROFILE",
        "AWS_DEFAULT_PROFILE",
        client_retries.CLIENT_RETRIES_ENV,
    ):
        monkeypatch.delenv(variable, raising=False)
    monkeypatch.setenv("AWS_CONFIG_FILE", str(tmp_path / "sem-config-da-aws"))
    for variable, value in _literal_environment(name).items():
        monkeypatch.setenv(variable, value)
    monkeypatch.setattr(boto3, "DEFAULT_SESSION", None)
    tables.reset_cache()
    user_repo.reset_cache()


@pytest.fixture
def fresh_clients() -> Iterator[None]:
    """Descarta os clientes em cache antes e depois (o ambiente do teste muda)."""
    tables.reset_cache()
    user_repo.reset_cache()
    images.reset_cache()
    background.reset_cache()
    yield
    tables.reset_cache()
    user_repo.reset_cache()
    images.reset_cache()
    background.reset_cache()


# --- cada função do template ---------------------------------------------------------


@pytest.mark.parametrize("name", sorted(_functions()))
def test_every_function_builds_its_clients_with_the_right_retries(
    fresh_clients: None, monkeypatch: pytest.MonkeyPatch, tmp_path: Path, name: str
) -> None:
    """900 s: o padrão do botocore (legado), como antes do #202; as demais: o limite."""
    _as_in_lambda(monkeypatch, tmp_path, name)

    dynamodb = tables.table(tables.SETTINGS_TABLE_ENV).meta.client.meta.config.retries
    cognito = user_repo._client().meta.config.retries

    if name in LONG_FUNCTIONS:
        assert dynamodb == cognito == {"mode": "legacy"}, name
    else:
        assert dynamodb == cognito == LIMITED, name


@pytest.mark.parametrize("name", LONG_FUNCTIONS)
def test_long_functions_keep_10_dynamodb_attempts_and_25_seconds(
    fresh_clients: None, monkeypatch: pytest.MonkeyPatch, tmp_path: Path, name: str
) -> None:
    """Limite persistente numa função longa: 10 tentativas e 25,55 s, como antes do #202."""
    assert LONG_FUNCTIONS == [
        "CopyRequirementProfileFunction",
        "DeleteRequirementProfileItemsFunction",
        "RemovedExamCleanupFunction",
        "SeedFunction",
    ]
    _as_in_lambda(monkeypatch, tmp_path, name)
    waits: list[float] = []
    monkeypatch.setattr(time, "sleep", waits.append)
    target = tables.table(tables.SETTINGS_TABLE_ENV)
    attempts = _refuse_every_request(target.meta.client, THROTTLED)

    with pytest.raises(ServiceUnavailableError):
        tables.get_item_or_busy(target, {"id": "academy"})

    assert len(attempts) == LEGACY_DYNAMODB_ATTEMPTS
    assert waits == pytest.approx(LEGACY_DYNAMODB_WAITS)
    assert sum(waits) == pytest.approx(25.55)


# --- o SAM junta o Environment do Globals ao das funções ------------------------------


def _as_packaged(template: dict[str, Any]) -> None:
    """O ``CodeUri`` local vira um endereço do S3, como no ``sam package``."""
    template["Globals"]["Function"]["CodeUri"] = "s3://pacotes-qa-202/app/0123456789abcdef"
    for resource in template["Resources"].values():
        properties = resource.get("Properties", {})
        if resource["Type"] == "AWS::Serverless::Function" and "CodeUri" in properties:
            properties["CodeUri"] = template["Globals"]["Function"]["CodeUri"]


@cache
def _deployed_functions() -> dict[str, dict[str, Any]]:
    """As funções como o CloudFormation as cria: ``AWS::LanguageExtensions`` e depois o SAM."""
    template = json.loads(json.dumps(_template()))
    matches, template = language_extension(Template(str(TEMPLATE), template, [REGION]))
    assert not matches, [str(match) for match in matches]
    template = json.loads(json.dumps(template))
    _as_packaged(template)
    metrics = Metrics()
    translator = Translator(
        None, Parser(), boto_session=boto3.session.Session(region_name=REGION), metrics=metrics
    )
    output = translator.translate(template, parameter_values={})
    return {
        name: resource["Properties"]
        for name, resource in output["Resources"].items()
        if resource["Type"] == "AWS::Lambda::Function"
    }


def test_sam_keeps_the_tables_in_the_long_functions_and_the_variable_only_in_them() -> None:
    functions = _deployed_functions()
    assert set(functions) == set(_functions())

    for name, properties in functions.items():
        variables = properties.get("Environment", {}).get("Variables", {})
        assert set(TABLE_ENVS) <= set(variables), name
        if name in LONG_FUNCTIONS:
            assert variables[client_retries.CLIENT_RETRIES_ENV] == client_retries.LEGACY_RETRIES
        else:
            assert client_retries.CLIENT_RETRIES_ENV not in variables, name


# --- cota de novas tentativas num contêiner quente ------------------------------------


class _RawBody(BytesIO):
    def stream(self, **_: Any) -> Iterator[bytes]:
        yield self.getvalue()


def _refuse_every_request(client: Any, error_type: str) -> list[str]:
    """Responde toda requisição HTTP de ``client`` com o erro, dentro do laço do botocore."""
    attempts: list[str] = []

    def refuse(request: Any, event_name: str, **_: Any) -> AWSResponse:
        attempts.append(event_name.rsplit(".", 1)[-1])
        body = json.dumps({"__type": error_type, "message": "recusado pelo qa do #202"}).encode()
        headers = {"Content-Type": "application/x-amz-json-1.0"}
        return AWSResponse("https://qa-202.invalid/", 400, headers, _RawBody(body))

    client.meta.events.register_first("before-send.dynamodb", refuse, unique_id="qa-202-quota")
    return attempts


def test_warm_container_stays_within_budget_after_the_retry_quota_runs_out(
    exam_scenario: None, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Limite persistente em 80 requisições seguidas: nunca mais de 3 tentativas nem 3 s.

    A cota do modo standard (500 fichas, 5 por nova tentativa, por cliente) acaba
    depois de 100 novas tentativas sem sucesso; a partir daí o botocore responde
    na primeira tentativa, então o 503 chega ainda mais cedo.
    """
    _as_in_lambda(monkeypatch, tmp_path, "GetStudentFunction")
    waits: list[float] = []
    monkeypatch.setattr(time, "sleep", waits.append)
    client = tables.table(tables.STUDENTS_TABLE_ENV).meta.client
    attempts = _refuse_every_request(client, THROTTLED)
    route = SCENARIO_ROUTES["GET /students/{id}"]

    per_request: list[tuple[int, float]] = []
    for _ in range(80):
        before_attempts, before_waits = len(attempts), len(waits)
        response = route()
        per_request.append((len(attempts) - before_attempts, sum(waits[before_waits:])))
        assert response["statusCode"] == 503, response.get("body")
        assert response_json(response) == {"message": MSG_SERVICE_BUSY}

    assert all(1 <= count <= client_retries.MAX_ATTEMPTS for count, _ in per_request)
    assert all(waited <= client_retries.MAX_BACKOFF_SECONDS for _, waited in per_request)
    # A cota acabou: as últimas requisições fazem uma tentativa só, sem espera.
    assert per_request[-1] == (1, 0)
    # O mesmo cliente serve todas as tabelas: um só contêiner, uma só cota.
    assert tables.table(tables.EVENTS_TABLE_ENV).meta.client is client


# --- S3 e Lambda não mudam -----------------------------------------------------------


@pytest.mark.parametrize("value", [None, client_retries.LEGACY_RETRIES, "outro"])
def test_s3_and_lambda_clients_ignore_the_variable(
    fresh_clients: None, monkeypatch: pytest.MonkeyPatch, value: str | None
) -> None:
    if value is None:
        monkeypatch.delenv(client_retries.CLIENT_RETRIES_ENV, raising=False)
    else:
        monkeypatch.setenv(client_retries.CLIENT_RETRIES_ENV, value)

    s3 = images._client().meta.config
    lambda_ = background.lambda_client().meta.config

    assert s3.retries == {"mode": "standard", "total_max_attempts": images.S3_MAX_ATTEMPTS}
    assert lambda_.retries == {
        "mode": "standard",
        "total_max_attempts": background.LAMBDA_MAX_ATTEMPTS,
    }
    assert (lambda_.connect_timeout, lambda_.read_timeout) == (
        background.LAMBDA_CONNECT_TIMEOUT_SECONDS,
        background.LAMBDA_READ_TIMEOUT_SECONDS,
    )
