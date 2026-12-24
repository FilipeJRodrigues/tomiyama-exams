"""The "Deploy do prod" section of ``backend/README.md`` (card #133).

Decision of the project owner (2026-12-17): the prod lives in an AWS project of its
own (CLI profile ``tomiyama-prod``), with nothing else in it, and gets deploys only
from a second CD stack (``tomiyama-cd-prod``) built from the same
``infra/cd-pipeline.yaml``. No manual ``sam deploy`` in the prod, and no prod block in
``infra/samconfig.example.toml``.

These tests read the README, the two templates and the samconfig example, and never
call AWS:

- the dev × prod table names what the CD template derives (pipeline, connection);
- the parameter file of the prod CD stack passes the constraints of
  ``cd-pipeline.yaml``, and what the pipeline passes on to the app passes the app's
  ``AllowedPattern`` and its prod rule (no ``localhost``, card #130);
- every command of the section uses the prod profile and Region, never the dev's;
- the CD change set is waited for before it is described and executed (#68);
- the samconfig example has no prod block and points to the section;
- the condition "nothing but the prod in the project" is written, and still needed
  (the Cognito grants of the CD stack reach ``userpool/*``);
- the dev sections the prod skips, and every section the text quotes, exist;
- the PITR check runs (bash with a fake ``aws``) over the tables the template has.
"""

import json
import re
import shutil
import subprocess
import tomllib
from pathlib import Path
from typing import Any

import pytest
import test_cd_pipeline_template as cd_tests
import test_readme_aws_cli_qa as cli_tests
import test_template_prod_origin as origin

ROOT = Path(__file__).resolve().parents[2]
README = ROOT / "backend" / "README.md"
SAMCONFIG = ROOT / "infra" / "samconfig.example.toml"
CD_TEMPLATE = ROOT / "infra" / "cd-pipeline.yaml"
APP_TEMPLATE = ROOT / "infra" / "template.yaml"
INFRA = ROOT / "infra"

PROFILE = "tomiyama-prod"
REGION = "us-east-2"
APP_STACK = "tomiyama-prod"
CD_STACK = "tomiyama-cd-prod"
DEV_APP_STACK = "tomiyama-dev"
DEV_CD_STACK = "tomiyama-cd-dev"
APPID = "d1abc2def3"
SECTION = "Deploy do prod"


# ------------------------------------------------------------------ helpers
def _readme() -> str:
    return README.read_text(encoding="utf-8")


def _section() -> str:
    text = _readme()
    start = text.index(f"\n## {SECTION}\n")
    end = text.find("\n## ", start + 1)
    return text[start : end if end != -1 else len(text)]


def _subsection(title: str) -> str:
    section = _section()
    start = section.index(f"\n### {title}\n")
    end = section.find("\n### ", start + 1)
    return section[start : end if end != -1 else len(section)]


def _flat(text: str) -> str:
    return " ".join(text.split())


def _option(tokens: list[str], name: str) -> str | None:
    for index, token in enumerate(tokens):
        if token == name and index + 1 < len(tokens):
            return tokens[index + 1]
        if token.startswith(f"{name}="):
            return token.split("=", 1)[1]
    return None


def _table(text: str) -> dict[str, tuple[str, str]]:
    """First cell -> (dev, prod) of each row of the markdown table in the text."""
    rows = {}
    for line in text.splitlines():
        if not line.startswith("|") or set(line) <= set("|- "):
            continue
        cells = [cell.strip() for cell in line.strip().strip("|").split("|")]
        assert len(cells) == 3, line
        rows[cells[0]] = (cells[1], cells[2])
    return rows


def _json_block(markdown: str) -> list[dict[str, str]]:
    (block,) = re.findall(r"```json\n(.*?)```", markdown, flags=re.S)
    return json.loads(block)


def _prod_parameters() -> dict[str, str]:
    parameters = _json_block(_subsection("Criar a stack de CD do prod"))
    keys = [item["ParameterKey"] for item in parameters]
    assert len(keys) == len(set(keys)), keys
    return {item["ParameterKey"]: item["ParameterValue"] for item in parameters}


def _dev_parameters() -> dict[str, str]:
    text = _readme()
    start = text.index("\n### Criar a stack de CD\n")
    section = text[start : text.index("\n### ", start + 1)]
    return {item["ParameterKey"]: item["ParameterValue"] for item in _json_block(section)}


def _cd_resolver(cd: dict[str, Any], parameters: dict[str, str]) -> cd_tests.Resolver:
    """The CD template resolved as the prod CD stack would be: its stack name and the
    values of the parameter file (``<appid>`` filled in)."""
    resolver = cd_tests.Resolver(cd, stack_name=CD_STACK)
    resolver.values.update(
        {key: value.replace("<appid>", APPID) for key, value in parameters.items()}
    )
    return resolver


def _pipeline_overrides(cd: dict[str, Any], parameters: dict[str, str]) -> dict[str, str]:
    """What the CHANGE_SET_REPLACE action of the prod CD stack passes the app."""
    (create,) = [
        action
        for action in cd_tests._flat_actions(cd)
        if action.get("Configuration", {}).get("ActionMode") == "CHANGE_SET_REPLACE"
    ]
    text = _cd_resolver(cd, parameters).resolve(create["Configuration"]["ParameterOverrides"])
    assert len(text) <= 1000 and len(text.encode("utf-8")) <= 1024
    return json.loads(text)


@pytest.fixture(scope="module")
def cd() -> dict[str, Any]:
    return cd_tests._load(CD_TEMPLATE)


@pytest.fixture(scope="module")
def app() -> dict[str, Any]:
    return cd_tests._load(APP_TEMPLATE)


# ------------------------------------------------------------------ the section
def test_readme_prod_section_comes_after_the_pipeline_and_says_only_the_pipeline() -> None:
    text = _readme()
    pipeline = text.index("\n## Deploy pela esteira (CodePipeline)\n")
    prod = text.index(f"\n## {SECTION}\n")
    items = text.index("\n## Itens de exame (Apêndice A)\n")
    intro = _flat(_section().split("\n### ", 1)[0])

    assert pipeline < prod < items
    assert "projeto da AWS só dele" in intro
    assert "só recebe deploy pela esteira" in intro
    assert "**Sem `sam deploy` no prod.**" in intro
    assert "código local que não passou por PR" in intro
    # The other sections send the reader here.
    assert text.count(f'"{SECTION}"') >= 4


def test_readme_prod_table_matches_the_names_the_cd_template_derives(
    cd: dict[str, Any],
) -> None:
    rows = _table(_subsection("Dev e prod lado a lado"))
    names = {}
    for env, app_stack, cd_stack in (
        ("dev", DEV_APP_STACK, DEV_CD_STACK),
        ("prod", APP_STACK, CD_STACK),
    ):
        resolver = cd_tests.Resolver(cd, stack_name=cd_stack)
        resolver.values["AppStackName"] = app_stack
        resources = cd["Resources"]
        names[env] = (
            resolver.resolve(resources["Pipeline"]["Properties"]["Name"]),
            resolver.resolve(resources["GitHubConnection"]["Properties"]["ConnectionName"]),
        )

    expected = {
        "Perfil da CLI": ("`tomiyama`", f"`{PROFILE}`"),
        "Stack do app": (f"`{DEV_APP_STACK}`", f"`{APP_STACK}`"),
        "Stack de CD e nome do pipeline": (f"`{names['dev'][0]}`", f"`{names['prod'][0]}`"),
        "Conexão com o GitHub": (f"`{names['dev'][1]}`", f"`{names['prod'][1]}`"),
        "Parâmetro `Environment`": ("`dev`", "`prod`"),
        "Região": (REGION, REGION),
    }
    for label, (dev, prod) in expected.items():
        assert label in rows, label
        assert rows[label][0].startswith(dev), (label, rows[label])
        assert rows[label][1].startswith(prod), (label, rows[label])
    assert names["prod"] == (CD_STACK, f"cd-{APP_STACK}")
    for label in (
        "Projeto da AWS",
        "Deploy",
        "Parâmetro `AllowedOrigin`",
        "App do Amplify",
        "Parâmetro `AdminEmail`",
        "Parâmetro `BudgetLimitUsd`",
        "Arquivo de parâmetros da stack de CD, fora do repositório",
    ):
        assert label in rows, label
    dev_origin, prod_origin = rows["Parâmetro `AllowedOrigin`"]
    assert "http://localhost:5173" in dev_origin and "amplifyapp.com" in dev_origin
    assert "amplifyapp.com" in prod_origin and "localhost" not in prod_origin
    assert rows["Deploy"][1] == "só a esteira"
    budget_default = str(cd["Parameters"]["BudgetLimitUsd"]["Default"])
    assert rows["Parâmetro `BudgetLimitUsd`"][0].startswith(f"`{budget_default}`")
    assert "frontend/AMPLIFY.md" in rows["App do Amplify"][0]
    assert "projeto do prod" in rows["App do Amplify"][1]
    assert "nunca trocado" in rows["Parâmetro `AdminEmail`"][1]


# ------------------------------------------------------------------ the parameter file
def test_readme_prod_cd_parameters_pass_the_cd_template(cd: dict[str, Any]) -> None:
    """Each name is a parameter of cd-pipeline.yaml, and each value passes its
    AllowedPattern, MaxLength and AllowedValues, as CloudFormation checks them when it
    creates the CD stack. The keys are the same as the dev file's."""
    parameters = _prod_parameters()
    declared = cd["Parameters"]

    assert set(parameters) <= set(declared), set(parameters) - set(declared)
    assert set(parameters) == set(_dev_parameters())
    required = {name for name, parameter in declared.items() if "Default" not in parameter}
    assert required <= set(parameters), required - set(parameters)
    # The ones left out keep the default, and the README names each of them.
    text = _flat(_subsection("Criar a stack de CD do prod"))
    for name in set(declared) - set(parameters):
        assert f"`{name}`" in text, name
    for name, raw in parameters.items():
        value = raw.replace("<appid>", APPID)
        parameter = declared[name]
        if "AllowedPattern" in parameter:
            assert re.fullmatch(parameter["AllowedPattern"], value), (name, value)
        if "MaxLength" in parameter:
            assert len(value) <= int(parameter["MaxLength"]), (name, value)
        if "AllowedValues" in parameter:
            assert value in parameter["AllowedValues"], (name, value)


def test_readme_prod_cd_parameters_are_the_prod_ones() -> None:
    parameters = _prod_parameters()
    origins = parameters["AllowedOrigin"].split(",")

    assert parameters["AppStackName"] == APP_STACK
    assert parameters["Environment"] == "prod"
    assert parameters["AdminEmail"].endswith("@example.com")  # never a real address
    assert origins == ["https://prod.<appid>.amplifyapp.com"]
    assert "localhost" not in parameters["AllowedOrigin"]


def test_readme_prod_front_is_published_from_the_prod_branch() -> None:
    """Card #249 (decision of 2026-12-24): the prod front is built from the git branch
    ``prod``, so its Amplify domain starts with ``prod.``. An AllowedOrigin with the
    ``main.`` of the dev app would pass every rule of the template and break the login."""
    section = _section()
    dev_origin, prod_origin = _table(_subsection("Dev e prod lado a lado"))[
        "Parâmetro `AllowedOrigin`"
    ]
    order = _flat(_subsection("Ordem com o front do prod"))
    cors = _readme().split("\n### CORS e Amplify\n", 1)[1].split("\n### ", 1)[0]
    (cors_prod,) = [line for line in cors.splitlines() if line.startswith("- **prod:**")]

    assert "https://main.<appid>.amplifyapp.com" in dev_origin
    assert "https://prod.<appid>.amplifyapp.com" in prod_origin
    assert "https://prod.<appid>.amplifyapp.com" in cors_prod
    # The only main domain of the section is the dev's, in the table.
    assert section.count("https://main.<appid>") == 1
    assert "https://prod.<appid>.amplifyapp.com" in order
    assert order.index("Crie a branch `prod`") < order.index("Crie o app do Amplify do prod")
    assert "../frontend/AMPLIFY.md#app-do-prod" in order
    assert "virá numa etapa do front" not in section
    assert "no commit da primeira execução" in order
    assert "com o mesmo commit que acabou de subir no backend" in order
    assert "A esteira não usa a branch `prod`" in order
    app_row = _table(_subsection("Dev e prod lado a lado"))["App do Amplify"]
    assert "publica a branch `prod`" in app_row[1]


def test_readme_dev_and_prod_origins_never_swap_branches() -> None:
    """Outside the prod, the Amplify domain is the dev's (``main.``); in the prod smoke
    test, the origin and the expected header are the prod's (card #249)."""
    cors = _readme().split("\n### CORS e Amplify\n", 1)[1].split("\n### ", 1)[0]
    (cors_dev,) = [line for line in cors.splitlines() if line.startswith("- **dev:**")]
    smoke = _subsection("Depois do primeiro deploy do prod")
    amplify = r"https://[^\s\"`,]*amplifyapp\.com"

    assert re.findall(amplify, cors_dev) == ["https://main.<appid>.amplifyapp.com"]
    assert re.findall(amplify, _dev_parameters()["AllowedOrigin"]) == [
        "https://main.<appid>.amplifyapp.com"
    ]
    assert re.findall(amplify, smoke) == ["https://prod.<appid>.amplifyapp.com"] * 2


def test_readme_links_to_the_amplify_guide_reach_a_heading() -> None:
    guide = (ROOT / "frontend" / "AMPLIFY.md").read_text(encoding="utf-8")
    prose = re.sub(r"^[ \t]*```.*?^[ \t]*```", "", guide, flags=re.S | re.M)
    slugs = {
        re.sub(r"[^\w\s-]", "", title.strip().lower()).replace(" ", "-")
        for title in re.findall(r"^#{1,6} (.+)$", prose, flags=re.M)
    }
    anchors = re.findall(r"\(\.\./frontend/AMPLIFY\.md#([^)]+)\)", _readme())

    assert len(anchors) >= 3
    assert set(anchors) <= slugs, set(anchors) - slugs


def test_readme_prod_cd_parameters_reach_the_app_and_pass_its_prod_rule(
    cd: dict[str, Any], app: dict[str, Any]
) -> None:
    """What the pipeline passes the app passes the app's AllowedPattern (each origin,
    the boundary ARN) and the rule that bars localhost in the prod (#130), which acts
    only when the change set is executed, after the approval."""
    overrides = _pipeline_overrides(cd, _prod_parameters())

    assert set(overrides) == set(app["Parameters"])
    assert overrides["Environment"] == "prod"
    assert origin._refusals(app, **overrides) == []
    float(overrides["BudgetLimitUsd"])  # a Number in the app template
    assert overrides["FunctionPermissionsBoundary"].endswith(
        f":policy/cd/cd-{APP_STACK}-function-boundary"
    )
    assert f"cd-{APP_STACK}-function-boundary" in _section()


def test_readme_prod_cd_stack_name_stays_out_of_the_app_prefix(cd: dict[str, Any]) -> None:
    """ "Criar a stack de CD": the CD stack must not start with "<AppStackName>-", or its
    buckets (named after it) would fall in the scope of the execution role."""
    resolver = _cd_resolver(cd, _prod_parameters())
    buckets = [
        resolver.ref(name)
        for name, resource in cd["Resources"].items()
        if resource["Type"] == "AWS::S3::Bucket"
    ]

    assert re.fullmatch(cd["Parameters"]["AppStackName"]["AllowedPattern"], APP_STACK)
    assert not CD_STACK.startswith(f"{APP_STACK}-")
    assert buckets and not [bucket for bucket in buckets if bucket.startswith(f"{APP_STACK}-")]
    assert f"`{CD_STACK}` não começa com `{APP_STACK}-`" in _flat(
        _subsection("Criar a stack de CD do prod")
    )


# ------------------------------------------------------------------ the commands
def test_readme_prod_commands_use_the_prod_profile_and_region() -> None:
    """With the dev profile, a command of the prod would act on the dev project."""
    section = _section()
    commands = cli_tests._commands(section)

    assert len(commands) >= 15, len(commands)
    problems = []
    for line, tokens in commands:
        if _option(tokens, "--profile") != PROFILE:
            problems.append(f"{line}: perfil {_option(tokens, '--profile')}")
        if tokens[1] != "login" and _option(tokens, "--region") != REGION:
            problems.append(f"{line}: região {_option(tokens, '--region')}")
        for name in ("--stack-name",):
            if (value := _option(tokens, name)) is not None and value not in (
                APP_STACK,
                CD_STACK,
            ):
                problems.append(f"{line}: {name} {value}")
        for name in ("--name", "--pipeline-name"):
            if (value := _option(tokens, name)) is not None and value != CD_STACK:
                problems.append(f"{line}: {name} {value}")
        if any(DEV_APP_STACK in token or DEV_CD_STACK in token for token in tokens):
            problems.append(f"{line}: nome do dev em {tokens}")

    assert not problems, "comandos do prod fora do projeto do prod:\n" + "\n".join(problems)
    assert not re.search(r"--profile[ =]tomiyama(?![\w-])", section)


def test_readme_prod_has_no_sam_command() -> None:
    blocks = re.findall(r"```(?:bash|sh)?\n(.*?)```", _section(), flags=re.S)
    lines = [line.strip() for block in blocks for line in block.splitlines()]

    assert blocks
    assert not [line for line in lines if line.startswith("sam ")]


def test_readme_prod_reads_the_change_set_parameters_in_one_page() -> None:
    """Card #130: the Parameters of a change set come only in its first page."""
    reads = [
        tokens
        for _, tokens in cli_tests._commands(_section())
        if tokens[1:3] == ["cloudformation", "describe-change-set"]
        and (_option(tokens, "--query") or "").startswith("Parameters")
    ]

    assert reads
    assert all("--no-paginate" in tokens for tokens in reads), reads


def test_readme_prod_waits_for_the_cd_change_set_before_describing_and_executing_it() -> None:
    """The order of #68 (create, wait, describe, execute, wait), on the prod CD stack. The
    delete-change-set (for a FAILED change set, or one not executed) is out of the order,
    as in the dev's regression of #68."""
    commands = [
        tokens
        for _, tokens in cli_tests._commands(_subsection("Criar a stack de CD do prod"))
        if tokens[1] == "cloudformation"
    ]
    sequence = [tokens for tokens in commands if tokens[2] != "delete-change-set"]
    steps = [" ".join(tokens[2:4]) if tokens[2] == "wait" else tokens[2] for tokens in sequence]

    assert steps == [
        "create-change-set",
        "wait change-set-create-complete",
        "describe-change-set",
        "execute-change-set",
        "wait stack-create-complete",
    ]
    assert {_option(tokens, "--stack-name") for tokens in commands} == {CD_STACK}
    assert {_option(tokens, "--change-set-name") for tokens in sequence[:4]} == {"criar"}
    template = _option(sequence[0], "--template-body")
    assert template == "file://cd-pipeline.yaml"
    assert (INFRA / template.removeprefix("file://")).is_file()
    assert _option(sequence[0], "--change-set-type") == "CREATE"
    assert "CAPABILITY_NAMED_IAM" in sequence[0]


# ------------------------------------------------------------------ samconfig
def test_samconfig_example_has_no_prod_block_and_points_to_the_prod_section() -> None:
    text = SAMCONFIG.read_text(encoding="utf-8")
    config = tomllib.loads(text)
    comment = _flat(
        " ".join(line.lstrip("#") for line in text.splitlines() if line.startswith("#"))
    )

    assert "dev" in config
    assert not [env for env in config if env.startswith("prod")]
    assert not re.search(r"^\s*\[\s*prod", text, flags=re.M)
    assert PROFILE not in config["dev"]["global"]["parameters"]["profile"]
    assert "Environment=prod" not in text
    assert "O prod não tem bloco aqui" in comment
    assert "só pela esteira" in comment and CD_STACK in comment
    assert "código local que não passou por PR" in comment
    assert f'seção "{SECTION}" do backend/README.md' in comment
    assert f"\n## {SECTION}\n" in _readme()


# ------------------------------------------------------------------ one project
def _statements_on_every_pool(document: dict[str, Any], resolver: Any) -> list[str]:
    return [
        statement.get("Sid", "")
        for statement in document["Statement"]
        if statement["Effect"] == "Allow"
        and any(
            str(resource).endswith(":userpool/*")
            for resource in cd_tests._as_list(resolver.resolve(statement["Resource"]))
        )
    ]


def test_readme_prod_says_nothing_else_goes_in_the_prod_project(
    cd: dict[str, Any], app: dict[str, Any]
) -> None:
    """The Cognito grants of the CD stack (the function boundary and the execution
    role) and of the app's PostConfirmation function reach every pool of the account
    and Region: pool ids are random. Alone in its project, the prod is the only pool
    they reach. If a PR narrows them, this test fails: revise the condition."""
    resolver = _cd_resolver(cd, _prod_parameters())
    resources = cd["Resources"]
    boundary = resources["FunctionBoundaryPolicy"]["Properties"]["PolicyDocument"]
    identity = resources["ExecutionIdentityApiPolicy"]["Properties"]["PolicyDocument"]
    post_confirmation = app["Resources"]["PostConfirmationFunction"]["Properties"]["Policies"]
    app_resolver = cd_tests.Resolver(app, stack_name=APP_STACK)

    assert "AppUserPools" in _statements_on_every_pool(boundary, resolver)
    assert "CognitoUserPools" in _statements_on_every_pool(identity, resolver)
    assert [
        statement
        for policy in post_confirmation
        for statement in policy.get("Statement", [])
        if app_resolver.sub(statement["Resource"]["Fn::Sub"]).endswith(":userpool/*")
    ]

    text = _flat(_subsection("Nada além do prod no projeto"))
    for name in (
        "`userpool/*`",
        "`FunctionBoundaryPolicy`",
        "`AppUserPools`",
        "`ExecutionIdentityApiPolicy`",
        "`PostConfirmationFunction`",
        "`/apis/*`",
    ):
        assert name in text, name
    assert "**Nunca implante o dev, nem outra stack com pool do Cognito ou HTTP API" in text
    assert "nunca implante o prod no projeto do dev.**" in text
    assert "por tag ou pelo ARN do pool" in text
    pool = app_resolver.sub(app["Resources"]["UserPool"]["Properties"]["UserPoolName"]["Fn::Sub"])
    assert f"`{pool}`" in text


def test_readme_prod_profile_points_to_another_account() -> None:
    text = _flat(_subsection("Preparar o projeto do prod"))

    assert f"`aws login --profile {PROFILE}`" in text
    assert "aws sts get-caller-identity" in text
    assert "diferente do que o mesmo comando dá com o perfil do dev" in text
    assert "AWS Settings > View all projects > Overview > Additional Info > Region" in text
    assert "AWS Settings > Billing" in text
    assert "`BudgetLimitUsd`" in text


# ------------------------------------------------------------------ references
SKIPPED = (
    "Deploy do dev",
    "Papel guardado na stack e o `sam deploy` manual",
    "Ordem de deploy da etapa 3c",
    "Primeiro deploy: dois passos",
    "Implantar o limite de permissões (#179)",
    "Voltar para um commit anterior ao #179",
    "Voltar a stack de CD para antes do #179",
    "Remover a stack de CD",
)
NOT_REFERENCES = {"Parameter validation failed: assertion error"}


def _is_reference(title: str, text: str) -> bool:
    """A heading (## or ###) or a bold lead-in (**Title.**) of the README that starts
    with the quoted title, the way the README quotes its own sections."""
    headings = re.findall(r"^#{2,3} (.+)$", text, flags=re.M)
    return any(heading.startswith(title) for heading in headings) or f"**{title}" in text


def test_readme_prod_names_the_dev_sections_it_skips() -> None:
    text = _readme()
    block = _subsection("Seções do dev que não valem no prod")

    for title in SKIPPED:
        assert f'"{title}"' in block, title
        assert re.search(rf"^### {re.escape(title)}", text, flags=re.M), title


def test_readme_prod_quotes_only_sections_that_exist() -> None:
    text = _readme()
    prose = re.sub(r"```.*?```", "", _section(), flags=re.S)
    quoted = set(re.findall(r'"([^"\n]+)"', prose)) - NOT_REFERENCES

    assert len(quoted) >= 20, quoted
    missing = sorted(title for title in quoted if not _is_reference(title, text))
    assert not missing, f"seções citadas que o README não tem: {missing}"


def test_readme_prod_first_run_needs_the_boundary_the_pipeline_always_passes(
    cd: dict[str, Any], app: dict[str, Any]
) -> None:
    """The pipeline passes FunctionPermissionsBoundary in every run, the first one
    included, so the first commit must declare it (after #179), and the app stack is
    born with the boundary on every function role."""
    overrides = _pipeline_overrides(cd, _prod_parameters())
    first_run = _flat(_subsection("Primeira execução no prod"))
    skipped = _flat(_subsection("Seções do dev que não valem no prod"))

    assert overrides["FunctionPermissionsBoundary"].startswith("arn:aws:iam::")
    assert app["Globals"]["Function"]["PermissionsBoundary"] == {
        "Fn::If": [
            "HasFunctionPermissionsBoundary",
            {"Ref": "FunctionPermissionsBoundary"},
            {"Ref": "AWS::NoValue"},
        ]
    }
    assert "posterior ao merge do #179 (`e3f645f`)" in first_run
    assert "já rodou na esteira do dev" in first_run
    assert "toda linha do change set é `Add`" in first_run
    assert "`ROLLBACK_COMPLETE`" in first_run and "`DELETE_SKIPPED`" in first_run
    assert '"Depois da falha"' in first_run and '"Se o primeiro deploy prod falhar"' in first_run
    assert "a primeira inclusive" in skipped


def test_readme_prod_smoke_test_hits_a_protected_route_and_both_origins(
    app: dict[str, Any],
) -> None:
    """GET /belts without a token: 401 from the JWT authorizer of the HTTP API (every
    route has it). The preflight from the Amplify domain gets the allow-origin header;
    the one from the local front does not."""
    api = app["Resources"]["HttpApi"]["Properties"]
    events = app["Resources"]["ListBeltsFunction"]["Properties"]["Events"]
    text = _subsection("Depois do primeiro deploy do prod")

    assert api["Auth"]["DefaultAuthorizer"] == "CognitoJwt"
    assert {"Path": "/belts", "Method": "GET"}.items() <= events["Api"]["Properties"].items()
    assert "Auth" not in events["Api"]["Properties"]
    assert "authorization" in api["CorsConfiguration"]["AllowHeaders"]
    assert 'curl -s -o /dev/null -w "%{http_code}\\n" "$API_URL/belts"' in text
    assert text.count("-X OPTIONS") == 2
    assert '-H "Origin: $ORIGIN"' in text and '-H "Origin: http://localhost:5173"' in text
    assert "`401`" in text


# ------------------------------------------------------------------ PITR
BASH = shutil.which("bash")
FAKE_AWS = r"""
aws() {
  printf '%s\037' "$@" >&2; printf '\036' >&2
  case "$1 $2" in
    "cloudformation list-stack-resources") printf '%b' "$FAKE_TABLES" ;;
    "dynamodb describe-continuous-backups") printf '%b' "$FAKE_STATUS" ;;
  esac
}
"""


def _pitr_block() -> str:
    blocks = re.findall(
        r"```bash\n(.*?)```", _subsection("Depois do primeiro deploy do prod"), flags=re.S
    )
    (block,) = [block for block in blocks if "describe-continuous-backups" in block]
    return block


def test_readme_prod_pitr_check_covers_every_table_of_the_template(
    app: dict[str, Any],
) -> None:
    tables = [
        resource["Properties"]["PointInTimeRecoverySpecification"]["PointInTimeRecoveryEnabled"]
        for resource in app["Resources"].values()
        if resource["Type"] == "AWS::DynamoDB::Table"
    ]
    text = _flat(_subsection("Depois do primeiro deploy do prod"))

    assert tables and all(flag == {"Fn::If": ["IsProd", True, False]} for flag in tables)
    assert f"nas {len(tables)} tabelas do prod" in text
    assert f"{len(tables)} ao todo, todas com `ENABLED`" in text
    assert "ResourceType=='AWS::DynamoDB::Table'" in _pitr_block()


@pytest.mark.skipif(BASH is None, reason="sem bash")
@pytest.mark.parametrize(
    ("tables", "status"),
    [
        (r"t-belts\tt-students\n", r"ENABLED\n"),
        (r"t-belts\tt-students\r\n", r"ENABLED\r\n"),
        # Git Bash strips only a \r right before the last line break: one line per page
        # (two pages) and a lone \r keep it there too, and the block must strip it.
        (r"t-belts\r\nt-students\r\n", r"ENABLED\r"),
    ],
    ids=["lf", "crlf", "duas-paginas-e-cr"],
)
def test_readme_prod_pitr_block_reads_each_table_of_the_stack(tables: str, status: str) -> None:
    """The Windows AWS CLI may end lines with \\r\\n: the block strips the \\r from the
    table names and from each status."""
    script = f"{FAKE_AWS}FAKE_TABLES='{tables}'\nFAKE_STATUS='{status}'\n{_pitr_block()}\n"
    done = subprocess.run([BASH], input=script.encode(), capture_output=True, check=False)
    calls = [call.split("\x1f")[:-1] for call in done.stderr.decode().split("\x1e") if call]

    assert done.returncode == 0, done.stderr.decode(errors="replace")
    assert done.stdout.decode() == "t-belts: ENABLED\nt-students: ENABLED\n"
    assert [call[:2] for call in calls] == [
        ["cloudformation", "list-stack-resources"],
        ["dynamodb", "describe-continuous-backups"],
        ["dynamodb", "describe-continuous-backups"],
    ]
    assert _option(calls[0], "--stack-name") == APP_STACK
    assert [_option(call, "--table-name") for call in calls[1:]] == ["t-belts", "t-students"]
    assert {_option(call, "--profile") for call in calls} == {PROFILE}
