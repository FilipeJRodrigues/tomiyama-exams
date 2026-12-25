"""Cognito e-mails of the prod through Amazon SES (card #246).

Decision of the project owner (2026-12-25): SES with a domain of the academy, only in
the prod. ``EmailDomain`` is empty until the domain is verified and the account is out
of the SES sandbox; until then the prod keeps the default sending of Cognito, and dev
always does. These tests read the two templates and the README and never call AWS:

- what ``EmailConfiguration`` becomes in each environment, with and without a domain;
- the values the parameter takes, the same in both templates;
- what the pipeline passes on, and that its JSON still fits (the count is written in
  the comment of ``AllowedOrigin`` in ``cd-pipeline.yaml`` and in the README);
- the execution role may create the service-linked role of the Cognito e-mail, and no
  other;
- the README tells the safe order (verify, leave the sandbox, then switch on).
"""

import json
import re
from typing import Any

import pytest
import test_cd_pipeline_template as cd_tests
import test_readme_aws_cli_qa as cli_tests
import test_readme_prod_deploy as prod

DOMAIN = "exemplo.com.br"
SECTION = "E-mails do prod pelo Amazon SES"
SLR_SERVICE = "email.cognito-idp.amazonaws.com"
SLR_ARN = (
    f"arn:aws:iam::{cd_tests.ACCOUNT}:role/aws-service-role/{SLR_SERVICE}/"
    "AWSServiceRoleForAmazonCognitoIdpEmailService"
)
# Pattern of SourceArn in the CloudFormation reference (EmailConfiguration).
SOURCE_ARN = re.compile(
    r"arn:[\w+=/,.@-]+:[\w+=/,.@-]+:([\w+=/,.@-]*)?:[0-9]+:[\w+=/,.@-]+"
    r"(:[\w+=/,.@-]+)?(:[\w+=/,.@-]+)?"
)


@pytest.fixture(scope="module")
def app() -> dict[str, Any]:
    return cd_tests._load(cd_tests.APP_TEMPLATE)


@pytest.fixture(scope="module")
def cd() -> dict[str, Any]:
    return cd_tests._load(cd_tests.CD_TEMPLATE)


# ------------------------------------------------------------------ the user pool
def _email_configuration(app: dict[str, Any], environment: str, domain: str | None) -> Any:
    """EmailConfiguration of the pool with these parameters; None when the property is
    left out. ``domain`` None: the parameter is not passed, so its Default counts."""
    resolver = cd_tests.Resolver(app, stack_name=f"tomiyama-{environment}")
    resolver.values["Environment"] = environment
    if domain is not None:
        resolver.values["EmailDomain"] = domain

    def holds(node: Any) -> bool:
        ((key, argument),) = node.items()
        if key == "Condition":
            return holds(app["Conditions"][argument])
        if key == "Fn::Equals":
            left, right = (resolver.resolve(side) for side in argument)
            return left == right
        if key == "Fn::Not":
            return not holds(argument[0])
        if key == "Fn::And":
            return all(holds(item) for item in argument)
        raise KeyError(key)

    def value(node: Any) -> Any:
        if node == {"Ref": "AWS::NoValue"}:
            return None
        if isinstance(node, dict) and list(node) == ["Fn::If"]:
            name, when_true, when_false = node["Fn::If"]
            return value(when_true if holds({"Condition": name}) else when_false)
        return resolver.resolve(node)

    return value(app["Resources"]["UserPool"]["Properties"]["EmailConfiguration"])


def test_prod_with_domain_sends_through_ses(app: dict[str, Any]) -> None:
    configuration = _email_configuration(app, "prod", DOMAIN)

    # Nothing else: no ConfigurationSet (optional; an SCP may deny creating one).
    assert configuration == {
        "EmailSendingAccount": "DEVELOPER",
        "SourceArn": (f"arn:aws:ses:{cd_tests.REGION}:{cd_tests.ACCOUNT}:identity/{DOMAIN}"),
        "From": f"Tomiyama <nao-responda@{DOMAIN}>",
    }
    assert SOURCE_ARN.fullmatch(configuration["SourceArn"])


@pytest.mark.parametrize("domain", ["", None], ids=["vazio", "ausente"])
def test_prod_without_domain_asks_for_the_default_sending(
    app: dict[str, Any], domain: str | None
) -> None:
    """Written out, not left out: emptying the parameter after SES was on has to ask
    Cognito for the default sending."""
    assert _email_configuration(app, "prod", domain) == {"EmailSendingAccount": "COGNITO_DEFAULT"}


@pytest.mark.parametrize("domain", ["", None, DOMAIN], ids=["vazio", "ausente", "com-dominio"])
def test_dev_never_has_an_email_configuration(app: dict[str, Any], domain: str | None) -> None:
    assert _email_configuration(app, "dev", domain) is None


def test_email_configuration_survives_the_transforms(app: dict[str, Any]) -> None:
    pool = cd_tests._sam_resources(app)["UserPool"]["Properties"]

    assert "UserPoolName" in pool
    assert "EmailConfiguration" in pool


def test_template_does_not_create_the_ses_identity(app: dict[str, Any]) -> None:
    # The domain is verified by hand before the deploy (DNS records, sandbox).
    kinds = {resource["Type"] for resource in app["Resources"].values()}

    assert not [kind for kind in kinds if kind.startswith("AWS::SES::")]


# ------------------------------------------------------------------ the parameter
def _accepts(template: dict[str, Any], value: str) -> bool:
    parameter = template["Parameters"]["EmailDomain"]
    return len(value) <= int(parameter["MaxLength"]) and bool(
        re.fullmatch(parameter["AllowedPattern"], value)
    )


def test_email_domain_is_optional_and_the_same_in_both_templates(
    app: dict[str, Any], cd: dict[str, Any]
) -> None:
    """With a Default, a CD stack that already exists updates without the parameter. What
    the CD stack takes the app takes, or the run would fail after the CD update."""
    ours, theirs = app["Parameters"]["EmailDomain"], cd["Parameters"]["EmailDomain"]

    assert ours["Default"] == theirs["Default"] == ""
    for key in ("Type", "AllowedPattern", "MaxLength", "ConstraintDescription"):
        assert ours[key] == theirs[key], key
    assert f"até {ours['MaxLength']} caracteres" in ours["ConstraintDescription"]
    assert "Fora do prod é ignorado" in ours["Description"]


@pytest.mark.parametrize(
    "value",
    [
        "",
        DOMAIN,
        "exames.exemplo.com.br",
        "exemplo-1.com",
        "1exemplo.com",
        "xn--exmplo-dva.com.br",
        "exemplo.xn--p1ai",
        "a" * 60 + ".com",
    ],
)
def test_email_domain_accepts(app: dict[str, Any], cd: dict[str, Any], value: str) -> None:
    assert _accepts(app, value) and _accepts(cd, value)


@pytest.mark.parametrize(
    "value",
    [
        "Exemplo.com.br",
        "exemplo",
        "exemplo.com.br.",
        ".exemplo.com.br",
        "exemplo..com",
        "-exemplo.com",
        "exemplo-.com",
        "exemplo.com-",
        "exemplo.c",
        "192.168.0.1",
        "nao-responda@exemplo.com.br",
        "https://exemplo.com.br",
        "exemplo.com.br/",
        "*.exemplo.com.br",
        "exemplo.com.br,outro.com",
        " exemplo.com.br",
        "exemplo.com.br\n",
        "exemplo .com",
        "ação.com.br",
        'exemplo".com',
        "exemplo\\.com",
        "exemplo_1.com",
        "exemplo.com>",
        "a" * 61 + ".com",  # 65 characters
        "a" * 64 + ".com",  # a label of 64
    ],
)
def test_email_domain_refuses(app: dict[str, Any], cd: dict[str, Any], value: str) -> None:
    assert not _accepts(app, value) and not _accepts(cd, value)


# ------------------------------------------------------------------ the pipeline
def _overrides_text(cd: dict[str, Any], **values: str) -> str:
    resolver = cd_tests.Resolver(cd)
    resolver.values.update(values)
    replace = cd_tests._flat_actions(cd)[2]
    return resolver.resolve(replace["Configuration"]["ParameterOverrides"])


@pytest.mark.parametrize("domain", ["", DOMAIN], ids=["vazio", "com-dominio"])
def test_pipeline_passes_the_domain_to_the_app(
    app: dict[str, Any], cd: dict[str, Any], domain: str
) -> None:
    overrides = json.loads(_overrides_text(cd, Environment="prod", EmailDomain=domain))

    assert overrides["EmailDomain"] == domain
    configuration = _email_configuration(app, overrides["Environment"], overrides["EmailDomain"])
    assert configuration["EmailSendingAccount"] == ("DEVELOPER" if domain else "COGNITO_DEFAULT")


def test_the_written_count_of_the_overrides_is_the_real_one(cd: dict[str, Any]) -> None:
    """The longest JSON, from the limits of the template, is the total the comment of
    AllowedOrigin and the README give, with room under 1,000."""
    limits = {name: parameter.get("MaxLength") for name, parameter in cd["Parameters"].items()}
    origin, domain = int(limits["AllowedOrigin"]), int(limits["EmailDomain"])
    text = _overrides_text(
        cd,
        **{
            "AWS::Partition": cd_tests.LONGEST_PARTITION,
            "AppStackName": "t" * 25,
            "Environment": "prod",
            "AdminEmail": "a" * int(limits["AdminEmail"]),
            "AllowedOrigin": "a" * origin,
            "BudgetLimitUsd": cd_tests.LONGEST_BUDGET,
            "EmailDomain": "a" * domain,
        },
    )
    fixed = len(_overrides_text(cd, **dict.fromkeys(json.loads(text), "")))
    fixed -= len(json.loads(_overrides_text(cd))["FunctionPermissionsBoundary"])
    lines = cd_tests.CD_TEMPLATE.read_text(encoding="utf-8").splitlines()
    comment = " ".join(line.strip().lstrip("# ") for line in lines)
    readme = prod._flat(prod._readme())

    assert len(text) <= 975, len(text)
    assert f"Longest JSON: {fixed} fixed" in comment
    assert f"AllowedOrigin {origin} + EmailDomain {domain}" in comment
    assert f"= {len(text)} characters and bytes" in comment
    assert f"até {origin} caracteres" in cd["Parameters"]["AllowedOrigin"]["ConstraintDescription"]
    assert f"`AllowedOrigin` com até {origin}," in readme
    assert f"`EmailDomain` com até {domain} " in readme
    assert f"No pior caso, o JSON tem {len(text)} caracteres" in readme


# ------------------------------------------------------------------ the execution role
def test_execution_role_creates_only_the_cognito_email_service_linked_role(
    cd: dict[str, Any],
) -> None:
    statements = cd_tests._statements(cd, cd_tests.EXECUTION_ROLE)
    granting = [
        statement
        for statement in statements
        if statement["Effect"] == "Allow"
        and cd_tests._matches(statement.get("Action", []), "iam:CreateServiceLinkedRole")
    ]

    assert len(granting) == 1
    assert cd_tests._as_list(granting[0]["Action"]) == ["iam:CreateServiceLinkedRole"]
    assert cd_tests._as_list(granting[0]["Resource"]) == [SLR_ARN]
    assert granting[0]["Condition"] == {"StringEquals": {"iam:AWSServiceName": SLR_SERVICE}}
    # _allows takes the Deny statements into account: none of them blocks it.
    assert cd_tests._allows(statements, "iam:CreateServiceLinkedRole", SLR_ARN)


def test_execution_role_has_no_ses_action(cd: dict[str, Any]) -> None:
    actions = cd_tests._actions(cd_tests._statements(cd, cd_tests.EXECUTION_ROLE))

    assert not [action for action in actions if action.startswith("ses:")]


# ------------------------------------------------------------------ the README
def _before(text: str, *parts: str) -> None:
    positions = [text.index(part) for part in parts]
    assert positions == sorted(positions), dict(zip(parts, positions, strict=True))


def test_readme_ses_tells_the_safe_order() -> None:
    text = prod._flat(prod._subsection(SECTION))

    _before(
        text,
        "1. **Domínio.**",
        "2. **Identidade no SES.**",
        "3. **DNS.**",
        "4. **Espere a verificação.**",
        "5. **Saída do sandbox.**",
        "6. **Preencha o `EmailDomain`.**",
        "7. **Rode a esteira**",
        "8. **Prove com e-mails de verdade.**",
        "**Como voltar atrás.**",
    )
    for sentence in (
        "O primeiro deploy do prod pode sair sem domínio.",
        "50 e-mails por dia na conta inteira, zerado às 09:00 UTC",
        "Não abra o cadastro aos responsáveis antes de ligar e testar o SES",
        "Não preencha o `EmailDomain` antes de sair do sandbox do SES.",
        "só entrega a endereços e domínios verificados no SES",
        "Os três CNAME do Easy DKIM",
        "por conta e por região",
        "em até 96 horas",
        "não garante a aprovação",
        "**Ainda não provado na AWS:**",
        "um cadastro real e, com a mesma conta, uma recuperação de senha",
        "Use um endereço que **não** esteja verificado no SES",
        "Não apague a identidade do domínio no SES",
    ):
        assert sentence in text, sentence


def test_readme_ses_commands_only_touch_the_identity() -> None:
    """The commands of the section, on the prod profile and Region (checked for the whole
    prod section): nothing changes the pool or IAM outside the pipeline."""
    commands = cli_tests._commands(prod._subsection(SECTION))

    assert [tokens[1:3] for _, tokens in commands] == [
        ["sesv2", "create-email-identity"],
        ["sesv2", "get-email-identity"],
        ["sesv2", "get-account"],
        ["cognito-idp", "describe-user-pool"],
    ]
    for _, tokens in commands:
        identity = prod._option(tokens, "--email-identity")
        assert identity in (None, DOMAIN)


def test_readme_ses_parameter_lines_pass_the_template(cd: dict[str, Any]) -> None:
    blocks = re.findall(r"```json\n(.*?)```", prod._subsection(SECTION), flags=re.S)
    on, off = (json.loads(block) for block in blocks)

    assert on == {"ParameterKey": "EmailDomain", "ParameterValue": DOMAIN}
    assert off == {"ParameterKey": "EmailDomain", "ParameterValue": ""}
    assert _accepts(cd, on["ParameterValue"]) and _accepts(cd, off["ParameterValue"])


def test_readme_ses_sender_is_the_one_of_the_template(app: dict[str, Any]) -> None:
    # With a placeholder: the README has no address outside example.com.
    sender = _email_configuration(app, "prod", "<domínio>")["From"]

    assert f"`{sender}`" in prod._subsection(SECTION)


def test_readme_warns_about_the_sign_up_and_the_first_commit() -> None:
    after = prod._flat(prod._subsection("Depois do primeiro deploy do prod"))
    first_run = prod._flat(prod._subsection("Primeira execução no prod"))

    assert "**Ainda não abra o cadastro.**" in after
    assert f'"{SECTION}"' in after
    # The pipeline passes EmailDomain in every run: an older commit does not declare it.
    assert "posterior também ao merge do #246" in first_run
