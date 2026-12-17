"""Os comandos de "CORS e Amplify", que só servem ao prod, usam o perfil do dev.

Erro observado (qa, 2026-12-17, card #133): o prod passou a ficar num projeto da AWS só
dele, com o perfil `tomiyama-prod` na CLI (decisão do responsável de 2026-12-17). Em
"CORS e Amplify", os comandos que só servem ao prod continuam com `--profile tomiyama`, o
perfil do dev: o `describe-stack-events` de "Quando a regra age", o `describe-change-set`
de "Conferir antes de aprovar", o `describe-stacks` de "Depois da falha" e as três
chamadas do bloco de exclusão. O parágrafo "Perfil da CLI no prod" pede para trocar o
perfil à mão em cada um, e "Primeira execução no prod" repete o pedido ("com o perfil
trocado pelo `tomiyama-prod` nas três chamadas"). Quem copia o comando como está consulta
o projeto do dev.

Esperado (decisão do master, 2026-12-17): todo comando de "CORS e Amplify" traz
`--profile tomiyama-prod` e `--region us-east-2`, e nenhum texto manda trocar o perfil
desses comandos (o parágrafo "Perfil da CLI no prod" sai ou vira uma frase curta, sem
pedir a troca).
Issue: #133
"""

import re

import test_readme_aws_cli_qa as cli_tests

PROFILE = "tomiyama-prod"
REGION = "us-east-2"


def _subsection(title: str) -> str:
    text = cli_tests.README.read_text(encoding="utf-8")
    start = text.index(f"\n### {title}\n")
    end = text.find("\n### ", start + 1)
    return text[start : end if end != -1 else len(text)]


def _option(tokens: list[str], name: str) -> str | None:
    for index, token in enumerate(tokens):
        if token == name and index + 1 < len(tokens):
            return tokens[index + 1]
        if token.startswith(f"{name}="):
            return token.split("=", 1)[1]
    return None


def _sentences(text: str) -> list[str]:
    return re.split(r"(?<=[.;])\s", " ".join(text.split()))


def test_133_readme_cors_commands_use_the_prod_profile() -> None:
    """Every command of "CORS e Amplify" serves only the prod: the rule acts only with
    Environment prod, and the prod is deployed only by its own CD stack."""
    commands = cli_tests._commands(_subsection("CORS e Amplify"))
    problems = [
        f"linha {line} da seção: {' '.join(tokens[:3])} com --profile "
        f"{_option(tokens, '--profile')} e --region {_option(tokens, '--region')}"
        for line, tokens in commands
        if _option(tokens, "--profile") != PROFILE or _option(tokens, "--region") != REGION
    ]

    # Quando a regra age, Conferir antes de aprovar, Depois da falha and the block (3).
    assert len(commands) >= 6, commands
    assert not problems, "comandos do prod com outro perfil ou região:\n" + "\n".join(problems)


def test_133_readme_never_asks_to_swap_the_profile_of_the_cors_commands() -> None:
    """With the prod profile already in the commands, a sentence that asks the reader to
    swap it is wrong, and a reader who skips it is not at risk any more."""
    swap = re.compile(r"\btroqu\w*\b[^.;]*\bperfil\b|\bperfil\b[^.;]*\btrocad", re.I)
    found = [
        f"{title}: {sentence}"
        for title in ("CORS e Amplify", "Primeira execução no prod")
        for sentence in _sentences(_subsection(title))
        if swap.search(sentence)
    ]

    assert not found, "o texto ainda manda trocar o perfil:\n" + "\n".join(found)
