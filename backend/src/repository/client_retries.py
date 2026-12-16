"""Retries of botocore on the DynamoDB and Cognito clients (#202).

The API functions answer within their ``Timeout`` (10 s in ``Globals`` of
``infra/template.yaml``; 15 s for the closing with removals). Without a
``Config``, botocore uses its legacy mode: up to 10 attempts per DynamoDB call
with 0.05 + 0.1 + ... + 12.8 = 25.55 s of backoff summed, and 5 per Cognito
call with up to 15 s, so a persistent limit killed the Lambda before the 503
"Sistema ocupado no momento. Tente de novo em instantes." reached the client.
That mode also never retries DynamoDB's ``RequestLimitExceeded`` nor
Cognito's ``TooManyRequestsException`` (HTTP 400): a passing limit answered
503 at once.

So both clients are built in "standard" mode with at most ``MAX_ATTEMPTS``
attempts per call: the first and two retries, after ``rand(0, 1)`` and
``rand(0, 2)`` s, at most ``MAX_BACKOFF_SECONDS`` summed in the worst draw.
The standard mode retries the limits (``ProvisionedThroughputExceededException``,
``ThrottlingException``, ``RequestLimitExceeded``, ``TooManyRequestsException``),
HTTP 5xx and network failures, and never ``TransactionConflictException``
(``tables.write_retrying_held`` tries it again, #200) nor
``TransactionCanceledException`` (each transaction retries its own
cancellations). An explicit ``Config`` wins over ``AWS_RETRY_MODE`` and
``AWS_MAX_ATTEMPTS``, so neither is used.

The long functions (copy and deletion of a requirement profile, cleanup of
removed exams and the initial-data load, 900 s) set ``CLIENT_RETRIES_ENV`` to
``LEGACY_RETRIES`` in the template: their clients are built with botocore's
defaults, as before #202 (legacy mode, up to ~25 s per call), which their
``SAFETY_MARGIN_SECONDS`` of 60 s assumes. Without the variable the limit
applies, so a new function of the API is born with it. Any other value is a
mistake in the template: it is logged (WARNING) and the clients keep the
limit, which is right for a route and still works for a long function (its
``tables.retry_throttled`` tries the limit again until its deadline), whereas
refusing it would fail every call of the function.

The S3 (``repository/images.py``) and Lambda (``repository/background.py``)
clients have their own ``Config``, with timeouts, and ignore the variable.
"""

import logging
import os

from botocore.config import Config

logger = logging.getLogger(__name__)

# Environment variable of the long functions (``infra/template.yaml``).
CLIENT_RETRIES_ENV = "CLIENT_RETRIES"
# Its only value: botocore's default retries (no ``Config``), as before #202.
LEGACY_RETRIES = "legacy"

RETRY_MODE = "standard"
MAX_ATTEMPTS = 3
# Upper bound of the standard mode's backoff summed over the retries of one
# call: rand(0, 1) + rand(0, 2) s, i.e. 3 s (each wait is capped at 20 s).
MAX_BACKOFF_SECONDS = sum(2**retry for retry in range(MAX_ATTEMPTS - 1))


def retry_config() -> Config | None:
    """Return the ``Config`` of the DynamoDB and Cognito clients, chosen by ``CLIENT_RETRIES_ENV``.

    Returns:
        None (botocore's defaults) when the variable is ``LEGACY_RETRIES``;
        otherwise standard mode with at most ``MAX_ATTEMPTS`` attempts, also
        for an unknown value, which is logged as a WARNING.
    """
    value = os.environ.get(CLIENT_RETRIES_ENV)
    if value == LEGACY_RETRIES:
        return None
    if value is not None:
        logger.warning(
            "Unknown %s value %r; keeping %d attempts in %s mode",
            CLIENT_RETRIES_ENV,
            value,
            MAX_ATTEMPTS,
            RETRY_MODE,
        )
    return Config(retries={"mode": RETRY_MODE, "total_max_attempts": MAX_ATTEMPTS})
