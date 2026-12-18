"""QA coverage of card #133, the "Deploy do prod" section of ``backend/README.md``.

``test_readme_prod_deploy.py`` locks the names, the parameter file, the profile of every
command and the sections the text quotes. These tests lock what the QA checked and no test
held:

- the wide grants (a resource with ``*`` not scoped by the stack names) of the CD stack and
  of the app are exactly the ones "Nada além do prod no projeto" was written for: a new one
  fails here and asks to revise the condition;
- the temporary password of the first examiner lasts the Cognito default, 7 days (the
  template sets no ``TemporaryPasswordValidityDays``; botocore carries the API reference
  text), and ``--message-action RESEND`` sends a new one;
- ``aws login`` is exempt from the model checks of ``test_readme_aws_cli_qa.py`` (it is a
  customization of the AWS CLI v2): here it takes only the options of ``aws login help``;
- ``list-user-pools`` needs ``--max-results``, and with it the AWS CLI makes a single call
  (seen with the AWS CLI 2.39.1): the value is the largest page the API gives;
- the free quotas of the pipeline in a second project stay "not checked";
- the sentences that keep the operator off the dev project and the prod up, and the exact
  ARN of the boundary in the first run (a mutation run removed each one with every test
  green);
- the bash blocks of the section run with the real AWS CLI against a local fake endpoint,
  with paginated answers and ``--output text`` (the failure of #130): nothing goes to AWS;
- second round (after the fix of the QA's failures): "Atualizar a stack de CD do prod" is
  step 4 of "Criar a stack de CD" with the prod names (file, stack, profile: a dev name
  there makes the prod CD stack point its pipeline at a dev app stack), no bash line of the
  section carries a dev name, the ``REVIEW_IN_PROGRESS`` of a new stack is the one the
  ``CreateChangeSet`` reference gives, and the listing of the retained resources, with the
  real AWS CLI, reads every page of the events before the filter (``--output table``);
- third round (the ``delete-change-set`` of "Criar a stack de CD do prod", out of the order
  of #68 since the fix): in both CD subsections of the prod, the delete is a choice, in the
  text, after the describe that shows the ``Status`` and before the execute, never a line
  of a bash block (a mutation run put it before the create, or at the end of a block, with
  every test green); what the text says of it (the waiter fails on ``FAILED``, the
  same name gives ``AlreadyExistsException``) is what botocore has; the subsection keeps
  the sentence that sends the reader to the dev steps only for the explanations, and the
  one command of "Concluir a conexão no console" with the prod names.
"""

import json
import os
import re
import shlex
import shutil
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

import botocore.session
import pytest
import test_cd_pipeline_template as cd_tests
import test_readme_aws_cli_qa as cli_tests
import test_readme_prod_deploy as prod

PROFILE = prod.PROFILE
REGION = prod.REGION


@pytest.fixture(scope="module")
def cd() -> dict[str, Any]:
    return cd_tests._load(prod.CD_TEMPLATE)


@pytest.fixture(scope="module")
def app() -> dict[str, Any]:
    return cd_tests._load(prod.APP_TEMPLATE)


# ------------------------------------------------------------------ wide grants
# (where, Sid or function, resource) of each Allow on a resource with "*" that is not
# scoped by the app stack or the CD stack. The first five are what the condition of
# "Nada além do prod no projeto" is about; the others reach no pool, API or data of
# another stack: API Gateway tags (no policy of these stacks depends on tags; see "O que
# continua aberto"), log group metadata and template validation (no resource level).
EXPECTED_WIDE = {
    ("FunctionBoundaryPolicy", "AppUserPools", "userpool/*"),
    ("CloudFormationExecutionRole", "CognitoUserPools", "userpool/*"),
    ("CloudFormationExecutionRole", "CognitoCreateUserPool", "*"),
    ("CloudFormationExecutionRole", "HttpApi", "/apis/*"),
    ("PostConfirmationFunction", "", "userpool/*"),
    ("CloudFormationExecutionRole", "HttpApi", "/tags/*"),
    ("CloudFormationExecutionRole", "LogsDescribeNoResourceLevel", "*"),
    ("PipelineRole", "ValidateTemplate", "*"),
}


def _wide(where: str, sid: str, resources: Any) -> set[tuple[str, str, str]]:
    """The wide resources of one Allow statement, each by the part after the last ":"."""
    found = set()
    for resource in map(str, cd_tests._as_list(resources)):
        if "*" in resource and prod.APP_STACK not in resource and prod.CD_STACK not in resource:
            found.add((where, sid, resource.rsplit(":", 1)[-1]))
    return found


def _app_statements(app: dict[str, Any]) -> list[tuple[str, dict[str, Any]]]:
    """(function, statement) of the inline statements of each function; the SAM policy
    templates take a Ref of one table, bucket or pool, never a wildcard."""
    return [
        (name, statement)
        for name, resource in app["Resources"].items()
        if resource["Type"] == "AWS::Serverless::Function"
        for policy in resource["Properties"].get("Policies", [])
        if isinstance(policy, dict)
        for statement in policy.get("Statement", [])
    ]


def test_readme_prod_qa_wide_grants_are_the_ones_the_condition_covers(
    cd: dict[str, Any], app: dict[str, Any]
) -> None:
    resolver = prod._cd_resolver(cd, prod._prod_parameters())
    boundary = cd["Resources"]["FunctionBoundaryPolicy"]["Properties"]["PolicyDocument"]
    documents = [
        (role, document)
        for role in cd_tests.ROLE_SERVICES
        for document in cd_tests._policy_documents(cd, role)
    ] + [("FunctionBoundaryPolicy", boundary)]
    found: set[tuple[str, str, str]] = set()
    for where, document in documents:
        for statement in document["Statement"]:
            if statement["Effect"] == "Allow":
                resources = resolver.resolve(statement["Resource"])
                found |= _wide(where, statement.get("Sid", ""), resources)
    for name, statement in _app_statements(app):
        for resource in cd_tests._as_list(statement["Resource"]):
            if isinstance(resource, dict) and ({"Fn::GetAtt", "Ref"} & set(resource)):
                continue  # one resource of the stack, never a wildcard
            text = resource["Fn::Sub"] if isinstance(resource, dict) else resource
            # Scoped by a resource of the stack (${ImagesBucket.Arn}/logos/*) or its name.
            scoped = re.findall(r"\$\{([A-Za-z0-9]+)[.}]", text)
            if statement["Effect"] == "Allow" and not set(scoped) & {*app["Resources"]}:
                found |= _wide(name, "", text.replace("${AWS::StackName}", prod.APP_STACK))

    assert found == EXPECTED_WIDE, (
        'permissões de escopo amplo mudaram; revise "Nada além do prod no projeto":\n'
        f"novas: {sorted(found - EXPECTED_WIDE)}\nsumiram: {sorted(EXPECTED_WIDE - found)}"
    )
    text = prod._flat(prod._subsection("Nada além do prod no projeto"))
    assert "cria pools em `*`" in text
    assert "`userpool/*`" in text and "`/apis/*`" in text


# ------------------------------------------------------------------ temporary password
def _doc(service: str, shape: str, member: str) -> str:
    model = botocore.session.get_session().get_service_model(service)
    return re.sub(r"<[^>]+>", "", model.shape_for(shape).members[member].documentation)


def test_readme_prod_qa_temporary_password_lasts_the_cognito_default(app: dict[str, Any]) -> None:
    pool = app["Resources"]["UserPool"]["Properties"]
    text = prod._flat(prod._subsection("Depois do primeiro deploy do prod"))
    (resend,) = [
        tokens
        for _, tokens in cli_tests._commands(prod._section())
        if tokens[1:3] == ["cognito-idp", "admin-create-user"]
    ]

    assert "TemporaryPasswordValidityDays" not in pool.get("Policies", {}).get("PasswordPolicy", {})
    assert "Defaults to 7." in _doc(
        "cognito-idp", "PasswordPolicyType", "TemporaryPasswordValidityDays"
    )
    assert "vale 7 dias (o padrão do Cognito; o template não muda)" in text
    assert "reset the temporary-password duration with a new temporary password" in _doc(
        "cognito-idp", "AdminCreateUserRequest", "MessageAction"
    )
    assert prod._option(resend, "--message-action") == "RESEND"
    # The pool signs in by e-mail, and the first examiner was created with AdminEmail.
    assert pool["UsernameAttributes"] == ["email"]
    assert app["Resources"]["FirstAdminUser"]["Properties"]["Username"] == {"Ref": "AdminEmail"}
    assert prod._option(resend, "--username") == "<AdminEmail>"


# ------------------------------------------------------------------ aws login
# "aws login help" (AWS CLI 2.39.1): its own options and the global ones.
LOGIN_OPTIONS = {"remote", "redirect-port"} | cli_tests.GLOBAL_OPTIONS
FLAGS = {"remote", "debug", "no-verify-ssl", "no-paginate", "no-cli-pager", "no-sign-request"}


def test_readme_prod_qa_login_takes_only_its_options() -> None:
    """("login", None) in CUSTOM_COMMANDS skips the model checks for any "aws login ...":
    a misspelt option or a sub-command would pass there."""
    logins = [
        tokens
        for _, tokens in cli_tests._commands(cli_tests.README.read_text(encoding="utf-8"))
        if tokens[1] == "login"
    ]
    problems = []
    for tokens in logins:
        rest = tokens[2:]
        while rest:
            option = rest.pop(0)
            if not option.startswith("--") or option[2:] not in LOGIN_OPTIONS:
                problems.append(f"{tokens}: {option}")
            elif option[2:] not in FLAGS and (not rest or rest.pop(0).startswith("--")):
                problems.append(f"{tokens}: {option} sem valor")

    assert logins
    assert not problems, problems
    assert all(prod._option(tokens, "--profile") for tokens in logins)
    assert {key for key in cli_tests.CUSTOM_COMMANDS if key[0] == "login"} == {("login", None)}


def test_readme_prod_qa_user_pool_listing_reads_the_largest_page() -> None:
    (listing,) = [
        tokens
        for _, tokens in cli_tests._commands(prod._section())
        if tokens[1:3] == ["cognito-idp", "list-user-pools"]
    ]
    model = botocore.session.get_session().get_service_model("cognito-idp")
    limit = model.operation_model("ListUserPools").input_shape.members["MaxResults"]

    assert prod._option(listing, "--max-results") == str(limit.metadata["max"])


def test_readme_prod_qa_free_quotas_of_a_second_project_stay_unchecked() -> None:
    text = prod._flat(prod._subsection("Preparar o projeto do prod"))

    assert "não foi conferido se as cotas grátis de lá valem de novo no projeto do prod" in text


# ------------------------------------------------------------------ operational safety
# Sentences a mutation run of the QA removed without any test failing. Each one keeps the
# operator off the dev project, keeps the prod up, or keeps an id out of the repository.
SAFETY = [
    (
        "Preparar o projeto do prod",
        "(não anote o número em arquivo do repositório)",
    ),
    (
        "Preparar o projeto do prod",
        "Se for igual, o login entrou no projeto do dev: refaça-o antes de qualquer outro comando.",
    ),
    ("Criar a stack de CD do prod", "Não mude o `AdminEmail` do arquivo"),
    ("Criar a stack de CD do prod", "só depois, conferido lá, para a `tomiyama-cd-prod`"),
    ("Seções do dev que não valem no prod", "Com o prod no ar, não remova a `tomiyama-cd-prod`"),
    (
        "Nada além do prod no projeto",
        "Uma stack `aws-sam-cli-managed-default` na lista é sinal de um `sam deploy` manual",
    ),
    (
        "Deploys seguintes no prod",
        "**A regra de ouro:** o commit já rodou na esteira do dev e foi conferido lá.",
    ),
    (
        "Deploys seguintes no prod",
        "Se o `UserPool` ou uma tabela aparecer com Replacement `True` ou `Conditional`, rejeite",
    ),
    # Second round: the DELETE_SKIPPED of the rollback was not seen in a real failure, so
    # an empty listing must not end the search for retained resources.
    (
        "Primeira execução no prod",
        "Se nada aparecer, não conclua que nada ficou retido: confira à mão, no console do "
        "projeto do prod, em us-east-2, o Cognito (o pool `tomiyama-prod-users`), o DynamoDB "
        "(as tabelas do app) e o S3 (o bucket de imagens;",
    ),
    (
        "Atualizar a stack de CD do prod",
        "Com o arquivo do dev, a `tomiyama-cd-prod` passaria a usar os parâmetros do dev",
    ),
    # Third round: every command of the creation is in the subsection, and the dev ones act
    # on the dev project; swapping this for "copy the missing ones from there" kept all green.
    (
        "Criar a stack de CD do prod",
        "Os de lá levam o perfil `tomiyama` e a `tomiyama-cd-dev` e agem no projeto do dev: "
        "de lá, leia só as explicações.",
    ),
]


SAFETY_IDS = [
    "conta-fora-do-repo",
    "login-no-dev",
    "admin-email-fixo",
    "cd-dev-antes",
    "nao-remover-cd-prod",
    "sam-cli-no-prod",
    "regra-de-ouro",
    "replacement",
    "retidos-sem-delete-skipped",
    "arquivo-do-dev-na-cd-prod",
    "criar-so-explicacoes-do-dev",
]


@pytest.mark.parametrize(("title", "sentence"), SAFETY, ids=SAFETY_IDS)
def test_readme_prod_qa_keeps_the_safety_sentences(title: str, sentence: str) -> None:
    assert sentence in prod._flat(prod._subsection(title))


def test_readme_prod_qa_first_run_names_the_boundary_arn_the_cd_stack_creates(
    cd: dict[str, Any],
) -> None:
    """The approver compares the ARN in the change set with this text: the path /cd/ is
    part of it (a mutation to policy/cd-tomiyama-prod-... kept every test green)."""
    resolver = prod._cd_resolver(cd, prod._prod_parameters())
    arn = resolver.ref("FunctionBoundaryPolicy").replace(cd_tests.ACCOUNT, "<conta do prod>")

    assert arn == "arn:aws:iam::<conta do prod>:policy/cd/cd-tomiyama-prod-function-boundary"
    assert f"`{arn}`" in prod._flat(prod._subsection("Primeira execução no prod"))


# ------------------------------------------------------------------ the real AWS CLI
AWS = shutil.which("aws")
BASH = shutil.which("bash")
NS = "http://cloudformation.amazonaws.com/doc/2010-05-15/"
TABLES = [f"tomiyama-prod-T{index}-X1" for index in range(7)]
OFF = TABLES[3]
# DescribeStackEvents of a first deploy that failed after creating resources, newest
# first: the retained resources on the first and the last page only, and more than 20
# events before the last ones (a --max-items 20 or a --no-paginate would miss them).
RETAINED = {
    "UserPool": ("AWS::Cognito::UserPool", "us-east-2_pool"),
    "BeltsTable": ("AWS::DynamoDB::Table", "tomiyama-prod-BeltsTable-X1"),
    "ImagesBucket": ("AWS::S3::Bucket", "tomiyama-prod-imagesbucket-x1"),
    "FirstAdminUser": ("AWS::Cognito::UserPoolUser", "admin-inicial"),
}


def _skipped(logical: str) -> tuple[str, str, str, str]:
    kind, physical = RETAINED[logical]
    return (logical, kind, "DELETE_SKIPPED", physical)


EVENT_PAGES: dict[str, tuple[list[tuple[str, str, str, str]], str | None]] = {
    "1": (
        [
            ("tomiyama-prod", "AWS::CloudFormation::Stack", "ROLLBACK_COMPLETE", "stack-id"),
            _skipped("UserPool"),
            ("ListBeltsFunction", "AWS::Lambda::Function", "DELETE_COMPLETE", "fn-belts"),
            _skipped("BeltsTable"),
        ],
        "2",
    ),
    "2": (
        [(f"Fn{i}", "AWS::Lambda::Function", "DELETE_COMPLETE", f"fn-{i}") for i in range(20)],
        "3",
    ),
    "3": (
        [
            _skipped("ImagesBucket"),
            _skipped("FirstAdminUser"),
            ("InitialData", "Custom::InitialData", "CREATE_FAILED", "seed"),
            ("UserPool", "AWS::Cognito::UserPool", "CREATE_COMPLETE", "us-east-2_pool"),
        ],
        None,
    ),
}


def _cfn(action: str, page: str) -> str:
    if action == "ListStacks":
        name, status, next_page = {
            "1": ("tomiyama-cd-prod", "CREATE_COMPLETE", "2"),
            "2": ("antiga", "DELETE_COMPLETE", "3"),
            "3": ("tomiyama-prod", "UPDATE_COMPLETE", None),
        }[page]
        body = (
            f"<StackSummaries><member><StackName>{name}</StackName><StackId>i</StackId>"
            f"<StackStatus>{status}</StackStatus>"
            "<CreationTime>2026-12-17T00:00:00Z</CreationTime></member></StackSummaries>"
        )
    elif action == "DescribeStackEvents":
        events, next_page = EVENT_PAGES[page]
        body = (
            "<StackEvents>"
            + "".join(
                f"<member><StackId>i</StackId><EventId>e{page}-{index}</EventId>"
                f"<StackName>{prod.APP_STACK}</StackName>"
                f"<LogicalResourceId>{logical}</LogicalResourceId>"
                f"<PhysicalResourceId>{physical}</PhysicalResourceId>"
                f"<ResourceType>{kind}</ResourceType><Timestamp>2026-12-17T00:00:00Z</Timestamp>"
                f"<ResourceStatus>{status}</ResourceStatus></member>"
                for index, (logical, kind, status, physical) in enumerate(events)
            )
            + "</StackEvents>"
        )
    else:  # ListStackResources: a table and a role, then no table, then six tables
        items, next_page = {
            "1": ([("T0", "AWS::DynamoDB::Table", TABLES[0]), ("R", "AWS::IAM::Role", "r")], "2"),
            "2": ([("F", "AWS::Lambda::Function", "f")], "3"),
            "3": ([(f"T{i}", "AWS::DynamoDB::Table", TABLES[i]) for i in range(1, 7)], None),
        }[page]
        body = (
            "<StackResourceSummaries>"
            + "".join(
                f"<member><LogicalResourceId>{logical}</LogicalResourceId><ResourceType>{kind}"
                f"</ResourceType><PhysicalResourceId>{physical}</PhysicalResourceId>"
                "<ResourceStatus>CREATE_COMPLETE</ResourceStatus>"
                "<LastUpdatedTimestamp>2026-12-17T00:00:00Z</LastUpdatedTimestamp></member>"
                for logical, kind, physical in items
            )
            + "</StackResourceSummaries>"
        )
    body += f"<NextToken>{next_page}</NextToken>" if next_page else ""
    return (
        f'<{action}Response xmlns="{NS}"><{action}Result>{body}</{action}Result>'
        f"<ResponseMetadata><RequestId>r</RequestId></ResponseMetadata></{action}Response>"
    )


class _FakeAws(BaseHTTPRequestHandler):
    """CloudFormation, DynamoDB and API Gateway v2, in pages; logs each call."""

    calls: list[str] = []

    def log_message(self, *args: object) -> None:
        pass

    def _send(self, data: str, kind: str) -> None:
        raw = data.encode()
        self.send_response(200)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self) -> None:
        url = urlparse(self.path)
        page = parse_qs(url.query).get("nextToken", ["1"])[0]
        self.calls.append(f"GetApis {page}")
        names, next_page = {"1": (["tomiyama-prod"], "2"), "2": ([], "3"), "3": (["outra"], None)}[
            page
        ]
        body: dict[str, Any] = {
            "items": [{"name": n, "apiId": n[:4], "protocolType": "HTTP"} for n in names]
        }
        if next_page:
            body["nextToken"] = next_page
        self._send(json.dumps(body), "application/json")

    def do_POST(self) -> None:
        raw = self.rfile.read(int(self.headers["Content-Length"])).decode()
        target = self.headers.get("X-Amz-Target", "")
        if target.endswith(".ListUserPools"):
            self.calls.append(f"ListUserPools {json.loads(raw)['MaxResults']}")
            pools = [{"Name": "tomiyama-prod-users", "Id": "us-east-2_abc"}]
            self._send(json.dumps({"UserPools": pools}), "application/x-amz-json-1.1")
        elif target.endswith(".DescribeContinuousBackups"):
            table = json.loads(raw)["TableName"]
            self.calls.append(f"DescribeContinuousBackups {table}")
            status = "DISABLED" if table == OFF else "ENABLED"
            description = {"ContinuousBackupsStatus": "ENABLED"}
            description["PointInTimeRecoveryDescription"] = {"PointInTimeRecoveryStatus": status}
            body = {"ContinuousBackupsDescription": description}
            self._send(json.dumps(body), "application/x-amz-json-1.0")
        else:
            form = parse_qs(raw)
            action, page = form["Action"][0], form.get("NextToken", ["1"])[0]
            self.calls.append(f"{action} {page} {form.get('StackName', [''])[0]}".strip())
            self._send(_cfn(action, page), "text/xml")


def _run_block(block: str, tmp_path: Path) -> tuple[str, list[str]]:
    """Runs a bash block with the prod profile pointed at the local fake: the endpoint in
    the profile and in AWS_ENDPOINT_URL, and an invalid HTTPS proxy for anything else."""
    _FakeAws.calls = []
    server = HTTPServer(("127.0.0.1", 0), _FakeAws)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    endpoint = f"http://127.0.0.1:{server.server_address[1]}"
    (tmp_path / "config").write_text(
        f"[profile {PROFILE}]\nregion = {REGION}\nendpoint_url = {endpoint}\n", encoding="utf-8"
    )
    (tmp_path / "credentials").write_text(
        f"[{PROFILE}]\naws_access_key_id = AKIAFAKEFAKEFAKE\naws_secret_access_key = fake\n",
        encoding="utf-8",
    )
    env = {k: v for k, v in os.environ.items() if not k.startswith("AWS_")}
    env.update(
        AWS_CONFIG_FILE=str(tmp_path / "config"),
        AWS_SHARED_CREDENTIALS_FILE=str(tmp_path / "credentials"),
        AWS_ENDPOINT_URL=endpoint,
        AWS_PAGER="",
        AWS_EC2_METADATA_DISABLED="true",
        HTTPS_PROXY="http://127.0.0.1:9",
        HTTP_PROXY="http://127.0.0.1:9",
        NO_PROXY="127.0.0.1,localhost",
    )
    try:
        done = subprocess.run(
            [BASH], input=block.encode(), capture_output=True, env=env, timeout=180, check=False
        )
    finally:
        server.shutdown()
        server.server_close()
    assert done.returncode == 0, done.stderr.decode(errors="replace")
    assert not done.stderr, done.stderr.decode(errors="replace")
    return done.stdout.decode(errors="replace").replace("\r", ""), list(_FakeAws.calls)


needs_cli = pytest.mark.skipif(AWS is None or BASH is None, reason="sem a AWS CLI ou o bash")


@needs_cli
def test_readme_prod_qa_pitr_block_with_the_real_cli_and_three_pages(tmp_path: Path) -> None:
    """With --output text the AWS CLI writes one line per page (an empty page writes
    nothing): the loop still gets the 7 tables, and a table without PITR shows up."""
    out, calls = _run_block(prod._pitr_block(), tmp_path)

    assert out.splitlines() == [
        f"{table}: {'DISABLED' if table == OFF else 'ENABLED'}" for table in TABLES
    ]
    assert calls[:3] == [f"ListStackResources {page} {prod.APP_STACK}" for page in "123"]
    assert calls[3:] == [f"DescribeContinuousBackups {table}" for table in TABLES]


@needs_cli
def test_readme_prod_qa_project_listing_with_the_real_cli(tmp_path: Path) -> None:
    blocks = re.findall(
        r"```bash\n(.*?)```", prod._subsection("Nada além do prod no projeto"), flags=re.S
    )
    out, calls = _run_block(blocks[0], tmp_path)
    lines = [line.strip() for line in out.splitlines()]

    assert [line for line in lines if "tomiyama" in line and "|" in line] == [
        "|  tomiyama-cd-prod |  CREATE_COMPLETE  |",
        "|  tomiyama-prod    |  UPDATE_COMPLETE  |",
    ]
    assert "antiga" not in out  # DELETE_COMPLETE stays out
    assert "tomiyama-prod-users\tus-east-2_abc" in lines
    assert [line for line in lines if line in ("tomiyama-prod", "outra", "None")] == [
        "tomiyama-prod",
        "outra",
    ]
    # One call of ListUserPools, the largest page; every page of the other two.
    assert calls == [
        "ListStacks 1",
        "ListStacks 2",
        "ListStacks 3",
        "ListUserPools 60",
        "GetApis 1",
        "GetApis 2",
        "GetApis 3",
    ]


@needs_cli
def test_readme_prod_qa_retained_listing_reads_every_page_with_the_real_cli(
    tmp_path: Path,
) -> None:
    """ "Primeira execução no prod", item 3: the table output builds the full result of
    every page before the query, so the DELETE_SKIPPED of the last page shows up in one
    table (with --output text the query would run page by page, #130)."""
    blocks = re.findall(r"```bash\n(.*?)```", prod._subsection("Primeira execução no prod"), re.S)
    (block,) = [block for block in blocks if "DELETE_SKIPPED" in block]
    out, calls = _run_block(block, tmp_path)
    rows = [line for line in out.splitlines() if line.strip().startswith("|")]

    assert calls == [f"DescribeStackEvents {page} {prod.APP_STACK}" for page in "123"]
    assert out.count("DescribeStackEvents") == 1  # one table, not one per page
    for logical, (kind, physical) in RETAINED.items():
        assert [row for row in rows if logical in row and kind in row and physical in row], (
            logical,
            out,
        )
    assert "DELETE_COMPLETE" not in out and "fn-belts" not in out and "fn-0" not in out
    assert "CREATE_FAILED" not in out and "stack-id" not in out


# ------------------------------------------------------------------ the CD stack commands
DEV_PROFILE = re.compile(r"--profile[ =]tomiyama(?![\w-])")


def _dev_cd_step(number: int) -> str:
    """Step ``number`` of the numbered list of "Criar a stack de CD" (the dev's)."""
    text = cli_tests.README.read_text(encoding="utf-8")
    start = text.index("\n### Criar a stack de CD\n")
    section = text[start : text.index("\n### ", start + 1)]
    begin = section.index(f"\n{number}. ")
    following = section.find(f"\n{number + 1}. ", begin)
    return section[begin : following if following != -1 else len(section)]


def _as_prod(line: str) -> str:
    """The dev line with the prod names of "Dev e prod lado a lado"."""
    return DEV_PROFILE.sub(f"--profile {PROFILE}", line).replace(prod.DEV_CD_STACK, prod.CD_STACK)


def _runbook(markdown: str, swap: Any = None) -> list[tuple[str, ...]]:
    """Each line of the bash blocks (continuations joined) and then each inline ``aws``
    command of the text, after ``swap``. An ``aws`` command becomes its verb and its
    options in any order; any other line (``cd infra``, ``PARAMS_FILE=...``) stays as
    written."""
    lines = []
    for block in re.findall(r"```bash\n(.*?)```", markdown, flags=re.S):
        joined = re.sub(r"\\\n\s*", " ", block)
        lines += [" ".join(line.split()) for line in joined.splitlines() if line.strip()]
    prose = re.sub(r"```.*?```", " ", markdown, flags=re.S)
    lines += [" ".join(span.split()) for span in re.findall(r"`(aws [^`]+)`", prose)]
    found: list[tuple[str, ...]] = []
    for line in map(swap or str, lines):
        if not line.startswith("aws "):
            found.append((line,))
            continue
        tokens = shlex.split(line)
        size = 4 if tokens[2] == "wait" else 3
        rest, options = tokens[size:], []
        while rest:
            name = rest.pop(0)
            value = rest.pop(0) if rest and not rest[0].startswith("--") else ""
            options.append(f"{name} {value}".strip())
        found.append((*tokens[:size], *sorted(options)))
    return found


def test_readme_prod_qa_cd_update_is_step_4_with_the_prod_names() -> None:
    """With the dev parameter file (or the app stack in --stack-name), the change set would
    point the prod CD stack at the app stack tomiyama-dev, with Environment dev and
    localhost, in the prod project; the section-wide test accepts either prod stack name
    and does not read the PARAMS_FILE line. The waiter of an update is the update one (#68)
    and the second describe shows the values (--include-property-values)."""
    markdown = prod._subsection("Atualizar a stack de CD do prod")
    dev = _runbook(_dev_cd_step(4), _as_prod)
    update = _runbook(markdown)
    commands = [line for line in update if line[0] == "aws"]
    in_blocks = _runbook("".join(re.findall(r"```bash\n.*?```", markdown, flags=re.S)))

    assert len(dev) >= 9, dev  # cd, PARAMS_FILE, 3 + 1 + 2 commands, and the delete
    assert update == dev
    assert (f'PARAMS_FILE="$(cygpath -m ~ 2>/dev/null || echo ~)/{prod.CD_STACK}.json"',) in update
    assert {
        option for line in commands for option in line if option.startswith("--stack-name")
    } == {f"--stack-name {prod.CD_STACK}"}
    assert in_blocks[-1][:4] == ("aws", "cloudformation", "wait", "stack-update-complete")
    assert [line for line in commands if "--include-property-values" in line]


def test_readme_prod_qa_bash_lines_carry_no_dev_name() -> None:
    """test_readme_prod_commands_use_the_prod_profile_and_region reads only the aws
    commands; a dev name in an assignment (the parameter file) escapes it."""
    lines = [
        line
        for block in re.findall(r"```(?:bash|json)\n(.*?)```", prod._section(), flags=re.S)
        for line in block.splitlines()
    ]
    dev = re.compile(rf"{prod.DEV_CD_STACK}|{prod.DEV_APP_STACK}(?![\w-])|{DEV_PROFILE.pattern}")

    assert len(lines) >= 60, len(lines)
    assert not [line for line in lines if dev.search(line)]


def test_readme_prod_qa_review_in_progress_is_the_create_change_set_state() -> None:
    """ "Nada além do prod no projeto" lets the app stack be in REVIEW_IN_PROGRESS before
    the first deploy: the reference of CreateChangeSet (in botocore) says a change set of a
    new stack creates it in that state, with no template or resources, until executed."""
    model = botocore.session.get_session().get_service_model("cloudformation")
    text = prod._flat(prod._subsection("Nada além do prod no projeto"))

    assert "The stack will be in the REVIEW_IN_PROGRESS state until you execute the change set" in (
        _doc("cloudformation", "CreateChangeSetInput", "ChangeSetType")
    )
    assert "REVIEW_IN_PROGRESS" in model.shape_for("StackStatus").enum
    assert (
        "a `tomiyama-prod` só se a esteira já rodou: em `REVIEW_IN_PROGRESS`, sem recursos" in text
    )
    assert "/APIReference/API_CreateChangeSet.html" in text
    assert "a `tomiyama-prod` continua em `REVIEW_IN_PROGRESS`" in prod._flat(
        prod._subsection("Primeira execução no prod")
    )


# ------------------------------------------------------------------ the delete of a change set
CD_SUBSECTIONS = [
    ("Criar a stack de CD do prod", "criar"),
    ("Atualizar a stack de CD do prod", "atualizar"),
]


def _block_lines(markdown: str) -> set[int]:
    """Numbers (from 1, as in ``cli_tests._commands``) of the lines inside fenced blocks."""
    lines, inside = set(), False
    for number, line in enumerate(markdown.splitlines(), 1):
        if line.strip().startswith("```"):
            inside = not inside
        elif inside:
            lines.add(number)
    return lines


@pytest.mark.parametrize(("title", "name"), CD_SUBSECTIONS, ids=["criar", "atualizar"])
def test_readme_prod_qa_cd_change_set_is_deleted_only_by_choice(title: str, name: str) -> None:
    """test_readme_prod_waits_for_the_cd_change_set_before_describing_and_executing_it
    leaves the delete-change-set out of the order of #68, as the dev's regression does.
    It is still not a step: it is for a FAILED change set, or one the operator decided not
    to execute, so it comes in the text, after the describe that shows the Status and
    before the execute. In a bash block, pasting the block runs it every time: before the
    create, it fails on a stack that does not exist yet; after the describe, it deletes
    the change set just reviewed, and the execute fails (ChangeSetNotFound)."""
    markdown = prod._subsection(title)
    blocks = _block_lines(markdown)
    commands = [
        (line, tokens)
        for line, tokens in cli_tests._commands(markdown)
        if tokens[1] == "cloudformation"
    ]
    verbs = [tokens[2] for _, tokens in commands]
    deletes = [index for index, verb in enumerate(verbs) if verb == "delete-change-set"]

    assert len(deletes) == 1, deletes
    (index,) = deletes
    line, tokens = commands[index]
    assert line not in blocks, f"{title}: o delete-change-set está num bloco bash"
    assert verbs.index("describe-change-set") < index < verbs.index("execute-change-set"), verbs
    assert prod._option(tokens, "--stack-name") == prod.CD_STACK
    assert prod._option(tokens, "--change-set-name") == name


def test_readme_prod_qa_cd_change_set_delete_reasons_match_botocore() -> None:
    """What "Criar a stack de CD do prod" says of the delete: the waiter fails on FAILED,
    and a change set left on the stack (FAILED, or created and not executed) makes the next
    create-change-set with its name fail with AlreadyExistsException (a change set name is
    unique among those of the stack). Only executing a change set deletes the others."""
    session = botocore.session.get_session()
    model = session.get_service_model("cloudformation")
    waiter = session.get_waiter_model("cloudformation").get_waiter("ChangeSetCreateComplete")
    acceptors = {
        acceptor.expected: acceptor.state
        for acceptor in waiter.acceptors
        if acceptor.matcher == "path"
    }
    create = model.operation_model("CreateChangeSet")
    execute = re.sub(r"<[^>]+>", "", model.operation_model("ExecuteChangeSet").documentation)
    text = prod._flat(prod._subsection("Criar a stack de CD do prod"))

    assert acceptors == {"CREATE_COMPLETE": "success", "FAILED": "failure"}
    assert "AlreadyExistsException" in [shape.name for shape in create.error_shapes]
    assert "must be unique among all change sets that are associated with the specified stack" in (
        _doc("cloudformation", "CreateChangeSetInput", "ChangeSetName")
    )
    assert "CloudFormation deletes all other change sets associated with the stack" in execute
    assert "o `wait change-set-create-complete` sai com erro se o change set terminar `FAILED`" in (
        text
    )
    assert (
        "criado e não executado, ele continua na stack, e o próximo `create-change-set` com o "
        "nome `criar` falha (`AlreadyExistsException`) enquanto ele estiver lá"
    ) in text


def test_readme_prod_qa_cd_create_has_the_connection_check_with_the_prod_names() -> None:
    """ "Criar a stack de CD do prod" says every command of the steps it follows is in it;
    test_133_readme_prod_cd_create_has_every_command_of_step_3 reads step 3 only. The one
    command of "Concluir a conexão no console" (the status of the connection) is there too,
    with the prod names: the dev one, with the dev profile, asks the dev project."""
    text = cli_tests.README.read_text(encoding="utf-8")
    start = text.index("\n### Concluir a conexão no console\n")
    console = text[start : text.index("\n### ", start + 1)]
    created = prod._subsection("Criar a stack de CD do prod")
    arn = re.compile(r"<saída ConnectionArn[^>]*>")
    dev = [line for line in _runbook(arn.sub("<arn>", console), _as_prod) if line[0] == "aws"]

    assert [line[:3] for line in dev] == [("aws", "codeconnections", "get-connection")]
    assert dev[0] in _runbook(arn.sub("<arn>", created))
    assert f"<saída ConnectionArn da {prod.CD_STACK}>" in created
