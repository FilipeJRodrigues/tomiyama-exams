"""No ``http://localhost`` in the prod CORS (card #130).

``AllowedPattern`` of ``AllowedOrigin`` takes ``http://localhost`` in every
environment because dev needs it. The rule ``ProdAllowedOriginWithoutLocalhost``
of ``infra/template.yaml`` refuses the local origins of the front when
``Environment`` is ``prod``. CloudFormation checks rules when it executes the change
set, not when it builds it (tried on AWS, card #130): the change set is created, and
the execution fails before any resource is created or changed. So ``sam deploy``
fails in the execution, and the CD pipeline fails in its ``ExecuteChangeSet`` action,
after the manual approval; a first deploy ends in ``ROLLBACK_COMPLETE`` and an update
in ``UPDATE_ROLLBACK_COMPLETE``. Rule functions compare whole items (no prefix, no
regex), so the rule names each origin.

These tests evaluate the rule with a small evaluator of the rule functions it
uses, on parameter values built as CloudFormation builds them (the override or the
``Default``, a ``CommaDelimitedList`` split at the commas). Each value must pass
``AllowedPattern`` first, as in CloudFormation, so no case passes only because its
value is invalid. cfn-lint checks only the shape of the rule functions (it takes a
``Ref`` to a missing parameter, or ``Fn::Contains`` over a ``String``), so the
references are checked here too.

The last tests lock the text of ``backend/README.md`` and of the comment above the
rule on when the rule acts and what to do after it fails, and run the delete block of
the README in bash with a fake ``aws`` (skipped where there is no bash): it deletes
the stack only in ``ROLLBACK_COMPLETE``.
"""

import json
import re
import shutil
import subprocess
from pathlib import Path
from typing import Any

import pytest
import test_cd_pipeline_template as cd_tests
from cfnlint.decode import decode

ROOT = Path(__file__).resolve().parents[2]
TEMPLATE = ROOT / "infra" / "template.yaml"
CD_TEMPLATE = ROOT / "infra" / "cd-pipeline.yaml"
README = ROOT / "backend" / "README.md"
VITE_CONFIG = ROOT / "frontend" / "vite.config.ts"
PACKAGE_JSON = ROOT / "frontend" / "package.json"

RULE = "ProdAllowedOriginWithoutLocalhost"
AMPLIFY = "https://main.d1abc2def3.amplifyapp.com"
CUSTOM = "https://exames.example.com"
VITE_PREVIEW_DEFAULT_PORT = "4173"
BASE = {"AdminEmail": "voce@example.com"}


@pytest.fixture(scope="module")
def template() -> dict[str, Any]:
    parsed, errors = decode(str(TEMPLATE))
    assert not errors, errors
    return parsed


@pytest.fixture(scope="module")
def rule(template: dict[str, Any]) -> dict[str, Any]:
    return template["Rules"][RULE]


def _walk(node: Any):
    yield node
    if isinstance(node, dict):
        for value in node.values():
            yield from _walk(value)
    elif isinstance(node, list):
        for value in node:
            yield from _walk(value)


@pytest.fixture(scope="module")
def barred(rule: dict[str, Any]) -> list[str]:
    """The origins the rule refuses: each Fn::Contains over Ref AllowedOrigin."""
    found = []
    for node in _walk(rule["Assertions"]):
        if isinstance(node, dict) and list(node) == ["Fn::Contains"]:
            haystack, needle = node["Fn::Contains"]
            if haystack == {"Ref": "AllowedOrigin"} and isinstance(needle, str):
                found.append(needle)
    return found


def _parameters(template: dict[str, Any], overrides: dict[str, str]) -> dict[str, Any]:
    """Parameter values as the rules see them: the override or the Default, a
    CommaDelimitedList as a list. Each one must pass AllowedPattern/AllowedValues
    (CloudFormation checks them before the rules)."""
    unknown = set(overrides) - set(template["Parameters"])
    assert not unknown, f"parâmetros que o template não tem: {unknown}"
    values: dict[str, Any] = {}
    for name, parameter in template["Parameters"].items():
        if name in overrides:
            raw = overrides[name]
        elif "Default" in parameter:
            raw = str(parameter["Default"])
        else:
            continue
        is_list = parameter["Type"] == "CommaDelimitedList"
        items = raw.split(",") if is_list else [raw]
        if "AllowedPattern" in parameter:
            for item in items:
                assert re.fullmatch(parameter["AllowedPattern"], item), (name, item)
        if "AllowedValues" in parameter:
            assert raw in parameter["AllowedValues"], (name, raw)
        values[name] = items if is_list else raw
    return values


def _evaluate(node: Any, values: dict[str, Any]) -> Any:
    """The rule functions this rule uses; any other fails the test (extend it first)."""
    if isinstance(node, str):
        return node
    if isinstance(node, list):
        return [_evaluate(item, values) for item in node]
    if isinstance(node, dict) and len(node) == 1:
        ((key, argument),) = node.items()
        if key == "Ref":
            return values[argument]
        if key == "Fn::Equals":
            left, right = (_evaluate(item, values) for item in argument)
            return left == right
        if key == "Fn::Not":
            (inner,) = argument
            return not _holds(inner, values)
        if key == "Fn::And":
            return all(_holds(item, values) for item in argument)
        if key == "Fn::Or":
            return any(_holds(item, values) for item in argument)
        if key == "Fn::Contains":
            haystack, needle = (_evaluate(item, values) for item in argument)
            assert isinstance(haystack, list), f"Fn::Contains pede uma lista: {node}"
            assert isinstance(needle, str), f"Fn::Contains procura um texto: {node}"
            return needle in haystack
    raise KeyError(f"função de regra sem avaliação neste teste: {node}")


def _holds(node: Any, values: dict[str, Any]) -> bool:
    result = _evaluate(node, values)
    assert isinstance(result, bool), f"condição que não dá verdadeiro ou falso: {node}"
    return result


def _refusals(template: dict[str, Any], **overrides: str) -> list[str]:
    """The AssertDescription of every failed assertion, as CloudFormation reports it in
    the stack events when it executes a change set with these parameters; empty when
    the rules pass."""
    values = _parameters(template, {**BASE, **overrides})
    refused = []
    for body in template.get("Rules", {}).values():
        if "RuleCondition" in body and not _holds(body["RuleCondition"], values):
            continue
        for assertion in body["Assertions"]:
            if not _holds(assertion["Assert"], values):
                refused.append(assertion.get("AssertDescription", ""))
    return refused


# ------------------------------------------------------------------ the rule
@pytest.mark.parametrize(
    "origins",
    [
        "http://localhost:5173",
        "http://localhost",
        "http://localhost:4173",
        f"{AMPLIFY},http://localhost:5173",
        f"http://localhost:5173,{AMPLIFY}",
        f"{AMPLIFY},http://localhost",
        f"{AMPLIFY},{CUSTOM},http://localhost:4173",
    ],
)
def test_template_prod_origin_refuses_localhost(
    template: dict[str, Any], rule: dict[str, Any], origins: str
) -> None:
    refused = _refusals(template, Environment="prod", AllowedOrigin=origins)

    assert refused == [rule["Assertions"][0]["AssertDescription"]]


def test_template_prod_origin_refuses_the_default_when_the_parameter_is_left_out(
    template: dict[str, Any], rule: dict[str, Any]
) -> None:
    # The Default is the dev origin: a prod deploy that forgets AllowedOrigin fails.
    assert template["Parameters"]["AllowedOrigin"]["Default"] == "http://localhost:5173"

    refused = _refusals(template, Environment="prod")

    assert refused == [rule["Assertions"][0]["AssertDescription"]]


@pytest.mark.parametrize("origins", [AMPLIFY, f"{AMPLIFY},{CUSTOM}", CUSTOM])
def test_template_prod_origin_accepts_amplify_only(template: dict[str, Any], origins: str) -> None:
    assert _refusals(template, Environment="prod", AllowedOrigin=origins) == []


@pytest.mark.parametrize(
    "origins",
    [f"http://localhost:5173,{AMPLIFY}", "http://localhost:5173", "http://localhost", None],
)
def test_template_dev_origin_accepts_localhost_and_amplify(
    template: dict[str, Any], origins: str | None
) -> None:
    overrides = {"Environment": "dev"}
    if origins is not None:
        overrides["AllowedOrigin"] = origins

    assert _refusals(template, **overrides) == []


def test_template_prod_origin_rule_applies_only_to_prod(
    template: dict[str, Any], rule: dict[str, Any]
) -> None:
    # Rules cannot use the Conditions section: the same expression as IsProd.
    assert rule["RuleCondition"] == {"Fn::Equals": [{"Ref": "Environment"}, "prod"]}
    assert rule["RuleCondition"] == template["Conditions"]["IsProd"]
    assert template["Parameters"]["Environment"]["AllowedValues"] == ["dev", "prod"]
    assert len(rule["Assertions"]) == 1


def test_template_prod_origin_rule_reads_the_origin_list(
    template: dict[str, Any], rule: dict[str, Any], barred: list[str]
) -> None:
    refs = {node["Ref"] for node in _walk(rule) if isinstance(node, dict) and "Ref" in node}

    assert refs == {"Environment", "AllowedOrigin"}
    # Fn::Contains looks for an item of a list: over a String it would compare the
    # whole comma-separated value and miss a localhost next to the Amplify domain.
    assert template["Parameters"]["AllowedOrigin"]["Type"] == "CommaDelimitedList"
    assert barred


def test_template_prod_origin_barred_origins_pass_allowed_pattern(
    template: dict[str, Any], barred: list[str]
) -> None:
    # An item AllowedPattern already refuses never reaches the rule: dead code.
    pattern = template["Parameters"]["AllowedOrigin"]["AllowedPattern"]

    for origin in barred:
        assert re.fullmatch(pattern, origin), origin
        assert origin == "http://localhost" or re.fullmatch(r"http://localhost:\d+", origin)
    assert len(set(barred)) == len(barred)


def test_template_prod_origin_bars_the_local_origins_of_the_front(barred: list[str]) -> None:
    """The ports the front of this repository serves on: ``npm run dev`` (the
    ``server.port`` of vite.config.ts) and ``npm run preview`` (``preview.port``,
    or Vite's default 4173)."""
    config = VITE_CONFIG.read_text(encoding="utf-8")
    scripts = json.loads(PACKAGE_JSON.read_text(encoding="utf-8"))["scripts"]
    dev = re.search(r"\bserver:\s*\{[^}]*\bport:\s*(\d+)", config)
    preview = re.search(r"\bpreview:\s*\{[^}]*\bport:\s*(\d+)", config)

    assert dev is not None, "vite.config.ts sem server.port: confira a porta do npm run dev"
    expected = {"http://localhost", f"http://localhost:{dev.group(1)}"}
    if "vite preview" in scripts.get("preview", ""):
        assert "--port" not in scripts["preview"], "porta do preview na linha de comando"
        port = preview.group(1) if preview else VITE_PREVIEW_DEFAULT_PORT
        expected.add(f"http://localhost:{port}")

    assert set(barred) == expected


def test_template_origin_description_gives_the_prod_domain(template: dict[str, Any]) -> None:
    """The prod front is published from the ``prod`` branch (#249)."""
    description = template["Parameters"]["AllowedOrigin"]["Description"]

    assert "no prod, só o domínio do Amplify (https://prod.<appid>.amplifyapp.com)" in description


def test_template_prod_origin_message_is_actionable_in_portuguese(
    rule: dict[str, Any], barred: list[str]
) -> None:
    message = rule["Assertions"][0]["AssertDescription"]

    assert message.startswith("No prod, o AllowedOrigin não pode ter http://localhost")
    assert "domínio do Amplify" in message
    assert "https://prod.<appid>.amplifyapp.com" in message  # the prod branch (#249)
    # Says why a deploy that left the parameter out fails.
    assert "padrão" in message
    assert "http://localhost:5173" in message
    for origin in barred:
        port = origin.removeprefix("http://localhost").removeprefix(":")
        assert port in message, origin
    assert "  " not in message
    assert message == message.strip()
    assert message.endswith(".")


# ------------------------------------------------------------------ deploys
def test_template_prod_origin_rule_survives_the_transforms(template: dict[str, Any]) -> None:
    """CloudFormation evaluates the rules of the processed template: the offline
    AWS::LanguageExtensions (cfn-lint) and SAM (aws-sam-translator) keep them as is."""
    deployed = json.loads(cd_tests._transformed(json.dumps(template)))

    assert "Transform" not in deployed
    assert deployed["Rules"] == template["Rules"]
    assert _refusals(deployed, Environment="prod") != []
    assert _refusals(deployed, Environment="prod", AllowedOrigin=AMPLIFY) == []


def _pipeline_overrides(environment: str, origins: str | None) -> dict[str, str]:
    """The parameters the CHANGE_SET_REPLACE action (CreateChangeSet) of the CD stack
    passes the app. The rule checks them later, in the ExecuteChangeSet action."""
    cd = cd_tests._load(CD_TEMPLATE)
    resolver = cd_tests.Resolver(cd)
    resolver.values["Environment"] = environment
    resolver.values["AdminEmail"] = BASE["AdminEmail"]
    if origins is not None:
        resolver.values["AllowedOrigin"] = origins
    (create,) = [
        action
        for action in cd_tests._flat_actions(cd)
        if action.get("Configuration", {}).get("ActionMode") == "CHANGE_SET_REPLACE"
    ]
    overrides = json.loads(resolver.resolve(create["Configuration"]["ParameterOverrides"]))
    overrides.pop("FunctionPermissionsBoundary")  # an ARN of the CD stack, not checked here
    return overrides


def test_template_prod_origin_pipeline_change_set_hits_the_rule(
    template: dict[str, Any], rule: dict[str, Any]
) -> None:
    """The CD stack passes Environment and AllowedOrigin (a String there) to the app;
    its Default is also http://localhost:5173. The change set is created and the
    approval happens; the rule of the app fails the ExecuteChangeSet action, before any
    resource is created or changed."""
    message = rule["Assertions"][0]["AssertDescription"]

    prod_default = _pipeline_overrides("prod", None)
    assert prod_default["AllowedOrigin"] == "http://localhost:5173"
    assert _refusals(template, **prod_default) == [message]
    mixed = _pipeline_overrides("prod", f"{AMPLIFY},http://localhost:5173")
    assert _refusals(template, **mixed) == [message]
    assert _refusals(template, **_pipeline_overrides("prod", AMPLIFY)) == []
    assert (
        _refusals(template, **_pipeline_overrides("dev", f"http://localhost:5173,{AMPLIFY}")) == []
    )


def test_template_prod_origin_readme_names_the_barred_origins(barred: list[str]) -> None:
    text = README.read_text(encoding="utf-8")
    section = text.split("### CORS e Amplify", 1)[1].split("\n### ", 1)[0]

    assert RULE in section
    for origin in barred:
        assert f"`{origin}`" in section, origin
    assert "padrão" in section and "falha" in section


# ------------------------------------------------------------------ when the rule acts
def _readme_section(title: str) -> str:
    text = README.read_text(encoding="utf-8")
    return text.split(f"\n### {title}\n", 1)[1].split("\n### ", 1)[0]


def _flat(text: str) -> str:
    return " ".join(text.split())


def _paragraphs(text: str) -> list[str]:
    return [paragraph for paragraph in re.split(r"\n\s*\n", text) if paragraph.strip()]


def _sentences(paragraph: str) -> list[str]:
    """Split at a stop, a semicolon or a colon followed by a space, so a file name
    (vite.config.ts) or a domain (main.<appid>.amplifyapp.com) stays whole."""
    return re.split(r"(?<=[.;:])\s", _flat(paragraph))


def test_template_prod_origin_readme_says_the_rule_fails_the_execution() -> None:
    """Tried on AWS (card #130): creating the change set never fails on the rule, the
    execution does, before any resource is created or changed. In the pipeline that is
    the ExecuteChangeSet action, after the manual approval."""
    section = _flat(_readme_section("CORS e Amplify"))

    assert "avalia as regras ao executar o change set" in section
    assert re.search(r"\bexecução falha antes de criar ou mudar qualquer recurso\b", section)
    assert "Parameter validation failed: assertion error:" in section
    assert "`ExecuteChangeSet`, depois da aprovação" in section


def test_template_prod_origin_readme_says_what_to_do_after_the_failure() -> None:
    """A first deploy ends in ROLLBACK_COMPLETE, empty, and a new change set is refused
    until the stack is deleted. An update ends in UPDATE_ROLLBACK_COMPLETE, on the
    previous version: the prod with data, never to delete."""
    section = _flat(_readme_section("CORS e Amplify"))

    assert re.search(r"(?<!UPDATE_)ROLLBACK_COMPLETE`, no primeiro deploy", section)
    assert "is in ROLLBACK_COMPLETE state and can not be updated" in section
    assert "`UPDATE_ROLLBACK_COMPLETE`, numa atualização" in section
    assert "só apague a stack se o status for `ROLLBACK_COMPLETE`" in section
    assert re.search(r"Nunca apague uma stack em `UPDATE_ROLLBACK_COMPLETE`", section)


def test_template_prod_origin_readme_has_the_approver_read_the_origins() -> None:
    """The rule acts only after the approval, so the approver reads AllowedOrigin in the
    change set of the pipeline, and the approval step of the runbook points there."""
    section = _readme_section("CORS e Amplify")
    reads = [
        command
        for command in re.findall(r"`(aws cloudformation describe-change-set [^`]+)`", section)
        if "--change-set-name codepipeline-changeset" in command
        and "Parameters[?ParameterKey=='AllowedOrigin'].ParameterValue" in command
    ]
    (tip,) = [
        paragraph
        for paragraph in _paragraphs(_readme_section("Rodar escolhendo o commit"))
        if "confira também o `AllowedOrigin`" in paragraph
    ]

    assert reads
    assert "depois da aprovação" in tip
    assert '"CORS e Amplify"' in tip


def test_template_prod_origin_readme_never_says_the_change_set_creation_fails() -> None:
    """The old text said the rule refused the change set and failed the CreateChangeSet
    action before the approval. Wherever the README talks about localhost, a sentence
    that names CreateChangeSet does not say it fails or refuses."""
    text = README.read_text(encoding="utf-8")
    flat = _flat(text)

    for wrong in (
        "recusa o change set",
        "change set é recusado",
        "`CreateChangeSet` falha antes da aprovação",
        "falha na ação `CreateChangeSet`",
    ):
        assert wrong not in flat, wrong
    checked = 0
    for paragraph in _paragraphs(text):
        if "localhost" not in paragraph:
            continue
        for sentence in _sentences(paragraph):
            if "CreateChangeSet" in sentence:
                checked += 1
                assert not re.search(r"\bfalh|\brecus", sentence), sentence
    assert checked  # the sentence that says the CreateChangeSet action passes


def test_template_prod_origin_template_comment_says_the_rule_fails_the_execution() -> None:
    """YAML drops comments, so the comment above the rule is read from the file."""
    lines = TEMPLATE.read_text(encoding="utf-8").splitlines()
    end = lines.index(f"  {RULE}:")
    start = end
    while lines[start - 1].strip().startswith("#"):
        start -= 1
    comment = _flat(" ".join(line.strip().lstrip("#") for line in lines[start:end]))

    assert "#130" in comment
    assert "executes the change set" in comment
    assert "ExecuteChangeSet action, after the manual approval" in comment
    assert "ROLLBACK_COMPLETE" in comment and "UPDATE_ROLLBACK_COMPLETE" in comment
    assert "creates the change set" not in comment
    assert "CreateChangeSet" not in comment


# ------------------------------------------------------------------ the delete block
BASH = shutil.which("bash")
needs_bash = pytest.mark.skipif(BASH is None, reason="sem bash")
STACK_PLACEHOLDER = "<stack do app no prod>"
NOT_DELETED = "nada foi apagado"
# Logs each call (arguments split by \037, calls by \036) on stderr. describe-stacks
# answers the status of the case (escapes such as \r\n read by printf %b) or, with
# FAKE_FAIL, fails as the AWS CLI does: nothing on stdout, exit code 254.
FAKE_AWS = r"""
aws() {
  printf '%s\037' "$@" >&2; printf '\036' >&2
  case "$1 $2" in
    "cloudformation describe-stacks")
      if [ -n "$FAKE_FAIL" ]; then return 254; fi
      printf '%b' "$FAKE_STATUS" ;;
  esac
}
"""


def _delete_block() -> str:
    blocks = re.findall(r"```bash\n(.*?)```", _readme_section("CORS e Amplify"), flags=re.S)
    (block,) = [block for block in blocks if "delete-stack" in block]
    return block


def _run_delete_block(status: str, *, fail: bool = False) -> tuple[list[list[str]], str]:
    assert "'" not in status
    flag = "1" if fail else ""
    script = f"{FAKE_AWS}FAKE_STATUS='{status}'\nFAKE_FAIL='{flag}'\n{_delete_block()}\n"
    done = subprocess.run([BASH], input=script.encode(), capture_output=True, check=False)
    assert done.returncode == 0, done.stderr.decode(errors="replace")
    calls = [call.split("\x1f")[:-1] for call in done.stderr.decode().split("\x1e") if call]
    return calls, done.stdout.decode(errors="replace")


@needs_bash
@pytest.mark.parametrize("status", [r"ROLLBACK_COMPLETE\n", r"ROLLBACK_COMPLETE\r\n"])
def test_template_prod_origin_readme_block_deletes_a_failed_first_deploy(status: str) -> None:
    calls, out = _run_delete_block(status)

    assert [call[:3] for call in calls] == [
        ["cloudformation", "describe-stacks", "--stack-name"],
        ["cloudformation", "delete-stack", "--stack-name"],
        ["cloudformation", "wait", "stack-delete-complete"],
    ]
    assert {call[call.index("--stack-name") + 1] for call in calls} == {STACK_PLACEHOLDER}
    assert NOT_DELETED not in out


@needs_bash
@pytest.mark.parametrize(
    "status",
    [
        r"UPDATE_ROLLBACK_COMPLETE\n",
        r"UPDATE_ROLLBACK_COMPLETE\r\n",
        r"UPDATE_COMPLETE\n",
        r"CREATE_COMPLETE\n",
        r"ROLLBACK_IN_PROGRESS\n",
        r"ROLLBACK_FAILED\n",
        r"UPDATE_ROLLBACK_FAILED\n",
        r"None\n",
        r"\r\n",
        "",
    ],
)
def test_template_prod_origin_readme_block_never_deletes_another_status(status: str) -> None:
    """UPDATE_ROLLBACK_COMPLETE is the prod on the previous version, with its data."""
    calls, out = _run_delete_block(status)

    assert [call[:2] for call in calls] == [["cloudformation", "describe-stacks"]]
    assert NOT_DELETED in out


@needs_bash
def test_template_prod_origin_readme_block_never_deletes_when_the_read_fails() -> None:
    calls, out = _run_delete_block(r"ROLLBACK_COMPLETE\n", fail=True)

    assert [call[:2] for call in calls] == [["cloudformation", "describe-stacks"]]
    assert NOT_DELETED in out
