"""QA coverage of card #246 (Cognito e-mails through SES), over tests/test_email_ses_prod.py.

- no other role of the CD stack may create a service-linked role (the pipeline role was
  not covered: the tests only looked at the execution role);
- the sender and the ARN of the longest domain fit the documented limits;
- a commit with #246 run by a CD stack that does not pass EmailDomain yet is harmless.
"""

import re
from typing import Any

import pytest
import test_cd_pipeline_template as cd_tests
import test_email_ses_prod as ses


@pytest.fixture(scope="module")
def app() -> dict[str, Any]:
    return cd_tests._load(cd_tests.APP_TEMPLATE)


@pytest.fixture(scope="module")
def cd() -> dict[str, Any]:
    return cd_tests._load(cd_tests.CD_TEMPLATE)


def test_only_the_execution_role_creates_service_linked_roles(cd: dict[str, Any]) -> None:
    granting = {
        role
        for role in cd_tests.ROLE_SERVICES
        if cd_tests._allows(
            cd_tests._statements(cd, role), "iam:CreateServiceLinkedRole", ses.SLR_ARN
        )
    }

    assert granting == {cd_tests.EXECUTION_ROLE}


def test_longest_domain_fits_the_sender_and_the_arn(app: dict[str, Any]) -> None:
    """RFC 5321: local part up to 64, address up to 254. SourceArn: 20 to 2,048."""
    domain = "a" * 60 + ".com"
    configuration = ses._email_configuration(app, "prod", domain)
    address = re.fullmatch(r"Tomiyama <(.+)>", configuration["From"])

    assert address
    local, _, host = address[1].partition("@")
    assert host == domain and configuration["SourceArn"].endswith(f":identity/{domain}")
    assert len(local) <= 64 and len(address[1]) <= 254
    assert 20 <= len(configuration["SourceArn"]) <= 2048


@pytest.mark.parametrize(
    ("environment", "expected"),
    [("dev", None), ("prod", {"EmailSendingAccount": "COGNITO_DEFAULT"})],
)
def test_new_commit_with_an_old_cd_stack_keeps_the_default_sending(
    app: dict[str, Any], environment: str, expected: dict[str, str] | None
) -> None:
    # The old CD stack does not pass the parameter: only its Default counts.
    assert app["Parameters"]["EmailDomain"]["Default"] == ""
    assert ses._email_configuration(app, environment, None) == expected
