"""Criar a stack de CD do prod não traz o comando que apaga o change set `criar`.

Erro observado (qa, 2026-12-17, card #133, segunda rodada): a correção trocou "com as
trocas" por "Os comandos abaixo já vêm com eles" em "Criar a stack de CD do prod", e a
subseção diz que os comandos são "Os do passo 3 de 'Criar a stack de CD', com os nomes do
prod (as explicações estão lá)". O passo 3 do dev tem um comando a mais, no texto: com o
change set `FAILED`, ou `CREATE_COMPLETE` mas que o operador decidiu não executar (um
`AllowedOrigin` errado no arquivo, por exemplo), ele tem de ser apagado antes de outro
`create-change-set` com o mesmo nome, que senão falha com `AlreadyExistsException`. Esse
comando só existe com os nomes do dev:
`aws cloudformation delete-change-set --stack-name tomiyama-cd-dev --change-set-name criar
--region us-east-2 --profile tomiyama`. Copiado como está, ele roda no projeto do dev, na
`tomiyama-cd-dev`, e o change set do prod continua lá. "Atualizar a stack de CD do prod"
já traz o `delete-change-set` com os nomes do prod; "Criar a stack de CD do prod", não.

Esperado: todo comando do passo 3 de "Criar a stack de CD", com os nomes do prod (perfil
`tomiyama-prod`, stack `tomiyama-cd-prod`, arquivo `tomiyama-cd-prod.json`), está em
"Criar a stack de CD do prod", inclusive o `delete-change-set` do `criar`. A ordem das
opções não importa.

Atenção na correção: `test_readme_prod_waits_for_the_cd_change_set_before_describing_and_
executing_it`, em `tests/test_readme_prod_deploy.py`, lê todo comando `cloudformation` da
subseção, inclusive os do texto, e exige a sequência exata create, wait, describe, execute,
wait: um `delete-change-set` em qualquer ponto da subseção o quebra. A regressão do dev
(`test_68_readme_stack_cd_change_set_sem_esperar_criacao.py`) aceita outros comandos entre a
criação e a execução. Ajustar aquele teste para ignorar o `delete-change-set` mantém a ordem
do #68 e precisa do ok do master (o qa não muda teste que não é dele).
Issue: #133
"""

import test_readme_prod_deploy as prod
import test_readme_prod_deploy_qa as qa


def test_133_readme_prod_cd_create_has_every_command_of_step_3() -> None:
    dev = qa._runbook(qa._dev_cd_step(3), qa._as_prod)
    created = qa._runbook(prod._subsection("Criar a stack de CD do prod"))
    missing = [" ".join(line) for line in dev if line not in created]

    # cd infra, PARAMS_FILE, create, wait, describe, execute, wait and the delete.
    assert len(dev) >= 8, dev
    assert any(line[:3] == ("aws", "cloudformation", "delete-change-set") for line in dev)
    assert not missing, (
        'comandos do passo 3 de "Criar a stack de CD" que "Criar a stack de CD do prod" não '
        "traz com os nomes do prod:\n" + "\n".join(missing)
    )
