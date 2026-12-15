"""Limite de capacidade persistente estoura o timeout da Lambda (10 s) antes do 503.

Erro observado (#202; risco apontado pelo qa no reteste do #198): as funções da
API têm ``Timeout: 10`` (``Globals`` de ``infra/template.yaml``), mas os
clientes do DynamoDB (``repository/tables.py``, ``boto3.resource("dynamodb")``)
e do Cognito (``repository/users.py``, ``boto3.client("cognito-idp")``) são
criados sem ``Config``, e as funções não definem ``AWS_RETRY_MODE`` nem
``AWS_MAX_ATTEMPTS``: o botocore fica no modo legado (``data/_retry.json``).

- DynamoDB: ``ProvisionedThroughputExceededException``, ``ThrottlingException``
  e erro interno (HTTP 500) persistentes fazem 10 tentativas por chamada, com
  0,05 + 0,1 + ... + 12,8 = 25,55 s de espera somada. A Lambda estoura os 10 s
  antes de responder o 503 "Sistema ocupado no momento. Tente de novo em
  instantes." prometido no ``backend/README.md`` ("Limite de capacidade do
  DynamoDB", em "Erros comuns"), e o cliente recebe o erro de timeout do API
  Gateway, sem a mensagem em pt-BR.
- Cognito: erro interno persistente (``InternalErrorException``, HTTP 500) faz
  5 tentativas, com até 1 + 2 + 4 + 8 = 15 s de espera: o mesmo timeout antes
  do 503 da tabela do ``PUT /settings`` ("Cognito ou DynamoDB sem capacidade,
  mesmo após as novas tentativas").
- Ao contrário, o modo legado não repete nenhuma vez o limite do Cognito
  (``TooManyRequestsException`` vem com HTTP 400, e o legado só repete 429) nem
  o ``RequestLimitExceeded`` do DynamoDB: um limite passageiro, que passaria
  numa nova tentativa, responde 503 na hora, embora o README e
  ``repository/users.py`` digam que o botocore já repetiu.

Esperado (decisão do master): nas funções da API, cada chamada ao DynamoDB e
ao Cognito faz no máximo 3 tentativas do botocore, com no máximo 3 s de espera
somada no pior caso do sorteio; com o limite persistente, a rota responde o
503 bem dentro dos 10 s; e um limite passageiro (uma recusa) passa na nova
tentativa (200). Guardas, que já passam e devem continuar passando: o conflito
de transação numa gravação simples continua com uma tentativa do botocore por
tentativa de ``write_retrying_held`` (409 do #200); o cancelamento de
transação por limite continua sem novas tentativas do botocore (só as da
própria presença); e erro que não é limite nem falha do serviço não é
repetido e continua 500.

Como o teste simula: o moto não simula o limite, e os stubs do conftest
(``throttle_dynamodb``, ``hold_dynamodb``) trocam ``BaseClient._make_api_call``,
acima do laço de novas tentativas do botocore. Aqui a recusa entra no
``before-send`` dos clientes que a rota usa, dentro desse laço: cada
tentativa do botocore é uma requisição respondida com o erro do serviço
(HTTP 400 ou 500 e o corpo JSON do DynamoDB ou do Cognito), e o botocore
decide sozinho se repete e quanto espera. A requisição recusada é desviada
para um endereço que o moto não atende, então não grava nada, como na AWS.
``time.sleep`` vira uma lista (as esperas são somadas, sem dormir), e o
sorteio das esperas do botocore fica no teto (1,0), para a soma ser a do pior
caso e a mesma em toda execução. Os clientes são criados como na Lambda:
sessão nova, sem arquivo de configuração nem ``AWS_RETRY_MODE``,
``AWS_MAX_ATTEMPTS`` ou ``AWS_PROFILE`` de quem roda o teste, e com as
variáveis de ambiente (valores literais) do ``Globals`` e da função da rota
no template.

As funções longas (cópia e exclusão de perfil, limpeza de exames removidos e
carga inicial, ``Timeout: 900``) ficam de fora.

Issue: https://github.com/FilipeJRodrigues/tomiyama-exams/issues/202
"""

import inspect
import json
import time
from collections.abc import Callable, Iterable, Iterator
from dataclasses import dataclass, field
from functools import cache
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import boto3
import pytest
from botocore import retryhandler
from botocore.awsrequest import AWSResponse
from botocore.retries import standard
from cfnlint.decode import decode
from conftest import (
    MASTER,
    SCENARIO_ROUTES,
    add_user,
    api_event,
    dynamodb_tables_of,
    response_json,
)

from domain.errors import MSG_SERVICE_BUSY, MSG_TRY_AGAIN
from domain.settings import AcademySettings
from handlers import settings as settings_handlers
from handlers import users as user_handlers
from repository import exams as exam_repo
from repository import settings as settings_repo
from repository import tables
from repository import users as user_repo

TEMPLATE = Path(__file__).resolve().parents[3] / "infra" / "template.yaml"

# Orçamento de cada chamada ao DynamoDB e ao Cognito nas funções da API.
MAX_ATTEMPTS = 3
MAX_WAIT_SECONDS = 3.0
# Espera própria das novas tentativas de ``write_retrying_held`` e das
# transações (0,05-0,1 + 0,1-0,2 + 0,2-0,4 s), #200.
HELPER_MAX_WAIT_SECONDS = 0.7

MSG_INTERNAL_ERROR = "Erro interno. Tente de novo."
NOW = "2026-12-15T12:00:00+00:00"
# Endereço que o moto não atende: a tentativa recusada não chega a ele.
UNSERVED_URL = "https://qa-202.invalid/"

TABLE_ENVS = (
    tables.BELTS_TABLE_ENV,
    tables.STUDENTS_TABLE_ENV,
    tables.EXAMS_TABLE_ENV,
    tables.REQUIREMENTS_TABLE_ENV,
    tables.SETTINGS_TABLE_ENV,
    tables.EVENTS_TABLE_ENV,
    tables.ANSWERS_TABLE_ENV,
)

# Rotas de ``SCENARIO_ROUTES`` usadas aqui e o ``Handler`` da função de cada uma no template.
SCENARIO_HANDLERS = {
    "GET /belts": "handlers.belts.list_belts",
    "GET /students (responsável)": "handlers.students.list_students",
    "GET /students/{id}": "handlers.students.get_student",
    "GET /events/{id}/exams": "handlers.exams.list_event_exams",
    "POST /events": "handlers.events.create_event",
    "PUT /events/{id}": "handlers.events.update_event",
    "DELETE /events/{id}": "handlers.events.delete_event",
    "POST /events/{id}/exams": "handlers.exams.confirm_attendance",
    "PUT .../answers/{requirement_id}": "handlers.exams.mark_answer",
    "POST /events/{id}/close": "handlers.events.close_with_removals",
}
COGNITO_HANDLERS = {
    "GET /examiners": "handlers.users.list_examiners",
    "GET /settings": "handlers.settings.get_settings",
    "PUT /settings": "handlers.settings.update_settings",
}

# Uma rota por jeito de chamar o DynamoDB: (rota, operação recusada).
DYNAMODB_CALLS = [
    # Leituras: get_item_or_busy, paginate (Scan e Query) e batch_get.
    ("GET /students/{id}", "GetItem"),
    ("GET /belts", "Scan"),
    ("GET /students (responsável)", "Query"),
    ("GET /events/{id}/exams", "BatchGetItem"),
    # Gravações: simples com raise_if_throttled, simples com write_retrying_held
    # (UpdateItem e DeleteItem) e transações com novas tentativas próprias
    # (presença, marcação e encerramento, este numa função de 15 s).
    ("POST /events", "PutItem"),
    ("PUT /events/{id}", "UpdateItem"),
    ("DELETE /events/{id}", "DeleteItem"),
    ("POST /events/{id}/exams", "TransactWriteItems"),
    ("PUT .../answers/{requirement_id}", "TransactWriteItems"),
    ("POST /events/{id}/close", "TransactWriteItems"),
]

# Códigos de limite do DynamoDB que o README lista, e os do Cognito tratados como
# temporários (``TEMPORARY_ERRORS``), com o status HTTP que a AWS usa para cada um.
DYNAMODB_THROTTLING = [
    ("ProvisionedThroughputExceededException", 400),
    ("ThrottlingException", 400),
    ("RequestLimitExceeded", 400),
]
COGNITO_TEMPORARY = [("TooManyRequestsException", 400), ("InternalErrorException", 500)]


def _dynamodb_error(code: str) -> str:
    """``__type`` de um erro do DynamoDB (JSON 1.0), como a AWS responde."""
    return f"com.amazonaws.dynamodb.v20120810#{code}"


# --- Clientes como na Lambda ----------------------------------------------------


@cache
def _template() -> dict[str, Any]:
    parsed, errors = decode(str(TEMPLATE))
    assert not errors, errors
    return parsed


def _function_environment(handler: str) -> dict[str, str]:
    """Variáveis de ambiente literais da função de ``handler``: as do ``Globals`` e as dela.

    Valores intrínsecos (``!Ref`` da tabela, do pool...) ficam de fora: o
    conftest já define os nomes usados com o moto.
    """
    template = _template()
    functions = [
        resource["Properties"]
        for resource in template["Resources"].values()
        if resource["Type"] == "AWS::Serverless::Function"
        and resource["Properties"].get("Handler") == handler
    ]
    assert len(functions) == 1, f"{len(functions)} funções com o Handler {handler} no template"
    variables = {
        **template["Globals"]["Function"].get("Environment", {}).get("Variables", {}),
        **functions[0].get("Environment", {}).get("Variables", {}),
    }
    return {
        name: str(value)
        for name, value in variables.items()
        if isinstance(value, str | int | float)
    }


def _as_in_lambda(monkeypatch: pytest.MonkeyPatch, tmp_path: Path, handler: str) -> None:
    """Prepara os clientes AWS da rota como a função de ``handler`` os cria na Lambda.

    A Lambda não tem arquivo de configuração da AWS nem as variáveis de novas
    tentativas, a não ser as que o template define. A sessão padrão do boto3
    é recriada (a do processo já leu a configuração de quem roda o teste) e
    os clientes em cache dos repositórios são descartados, para nascerem com
    esse ambiente na próxima chamada.
    """
    for name in ("AWS_RETRY_MODE", "AWS_MAX_ATTEMPTS", "AWS_PROFILE", "AWS_DEFAULT_PROFILE"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("AWS_CONFIG_FILE", str(tmp_path / "sem-config-da-aws"))
    for name, value in _function_environment(handler).items():
        monkeypatch.setenv(name, value)
    monkeypatch.setattr(boto3, "DEFAULT_SESSION", None)
    tables.reset_cache()
    user_repo.reset_cache()


def _dynamodb_clients() -> list[Any]:
    """Os clientes do DynamoDB que as rotas usam (o de cada tabela)."""
    return [tables.table(env).meta.client for env in TABLE_ENVS]


def _cognito_clients() -> list[Any]:
    """O cliente do Cognito que as rotas usam."""
    return [user_repo._client()]


# --- Recusa dentro do laço de novas tentativas do botocore -----------------------


class _RawBody(BytesIO):
    """Corpo de uma resposta HTTP, como o botocore o lê (``stream``)."""

    def stream(self, **_: Any) -> Iterator[bytes]:
        yield self.getvalue()


@dataclass(eq=False)
class Refusal:
    """Erro do serviço respondido a cada requisição que o botocore envia.

    Attributes:
        error: ``__type`` do corpo do erro.
        status: Status HTTP da resposta.
        operations: Só essas operações são recusadas (None: todas).
        table: Só as chamadas que tocam essa tabela são recusadas (None: todas).
        times: Quantas requisições são recusadas; depois, o moto responde
            (None: todas, o limite persistente).
        extra: Campos a mais do corpo, a partir dos parâmetros da requisição.
        attempts: Operação de cada requisição recusada, na ordem (uma por
            tentativa do botocore).
    """

    error: str
    status: int = 400
    operations: frozenset[str] | None = None
    table: str | None = None
    times: int | None = None
    extra: Callable[[dict[str, Any]], dict[str, Any]] | None = None
    attempts: list[str] = field(default_factory=list)

    def __call__(self, request: Any, event_name: str, **_: Any) -> AWSResponse | None:
        operation = event_name.rsplit(".", 1)[-1]
        params = json.loads(request.body or b"{}")
        if self.operations is not None and operation not in self.operations:
            return None
        if self.table is not None and self.table not in dynamodb_tables_of(params):
            return None
        if self.times is not None and len(self.attempts) >= self.times:
            return None
        self.attempts.append(operation)
        # O moto também ouve o before-send: desviada, a tentativa recusada não grava nele.
        request.url = UNSERVED_URL
        body = {"__type": self.error, "message": "recusado pelo teste do #202"}
        if self.extra is not None:
            body |= self.extra(params)
        return AWSResponse(
            UNSERVED_URL,
            self.status,
            {"Content-Type": "application/x-amz-json-1.0", "x-amzn-RequestId": "qa-202"},
            _RawBody(json.dumps(body).encode()),
        )


def _refuse(clients: Iterable[Any], refusal: Refusal) -> Refusal:
    """Põe ``refusal`` no ``before-send`` de cada cliente distinto, antes do moto."""
    for client in {id(client): client for client in clients}.values():
        service = client.meta.service_model.service_id.hyphenize()
        client.meta.events.register_first(
            f"before-send.{service}", refusal, unique_id=f"qa-202-{service}"
        )
    return refusal


def _worst_case_jitter(monkeypatch: pytest.MonkeyPatch) -> None:
    """Põe no teto (1,0) o sorteio das esperas do botocore, nos modos legado e standard.

    Legado: ``retryhandler`` sorteia com ``random.random()`` quando a base é
    ``rand`` (Cognito; a do DynamoDB é fixa, 0,05). Standard e adaptive:
    ``ExponentialBackoff`` guarda ``random.random`` como valor padrão do
    argumento ``random``. Se o botocore mudar isso, o sorteio fica como está
    e a soma afirmada continua sendo um teto.
    """
    monkeypatch.setattr(retryhandler, "random", SimpleNamespace(random=lambda: 1.0))
    init = standard.ExponentialBackoff.__init__
    names = list(inspect.signature(init).parameters)
    defaults = list(init.__defaults__ or ())
    first = len(names) - len(defaults)
    if "random" in names[first:]:
        defaults[names.index("random") - first] = lambda: 1.0
        monkeypatch.setattr(init, "__defaults__", tuple(defaults))


@pytest.fixture
def waits(monkeypatch: pytest.MonkeyPatch) -> list[float]:
    """Toda espera pedida a ``time.sleep`` (sem dormir), com o sorteio do botocore no teto."""
    recorded: list[float] = []
    monkeypatch.setattr(time, "sleep", recorded.append)
    _worst_case_jitter(monkeypatch)
    return recorded


def _assert_within_budget(refusal: Refusal, waits: list[float]) -> None:
    assert refusal.attempts, "a recusa não foi feita: a rota não chegou à chamada recusada"
    attempts, waited = len(refusal.attempts), sum(waits)
    assert attempts <= MAX_ATTEMPTS and waited <= MAX_WAIT_SECONDS, (
        f"{attempts} tentativas do botocore e {waited:.2f} s de espera somada "
        f"(no máximo {MAX_ATTEMPTS} tentativas e {MAX_WAIT_SECONDS:.0f} s, "
        "para a resposta chegar dentro do timeout de 10 s da função)"
    )


def _assert_busy(response: dict[str, Any]) -> None:
    assert response["statusCode"] == 503, response.get("body")
    assert response_json(response) == {"message": MSG_SERVICE_BUSY}


# --- DynamoDB --------------------------------------------------------------------


@pytest.mark.parametrize(("route", "operation"), DYNAMODB_CALLS)
def test_dynamodb_persistent_throttling_answers_503_within_budget(
    exam_scenario: None,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    waits: list[float],
    route: str,
    operation: str,
) -> None:
    """Limite persistente numa leitura ou gravação da rota: 503 dentro do orçamento."""
    _as_in_lambda(monkeypatch, tmp_path, SCENARIO_HANDLERS[route])
    refusal = _refuse(
        _dynamodb_clients(),
        Refusal(
            _dynamodb_error("ProvisionedThroughputExceededException"),
            operations=frozenset({operation}),
        ),
    )

    response = SCENARIO_ROUTES[route]()

    _assert_within_budget(refusal, waits)
    _assert_busy(response)


@pytest.mark.parametrize(("code", "status"), DYNAMODB_THROTTLING)
def test_dynamodb_throttling_codes_answer_503_within_budget(
    exam_scenario: None,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    waits: list[float],
    code: str,
    status: int,
) -> None:
    """Cada código de limite do README, persistente na leitura do aluno: 503 dentro do orçamento."""
    route = "GET /students/{id}"
    _as_in_lambda(monkeypatch, tmp_path, SCENARIO_HANDLERS[route])
    refusal = _refuse(_dynamodb_clients(), Refusal(_dynamodb_error(code), status=status))

    response = SCENARIO_ROUTES[route]()

    _assert_within_budget(refusal, waits)
    _assert_busy(response)


def test_dynamodb_persistent_internal_error_answers_500_within_budget(
    exam_scenario: None, monkeypatch: pytest.MonkeyPatch, tmp_path: Path, waits: list[float]
) -> None:
    """Erro interno persistente do DynamoDB (HTTP 500): o 500 da API também chega a tempo."""
    route = "GET /students/{id}"
    _as_in_lambda(monkeypatch, tmp_path, SCENARIO_HANDLERS[route])
    refusal = _refuse(
        _dynamodb_clients(), Refusal(_dynamodb_error("InternalServerError"), status=500)
    )

    response = SCENARIO_ROUTES[route]()

    _assert_within_budget(refusal, waits)
    assert response["statusCode"] == 500, response.get("body")
    assert response_json(response) == {"message": MSG_INTERNAL_ERROR}


def test_settings_write_persistent_throttling_answers_503_within_budget(
    aws: None, monkeypatch: pytest.MonkeyPatch, tmp_path: Path, waits: list[float]
) -> None:
    """``PUT /settings`` sem sensei (não chama o Cognito): limite na gravação, 503 a tempo."""
    _as_in_lambda(monkeypatch, tmp_path, COGNITO_HANDLERS["PUT /settings"])
    refusal = _refuse(
        _dynamodb_clients(),
        Refusal(
            _dynamodb_error("ProvisionedThroughputExceededException"),
            operations=frozenset({"UpdateItem"}),
        ),
    )

    response = settings_handlers.update_settings(
        api_event(MASTER, body={"academy_name": "Associação Tomiyama de Judô"}), None
    )

    _assert_within_budget(refusal, waits)
    _assert_busy(response)


@pytest.mark.parametrize(("code", "status"), DYNAMODB_THROTTLING)
def test_dynamodb_passing_throttling_succeeds_on_botocore_retry(
    exam_scenario: None,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    waits: list[float],
    code: str,
    status: int,
) -> None:
    """Limite passageiro (uma recusa): o botocore tenta de novo, e a rota responde 200."""
    route = "GET /students/{id}"
    _as_in_lambda(monkeypatch, tmp_path, SCENARIO_HANDLERS[route])
    refusal = _refuse(_dynamodb_clients(), Refusal(_dynamodb_error(code), status=status, times=1))

    response = SCENARIO_ROUTES[route]()

    assert response["statusCode"] == 200, (
        f"{code} passageiro não foi repetido pelo botocore: {response.get('body')}"
    )
    assert refusal.attempts == ["GetItem"]


# --- Cognito ---------------------------------------------------------------------


@pytest.fixture
def sensei_sub(user_pool: str) -> str:
    """Um examinador no pool, escolhido como sensei nas configurações."""
    sub = add_user(user_pool, "sensei-202@example.com", name="Sensei")
    settings_repo.save_settings(
        AcademySettings(
            academy_name="Associação Tomiyama de Judô",
            sensei_user_id=sub,
            certificate_city="Araraquara",
            updated_at=NOW,
        )
    )
    return sub


def _cognito_route(route: str, sensei: str) -> dict[str, Any]:
    if route == "GET /examiners":
        return user_handlers.list_examiners(api_event(MASTER), None)
    if route == "GET /settings":
        return settings_handlers.get_settings(api_event(MASTER), None)
    body = {
        "academy_name": "Associação Tomiyama de Judô",
        "sensei_user_id": sensei,
        "certificate_city": "Araraquara",
    }
    return settings_handlers.update_settings(api_event(MASTER, body=body), None)


@pytest.mark.parametrize(("code", "status"), COGNITO_TEMPORARY)
@pytest.mark.parametrize("route", sorted(COGNITO_HANDLERS))
def test_cognito_persistent_error_answers_503_within_budget(
    sensei_sub: str,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    waits: list[float],
    route: str,
    code: str,
    status: int,
) -> None:
    """Limite ou erro interno persistente do Cognito, em cada rota que o lê: 503 a tempo."""
    _as_in_lambda(monkeypatch, tmp_path, COGNITO_HANDLERS[route])
    refusal = _refuse(_cognito_clients(), Refusal(code, status=status))

    response = _cognito_route(route, sensei_sub)

    _assert_within_budget(refusal, waits)
    _assert_busy(response)


@pytest.mark.parametrize(("code", "status"), COGNITO_TEMPORARY)
def test_cognito_passing_error_succeeds_on_botocore_retry(
    sensei_sub: str,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    waits: list[float],
    code: str,
    status: int,
) -> None:
    """Limite ou erro interno passageiro do Cognito (uma recusa): nova tentativa, 200."""
    _as_in_lambda(monkeypatch, tmp_path, COGNITO_HANDLERS["GET /examiners"])
    refusal = _refuse(_cognito_clients(), Refusal(code, status=status, times=1))

    response = _cognito_route("GET /examiners", sensei_sub)

    assert response["statusCode"] == 200, (
        f"{code} passageiro não foi repetido pelo botocore: {response.get('body')}"
    )
    assert [examiner["id"] for examiner in response_json(response)] == [sensei_sub]
    assert refusal.attempts == ["ListUsersInGroup"]


# --- Guardas (já passam) -----------------------------------------------------------


def test_transaction_conflict_is_one_botocore_attempt_per_held_write_attempt(
    exam_scenario: None, monkeypatch: pytest.MonkeyPatch, tmp_path: Path, waits: list[float]
) -> None:
    """Conflito de transação numa gravação simples: o botocore não o repete (409 do #200)."""
    route = "PUT /events/{id}"
    _as_in_lambda(monkeypatch, tmp_path, SCENARIO_HANDLERS[route])
    refusal = _refuse(
        _dynamodb_clients(),
        Refusal(
            _dynamodb_error("TransactionConflictException"),
            operations=frozenset({"UpdateItem"}),
            table=tables.table(tables.EVENTS_TABLE_ENV).name,
        ),
    )

    response = SCENARIO_ROUTES[route]()

    assert response["statusCode"] == 409, response.get("body")
    assert response_json(response) == {"message": MSG_TRY_AGAIN}
    assert len(refusal.attempts) == tables.HELD_WRITE_ATTEMPTS
    assert sum(waits) <= HELPER_MAX_WAIT_SECONDS


def test_transaction_cancelled_by_throttling_is_not_repeated_by_botocore(
    exam_scenario: None, monkeypatch: pytest.MonkeyPatch, tmp_path: Path, waits: list[float]
) -> None:
    """Cancelamento por limite dentro da transação: só as tentativas da própria presença."""
    route = "POST /events/{id}/exams"
    _as_in_lambda(monkeypatch, tmp_path, SCENARIO_HANDLERS[route])
    refusal = _refuse(
        _dynamodb_clients(),
        Refusal(
            _dynamodb_error("TransactionCanceledException"),
            operations=frozenset({"TransactWriteItems"}),
            extra=lambda params: {
                "CancellationReasons": [
                    {"Code": "ThrottlingError", "Message": "Throughput exceeds the limit"}
                    for _ in params.get("TransactItems", [])
                ]
            },
        ),
    )

    response = SCENARIO_ROUTES[route]()

    _assert_busy(response)
    assert len(refusal.attempts) == exam_repo._MAX_ATTEMPTS
    assert sum(waits) <= HELPER_MAX_WAIT_SECONDS


def test_dynamodb_error_other_than_throttling_is_not_repeated(
    exam_scenario: None, monkeypatch: pytest.MonkeyPatch, tmp_path: Path, waits: list[float]
) -> None:
    """``ValidationException`` não é repetida: 1 tentativa, sem espera, 500."""
    route = "GET /students/{id}"
    _as_in_lambda(monkeypatch, tmp_path, SCENARIO_HANDLERS[route])
    refusal = _refuse(_dynamodb_clients(), Refusal(_dynamodb_error("ValidationException")))

    response = SCENARIO_ROUTES[route]()

    assert response["statusCode"] == 500, response.get("body")
    assert response_json(response) == {"message": MSG_INTERNAL_ERROR}
    assert refusal.attempts == ["GetItem"]
    assert waits == []


def test_cognito_error_other_than_throttling_is_not_repeated(
    sensei_sub: str, monkeypatch: pytest.MonkeyPatch, tmp_path: Path, waits: list[float]
) -> None:
    """``ResourceNotFoundException`` do Cognito não é repetida: 1 tentativa, sem espera, 500."""
    _as_in_lambda(monkeypatch, tmp_path, COGNITO_HANDLERS["GET /examiners"])
    refusal = _refuse(_cognito_clients(), Refusal("ResourceNotFoundException"))

    response = _cognito_route("GET /examiners", sensei_sub)

    assert response["statusCode"] == 500, response.get("body")
    assert response_json(response) == {"message": MSG_INTERNAL_ERROR}
    assert refusal.attempts == ["ListUsersInGroup"]
    assert waits == []
