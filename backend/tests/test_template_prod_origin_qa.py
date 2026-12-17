"""QA coverage of card #130: the text on when the rule ``ProdAllowedOriginWithoutLocalhost``
acts, and the delete block of "CORS e Amplify" in ``backend/README.md``.

``test_template_prod_origin.py`` locks the main sentences. These tests lock what a
mutation run of the QA changed without any test failing: the row of ``AllowedOrigin`` in
the parameter table, the step 2 of "Criar a stack de CD" saying the change set creation
passes, the empty ``ROLLBACK_COMPLETE`` and the untouched ``UPDATE_ROLLBACK_COMPLETE``,
the approver rejecting ``localhost``, the pipeline role without ``DeleteStack`` (checked
against ``infra/cd-pipeline.yaml``), and, in the block, the same region and profile in
every call and the ``\\r`` removed in Git Bash too (it strips only a ``\\r`` followed by
the last line break, so the ``\\r\\n`` cases of the other file test the line only on
Linux). The second round locks the message of the block: a failed read is said to be one,
and a status that was read is named (removing or inverting the empty case kept every test
green, since both messages end in "nada foi apagado").
"""

import fnmatch
import re

import pytest
import test_cd_pipeline_template as cd_tests
import test_template_prod_origin as origin


def _section(title: str) -> str:
    return origin._flat(origin._readme_section(title))


def test_template_prod_origin_qa_readme_table_row_says_the_execution_fails() -> None:
    text = origin.README.read_text(encoding="utf-8")
    (row,) = [line for line in text.splitlines() if line.startswith("| `AllowedOrigin` |")]

    assert "falha, na execução do change set" in row
    assert "criação" not in row and "CreateChangeSet" not in row


def test_template_prod_origin_qa_readme_says_the_change_set_creation_passes() -> None:
    """Step 2 of "Criar a stack de CD" and the tip of "Ver o change set e aprovar"."""
    (step,) = [
        origin._flat(paragraph)
        for paragraph in origin._paragraphs(origin._readme_section("Criar a stack de CD"))
        if "Numa stack de CD do prod" in paragraph
    ]
    (tip,) = [
        origin._flat(paragraph)
        for paragraph in origin._paragraphs(origin._readme_section("Rodar escolhendo o commit"))
        if "confira também o `AllowedOrigin`" in paragraph
    ]

    assert "A criação do change set passa sem aviso." in step
    assert "(ação `ExecuteChangeSet`), depois da aprovação manual" in step
    assert "a criação do change set passa sem aviso" in tip


def test_template_prod_origin_qa_readme_failure_leaves_nothing_changed() -> None:
    section = _section("CORS e Amplify")

    assert "continua na versão anterior, com os mesmos parâmetros, e nenhum recurso" in section
    assert "a stack ficou vazia" in section
    assert "não sobra pool, tabela nem bucket retido" in section


def test_template_prod_origin_qa_readme_approver_rejects_localhost() -> None:
    (check,) = [
        origin._flat(paragraph)
        for paragraph in origin._paragraphs(origin._readme_section("CORS e Amplify"))
        if paragraph.startswith("**Conferir antes de aprovar.**")
    ]

    assert "Se vier `localhost`, rejeite" in check


def test_template_prod_origin_qa_pipeline_role_has_no_delete_stack() -> None:
    """The README sends the operator to delete a ROLLBACK_COMPLETE stack because the
    pipeline role cannot; true only while no statement of the role allows it."""
    assert "O papel do pipeline não tem `DeleteStack`" in _section("CORS e Amplify")

    role = cd_tests._load(origin.CD_TEMPLATE)["Resources"]["PipelineRole"]["Properties"]
    assert not role.get("ManagedPolicyArns")  # a managed policy would escape this check
    allowed = []
    for policy in role["Policies"]:
        for statement in policy["PolicyDocument"]["Statement"]:
            assert "NotAction" not in statement, statement
            if statement["Effect"] != "Allow":
                continue
            actions = statement["Action"]
            allowed += [actions] if isinstance(actions, str) else actions
    assert allowed
    assert not [
        action
        for action in allowed
        if fnmatch.fnmatchcase("cloudformation:deletestack", action.lower())
    ]


PROD_PROFILE = "tomiyama-prod"


@origin.needs_bash
def test_template_prod_origin_qa_block_calls_share_region_and_profile() -> None:
    """The read, the delete and the wait hit the same stack in the same account and
    Region; the Region is the one of the read in "Depois da falha". Card #133: the prod
    lives in an AWS project of its own, so the account is the prod's (profile
    ``tomiyama-prod``); it was the dev profile ``tomiyama`` before."""
    (read,) = re.findall(
        r"`aws cloudformation describe-stacks --stack-name <stack> ([^`]+)`",
        origin._readme_section("CORS e Amplify"),
    )
    region = re.search(r"--region (\S+)", read).group(1)

    calls, _ = origin._run_delete_block(r"ROLLBACK_COMPLETE\n")

    assert len(calls) == 3
    for option, expected in (("--region", region), ("--profile", PROD_PROFILE)):
        assert {call[call.index(option) + 1] for call in calls} == {expected}, option


@origin.needs_bash
@pytest.mark.parametrize(
    ("status", "deleted"),
    [(r"ROLLBACK_COMPLETE\r", True), (r"UPDATE_ROLLBACK_COMPLETE\r", False)],
)
def test_template_prod_origin_qa_block_strips_a_lone_carriage_return(
    status: str, deleted: bool
) -> None:
    calls, out = origin._run_delete_block(status)

    assert any(call[1] == "delete-stack" for call in calls) is deleted
    assert (origin.NOT_DELETED in out) is not deleted


CANNOT_READ = "Não consegui ler o status da stack"


@origin.needs_bash
@pytest.mark.parametrize(
    ("status", "fail"),
    [(r"ROLLBACK_COMPLETE\n", True), ("", False), (r"\n", False), (r"\r\n", False), (r"\r", False)],
)
def test_template_prod_origin_qa_block_says_when_the_read_failed(status: str, fail: bool) -> None:
    """A failed read leaves the error on stderr and nothing (or only a line break) on
    stdout. The block says it could not read the status, not that the stack is in ''."""
    calls, out = origin._run_delete_block(status, fail=fail)

    assert [call[:2] for call in calls] == [["cloudformation", "describe-stacks"]]
    assert f"{CANNOT_READ} {origin.STACK_PLACEHOLDER}" in out
    assert origin.NOT_DELETED in out
    assert "está em" not in out


@origin.needs_bash
@pytest.mark.parametrize(
    "status",
    [
        r"UPDATE_ROLLBACK_COMPLETE\n",
        r"UPDATE_ROLLBACK_COMPLETE\r\n",
        r"UPDATE_ROLLBACK_COMPLETE\r",
        r"None\n",
    ],
)
def test_template_prod_origin_qa_block_names_the_status_it_read(status: str) -> None:
    """A status that was read, even None, is named; the prod on the previous version is
    never reported as a failed read."""
    calls, out = origin._run_delete_block(status)
    read = status.replace(r"\r", "").replace(r"\n", "")

    assert [call[:2] for call in calls] == [["cloudformation", "describe-stacks"]]
    assert f"está em '{read}', não em ROLLBACK_COMPLETE: {origin.NOT_DELETED}" in out
    assert CANNOT_READ not in out
