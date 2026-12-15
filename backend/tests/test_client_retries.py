"""Retries of botocore on the DynamoDB and Cognito clients (#202).

The API functions limit every call to ``client_retries.MAX_ATTEMPTS`` attempts
in standard mode (about 3 s of backoff at most), so a persistent limit answers
503 inside their 10 s timeout. Only the 4 long functions (900 s) set
``CLIENT_RETRIES=legacy`` in the template and keep botocore's defaults (legacy
mode, ~25 s per call), which their 60 s safety margin assumes. The routes
themselves are covered by ``regression/test_202_*``; here, the configuration
of the clients, what botocore repeats with it, and the template.
"""

import json
import logging
import time
from collections.abc import Callable, Iterator
from io import BytesIO
from pathlib import Path
from typing import Any

import boto3
import pytest
from botocore.awsrequest import AWSResponse
from botocore.exceptions import ClientError
from cfnlint.decode import decode

from handlers import exam_removal_cleanup, requirement_profile_copy, requirement_profile_delete
from handlers import seed as seed_handler
from repository import client_retries, tables
from repository import users as user_repo
from repository.client_retries import CLIENT_RETRIES_ENV, LEGACY_RETRIES

TEMPLATE = Path(__file__).resolve().parents[2] / "infra" / "template.yaml"

LIMITED = {"mode": "standard", "total_max_attempts": 3}
# The functions that keep the legacy retries: no route, 900 s each.
LONG_FUNCTIONS = frozenset(
    {
        "CopyRequirementProfileFunction",
        "DeleteRequirementProfileItemsFunction",
        "RemovedExamCleanupFunction",
        "SeedFunction",
    }
)
# Backoff of the legacy mode on DynamoDB: 10 attempts, 0.05 + 0.1 + ... + 12.8 s.
LEGACY_DYNAMODB_BACKOFF_SECONDS = sum(0.05 * 2**retry for retry in range(9))


@pytest.fixture
def as_in_lambda(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Iterator[None]:
    """Clients born as in the Lambda: new session, no AWS config file nor SDK retry variables."""
    for name in (
        "AWS_RETRY_MODE",
        "AWS_MAX_ATTEMPTS",
        "AWS_PROFILE",
        "AWS_DEFAULT_PROFILE",
        CLIENT_RETRIES_ENV,
    ):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("AWS_CONFIG_FILE", str(tmp_path / "no-aws-config"))
    monkeypatch.setattr(boto3, "DEFAULT_SESSION", None)
    tables.reset_cache()
    user_repo.reset_cache()
    yield
    tables.reset_cache()
    user_repo.reset_cache()


def _dynamodb_client() -> Any:
    return tables.table(tables.SETTINGS_TABLE_ENV).meta.client


def _cognito_client() -> Any:
    return user_repo._client()


CLIENTS: dict[str, Callable[[], Any]] = {
    "dynamodb": _dynamodb_client,
    "cognito-idp": _cognito_client,
}


def _warnings(caplog: pytest.LogCaptureFixture) -> list[logging.LogRecord]:
    return [record for record in caplog.records if record.name == client_retries.logger.name]


# --- configuration of the clients ------------------------------------------------------


@pytest.mark.parametrize("service", sorted(CLIENTS))
def test_api_clients_make_at_most_3_attempts_without_the_variable(
    as_in_lambda: None, caplog: pytest.LogCaptureFixture, service: str
) -> None:
    with caplog.at_level(logging.WARNING):
        retries = CLIENTS[service]().meta.config.retries

    assert retries == LIMITED
    assert client_retries.MAX_ATTEMPTS == LIMITED["total_max_attempts"]
    assert _warnings(caplog) == []


@pytest.mark.parametrize("service", sorted(CLIENTS))
def test_legacy_variable_keeps_botocore_defaults(
    as_in_lambda: None,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    service: str,
) -> None:
    """``CLIENT_RETRIES=legacy``: the client is born as before #202, with no retries ``Config``."""
    monkeypatch.setenv(CLIENT_RETRIES_ENV, LEGACY_RETRIES)
    default = boto3.client(service).meta.config.retries

    with caplog.at_level(logging.WARNING):
        retries = CLIENTS[service]().meta.config.retries

    assert client_retries.retry_config() is None
    assert retries == default
    assert "total_max_attempts" not in retries
    assert _warnings(caplog) == []


@pytest.mark.parametrize("value", ["LEGACY", " legacy", "", "standard", "off"])
def test_unknown_value_keeps_the_limit_and_warns(
    as_in_lambda: None,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    value: str,
) -> None:
    """A mistake in the template is the safe side (the limit), never a failure of every call."""
    monkeypatch.setenv(CLIENT_RETRIES_ENV, value)

    with caplog.at_level(logging.WARNING):
        retries = {service: client().meta.config.retries for service, client in CLIENTS.items()}

    assert retries == dict.fromkeys(CLIENTS, LIMITED)
    warnings = _warnings(caplog)
    assert warnings
    assert all(record.levelno == logging.WARNING for record in warnings)
    assert all(CLIENT_RETRIES_ENV in record.getMessage() for record in warnings)


@pytest.mark.parametrize("service", sorted(CLIENTS))
def test_the_limit_wins_over_the_sdk_retry_variables(
    as_in_lambda: None, monkeypatch: pytest.MonkeyPatch, service: str
) -> None:
    monkeypatch.setenv("AWS_RETRY_MODE", "legacy")
    monkeypatch.setenv("AWS_MAX_ATTEMPTS", "10")

    assert CLIENTS[service]().meta.config.retries == LIMITED


def test_backoff_of_one_call_is_at_most_3_seconds() -> None:
    # Standard mode: rand(0, 1) s before the 2nd attempt and rand(0, 2) s before the 3rd.
    assert client_retries.MAX_BACKOFF_SECONDS == 3


@pytest.mark.parametrize(
    "module",
    [requirement_profile_copy, requirement_profile_delete, exam_removal_cleanup, seed_handler],
)
def test_long_functions_margin_covers_the_legacy_retries(module: Any) -> None:
    """The reason the long functions keep the legacy mode: their margin assumes ~25 s per call."""
    assert LEGACY_DYNAMODB_BACKOFF_SECONDS == pytest.approx(25.55)
    assert module.SAFETY_MARGIN_SECONDS > LEGACY_DYNAMODB_BACKOFF_SECONDS


# --- what botocore repeats with the limit -----------------------------------------------


class _RawBody(BytesIO):
    """Body of an HTTP response, as botocore reads it (``stream``)."""

    def stream(self, **_: Any) -> Iterator[bytes]:
        yield self.getvalue()


def _refuse_every_request(client: Any, error_type: str, status: int) -> list[str]:
    """Answer every HTTP request of ``client`` with an error, inside botocore's retry loop."""
    attempts: list[str] = []
    service = client.meta.service_model.service_id.hyphenize()
    protocol = "1.0" if service == "dynamodb" else "1.1"

    def refuse(request: Any, event_name: str, **_: Any) -> AWSResponse:
        attempts.append(event_name.rsplit(".", 1)[-1])
        body = json.dumps({"__type": error_type, "message": "refused by the test"}).encode()
        headers = {"Content-Type": f"application/x-amz-json-{protocol}"}
        return AWSResponse(request.url, status, headers, _RawBody(body))

    client.meta.events.register_first(f"before-send.{service}", refuse)
    return attempts


@pytest.fixture
def waits(monkeypatch: pytest.MonkeyPatch) -> list[float]:
    """Every wait botocore asks of ``time.sleep``, without sleeping."""
    recorded: list[float] = []
    monkeypatch.setattr(time, "sleep", recorded.append)
    return recorded


def _call(service: str) -> Callable[[], Any]:
    client = CLIENTS[service]()
    if service == "dynamodb":
        return lambda: client.get_item(TableName="test-settings", Key={"id": {"S": "academy"}})
    return lambda: client.list_users_in_group(UserPoolId="us-east-1_test", GroupName="admin")


def _dynamodb(code: str) -> str:
    return f"com.amazonaws.dynamodb.v20120810#{code}"


RETRIED = [
    ("dynamodb", _dynamodb("ProvisionedThroughputExceededException"), 400),
    ("dynamodb", _dynamodb("ThrottlingException"), 400),
    # Not repeated at all by the legacy mode used before #202.
    ("dynamodb", _dynamodb("RequestLimitExceeded"), 400),
    ("dynamodb", _dynamodb("InternalServerError"), 500),
    # Not repeated at all by the legacy mode used before #202 (HTTP 400).
    ("cognito-idp", "TooManyRequestsException", 400),
    ("cognito-idp", "InternalErrorException", 500),
]
NOT_RETRIED = [
    # Tried again by the application (``write_retrying_held``, #200).
    ("dynamodb", _dynamodb("TransactionConflictException"), 400),
    # Tried again by each transaction (conflict or limit inside it).
    ("dynamodb", _dynamodb("TransactionCanceledException"), 400),
    ("dynamodb", _dynamodb("ConditionalCheckFailedException"), 400),
    ("dynamodb", _dynamodb("ValidationException"), 400),
    ("cognito-idp", "ResourceNotFoundException", 400),
    ("cognito-idp", "NotAuthorizedException", 400),
]


@pytest.mark.parametrize(("service", "error_type", "status"), RETRIED)
def test_limit_and_internal_errors_are_repeated_up_to_3_attempts(
    as_in_lambda: None, waits: list[float], service: str, error_type: str, status: int
) -> None:
    call = _call(service)
    attempts = _refuse_every_request(CLIENTS[service](), error_type, status)

    with pytest.raises(ClientError) as raised:
        call()

    assert raised.value.response["Error"]["Code"] == error_type.rsplit("#", 1)[-1]
    assert len(attempts) == client_retries.MAX_ATTEMPTS
    assert len(waits) == client_retries.MAX_ATTEMPTS - 1
    assert all(0 <= wait <= 2**retry for retry, wait in enumerate(waits))
    assert sum(waits) <= client_retries.MAX_BACKOFF_SECONDS


@pytest.mark.parametrize(("service", "error_type", "status"), NOT_RETRIED)
def test_other_errors_are_not_repeated_by_botocore(
    as_in_lambda: None, waits: list[float], service: str, error_type: str, status: int
) -> None:
    call = _call(service)
    attempts = _refuse_every_request(CLIENTS[service](), error_type, status)

    with pytest.raises(ClientError) as raised:
        call()

    assert raised.value.response["Error"]["Code"] == error_type.rsplit("#", 1)[-1]
    assert len(attempts) == 1
    assert waits == []


# --- template ---------------------------------------------------------------------------


@pytest.fixture(scope="module")
def template() -> dict[str, Any]:
    parsed, errors = decode(str(TEMPLATE))
    assert not errors, errors
    return parsed


def _functions(template: dict[str, Any]) -> dict[str, dict[str, Any]]:
    return {
        name: resource["Properties"]
        for name, resource in template["Resources"].items()
        if resource["Type"] == "AWS::Serverless::Function"
    }


def _variables(properties: dict[str, Any]) -> dict[str, Any]:
    return properties.get("Environment", {}).get("Variables", {})


def test_only_the_long_functions_keep_the_legacy_retries(template: dict[str, Any]) -> None:
    functions = _functions(template)
    with_variable = {
        name: _variables(properties)[CLIENT_RETRIES_ENV]
        for name, properties in functions.items()
        if CLIENT_RETRIES_ENV in _variables(properties)
    }

    assert with_variable == dict.fromkeys(LONG_FUNCTIONS, LEGACY_RETRIES)
    assert CLIENT_RETRIES_ENV not in _variables(template["Globals"]["Function"])
    for name in LONG_FUNCTIONS:
        assert functions[name]["Timeout"] == 900, name
        assert "Events" not in functions[name], name  # no route


@pytest.mark.parametrize("variable", ["AWS_RETRY_MODE", "AWS_MAX_ATTEMPTS", "AWS_NEW_RETRIES_2026"])
def test_no_function_sets_the_sdk_retry_variables(template: dict[str, Any], variable: str) -> None:
    """The limit is in the code (``repository.client_retries``), not in the SDK's variables."""
    scopes = {"Globals": template["Globals"]["Function"], **_functions(template)}

    assert [name for name, properties in scopes.items() if variable in _variables(properties)] == []
