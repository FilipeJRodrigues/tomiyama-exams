"""Start of the background functions (asynchronous ``Invoke``, ``InvocationType=Event``).

Lambda only queues the event and answers in milliseconds; the function then
runs with up to two automatic retries if it fails (``EventInvokeConfig`` in
``infra/template.yaml``). Used by the copy and the deletion of a requirement
profile (#144) and by the cleanup of the answers of a removed exam (RN020,
#199).

The client's limits bound a call that hangs, so the request that starts the
job still answers inside its 10 s function timeout: at most
``LAMBDA_MAX_ATTEMPTS`` attempts (the first and one retry, "standard" mode,
which also retries throttling, 5xx and timeouts), each up to
``LAMBDA_CONNECT_TIMEOUT_SECONDS`` to connect and
``LAMBDA_READ_TIMEOUT_SECONDS`` to read, with at most 1 s between them:
about 7 s in the worst case. Without them botocore waits up to 60 s per
attempt. A retried event may be queued twice; every job is idempotent.
"""

import json
import logging
import os
from functools import lru_cache
from typing import Any

import boto3
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError

logger = logging.getLogger(__name__)

LAMBDA_CONNECT_TIMEOUT_SECONDS = 1
LAMBDA_READ_TIMEOUT_SECONDS = 2
LAMBDA_MAX_ATTEMPTS = 2


@lru_cache(maxsize=1)
def lambda_client() -> Any:
    """Return the cached Lambda client with the limits above."""
    return boto3.client(
        "lambda",
        config=Config(
            connect_timeout=LAMBDA_CONNECT_TIMEOUT_SECONDS,
            read_timeout=LAMBDA_READ_TIMEOUT_SECONDS,
            retries={"mode": "standard", "total_max_attempts": LAMBDA_MAX_ATTEMPTS},
        ),
    )


def reset_cache() -> None:
    """Drop the cached Lambda client (used by tests between mocked environments)."""
    lambda_client.cache_clear()


def start(function_env: str, payload: dict[str, Any], label: str) -> bool:
    """Queue a run of the function named in ``function_env`` with ``payload``.

    Args:
        function_env: Environment variable with the function's name (SAM sets it).
        payload: JSON-serializable event of the run.
        label: What is started, for the log.

    Returns:
        False if it could not be queued (missing variable, error of the
        Lambda API, or a call that kept hanging); the error is logged and the
        caller decides what is left to resume.
    """
    try:
        lambda_client().invoke(
            FunctionName=os.environ[function_env],
            InvocationType="Event",
            Payload=json.dumps(payload).encode("utf-8"),
        )
    except (KeyError, ClientError, BotoCoreError):
        logger.exception("Could not start the %s", label)
        return False
    logger.info("The %s was queued", label)
    return True
