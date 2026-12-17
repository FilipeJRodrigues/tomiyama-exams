"""O comando de "Pool do Cognito no prod" que o runbook do prod manda rodar não leva perfil
nem região.

Erro observado (qa, 2026-12-17, card #133): em "Primeira execução no prod", item 3, a
falha depois de criar recursos manda seguir "Se o primeiro deploy prod falhar", em "Pool do
Cognito no prod", "no projeto do prod". Esse item manda desligar a proteção do pool órfão com
`aws cognito-idp update-user-pool --user-pool-id <id> --deletion-protection INACTIVE`, sem
`--profile` e sem `--region`. Com o prod num projeto da AWS só dele (perfil
`tomiyama-prod`), o comando copiado como está roda com o perfil e a região padrão da
máquina, e não no projeto do prod. É o mesmo caso dos comandos de "CORS e Amplify", que
passam a trazer `--profile tomiyama-prod` (decisão do master no #133): "Pool do Cognito no
prod" também só serve ao prod.

Esperado: todo comando executável (com opções) do bloco "Pool do Cognito no prod" traz
`--profile tomiyama-prod` e `--region us-east-2`.
Issue: #133
"""

import test_readme_aws_cli_qa as cli_tests

PROFILE = "tomiyama-prod"
REGION = "us-east-2"
START = "**Pool do Cognito no prod.**"
END = "Todas as funções escrevem no log group"


def _option(tokens: list[str], name: str) -> str | None:
    for index, token in enumerate(tokens):
        if token == name and index + 1 < len(tokens):
            return tokens[index + 1]
        if token.startswith(f"{name}="):
            return token.split("=", 1)[1]
    return None


def test_133_readme_prod_pool_commands_use_the_prod_profile() -> None:
    text = cli_tests.README.read_text(encoding="utf-8")
    start = text.index(START)
    block = text[start : text.index(END, start)]
    # Only commands with options are meant to be run; "(`aws cloudformation
    # set-stack-policy`)" only names the operation of a protection not implemented.
    commands = [
        (line, tokens)
        for line, tokens in cli_tests._commands(block)
        if any(token.startswith("--") for token in tokens)
    ]
    problems = [
        f"{' '.join(tokens[:3])}: --profile {_option(tokens, '--profile')}, "
        f"--region {_option(tokens, '--region')}"
        for _, tokens in commands
        if _option(tokens, "--profile") != PROFILE or _option(tokens, "--region") != REGION
    ]

    assert any(tokens[1:3] == ["cognito-idp", "update-user-pool"] for _, tokens in commands)
    assert not problems, "comandos do prod sem o perfil do prod:\n" + "\n".join(problems)
