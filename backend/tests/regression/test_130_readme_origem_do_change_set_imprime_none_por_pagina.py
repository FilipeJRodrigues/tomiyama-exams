"""A conferência do AllowedOrigin antes de aprovar imprime `None` a mais quando o change set
tem mais de uma página.

Erro observado (qa, 2026-12-17, card #130): em "CORS e Amplify", o parágrafo "Conferir
antes de aprovar" do backend/README.md manda rodar
`aws cloudformation describe-change-set --stack-name <stack> --change-set-name
codepipeline-changeset ... --query "Parameters[?ParameterKey=='AllowedOrigin'].ParameterValue"
--output text` e diz "Tem de vir só o domínio do Amplify". O `describe-change-set` é
paginado na AWS CLI (modelo do botocore: chave de resultado `Changes`; `Parameters` é parte
não agregada, só da primeira página). Com `--output text`, a AWS CLI formata cada página
separadamente, e a ajuda do comando avisa: "When using --output text and the --query
argument on a paginated response, the --query argument must extract data from the results
of the following query expressions: Changes". Da segunda página em diante, a consulta não
acha `Parameters` e a CLI imprime `None`. Com a AWS CLI 2.39.1 contra um CloudFormation
falso local, com um change set de duas páginas, o comando do README imprime
`https://main.d1.amplifyapp.com` e depois `None`. O template do app gera 174 recursos depois
das transformações, e cada commit muda o código de todas as funções, então os change sets
do prod são grandes. Quem aprova recebe uma saída diferente da descrita e pode rejeitar um
deploy certo ou passar a ignorar linhas a mais. A origem da primeira página continua
aparecendo, então um `localhost` não some.

Esperado: o comando imprime só o valor do `AllowedOrigin`, com qualquer número de páginas
(por exemplo, com `--no-paginate`, que lê só a primeira página, onde vêm os `Parameters`,
ou com uma saída que a CLI monta inteira antes de aplicar a consulta, como
`--output json`). De modo geral, nenhum comando do README com `--output text` numa
operação paginada consulta fora da chave de resultado sem `--no-paginate`.
Issue: #130

Mudança de especificação (card #133, decisão do responsável de 2026-12-17): o prod fica
num projeto da AWS só dele, com o perfil `tomiyama-prod`, e os comandos de "CORS e
Amplify" passam a usá-lo. O config falso deste teste só tem esse perfil: com o perfil do
dev (`tomiyama`), a AWS CLI não acha o perfil e o comando falha.
"""

import os
import shlex
import shutil
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from urllib.parse import parse_qs

import botocore.session
import jmespath
import pytest
import test_readme_aws_cli_qa as cli_tests
from botocore import xform_name

ORIGIN = "https://main.d1.amplifyapp.com"
NS = "http://cloudformation.amazonaws.com/doc/2010-05-15/"


def _readme_commands() -> list[tuple[int, list[str]]]:
    return [
        (line, tokens)
        for line, tokens in cli_tests._commands(cli_tests.README.read_text(encoding="utf-8"))
        if len(tokens) >= 3 and not cli_tests._is_custom(tokens[1], tokens[2])
    ]


def _first_field(query: str) -> str | None:
    node = jmespath.compile(query).parsed
    while node["type"] in (
        "subexpression",
        "index_expression",
        "projection",
        "filter_projection",
        "flatten",
        "pipe",
    ):
        node = node["children"][0]
    return node.get("value") if node["type"] == "field" else None


def test_130_readme_text_queries_of_paginated_operations_read_the_result_key() -> None:
    """Rule of the AWS CLI help of every paginated operation, checked on the model."""
    session = botocore.session.get_session()
    problems, checked = [], 0
    for line, tokens in _readme_commands():
        if tokens[2] == "wait" or "--query" not in tokens or "--no-paginate" in tokens:
            continue
        if "--output" not in tokens or tokens[tokens.index("--output") + 1] != "text":
            continue
        model = session.get_service_model(tokens[1])
        operation = {xform_name(name, "-"): name for name in model.operation_names}[tokens[2]]
        try:
            paginator = session.get_paginator_model(tokens[1]).get_paginator(operation)
        except ValueError:
            continue
        keys = paginator["result_key"]
        keys = keys if isinstance(keys, list) else [keys]
        query = tokens[tokens.index("--query") + 1]
        checked += 1
        if _first_field(query) not in keys:
            problems.append(
                f"linha {line} ({tokens[1]} {tokens[2]}): --query {query} não parte de {keys}; "
                "com --output text, cada página depois da primeira imprime None"
            )

    assert checked >= 5, checked  # the reader still finds the text queries of the runbook
    assert not problems, "\n".join(problems)


# ------------------------------------------------------------------ the real AWS CLI
AWS = shutil.which("aws")


class _FakeCloudFormation(BaseHTTPRequestHandler):
    """DescribeChangeSet in two pages; Parameters on both, as a full description."""

    def log_message(self, *args: object) -> None:
        pass

    def do_POST(self) -> None:
        form = parse_qs(self.rfile.read(int(self.headers["Content-Length"])).decode())
        page = form.get("NextToken", ["1"])[0]
        body = (
            "<ChangeSetName>codepipeline-changeset</ChangeSetName>"
            "<StackName>tomiyama-prod</StackName><Parameters>"
            "<member><ParameterKey>Environment</ParameterKey>"
            "<ParameterValue>prod</ParameterValue></member>"
            "<member><ParameterKey>AllowedOrigin</ParameterKey>"
            f"<ParameterValue>{ORIGIN}</ParameterValue></member></Parameters>"
            "<Changes><member><Type>Resource</Type><ResourceChange><Action>Add</Action>"
            f"<LogicalResourceId>Topic{page}</LogicalResourceId>"
            "<ResourceType>AWS::SNS::Topic</ResourceType></ResourceChange></member></Changes>"
            "<Status>CREATE_COMPLETE</Status><ExecutionStatus>AVAILABLE</ExecutionStatus>"
            + ("<NextToken>2</NextToken>" if page == "1" else "")
        )
        data = (
            f'<DescribeChangeSetResponse xmlns="{NS}"><DescribeChangeSetResult>{body}'
            "</DescribeChangeSetResult><ResponseMetadata><RequestId>r</RequestId>"
            "</ResponseMetadata></DescribeChangeSetResponse>"
        ).encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/xml")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


@pytest.mark.skipif(AWS is None, reason="sem a AWS CLI")
def test_130_readme_origin_read_prints_only_the_origin_with_two_pages(tmp_path: Path) -> None:
    """Runs the README command with the real AWS CLI against a local fake endpoint
    (--endpoint-url, --no-sign-request, empty config): nothing goes to the AWS."""
    section = cli_tests.README.read_text(encoding="utf-8").split("\n### CORS e Amplify\n", 1)[1]
    (command,) = [
        tokens
        for _, tokens in cli_tests._commands(section.split("\n### ", 1)[0])
        if tokens[1:3] == ["cloudformation", "describe-change-set"]
        and "codepipeline-changeset" in tokens
        and any("AllowedOrigin" in token for token in tokens)
    ]
    config = tmp_path / "config"
    config.write_text("[profile tomiyama-prod]\nregion = us-east-2\n", encoding="utf-8")
    (tmp_path / "credentials").write_text("", encoding="utf-8")
    env = {k: v for k, v in os.environ.items() if not k.startswith("AWS_")}
    env.update(
        AWS_CONFIG_FILE=str(config),
        AWS_SHARED_CREDENTIALS_FILE=str(tmp_path / "credentials"),
        AWS_PAGER="",
        AWS_EC2_METADATA_DISABLED="true",
    )
    server = HTTPServer(("127.0.0.1", 0), _FakeCloudFormation)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        args = [token.replace("<stack>", "tomiyama-prod") for token in command[1:]]
        endpoint = f"http://127.0.0.1:{server.server_address[1]}"
        done = subprocess.run(
            [AWS, *args, "--endpoint-url", endpoint, "--no-sign-request"],
            capture_output=True,
            env=env,
            timeout=60,
            check=False,
        )
    finally:
        server.shutdown()
        server.server_close()
    out = done.stdout.decode(errors="replace").replace("\r", "")

    assert done.returncode == 0, done.stderr.decode(errors="replace")
    assert ORIGIN in out, out
    assert "None" not in out.split(), (
        f"o comando do README ({shlex.join(command)}) imprimiu:\n{out}"
    )
