# Backend — exames de graduação de Judô

Python 3.12 em AWS Lambda, DynamoDB (provisionado no dev, on-demand no prod), S3 (imagens, privado), Cognito e API Gateway (HTTP API).
A infraestrutura fica em [`../infra/template.yaml`](../infra/template.yaml) (AWS SAM), e a esteira de deploy em [`../infra/cd-pipeline.yaml`](../infra/cd-pipeline.yaml) (veja "Deploy pela esteira (CodePipeline)").

## Estrutura

```
src/
├── handlers/    # uma função Lambda por rota, as funções em segundo plano + utilitários HTTP
├── domain/      # regras de negócio puras (RN001–RN020), sem acesso à AWS
└── repository/  # acesso ao DynamoDB, ao S3 (imagens), (leitura) ao Cognito e o disparo das funções em segundo plano (Lambda)
tests/           # pytest + moto; testes de regra nomeados test_rnXXX_*
```

## Testes

```bash
cd backend
uv sync --python 3.12
uv run pytest
```

Os testes de aceitação ficam em `tests/acceptance/` e rodam junto com os demais no `uv run pytest`; os de regressão ficam em `tests/regression/`. Os de aceitação passam só pelas rotas HTTP, com a carga inicial real (faixas do § 4 e itens do Apêndice A), usuários do Cognito simulado e relógio fixo:

- `test_flow_section9.py`: o fluxo completo do § 9 dos requisitos até a aprovação e a lista do dia sem leituras por aluno do § 8;
- por regra de negócio (`test_rnXXX_*`), o caso que cumpre e o caso que viola cada uma: `test_acceptance_rn001_rn004.py` (elegibilidade), `test_acceptance_rn005_rn010.py` (exame, com a RN008a) e `test_acceptance_rn012_rn018.py` (cadastros e configurações). A RN011 (certificado em PDF) ainda não tem teste de aceitação (card #98);
- `acceptance_support.py`: os auxiliares comuns (relógio, carga inicial, usuários e atalhos das rotas). Não é um `conftest.py` porque a pasta não tem `__init__.py`, e um segundo `conftest` esconderia o de `tests/`. Pelo mesmo motivo, nenhum arquivo de teste daqui pode repetir o nome de um arquivo de `tests/` ou de `tests/regression/`.

## Deploy

Precisa do [AWS SAM CLI](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/install-sam-cli.html). Os comandos rodam dentro de `infra/`. O prod fica num projeto da AWS só dele e só recebe deploy pela esteira (veja "Deploy do prod"): o `sam deploy` desta seção é só do dev.

### Parâmetros do template

| Parâmetro | Padrão | Uso |
| --- | --- | --- |
| `AdminEmail` | (obrigatório) | Primeiro examinador; recebe a senha temporária e os alertas do Budgets. |
| `AllowedOrigin` | `http://localhost:5173` | Lista de origens liberadas no CORS, separadas por vírgula. No prod, o template recusa `http://localhost` (sem porta, `:5173` e `:4173`), e por isso um deploy do prod que fique com o padrão falha, na execução do change set; veja "CORS e Amplify" abaixo. |
| `BudgetLimitUsd` | `1` | Limite mensal (US$) do alerta do AWS Budgets: e-mail ao passar de 80% do real e de 100% da previsão. |
| `EmailDomain` | (vazio) | Só no prod: domínio próprio, já verificado no Amazon SES, de onde saem os e-mails do Cognito (código do cadastro, recuperação de senha e senha temporária). Vazio, vale o envio padrão do Cognito. No dev o valor é ignorado. Veja "E-mails do prod pelo Amazon SES" (card #246). |
| `Environment` | `dev` | `dev` ou `prod`; veja a tabela abaixo. |
| `FunctionPermissionsBoundary` | (vazio) | ARN do limite de permissões (permissions boundary) dos papéis das funções. A esteira passa o da stack de CD; vazio, os papéis ficam sem limite, como num deploy manual sem a esteira. Veja "Limite de permissões dos papéis das funções" (card #179). |

| | `dev` | `prod` |
| --- | --- | --- |
| DynamoDB | `PROVISIONED`, 24 RCU e 24 WCU somando as 7 tabelas e os 3 GSIs (free tier permanente: até 25/25; sobra 1 de cada desde a etapa 3c do #144), sem auto scaling | `PAY_PER_REQUEST` |
| PITR | desligado | ligado |
| Retenção dos logs das funções | 7 dias | 30 dias |
| Tabelas e bucket de imagens ao apagar a stack | apagados (o bucket precisa estar vazio) | mantidos |
| Pool do Cognito (contas, grupos e vínculos) ao apagar a stack | apagado | mantido, com proteção contra exclusão |

**Atenção no dev:** apagar a stack dev (ou o rollback de um primeiro deploy que falhou) apaga as tabelas e os dados de teste. Se sobrar tabela de um deploy antigo (de antes desta regra, por exemplo), apague-a antes de reimplantar: ela continua provisionada e ocupa parte dos 25 RCU/WCU do free tier. No prod as tabelas ficam quando a stack é apagada (`DeletionPolicy` `RetainExceptOnCreate`) ou quando um update as substitui (`UpdateReplacePolicy` `Retain`). A exceção é o rollback da operação que criou a tabela: pela [documentação do `DeletionPolicy`](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-attribute-deletionpolicy.html), o CloudFormation apaga o recurso recém-criado. Isso vale para o primeiro deploy e também para uma tabela nova criada num update posterior que falhe; as tabelas que já existiam ficam. O template usa a transform `AWS::LanguageExtensions` para escolher a política pelo ambiente, por isso o deploy pede `CAPABILITY_AUTO_EXPAND`.

As capacidades de cada tabela e GSI ficam no mapping `DevCapacity` do template; `tests/test_template.py` falha se a soma passar de 25. Cada marcação de item (RN006) é uma transação que custa 2 WCU em `Exams`, em `Events` e em `Answers` (e mais 2 em `Requirements` na primeira marcação do item; o único GSI de `Requirements`, o `by_profile_belt`, não projeta `answer_count`, então nenhuma marcação escreve em GSI); com 3 WCU em `Answers`, `Exams` e `Events`, as escritas aguentam em média 1,5 marcação por segundo somando todos os examinadores (como antes do #144; entre a etapa 1 e a 3c, com 2 WCU em `Answers`, era 1), e a leitura consistente das marcações em `Answers` limita antes disso nos exames longos (cerca de 1,2 por segundo na faixa mediana e 0,6 na Marrom; veja "Conta de capacidade no dev"), com folga para picos curtos (burst do DynamoDB). **Capacidade no #144:** na etapa 1, o GSI novo `by_profile_belt` recebeu 4 WCU e 1 RCU, tirados de `Students` e `StudentsByOwner` (2 → 1 WCU cada), de `Answers` (3 → 2 WCU), da unidade de folga e de `Belts` (3 → 2 RCU); na etapa 3a, a ficha do exame, o resumo de cada marcação, as listas de requisitos e a cópia de perfis passaram a ler o `by_profile_belt`, e a RCU do `by_belt` passou para ele (`by_belt` 5 → 1 RCU, `by_profile_belt` 1 → 5). **Desde a etapa 3c**, o `by_belt` não existe mais (veja "Ordem de deploy da etapa 3c"): `Students` e `StudentsByOwner` (1 → 2 WCU cada) e `Answers` (2 → 3 WCU) recebem de volta as WCU que tinham emprestado, e a 4ª WCU e a 1 RCU do `by_belt` ficam de folga (24 RCU e 24 WCU no total, uma unidade de folga em cada, como antes da etapa 1). Com 2 WCU, `Students` volta a aguentar em média uma presença ou decisão por segundo (cada transação custa 2 WCU no aluno), e os picos (as presenças no começo do dia) usam o burst. O free tier vale para a conta inteira na região: outra stack provisionada na mesma conta e região soma no mesmo limite.

**Bucket de imagens no dev.** O CloudFormation só apaga bucket vazio. Se houver logos ou assinaturas carregados, esvazie o bucket antes de apagar a stack dev (`aws s3 rm s3://<bucket> --recursive`; o nome está no recurso `ImagesBucket` da stack); senão a exclusão fica em `DELETE_FAILED` só nesse recurso e pode ser repetida depois de esvaziar. No prod o bucket segue as tabelas: fica quando a stack é apagada, e só o rollback da operação que o criou o apaga (`RetainExceptOnCreate`), quando ainda está vazio.

**Pool do Cognito no prod.** Os alunos guardam o `sub` do responsável em `owner_id` (RN013): um pool novo traz contas com outros `sub` e quebra o vínculo de cada responsável com os próprios alunos. Por isso, no prod, o `UserPool` e o que guarda dados dentro dele (os grupos `admin`, `master` e `responsavel`, o examinador inicial e os vínculos dele com `admin` e `master`) têm `DeletionPolicy` e `UpdateReplacePolicy` `Retain`. O `UserPoolClient` não guarda dados e segue a stack nos dois ambientes; um client novo só muda o `UserPoolClientId` da configuração do front e pede novo login. No dev nada muda: tudo é apagado com a stack.

- **Proteção contra exclusão.** No prod o pool tem `DeletionProtection: ACTIVE`: nem o Console nem a CLI apagam o pool enquanto ela estiver ligada.
- **`Retain` não impede substituição.** Mudar uma propriedade que o Cognito não altera num pool existente faz o update falhar, sem criar outro pool. A troca de pool acontece se o id lógico (`UserPool`) ou o tipo do recurso mudar, ou se a AWS passar a tratar alguma propriedade como fixa: o CloudFormation cria outro pool e passa a stack (e o front, pelos `Outputs`) para ele; o antigo fica retido, mas sem uso. Antes de aprovar um deploy no prod (só pela esteira; veja "Deploy do prod"), confira no change set se o `UserPool` aparece com `Replacement` `True` (ou `Conditional`); se aparecer, rejeite. Uma proteção a mais, não implementada, é uma stack policy no prod que negue `Update:Replace` no recurso `UserPool` (`aws cloudformation set-stack-policy`).
- **Se o primeiro deploy prod falhar** depois de criar recursos, o esperado é que sobre só o pool (com `DeletionProtection` ligada) e o que está dentro dele: os grupos, o examinador inicial, que já recebeu a senha temporária, e os vínculos. O rollback respeita o `Retain` deles. O pool ficou fora do `RetainExceptOnCreate` das tabelas e do bucket porque o Cognito recusa apagar um pool com a proteção ligada, e o rollback deve parar em `ROLLBACK_FAILED` se tentar (é uma dedução, não foi visto). Antes de apagar o pool, uma tabela, o bucket ou a stack, faça a conferência de origem do item 3 de "Primeira execução no prod": só é deste deploy o pool cujo id, ou a tabela e o bucket cujo nome, está nos eventos da `tomiyama-prod`. O que não estiver pode ser de uma stack prod anterior, com dados: não apague, pare e fale com o responsável. Com a origem confirmada, e antes de tentar de novo, desligue a proteção (`aws cognito-idp update-user-pool --user-pool-id <id> --deletion-protection INACTIVE --region us-east-2 --profile tomiyama-prod`) e apague o pool órfão deste deploy. As tabelas e o bucket recém-criados devem sair no próprio rollback. Isso foi visto na AWS numa stack descartável, que não era a do app (veja "O que a prova de 2026-12-25 mostrou", no mesmo item 3): confira à mão, como lá, e apague antes do novo deploy só o que tiver sobrado deste.
- **Não troque o `AdminEmail` no prod depois do primeiro deploy.** O `Username` e os `UserAttributes` do `FirstAdminUser`, e o `Username` dos vínculos, só são definidos na criação: trocar o `AdminEmail` substitui esses três recursos, e com `Retain` o examinador antigo continua no pool e nos grupos. No prod, examinadores e masters se gerenciam pelo Console ou pela CLI.
- **Se a stack prod for apagada,** o pool fica órfão: o gatilho PostConfirmation aponta para uma função que deixou de existir, e novos cadastros falham na confirmação. Para voltar, importe na stack nova (resource import) o pool, os grupos, o examinador inicial e os vínculos, em vez de criá-los de novo.

Todas as funções escrevem no log group `/aws/lambda/<stack>`, um stream por função.

### CORS e Amplify

`AllowedOrigin` é uma lista (`CommaDelimitedList`): as origens vão separadas por vírgula, sem espaço, e cada uma é `esquema://host[:porta]`, **sem barra no fim** e sem caminho (o navegador compara a origem exata). O template recusa `*`, `http://` fora de `http://localhost` e letras maiúsculas (`AllowedPattern`, conferido em cada item): a API aceita o cabeçalho `Authorization`, e `*` deixaria qualquer site chamá-la com um token.

- **dev:** o front local e o do Amplify, `AllowedOrigin="http://localhost:5173,https://main.<appid>.amplifyapp.com"`;
- **prod:** só o domínio do Amplify, `AllowedOrigin=https://prod.<appid>.amplifyapp.com`.

O começo do domínio é o nome da branch que o app publica: `main` no dev e `prod` no prod (veja "Ordem com o front do prod"). O `<appid>` aparece no console do Amplify depois de criar o app. Na linha de comando, acrescente o par ao `--parameter-overrides`; no `samconfig.toml`, veja a linha comentada em `infra/samconfig.example.toml` (as aspas internas vão escapadas, `\"`). Sem o parâmetro, vale só `http://localhost:5173` (no prod, o deploy falha; veja abaixo); numa stack que já existe, o `sam deploy` reaproveita o valor anterior.

**No prod, nada de `localhost` (card #130).** Com `Environment` `prod`, a regra `ProdAllowedOriginWithoutLocalhost` do template (seção `Rules`) barra o deploy se a lista tiver alguma destas origens, sozinha ou junto do domínio do Amplify:

- `http://localhost`, sem porta;
- `http://localhost:5173`, o `npm run dev` do front (porta fixa no `frontend/vite.config.ts`);
- `http://localhost:4173`, o `npm run preview` (porta padrão do Vite).

Como o padrão do parâmetro é `http://localhost:5173`, **um deploy do prod sem o `AllowedOrigin` falha**, de propósito: passe só o domínio do Amplify. As regras do CloudFormation comparam o item inteiro, sem prefixo nem expressão regular, então outra porta de `localhost` ainda passa; confira a lista antes do deploy do prod. No dev nada muda.

**Perfil da CLI no prod.** Os comandos abaixo servem só ao prod e já trazem o perfil dele, `tomiyama-prod`, e a região us-east-2: o prod fica num projeto da AWS só dele (veja "Deploy do prod").

**Quando a regra age.** O CloudFormation avalia as regras ao executar o change set, e não ao criá-lo (provas na AWS, card #130). O change set é criado normalmente (`CREATE_COMPLETE`), e a execução falha antes de criar ou mudar qualquer recurso. O motivo fica nos eventos da stack: "Parameter validation failed: assertion error: No prod, o AllowedOrigin não pode ter http://localhost…". No `sam deploy`, o erro aparece na execução, depois de o change set ser criado (e confirmado, com `confirm_changeset`). Na esteira, a ação `CreateChangeSet` passa, e a aprovação manual acontece. Quem falha é a ação `ExecuteChangeSet`, depois da aprovação. Para ler os eventos pela CLI: `aws cloudformation describe-stack-events --stack-name <stack> --region us-east-2 --profile tomiyama-prod --output table --query "StackEvents[?ResourceStatusReason && (ResourceStatus=='CREATE_FAILED' || ResourceType=='AWS::CloudFormation::Stack')].[Timestamp,LogicalResourceId,ResourceStatus,ResourceStatusReason]"`. É o comando do item 3 de "Primeira execução no prod", que explica o filtro. As linhas mais novas vêm em cima; numa stack que já existia, as de deploys anteriores também aparecem, então confira o `Timestamp`.

**Conferir antes de aprovar.** Como a regra só age depois da aprovação, confira o `AllowedOrigin` nos parâmetros do change set antes de aprovar uma execução do prod: na página do change set, no console, ou com `aws cloudformation describe-change-set --stack-name <stack> --change-set-name codepipeline-changeset --region us-east-2 --profile tomiyama-prod --no-paginate --query "Parameters[?ParameterKey=='AllowedOrigin'].ParameterValue" --output text`. Tem de vir só o domínio do Amplify. O `--no-paginate` faz uma chamada só, e os `Parameters` vêm inteiros nela. Sem ele, num change set grande, como os do app (cada commit muda o código de todas as funções), a AWS CLI pede as mudanças em várias páginas e, com `--output text`, escreve cada página à parte, só com os `Parameters` na primeira: cada página seguinte imprimiria `None` depois da origem. Se vier `localhost`, rejeite e corrija o `AllowedOrigin` da stack de CD do prod (veja "Atualizar a stack de CD do prod").

**Depois da falha.** O que fazer depende do status em que a stack do app ficou (`aws cloudformation describe-stacks --stack-name <stack> --region us-east-2 --profile tomiyama-prod --query "Stacks[0].StackStatus" --output text`):

- **`UPDATE_ROLLBACK_COMPLETE`, numa atualização de uma stack que já existia:** a stack continua na versão anterior, com os mesmos parâmetros, e nenhum recurso foi mexido. Basta corrigir o `AllowedOrigin` no arquivo de parâmetros da stack de CD do prod, aplicá-lo com o change set `atualizar` (veja "Atualizar a stack de CD do prod") e rodar a esteira de novo.
- **`ROLLBACK_COMPLETE`, no primeiro deploy (a stack ainda não existia):** o motivo da falha, nos eventos da stack, decide o que fazer. **Se a falha foi depois de criar recursos (um recurso em `CREATE_FAILED` nos eventos), não apague a stack ainda: faça antes a conferência de origem do item 3 de "Primeira execução no prod", que lê os eventos da stack, e siga aquele item.** Se a falha foi pela regra do `localhost` ("Parameter validation failed: assertion error" nos eventos), a stack ficou vazia: a regra falha antes de criar qualquer recurso, então não sobra pool, tabela nem bucket retido, e você pode apagá-la direto, pelo bloco abaixo. **Com qualquer outro motivo, ou na dúvida, faça a conferência de origem antes de apagar a stack.** Se a falha foi pela regra, corrija depois o `AllowedOrigin` como no item anterior e rode de novo. Em todos os casos, a stack precisa ser apagada antes de rodar de novo, porque nesse status ela não aceita change set novo (`Stack ... is in ROLLBACK_COMPLETE state and can not be updated`). O papel do pipeline não tem `DeleteStack`: quem apaga é o operador, com a própria credencial.

**Atenção: só apague a stack se o status for `ROLLBACK_COMPLETE`, o do primeiro deploy que falhou. Nunca apague uma stack em `UPDATE_ROLLBACK_COMPLETE`**: ela é o prod no ar, com os dados. Apagá-la tira a API do ar e deixa as tabelas, o bucket de imagens e o pool do Cognito retidos, fora de qualquer stack (veja "Se a stack prod for apagada", em "Pool do Cognito no prod"). `UPDATE_ROLLBACK_FAILED` também é o prod com os dados: nunca apague a stack nesse status. A única exceção ao `ROLLBACK_COMPLETE` é o `ROLLBACK_FAILED` (sem `UPDATE_`), também de um primeiro deploy que falhou: ele não passa por este bloco, siga o item 3 de "Primeira execução no prod". Se a falha foi depois de criar recursos, faça a conferência de origem desse mesmo item antes de apagar a stack, como avisa o item `ROLLBACK_COMPLETE` acima. O bloco lê o status e só apaga com `ROLLBACK_COMPLETE`; com qualquer outro, ou se a leitura falhar, não apaga nada e diz por quê. Troque `<stack do app no prod>` pelo nome da stack. A linha que tira o `\r` garante a comparação mesmo que a saída da AWS CLI do Windows traga `\r\n` (veja o passo 3 de "Implantar o limite de permissões").

```bash
STACK="<stack do app no prod>"
STATUS=$(
  aws cloudformation describe-stacks --stack-name "$STACK" --region us-east-2 --profile tomiyama-prod \
    --query "Stacks[0].StackStatus" --output text
)
STATUS=${STATUS//$'\r'/}
if [ "$STATUS" = "ROLLBACK_COMPLETE" ]; then
  aws cloudformation delete-stack --stack-name "$STACK" --region us-east-2 --profile tomiyama-prod
  aws cloudformation wait stack-delete-complete --stack-name "$STACK" --region us-east-2 --profile tomiyama-prod
elif [ -z "$STATUS" ]; then
  echo "Não consegui ler o status da stack $STACK (o erro da AWS CLI está acima): nada foi apagado."
else
  echo "A stack $STACK está em '$STATUS', não em ROLLBACK_COMPLETE: nada foi apagado."
fi
```

### Deploy do dev

```bash
cd infra
sam build
sam deploy --stack-name tomiyama-dev --region us-east-2 --profile tomiyama \
  --capabilities CAPABILITY_IAM CAPABILITY_AUTO_EXPAND --resolve-s3 --s3-prefix tomiyama-dev \
  --parameter-overrides Environment=dev AdminEmail=voce@example.com
```

O `--s3-prefix tomiyama-dev` grava o código das funções no prefixo `tomiyama-dev/` do bucket gerenciado do SAM CLI. Depois do primeiro deploy pela esteira, a stack guarda o papel de execução dela, que só lê o código nesse prefixo; sem ele, o deploy falha com AccessDenied e a stack volta (veja "Papel guardado na stack e o `sam deploy` manual").

Ou, com o arquivo de configuração: copie `infra/samconfig.example.toml` para `infra/samconfig.toml` (ignorado pelo git), troque o `AdminEmail` e rode `sam build --config-env dev` e `sam deploy --config-env dev`. Não versione e-mail real.

No primeiro deploy:

- o examinador inicial (`AdminEmail`) recebe uma senha temporária por e-mail;
- as faixas (§ 4 dos requisitos) e os 692 itens do Apêndice A são carregados pelo recurso `InitialData`. A carga é idempotente e não sobrescreve edições. Os itens só entram uma vez: um item apagado na tela não volta no próximo deploy.

**Carga inicial no dev.** Com 4 WCU em `Requirements` e no GSI `by_profile_belt`, os 692 itens levam cerca de 3 minutos (cada gravação ocupa 1 WCU na tabela e 1 no GSI). Gravações barradas por falta de capacidade ou por uma transação em curso no mesmo item (`TransactionConflictException`) são repetidas com backoff exponencial. A `SeedFunction` tem timeout de 900 s; a carga para 60 s antes disso e responde `FAILED` ao CloudFormation com o motivo, para a stack não ficar travada. Se a função cair sem responder, o CloudFormation desiste depois de 960 s (`ServiceTimeout`).

**Migração para o perfil principal (#144).** Depois da carga, o mesmo recurso põe no perfil principal os requisitos gravados antes dos perfis: cada item sem `profile_id` recebe `profile_id = "main"` e `profile_belt = "main#<belt_id>"` num `UpdateItem` que só grava esses dois atributos e só se o item ainda existir sem perfil e na faixa lida na varredura. O resto do item (inclusive `answer_count`), os exames e as respostas não mudam; um item excluído no meio do caminho não volta. Um item que mudou de faixa entre a varredura e a gravação (código antigo ainda rodando durante o deploy) é pulado, para `profile_belt` nunca apontar para a faixa errada: ele continua sem perfil, vale como do principal na leitura (caminho de proteção do principal, veja abaixo) e recebe o perfil na migração v2, logo em seguida (ou na próxima edição). Ao terminar, grava o marcador `migration:requirements:main-profile:v1` em `Settings` (lido com `ConsistentRead`), e os deploys seguintes não refazem nada. A migração lê a tabela em páginas de 100 itens e repete com backoff as páginas e gravações barradas por capacidade e as gravações que encontram uma marcação em curso no mesmo item (`TransactionConflictException`: a marcação, RN006, inclui o requisito na transação, e o conflito dura só o tempo dela; o botocore não repete esse erro), com o mesmo prazo da carga (para 60 s antes do timeout e responde `FAILED`); o deploy seguinte retoma só o que faltou. Ela roda no próximo deploy de uma stack existente porque o `SeedVersion` do `InitialData` passou para `"3"`. **Custo no dev:** cada um dos 692 itens custa 1 WCU na tabela e 1 no `by_profile_belt` (o item entra no índice), cerca de 1.384 WCU no total (até a etapa 3c, mais 1 no `by_belt`, que projetava tudo: cerca de 2.076); com 4 WCU em cada um, leva cerca de 3 minutos. A leitura (`Scan` em 7 páginas de 100 itens, leitura eventual; a `ProjectionExpression` não reduz o custo, que conta o item inteiro) custa cerca de 18 RCU numa stack anterior aos perfis (itens de cerca de 180 bytes, ainda sem `profile_id` e `profile_belt`: cerca de 2,5 RCU por página) e cerca de 23 RCU com os itens já no principal (cerca de 250 bytes; veja "Custo do caminho de proteção"). Numa stack nova os itens da carga já nascem no perfil principal: a migração lê a tabela, não muda nenhum item e grava o marcador.

**Migração de conferência v2 (#144, etapa 3a).** Logo depois, o mesmo recurso confere todos os requisitos mais uma vez e corrige (a) item ainda sem `profile_id` (vai para o principal) e (b) item cujo `profile_belt` falta ou não é `<profile_id>#<belt_id>` da faixa atual: item movido de faixa por código anterior aos perfis (na janela de um deploy ou depois de um rollback) ou pulado pela condição de faixa da migração anterior. Cada correção é um `UpdateItem` só de `profile_id` e `profile_belt`, condicionado a o item ainda existir com a faixa, o perfil e o `profile_belt` lidos (ou com a ausência deles): o resto do item (inclusive `answer_count`), os exames e as respostas não mudam, e um item excluído no meio do caminho não volta. Se o item mudou entre a leitura e a gravação, ele é relido (`ConsistentRead`) e corrigido de novo se ainda precisar, então o marcador nunca é gravado com um item errado. Antes do marcador, a migração espera o índice `by_profile_belt` ficar `ACTIVE` (`DescribeTable` a cada 10 s): ao criar um GSI, o CloudFormation segue sem esperar o DynamoDB construí-lo, e uma consulta num índice em construção falha. Ao terminar, grava o marcador `migration:requirements:profile-belt:v2` em `Settings` (nenhuma rota o apaga; os deploys seguintes não refazem nada). Capacidade, conflito com marcação em curso e prazo seguem as regras da migração anterior: se parar, responde `FAILED`, não grava o marcador, e o deploy seguinte confere de novo. Se o prazo acabar **durante a espera pelo índice** (ele ainda `CREATING` ou `UPDATING` 60 s antes do timeout da função), o motivo do `FAILED` é próprio, porque não há capacidade a aumentar: "Carga inicial interrompida pelo limite de tempo da Lambda: o índice by_profile_belt da tabela Requirements ainda está sendo criado pelo DynamoDB. Os requisitos já foram conferidos e nada se perdeu; faça o deploy de novo para concluir a migração." As correções já gravadas ficam, o marcador não é gravado e basta repetir o deploy. Os outros casos de prazo, inclusive `DescribeTable` barrado por capacidade até o fim, continuam com a mensagem da carga ("Carga inicial interrompida pelo limite de tempo da Lambda (capacidade do DynamoDB baixa). Aumente a WCU de Requirements ou o Timeout da SeedFunction e faça o deploy de novo."). Roda no próximo deploy de uma stack existente porque o `SeedVersion` passou para `"4"`. Para nenhum código anterior aos perfis gravar requisitos depois da conferência, o `InitialData` depende (`DependsOn`) de `CreateRequirementFunction` e `UpdateRequirementFunction`: as migrações só começam quando essas funções já estão com o código novo. **Custo no dev:** uma leitura da tabela (`Scan` em páginas de 100 itens: cerca de 23 RCU com os 692 itens do principal, mais cerca de 28 RCU por perfil copiado; cada página arredonda para 4 KB, veja "Custo do caminho de proteção") e, por item corrigido (normalmente nenhum ou poucos), 1 WCU na tabela e 1 no `by_profile_belt` (até a etapa 3c, mais 1 no `by_belt`).

**Leituras pelo `by_profile_belt` e o marcador v2.** Depois que o marcador v2 existe, toda leitura dos itens de um perfil, o principal inclusive, consulta o `by_profile_belt`: a ficha do exame, o `summary` de cada marcação e desmarcação, o `GET /requirements` (uma consulta por faixa, sem `Scan`), a ordem padrão do `POST /requirements` e a origem da cópia de um perfil. Enquanto ele não existe, o principal é lido do jeito que não deixa item de fora, o **caminho de proteção**: um `Scan` da tabela inteira (leitura eventual), filtrado pelo perfil principal (item sem `profile_id` conta como do principal) e pela faixa, devolvido como o índice devolveria (faixa por faixa, na ordem da folha; empate de `sort_order` pelo `id`), com ou sem `belt_id`. Até a etapa 3c, com `belt_id`, ele consultava o `by_belt`; sem esse índice, o `Scan` é a única leitura que acha um item ainda sem `profile_belt` ou com a chave de uma faixa antiga. Não há janela com lista incompleta. Cada contêiner das funções que leem itens lê o marcador (`GetItem` só da chave, leitura eventual: 0,5 RCU em `Settings`) até vê-lo e daí em diante guarda a resposta na memória, porque nada o apaga enquanto esse código roda (veja o rollback abaixo). A leitura eventual pode deixar de ver um marcador gravado há menos de um segundo, mas nunca vê um que não existe: deixar de vê-lo só mantém o caminho de proteção numa requisição a mais, por isso ela não precisa ser consistente. Limite de capacidade que persistiu nessa leitura ou numa página do `Scan` → 503, como nas outras leituras.

**Quando o caminho de proteção ainda roda (desde a etapa 3c).** (a) Numa stack nova (o primeiro deploy do prod, ou o dev recriado), entre a criação das funções e o fim do `InitialData`: a carga grava `profile_belt` em todos os itens, a v1 só grava o marcador dela, e a v2 confere a tabela, vê o índice já `ACTIVE` (ele nasce com a tabela) e grava o marcador; no dev são cerca de 3 minutos, a duração da carga. Nessa janela ninguém usa a API (o front ainda não tem as saídas da stack, e o examinador inicial só tem a senha temporária), e o `Scan` devolveria o mesmo que o índice. (b) Numa stack das etapas 1 e 2 do #144 atualizada direto para esta versão, até a v2 terminar (alguns minutos; veja "Ordem de deploy da etapa 3c"). (c) Se o marcador sumir (apagado à mão; veja o rollback), até um deploy que rode a v2 de novo (`SeedVersion` diferente do anterior). Uma stack anterior aos perfis não chega a rodar este código: o CloudFormation recusa a atualização da tabela antes de qualquer função mudar. Num deploy na ordem certa, o caminho de proteção não roda.

**Custo do caminho de proteção.** Cada leitura é um `Scan` da tabela inteira, numa página só (a tabela fica bem abaixo de 1 MB), em leitura eventual: 0,5 RCU a cada 4 KB lidos, arredondados para cima, contando os itens de todos os perfis. Um item do principal tem cerca de 250 bytes (os 692: cerca de 169 KB, cerca de 21,5 RCU); um item copiado, cerca de 310 bytes, porque `profile_id` e `profile_belt` levam o id do perfil (36 caracteres) no lugar de `main` (cerca de 212 KB e 26,5 RCU por perfil copiado). Cada leitura custa, então, cerca de 21,5 RCU só com o principal e cerca de 74,5 RCU com os 3 perfis do limite. As migrações leem em páginas de 100 itens e arredondam cada página: um pouco mais (cerca de 23 RCU no principal). No dev (3 RCU em `Requirements`), o burst (até 300 segundos de capacidade não usada) cobre cerca de 40 leituras só com o principal, ou cerca de 12 com os 3 perfis; depois, as leituras barradas viram 503 até a capacidade voltar. A cópia de um perfil com origem principal faz um `Scan` por faixa (12): cerca de 260 RCU só com o principal.

**IAM do caminho de proteção.** As funções da ficha, da marcação e da desmarcação consultam o `by_profile_belt`, leem em `Settings` só o marcador (`dynamodb:LeadingKeys`) e têm `Scan` só em `Requirements`, para o caminho de proteção (até a etapa 3c, consultavam o `by_belt`, que projetava a tabela inteira: os dados alcançados são os mesmos); a da cópia também troca a consulta ao `by_belt` pelo `Scan` em `Requirements`. As de listar e criar requisitos leem o marcador além do item dos perfis, e as políticas SAM delas (`DynamoDBReadPolicy`, `DynamoDBCrudPolicy`) já permitiam o `Scan`. A da exclusão de perfil nunca lê o principal e não tem `Scan` em `Requirements`.

**Rollback depois da v2.** O rollback não apaga o marcador. Voltar para o código das etapas 1 e 2 do #144 é seguro quanto aos dados: ele grava `profile_id` e `profile_belt` em toda criação e edição e lê o principal pelo `by_belt` (desde a etapa 3c, esse índice precisa ser recriado antes; veja "Rollback da etapa 3c"). Voltar para código anterior aos perfis (o que o dev roda hoje) **não é**: o rollback também remove o `by_profile_belt` (a tabela volta ao template antigo), e esse código cria itens sem `profile_belt` e muda itens de faixa sem atualizá-lo. Nesse caso, **antes do novo deploy, apague o marcador** (`aws dynamodb delete-item --table-name <tabela Settings da stack> --key '{"id": {"S": "migration:requirements:profile-belt:v2"}}'`). O deploy seguinte (que leva o `SeedVersion` de volta a `"4"`; o do main até a etapa 3b, e só depois o da 3c, veja "Ordem de deploy da etapa 3c") recria o índice e roda a v2 de novo, e até ela terminar as leituras usam o caminho de proteção. Sem esse passo, as funções consultariam o índice ainda em construção, e os itens criados ou movidos durante o rollback ficariam fora da ficha e das listas do principal até serem editados.

**Primeiro deploy do dev com a etapa 3a.** O dev ainda roda código anterior aos perfis, então a mesma atualização da tabela cria o `by_profile_belt` e muda a RCU do `by_belt`. Se o CloudFormation recusar essa combinação (o DynamoDB aplica uma mudança de índice por vez), o rollback acontece antes das migrações (o `InitialData` depende da tabela) e nada precisa ser limpo: faça o deploy em dois passos, primeiro o código das etapas 1 e 2 (cria o índice com as capacidades antigas) e depois o da etapa 3a (só muda as capacidades).

### Ordem de deploy da etapa 3c (remoção do `by_belt`)

O CloudFormation cria **ou** apaga um GSI por atualização da tabela; uma atualização que faz as duas coisas falha (documentação do `AWS::DynamoDB::Table`, `GlobalSecondaryIndexes`). Desde a etapa 3c, `Requirements` só tem o `by_profile_belt`, então o número de deploys depende do estado da stack:

| Estado da stack | Deploys |
| --- | --- |
| nova (o primeiro deploy do prod, ou o dev recriado) | **um**: a tabela já nasce só com o `by_profile_belt`, e o `InitialData` faz a carga, as migrações e grava o marcador v2 |
| com o `by_profile_belt` e o marcador v2 (rodou o main até a etapa 3b / pendências da 3a, com o deploy concluído) | **um**: a atualização da tabela só apaga o `by_belt`; as funções já liam tudo pelo `by_profile_belt` e não percebem. O `SeedVersion` continua `"4"`, então o `InitialData` não roda |
| sem o `by_profile_belt` (código anterior aos perfis: **o dev hoje**) | **dois**, nesta ordem (abaixo) |

**Dois deploys no dev.**

1. Deploy do código anterior a esta etapa: **o main até a etapa 3b / pendências da 3a** (o commit de merge do main antes da etapa 3c). Ele cria o `by_profile_belt` e roda as migrações v1 e v2 até gravar o marcador; se o CloudFormation recusar, nesse mesmo passo, criar o índice e mudar a RCU do `by_belt`, faça-o em dois (veja "Primeiro deploy do dev com a etapa 3a" acima). Confira que a stack terminou em `UPDATE_COMPLETE` (se a v2 não gravar o marcador, o `InitialData` responde `FAILED` e a stack volta) e que o marcador existe: `aws dynamodb get-item --table-name <tabela Settings da stack> --key '{"id": {"S": "migration:requirements:profile-belt:v2"}}'` devolve o item.
2. Só então o deploy desta versão, que apaga o `by_belt` e devolve as capacidades (veja "Capacidade" em "Parâmetros do template").

**Se alguém pular o passo 1**, a mesma atualização teria de criar o `by_profile_belt` e apagar o `by_belt`, e o CloudFormation recusa a atualização da tabela. Nos eventos da stack, o operador vê `RequirementsTable` em `UPDATE_FAILED`, com um motivo do tipo "Cannot perform more than one GSI creation or deletion in a single update", e a stack volta sozinha (`UPDATE_ROLLBACK_IN_PROGRESS` → `UPDATE_ROLLBACK_COMPLETE`). Todas as funções dependem da tabela (a variável `REQUIREMENTS_TABLE` vem do `Globals`), então nenhuma chega a receber o código novo, e o `InitialData`, que depende delas, não roda: nenhum dado muda. Das capacidades fora de `RequirementsTable`, só a RCU de `Belts` muda nesse deploy (3 → 2, desde a etapa 1) e volta no rollback; as das outras tabelas já eram, antes dos perfis, as mesmas desta versão, então os eventos da stack não mostram mudança nelas. Basta seguir os dois passos.

**Stack das etapas 1 e 2 do #144** (com os dois índices e sem o marcador v2; nenhuma das nossas está assim). Nessas etapas o `by_profile_belt` tinha 1 RCU; a etapa 3a o passou para 5, e esta versão mantém. Então a mesma atualização da tabela apagaria o `by_belt` **e** mudaria a RCU do `by_profile_belt` (1 → 5): é a combinação de mudança de índice com mudança de capacidade que "Primeiro deploy do dev com a etapa 3a" avisa que o CloudFormation pode recusar (o DynamoDB aplica uma mudança de índice por vez). Se recusar, a stack volta antes de qualquer função mudar (todas dependem da tabela) e nada precisa ser limpo. Se aceitar, o `InitialData` roda a v2 (o `SeedVersion` vai de `"3"` para `"4"`), mas, entre a tabela perder o `by_belt` e as funções receberem o código novo, o código antigo, que lê o principal pelo `by_belt`, falha; e até o marcador o principal é lido pelo caminho de proteção (`Scan`). Nos dois casos, o caminho é o mesmo do dev: primeiro o deploy da 3a/3b (o passo 1 acima; numa stack das etapas 1 e 2, na tabela, ele só troca a RCU dos dois índices, `by_belt` 5 → 1 e `by_profile_belt` 1 → 5, e roda a v2 até gravar o marcador), confira o marcador e só então o desta versão.

**Outros recursos no mesmo deploy.** A documentação do CloudFormation recomenda não mudar outros recursos no deploy que cria ou apaga um índice: se algum falhar depois da tabela, o rollback recria o índice. Aqui mudam também as funções e as capacidades; se isso acontecer, veja "Rollback da etapa 3c" abaixo. Enquanto o `by_belt` é apagado, as capacidades de `Students`, `StudentsByOwner` e `Answers` já podem ter subido: por alguns minutos a soma provisionada pode passar de 25 WCU, o que custa menos de um centavo de dólar.

**Por que não há uma trava no próprio deploy.** Avaliamos fazer o `InitialData` desta versão responder `FAILED` (com motivo em pt-BR) quando o marcador v2 não existe numa atualização, e não fizemos, porque ela não protege nada:

- na stack sem o `by_profile_belt`, o caso de risco, o `InitialData` nunca roda: ele depende das funções, que dependem da tabela, e a tabela já falhou e voltou sem mudar dados;
- numa stack das etapas 1 e 2, quando o `InitialData` roda o `by_belt` já saiu e as funções já mudaram: o `FAILED` só faria a stack voltar e reconstruir o `by_belt`, enquanto deixar a v2 terminar (o que o `InitialData` já faz) completa a mudança no mesmo deploy;
- uma trava que rodasse **antes** da tabela precisaria de uma função fora do `Globals` (todo `AWS::Serverless::Function` recebe `REQUIREMENTS_TABLE: !Ref RequirementsTable`, e a tabela passaria a depender dela: dependência circular), com permissão de ler a stack e a tabela. É complexidade e permissão a mais para uma transição única que o próprio CloudFormation já barra sem perder dados.

Também não aumentamos o `SeedVersion`: o `InitialData` rodaria em todo deploy desta versão sem necessidade (uma stack que rodou a 3a/3b já tem o marcador), e uma falha qualquer nele faria a stack voltar e reconstruir o `by_belt`.

**Rollback da etapa 3c.** Voltar desta versão para a anterior (o main até a etapa 3b / pendências da 3a) recria o `by_belt`, e o mesmo acontece no rollback automático de um deploy desta versão que falhe depois de a tabela mudar. O CloudFormation não espera o índice ficar pronto: o DynamoDB o preenche em segundo plano (backfill), gravando cada item no índice com a WCU dele (4 no dev): cerca de 3 minutos para os 692 itens do principal, mais cerca de 3 minutos por perfil copiado (até cerca de 9 minutos com os 3 perfis do limite). As capacidades voltam às da versão anterior (25 RCU / 25 WCU, dentro do free tier). O código da 3a/3b não lê o `by_belt` (o marcador v2 existe), então nada falha durante o backfill; mas o índice volta a ser **gravado** em toda escrita de requisito (criação, edição, exclusão, cópia, exclusão de perfil, migrações) e na primeira marcação de cada item (`answer_count`, que ele projeta), e as escritas de `Answers` (2 WCU) voltam a limitar a marcação a 1 por segundo. Para refazer o deploy desta versão depois, espere o `by_belt` ficar `ACTIVE` (`aws dynamodb describe-table --table-name <tabela Requirements da stack> --query "Table.GlobalSecondaryIndexes[].[IndexName,IndexStatus]"`): o DynamoDB faz uma operação de índice por vez na tabela, e com o índice ainda `CREATING` a remoção pode ser recusada e o deploy falhar de novo. Voltar desta versão direto para o código das etapas 1 e 2 tem o mesmo backfill, mas esse código lê o principal pelo `by_belt` e falha até o índice ficar `ACTIVE`: prefira a 3a/3b. Voltar daqui direto para código anterior aos perfis não é possível num deploy só (criaria o `by_belt` e apagaria o `by_profile_belt` na mesma atualização, que o CloudFormation recusa): primeiro volte para a 3a/3b e depois siga "Rollback depois da v2" (com o marcador apagado à mão).

**Cuidados operacionais no rollback da 3c.**

- **Rollback preso em `UPDATE_ROLLBACK_FAILED`.** Se um deploy desta versão falhar depois de a tabela começar a apagar o `by_belt`, o rollback automático tenta recriá-lo. Enquanto o DynamoDB ainda apaga o índice (`DELETING` no mesmo `describe-table` acima), a recriação pode ser recusada (uma operação de índice por vez) e a stack ficar em `UPDATE_ROLLBACK_FAILED`. Com cerca de 692 itens o risco é baixo; se acontecer, espere o `by_belt` sumir da lista do `describe-table` e retome com `aws cloudformation continue-update-rollback --stack-name <stack>`: o rollback recria o índice, com o backfill descrito acima. Não pule a tabela (`--resources-to-skip RequirementsTable`): a stack passaria a contar com um `by_belt` que a tabela não tem. Numa stack com o marcador v2, a API continua funcionando nesse meio-tempo (nem o código da 3a/3b nem o desta versão leem o `by_belt`), mas nenhum deploy novo é aceito até o rollback terminar.
- **Limite diário de reduções de capacidade.** O DynamoDB limita quantas vezes por dia (UTC) a capacidade provisionada de uma tabela ou de um GSI pode ser **reduzida** (a cota vigente está em "Quotas in Amazon DynamoDB", seção "Decreasing provisioned throughput", na documentação do DynamoDB); aumentos não entram nessa conta. Esta transição mexe nas capacidades nos dois sentidos: no dev, o passo 1 reduz as de `Belts`, `Students`, `StudentsByOwner`, `Answers` e do `by_belt`, o passo 2 aumenta de volta as de `Students`, `StudentsByOwner` e `Answers`, e cada rollback inverte o sentido. Deploys e rollbacks repetidos no mesmo dia podem esbarrar nesse limite: a atualização da tabela é recusada com um erro de limite, cuja mensagem fala das reduções de throughput provisionado, e, se for durante um rollback, a stack fica em `UPDATE_ROLLBACK_FAILED`. Nesse caso, espere a cota liberar uma nova redução antes de repetir o deploy ou o `continue-update-rollback`, e evite alternar entre esta versão e a anterior várias vezes no mesmo dia. No prod (`PAY_PER_REQUEST`) não há capacidade provisionada, e esse limite não se aplica.

## Deploy pela esteira (CodePipeline)

O deploy do backend também roda dentro da AWS, pela stack de CD em [`../infra/cd-pipeline.yaml`](../infra/cd-pipeline.yaml): CodePipeline V2 no modo `QUEUED`, CodeBuild e uma conexão do CodeConnections com o GitHub. A esteira não tem gatilho (`DetectChanges: false` e nenhum `Triggers`). A única execução automática é a que o CodePipeline inicia ao criar o pipeline, que falha no `Source` porque a conexão ainda está `PENDING` e não mexe na stack do app (veja "Criar a stack de CD"). Todas as outras são disparadas à mão, com o commit escolhido, e nada muda na stack do app sem a aprovação manual do change set. O deploy manual da seção "Deploy" continua valendo no dev (veja "Papel guardado na stack" abaixo); o prod é só pela esteira, numa stack de CD própria (veja "Deploy do prod"). Os papéis das funções do app têm um limite de permissões (permissions boundary) criado pela stack de CD, que fecha o caminho indireto de um deploy até a esteira pelo papel de uma função (veja "Limite de permissões dos papéis das funções", card #179).

Os blocos de comando desta seção são de bash: no Windows, rode-os no Git Bash; no Linux e no macOS, no `bash`. O zsh, padrão do macOS, não separa as palavras de `$ROLES` no `for` dos laços.

### Por que não pelo GitHub Actions

O desenho original fazia o deploy pelo GitHub Actions com OIDC. Esta conta é do novo AWS, e a SCP gerenciada `DenyIAMRestrictedActions`, tanto a do Free Tier quanto a do Paid Plan (nenhuma das duas pode ser alterada), nega `iam:*Provider*`, então não dá para criar o provedor OIDC do GitHub ([SCPs dos projetos](https://docs.aws.amazon.com/accounts/latest/reference/scps-and-rcps-for-projects.html)). Em 2026-11-18, o responsável decidiu fazer o CD dentro da AWS, com três serviços da lista do Free Tier ([serviços do novo AWS](https://docs.aws.amazon.com/accounts/latest/reference/supported-services-sign-up-new.html)). É um desvio aprovado do documento de arquitetura, que punha o deploy em `.github/workflows/`. O GitHub Actions continua só com o CI. A alternativa com OIDC ficou registrada no card #177.

### Como a esteira funciona

| Estágio | Ação | O que faz |
| --- | --- | --- |
| `Source` | `CodeStarSourceConnection` | Usa `DetectChanges: false` (sem gatilho) e saída `CODEBUILD_CLONE_REF` (o build recebe um clone completo, com o histórico). |
| `Build` | CodeBuild | Roda na menor máquina ARM (`BUILD_GENERAL1_SMALL`), com Python 3.12 e timeout de 20 min. Primeiro, na fase `pre_build`, confere o commit: a revisão pedida tem de ser um SHA completo (40 caracteres hexadecimais; se não for, falha com "… não é o SHA completo de um commit", e a mensagem mostra o `git rev-parse` a rodar), tem de estar no histórico do `main` (`git fetch` + `git merge-base --is-ancestor`; se não estiver, "o commit … não está no histórico do main") e na linha de primeiro pai dele (`git rev-list --first-parent`; se veio de dentro de uma branch mesclada, "o commit … veio de dentro de uma branch mesclada"). Só depois, na fase `build`, instala o SAM CLI na versão fixada (`SamCliVersion`, padrão `1.171.0`), roda `sam build` e `sam package` e entrega o `packaged.yaml`. Uma execução recusada para na `pre_build` e não gasta minutos instalando o SAM CLI. |
| `Deploy` (1) | `CHANGE_SET_REPLACE` | Cria o change set `codepipeline-changeset` na stack do app, com o papel de execução e `CAPABILITY_IAM,CAPABILITY_AUTO_EXPAND`. |
| `Deploy` (2) | aprovação manual | Mostra o commit e um link para a stack no console do CloudFormation. |
| `Deploy` (3) | `CHANGE_SET_EXECUTE` | Executa o mesmo change set. |

- **O buildspec fica dentro do template, não no repositório.** O primeiro deploy constrói um commit antigo, que não tem buildspec. Além disso, o build não lê buildspec do commit, e a conferência do commit roda antes de qualquer código dele (só depois o `sam build` roda com o template e as dependências do commit): mudar a conferência exige mudar a stack de CD. O caminho indireto, pelo papel de uma função, fica fechado pelo limite de permissões (veja "Limite de permissões dos papéis das funções", card #179).
- **A conferência do `main` é obrigatória.** A troca de revisão `COMMIT_ID` aceita qualquer commit do repositório, de qualquer branch ([source revision override](https://docs.aws.amazon.com/codepipeline/latest/userguide/pipelines-trigger-source-overrides.html)). Só sai deploy de commit da **linha de primeiro pai** do `main`: o commit de merge de um PR, ou um commit feito direto no `main`. Os commits de dentro de uma branch mesclada também estão no histórico do `main`, mas nunca passaram sozinhos pelo QA (os passos "wip … ainda sem o veredito", por exemplo), então são recusados. Para ver os commits que a esteira aceita: `git log --first-parent --oneline origin/main`.
- **As três ações do `Deploy` ficam no mesmo estágio, de propósito.** No modo `QUEUED`, um estágio fica travado enquanto há uma execução nele, e as outras esperam na entrada ([execuções em QUEUED](https://docs.aws.amazon.com/codepipeline/latest/userguide/concepts-how-it-works.html)). Com a aprovação num estágio separado, uma segunda execução poderia trocar o change set (o nome é o mesmo) enquanto a primeira espera, e a aprovação executaria um change set que ninguém conferiu.

A stack de CD cria:

- a conexão `cd-<AppStackName>`, que nasce `PENDING`;
- o bucket de artefatos do pipeline: privado, SSE-S3, só TLS, com os objetos expirando em 30 dias. O CodePipeline grava os artefatos com a chave `aws/s3`, gerenciada pela AWS, que não tem custo mensal ([ArtifactStore](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-properties-codepipeline-pipeline-artifactstore.html));
- o bucket de pacotes das funções, onde o `sam package` grava o código: privado, SSE-S3, só TLS. **Os pacotes não expiram.** Quando um deploy falha, o CloudFormation volta as funções ao pacote anterior, que precisa existir mesmo que tenha sido enviado há meses. Com expiração, um deploy que falhasse depois de uma pausa longa deixaria a stack em `UPDATE_ROLLBACK_FAILED`. Uma regra só para os artefatos do pipeline num bucket único não funciona: no S3 vale a expiração mais curta entre regras que se sobrepõem ([conflitos de ciclo de vida](https://docs.aws.amazon.com/AmazonS3/latest/userguide/lifecycle-conflicts.html)), e a pasta que o CodePipeline cria tem o nome do pipeline encurtado, sem formato documentado ([solução de problemas](https://docs.aws.amazon.com/codepipeline/latest/userguide/troubleshooting.html)). Cada versão do código tem algumas centenas de KB;
- o log group `/aws/codebuild/<stack de CD>`, com retenção de 30 dias;
- três papéis no caminho IAM `/cd/` (`cd-<AppStackName>-pipeline`, `-build` e `-cfn-exec`) e as três políticas gerenciadas do papel de execução, também em `/cd/`;
- a política de limite dos papéis das funções do app, `cd-<AppStackName>-function-boundary` (em `/cd/` e sem anexar a nenhum papel; card #179). A saída `FunctionPermissionsBoundaryArn` da stack dá o ARN dela.

### Papéis e permissões

- **Pipeline** (confia só em `codepipeline.amazonaws.com`): bucket de artefatos, uso da conexão, `StartBuild`/`BatchGetBuilds` só no projeto, operações de change set e leitura só na stack do app (sem `CreateStack`, `UpdateStack` nem `DeleteStack`). O `CreateChangeSet` na stack do app exige o papel de execução (condição `cloudformation:RoleArn`, chave do tipo ARN dessa ação na [referência de autorização](https://docs.aws.amazon.com/service-authorization/latest/reference/list_awscloudformation.html)): o pipeline não cria change set com outro papel, nem sem papel. Tem ainda `CreateChangeSet` nas transforms `Serverless-2016-10-31` e `LanguageExtensions` e `iam:PassRole` só do papel de execução, com `iam:PassedToService = cloudformation.amazonaws.com`. O CloudFormation confere o `CreateChangeSet` contra o ARN de cada transform do template ([IAM do CloudFormation](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/control-access-with-iam.html), exemplo 2). Com papel de serviço, ele confere o papel de execução, como mostrou a primeira execução real (veja o item do papel de execução, abaixo). As transforms ficam também neste papel por precaução: a documentação não diz se quem chama também é conferido quando a stack tem papel de serviço, e a primeira execução não esclareceu isso, porque este papel já tinha a permissão.
- **Build** (confia só em `codebuild.amazonaws.com`, e só para o próprio projeto): logs no próprio log group, bucket de artefatos, prefixo `<AppStackName>/` do bucket de pacotes e uso da conexão só neste repositório. Não tem permissão de CloudFormation nem de IAM.
- **Execução do CloudFormation** (confia só em `cloudformation.amazonaws.com`): o que os handlers dos tipos de recurso do app pedem, só nos recursos da stack do app, cujos nomes gerados começam com `<AppStackName>-`. Isso cobre as funções, os papéis das funções (cria um papel, grava as políticas inline dele, anexa uma política gerenciada, que só pode ser a `AWSLambdaBasicExecutionRole`, ou muda a política de confiança só quando o limite do papel é a política de limite da stack de CD, e nunca tira o limite; o `iam:PassRole` vale só para a Lambda), o papel vinculado ao serviço que envia os e-mails do Cognito pelo SES (abaixo), as tabelas, o bucket de imagens, o log group das funções e o orçamento. Pools do Cognito e HTTP APIs têm IDs aleatórios, então a permissão vale para os da conta e da região. Com papel de serviço, o CloudFormation usa as credenciais dele em toda operação da stack ("CloudFormation always uses that role for all operations that are performed on that stack", [papel de serviço](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/using-iam-servicerole.html)). Por isso o papel tem `CreateChangeSet` nas duas transforms do `infra/template.yaml`, `LanguageExtensions` e `Serverless-2016-10-31` (política inline `app-template-transforms`), só nos ARNs delas e em nenhuma stack: é a conferência de cada transform, feita com as credenciais do papel. Sem ela, a primeira execução real (2026-11-18) parou na ação `CreateChangeSet`, com o change set em `FAILED` ("not authorized to perform: cloudformation:CreateChangeSet on resource: …:transform/LanguageExtensions"). Uma transform nova no `infra/template.yaml` precisa entrar nessa política; o teste de regressão do #68 lê as transforms do template e falha antes do deploy. Pelo mesmo motivo, o papel tem `lambda:InvokeFunction` só na `SeedFunction`: o CloudFormation a invoca no `Custom::InitialData` com as credenciais do papel. O `iam:CreateServiceLinkedRole` vale só para o papel `AWSServiceRoleForAmazonCognitoIdpEmailService`, do serviço `email.cognito-idp.amazonaws.com` (condição `iam:AWSServiceName`): o Cognito o cria, com as credenciais de quem configura o pool, quando o envio passa para o SES (card #246; [papéis vinculados a serviço do Cognito](https://docs.aws.amazon.com/cognito/latest/developerguide/using-service-linked-roles.html)). A documentação não pede nenhuma ação `ses:` a quem configura o pool. **O papel não lê dados**: nem itens do DynamoDB nem objetos do bucket de imagens (LGPD). `"*"` aparece só onde o IAM não tem permissão por recurso: `cognito-idp:CreateUserPool`, `logs:DescribeLogGroups`, `logs:DescribeIndexPolicies`, `logs:DescribeResourcePolicies` e, no papel do pipeline, `cloudformation:ValidateTemplate`.

Os papéis da stack de CD ficam no caminho `/cd/`, que não tem hífen. Um ARN `role/cd/...` nunca casa com `role/<stack>-*`, então as permissões de IAM do papel de execução não alcançam diretamente os papéis da esteira, nem o próprio papel de execução. Indiretamente, pelo papel de uma função, o caminho fica fechado pelo limite de permissões (card #179; veja "Limite de permissões dos papéis das funções", logo abaixo). O `tests/test_cd_pipeline_template.py` confere o alcance direto (o padrão do ARN), e o `tests/test_cd_function_boundary.py`, o indireto (o limite e as condições do papel de execução). O primeiro também falha quando o `infra/template.yaml` passar a usar um tipo de recurso que o papel de execução não cobre. Para ver o que o SAM gera, os dois transformam o template do app sem rede e sem a AWS, como o CloudFormation faz (`AWS::LanguageExtensions` pelo cfn-lint, depois a transform do SAM pelo `aws-sam-translator`, dependência de desenvolvimento): pega os tipos que nascem das funções (a regra de um evento `Schedule`, o `AWS::Lambda::Url` de um `FunctionUrlConfig`, a versão e o alias de um `AutoPublishAlias`, o mapeamento de um evento `SQS`) e as políticas gerenciadas que o SAM anexa aos papéis delas (`AWSXrayWriteOnlyAccess` com `Tracing`, por exemplo), que o papel de execução só anexa se estiverem na condição `iam:PolicyARN`. Nesses casos, amplie o papel antes do deploy.

### Limite de permissões dos papéis das funções

**O caminho indireto.** O papel de execução (`cd-<AppStackName>-cfn-exec`) cria os papéis das funções (`role/<AppStackName>-*`), grava neles as políticas inline que o `infra/template.yaml` declara e os entrega à Lambda (`iam:PassRole`). Sem limite, um commit no `main` que desse permissões amplas ao papel de uma função (`iam:*` em `*` já bastaria, porque com ela a função se dá qualquer outra) deixaria essa função alcançar indiretamente o que o papel de execução não alcança direto: ela poderia alterar os papéis da esteira (`role/cd/...`, inclusive o próprio `cd-<AppStackName>-cfn-exec`), apagar os buckets dela ou mudar o projeto do CodeBuild e o pipeline. Essa função poderia ser a `SeedFunction`, que o CloudFormation invoca no `Custom::InitialData` durante a execução do mesmo change set, ou qualquer outra, invocada depois pela API. O QA do #68 achou esse risco; em 2026-11-18 o responsável o aceitou por um tempo (decisão B), e o card #179 fechou o caminho com o limite abaixo.

**Como o limite fecha o caminho (#179).** A stack de CD cria a política gerenciada `cd-<AppStackName>-function-boundary` (recurso `FunctionBoundaryPolicy`, caminho `/cd/`), o limite de permissões (permissions boundary) de todos os papéis das funções. Um papel com limite só faz o que as políticas dele **e** o limite permitem ([limites de permissões](https://docs.aws.amazon.com/IAM/latest/UserGuide/access_policies_boundaries.html)): o que um commit escrever nos `Policies` de uma função, ela recebe no máximo o limite.

- **O que o limite permite:** só o que as funções usam hoje, nos recursos do app (os nomes gerados começam com `<AppStackName>-`). São os itens das tabelas e dos índices (`GetItem`, `PutItem`, `UpdateItem`, `DeleteItem`, `Query`, `Scan`, `BatchGetItem`, `BatchWriteItem`, `ConditionCheckItem` e `DescribeTable`), os objetos do bucket de imagens (`GetObject`, `PutObject` e `DeleteObject`; nunca o bucket), os logs no log group `/aws/lambda/<AppStackName>`, `AdminAddUserToGroup` e `ListUsersInGroup` nos pools do Cognito da conta e da região (os IDs são aleatórios) e `lambda:InvokeFunction` nas funções do app. Nada de IAM nem de STS.
- **O que o limite nega explicitamente:** IAM e STS, e qualquer ação nos recursos da stack de CD: os papéis `role/cd/*` e as políticas `policy/cd/*` (o próprio limite incluído), os dois buckets e os objetos deles, o projeto do CodeBuild, o log group do build, o pipeline, as conexões e a própria stack de CD. A negação explícita vence até uma política de recurso que conceda algo à sessão do papel de uma função (uma concessão assim não é cortada pela negação implícita de um limite) e vale mesmo que a stack de CD tenha um nome começando com `<AppStackName>-`.
- **O papel de execução:** `iam:CreateRole`, `iam:PutRolePolicy`, `iam:PutRolePermissionsBoundary`, `iam:UpdateAssumeRolePolicy` e `iam:AttachRolePolicy` (este, só com a `AWSLambdaBasicExecutionRole`) valem só com a condição `iam:PermissionsBoundary` igual ao ARN do limite. A chave é do tipo ARN e vale para essas ações ([referência de autorização do IAM](https://docs.aws.amazon.com/service-authorization/latest/reference/list_awsidentityandaccessmanagementiam.html)). No `CreateRole` e no `PutRolePermissionsBoundary`, ela é o limite pedido; nas outras, o limite que o papel já tem. O papel não tem `iam:DeleteRolePermissionsBoundary` nem permissão sobre política gerenciada (`CreatePolicyVersion`, `SetDefaultPolicyVersion`, `DeletePolicy`...). Sem a condição ficam só as leituras e as mudanças que não dão permissão: `DeleteRole`, `UpdateRole`, `UpdateRoleDescription`, `TagRole`, `UntagRole`, `DeleteRolePolicy`, `DetachRolePolicy` e o `PassRole`. Fica também sem ela o `iam:CreateServiceLinkedRole` do e-mail do Cognito (#246): a política e a confiança desse papel são definidas pela AWS, e nenhuma função pode usá-lo.
- **O app:** o parâmetro `FunctionPermissionsBoundary` do `infra/template.yaml` recebe o ARN, e o `Globals.Function.PermissionsBoundary` o põe em cada papel que o SAM gera. O template não tem `AWS::IAM::Role` explícito; um papel novo precisa do mesmo `!If`. A esteira passa o ARN no `ParameterOverrides`. Vazio (o padrão), os papéis ficam sem limite: o deploy manual de uma stack que a esteira nunca tocou continua como antes.

**O que continua aberto.** (a) O `iam:PassRole` não tem a chave `iam:PermissionsBoundary`: o papel de execução entrega à Lambda qualquer `role/<AppStackName>-*`, inclusive um papel com esse nome criado fora da stack por um administrador. Os papéis que ele mesmo cria ou altera têm sempre o limite. (b) `TagRole` e `UntagRole` também não têm a chave, mas nenhuma política destas stacks, nem as SCPs e RCPs do projeto, depende das tags de um papel. (c) Dentro do limite, um commit ainda pode dar a uma função mais acesso aos dados do app (todas as tabelas, o bucket de imagens, os grupos do Cognito). É o mesmo que mudar o código da função, e a proteção continua sendo a revisão do PR e do change set (veja "Confira as mudanças de IAM"). (d) A política de confiança de um papel só muda com o limite no papel, e a RCP do projeto já nega `sts:*` a quem é de fora da organização.

**As SCPs e RCPs do projeto** ([SCPs dos projetos](https://docs.aws.amazon.com/accounts/latest/reference/scps-and-rcps-for-projects.html), lidas em 2026-11-26) não negam nenhuma ação de que este desenho precisa: criar a política de limite (`iam:CreatePolicy`, pelo CloudFormation da stack de CD) e criar papéis com o limite e gravar as políticas deles (`iam:CreateRole`, `iam:PutRolePermissionsBoundary`, `iam:PutRolePolicy`, `iam:AttachRolePolicy`). No IAM, elas só negam as ações em `role/managed/*` (`ProtectManagedRoles`) e as de `DenyIAMRestrictedActions` (`iam:*Provider*`, `iam:*Alias*`, `iam:*Organizations*`, `iam:*LoginProfile*`, grupos e certificados). Relidas em 2026-12-25 para o card #246: só negam o `iam:CreateServiceLinkedRole` para frotas do EC2, e não para o e-mail do Cognito.

**Testes.** O `tests/test_cd_function_boundary.py` confere o limite (sem IAM, com as negações da esteira), as condições do papel de execução, o parâmetro do app e que todo papel do template transformado recebe o limite. Também confere que cada ação, em cada recurso, das políticas de cada função cabe no limite. Isso inclui os templates de política do SAM expandidos e o log group que a `AWSLambdaBasicExecutionRole` atende. Uma ação ou um recurso novo nos `Policies` de uma função faz esse teste falhar: amplie o limite (só nos recursos do app) e atualize a stack de CD **antes** do deploy do app. Senão, o deploy passa e a função falha com AccessDenied quando roda.

### Criar a stack de CD

Nome sugerido: `tomiyama-cd-dev`. Ele **não pode** começar com `tomiyama-dev-`, o prefixo da stack do app: os buckets da stack de CD ganham nomes derivados dele e cairiam no escopo do papel de execução. A política do papel de execução nega mesmo assim (`NeverManageTheCdBuckets`), mas não conte com isso: a negação vale só para esse papel. Com esse nome, os objetos dos buckets da esteira também cairiam na concessão de objetos do limite dos papéis das funções (`tomiyama-dev-*/*`), e só a negação explícita do limite os protegeria indiretamente (veja "Limite de permissões dos papéis das funções", card #179). Perto do limite de gastos (spend limit), a SCP da AWS também nega criar stacks, projetos do CodeBuild e pipelines.

1. Leia os parâmetros atuais da stack do app, para o primeiro change set não mudar nada no app:

   ```bash
   aws cloudformation describe-stacks --stack-name tomiyama-dev --region us-east-2 --profile tomiyama \
     --query "Stacks[0].Parameters" --output table
   ```

2. Copie esses valores para um arquivo **fora do repositório** (ele tem o e-mail real): `tomiyama-cd-dev.json`, na sua pasta pessoal (`~`):

   ```json
   [
     {"ParameterKey": "AppStackName", "ParameterValue": "tomiyama-dev"},
     {"ParameterKey": "Environment", "ParameterValue": "dev"},
     {"ParameterKey": "AdminEmail", "ParameterValue": "voce@example.com"},
     {"ParameterKey": "AllowedOrigin", "ParameterValue": "http://localhost:5173,https://main.<appid>.amplifyapp.com"},
     {"ParameterKey": "BudgetLimitUsd", "ParameterValue": "1"}
   ]
   ```

   `AdminEmail` é `NoEcho` na stack de CD, mas o valor fica visível na definição do pipeline (o `ParameterOverrides` da ação), para quem tem acesso à conta.

   Numa stack de CD do prod (`Environment` `prod`), o `AllowedOrigin` leva só o domínio do Amplify. A stack de CD não confere as origens (o `AllowedOrigin` dela é um texto só, e as regras do CloudFormation não separam por vírgula), e o padrão dela também é `http://localhost:5173`: com `localhost`, ou sem o parâmetro, a stack de CD é criada, mas cada execução da esteira falha ao executar o change set (ação `ExecuteChangeSet`), depois da aprovação manual, com a mensagem da regra do template do app nos eventos da stack do app. A criação do change set passa sem aviso. Veja em "CORS e Amplify" o que conferir antes de aprovar e o que fazer depois da falha: no primeiro deploy, a stack do app fica em `ROLLBACK_COMPLETE` e precisa ser apagada; numa atualização, fica em `UPDATE_ROLLBACK_COMPLETE`, e basta corrigir o parâmetro.

   O `ParameterOverrides` cabe no limite do CodePipeline (1.000 caracteres por valor de configuração e 1 KB no JSON) porque a stack de CD aceita `AdminEmail` com até 254 caracteres, `AllowedOrigin` com até 400, só com minúsculas, números e `: / . , -`, `EmailDomain` com até 64 e `BudgetLimitUsd` com até 10 (até 7 dígitos inteiros e 2 casas decimais, separadas por ponto, como `12.5`; sem sinal nem notação científica). O JSON leva também o ARN do limite dos papéis das funções (`FunctionPermissionsBoundary`, até 89 caracteres; card #179), e por isso o `AllowedOrigin` caiu de 600 para 500; com o `EmailDomain` (card #246), caiu para 400. No pior caso, o JSON tem 955 caracteres. A conta está no comentário do `AllowedOrigin`, em `infra/cd-pipeline.yaml`. Duas origens (localhost e Amplify) ocupam cerca de 66.

   O `EmailDomain` fica fora deste arquivo: vazio, que é o padrão, a stack de CD é criada ou atualizada sem ele, e o dev o ignora. Só o prod o preenche (veja "E-mails do prod pelo Amazon SES").

3. Crie a stack por change set, confira e execute. `CAPABILITY_NAMED_IAM`: os papéis e as políticas têm nome fixo. A CLI do Windows não entende os caminhos do Git Bash (`/c/Users/...`), então `file://$HOME/...` não acha o arquivo lá. A linha `PARAMS_FILE=` monta um caminho que funciona nos dois: no Git Bash, o `cygpath -m` dá `C:/Users/...`; no Linux, no macOS e no WSL, onde o `cygpath` não existe, vale o `~`.

   O `--template-body` aceita até 51.200 bytes, e o `infra/cd-pipeline.yaml` tem de caber nisso, aqui e no passo 4. Quem for aumentar o template deve enxugar antes os comentários (a explicação longa fica neste README) ou passar a mandá-lo por um objeto do S3 (`--template-url`). O teste de regressão do #179 (`tests/regression/test_179_readme_template_cd_passa_do_template_body.py`) confere o tamanho de cada arquivo que o README manda pelo `--template-body`.

   ```bash
   cd infra
   PARAMS_FILE="$(cygpath -m ~ 2>/dev/null || echo ~)/tomiyama-cd-dev.json"
   aws cloudformation create-change-set --stack-name tomiyama-cd-dev --change-set-name criar \
     --change-set-type CREATE --template-body file://cd-pipeline.yaml \
     --parameters "file://$PARAMS_FILE" \
     --capabilities CAPABILITY_NAMED_IAM --region us-east-2 --profile tomiyama
   aws cloudformation wait change-set-create-complete --stack-name tomiyama-cd-dev \
     --change-set-name criar --region us-east-2 --profile tomiyama
   aws cloudformation describe-change-set --stack-name tomiyama-cd-dev --change-set-name criar \
     --region us-east-2 --profile tomiyama --output table \
     --query "{Status: Status, StatusReason: StatusReason, Changes: Changes[].ResourceChange.[Action,LogicalResourceId,ResourceType,Replacement]}"
   ```

   O `create-change-set` só pede o change set. O CloudFormation o monta depois, e até lá ele fica em `CREATE_PENDING`/`CREATE_IN_PROGRESS`, sem a lista de mudanças e sem poder ser executado. O `wait change-set-create-complete` espera até ele ficar `CREATE_COMPLETE` e sai com erro se ele terminar `FAILED`. Confira o `Status` na tabela. Com `FAILED`, o motivo está no `StatusReason`: não execute; corrija a causa e apague o change set (`aws cloudformation delete-change-set --stack-name tomiyama-cd-dev --change-set-name criar --region us-east-2 --profile tomiyama`) antes de criá-lo de novo com o mesmo nome. Apague do mesmo jeito um change set `CREATE_COMPLETE` que você decidiu não executar: criado e não executado, ele continua na stack, e outro `create-change-set` com o mesmo nome falha (`AlreadyExistsException`) enquanto ele estiver lá. Com `CREATE_COMPLETE`, confira a lista (na criação, toda linha é `Add`) e execute:

   ```bash
   aws cloudformation execute-change-set --stack-name tomiyama-cd-dev --change-set-name criar \
     --region us-east-2 --profile tomiyama
   aws cloudformation wait stack-create-complete --stack-name tomiyama-cd-dev \
     --region us-east-2 --profile tomiyama
   ```

   Ao ser criado, o pipeline inicia uma execução sozinho ([iniciar à mão](https://docs.aws.amazon.com/codepipeline/latest/userguide/pipelines-rerun-manually.html)). Ela falha no `Source`, porque a conexão ainda está `PENDING`. É esperado e não mexe na stack do app.

4. Para mudar a stack de CD depois (um `cd-pipeline.yaml` novo ou outro valor de parâmetro), use um change set de update, com nome próprio (`atualizar`) e o mesmo arquivo de parâmetros do passo 2; se um valor mudou, edite o arquivo antes. O mesmo nome serve para todo update, porque executar um change set apaga os change sets da stack ("After you execute a change, CloudFormation removes all change sets that are associated with the stack because they aren't applicable to the updated stack", [visão geral dos change sets](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/using-cfn-updating-stacks-changesets.html)). Na raiz do repositório, crie o change set, espere e confira:

   ```bash
   cd infra
   PARAMS_FILE="$(cygpath -m ~ 2>/dev/null || echo ~)/tomiyama-cd-dev.json"
   aws cloudformation create-change-set --stack-name tomiyama-cd-dev --change-set-name atualizar \
     --change-set-type UPDATE --template-body file://cd-pipeline.yaml \
     --parameters "file://$PARAMS_FILE" \
     --capabilities CAPABILITY_NAMED_IAM --region us-east-2 --profile tomiyama
   aws cloudformation wait change-set-create-complete --stack-name tomiyama-cd-dev \
     --change-set-name atualizar --region us-east-2 --profile tomiyama
   aws cloudformation describe-change-set --stack-name tomiyama-cd-dev --change-set-name atualizar \
     --region us-east-2 --profile tomiyama --output table \
     --query "{Status: Status, StatusReason: StatusReason, Changes: Changes[].ResourceChange.[Action,LogicalResourceId,ResourceType,Replacement]}"
   ```

   Um change set sem mudanças (o mesmo template e os mesmos parâmetros da stack) termina `FAILED`, com o motivo, no `StatusReason`, de que não há mudanças. O waiter sai com erro, e não há o que executar. Apague-o (`aws cloudformation delete-change-set --stack-name tomiyama-cd-dev --change-set-name atualizar --region us-east-2 --profile tomiyama`) para poder usar o nome de novo. Apague do mesmo jeito um change set `CREATE_COMPLETE` que você decidiu não executar: criado e não executado, ele continua na stack, e o próximo `create-change-set` com o nome `atualizar` falha (`AlreadyExistsException`) enquanto ele estiver lá. Com `CREATE_COMPLETE`, confira a lista: espere `Modify` nos recursos que o PR mudou (numa mudança de permissões, o `CloudFormationExecutionRole` ou uma das políticas dele). Se a `GitHubConnection` aparecer com Replacement `True`, a conexão nova nasce `PENDING` e precisa ser concluída de novo (veja "Concluir a conexão no console"). Depois, veja o antes e o depois de cada propriedade que muda, como o texto das políticas:

   ```bash
   aws cloudformation describe-change-set --stack-name tomiyama-cd-dev --change-set-name atualizar \
     --include-property-values --region us-east-2 --profile tomiyama --output json \
     --query "Changes[].ResourceChange.{Action: Action, LogicalId: LogicalResourceId, Type: ResourceType, Replacement: Replacement, Properties: Details[].Target.{Name: Name, Path: Path, Change: AttributeChangeType, Before: BeforeValue, After: AfterValue}, BeforeContext: BeforeContext, AfterContext: AfterContext}"
   ```

   É a consulta de "Confira as mudanças de IAM", com a stack e o change set da esteira e com todos os recursos, não só os de IAM: um update da stack de CD pode mudar também o projeto do CodeBuild, o pipeline ou as políticas dos buckets. Em cada `Details[].Target` vêm o caminho da propriedade (`Path`), o `BeforeValue` e o `AfterValue`; um recurso com `Add` não tem detalhes por propriedade, então leia o `AfterContext` dele. Confira com atenção os recursos `AWS::IAM::*` (os papéis `role/cd/...` e as políticas gerenciadas deles) e `AWS::S3::BucketPolicy`. Valores grandes podem vir truncados: a leitura completa é o diff do `infra/cd-pipeline.yaml` no PR. No console, o mesmo antes e depois está em **View details**, na coluna **Property-level changes** do change set (veja "Confira as mudanças de IAM"). Então execute e espere o update:

   ```bash
   aws cloudformation execute-change-set --stack-name tomiyama-cd-dev --change-set-name atualizar \
     --region us-east-2 --profile tomiyama
   aws cloudformation wait stack-update-complete --stack-name tomiyama-cd-dev \
     --region us-east-2 --profile tomiyama
   ```

   O `wait stack-update-complete` só termina bem em `UPDATE_COMPLETE` e sai com erro se o update falhar ou voltar (`UPDATE_ROLLBACK_COMPLETE`). Não use o `wait stack-create-complete` num update: ele conta como sucesso um update ainda em andamento, ou um que falhou e voltou. Atualizar a stack de CD não dispara execução (`RestartExecutionOnUpdate: false`).

### Concluir a conexão no console

Uma conexão criada pelo CloudFormation nasce `PENDING`, e só o console a completa ([AWS::CodeConnections::Connection](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-codeconnections-connection.html), [atualizar uma conexão pendente](https://docs.aws.amazon.com/dtconsole/latest/userguide/connections-update.html)).

1. No console, na região us-east-2, abra Developer Tools > Settings > Connections (https://console.aws.amazon.com/codesuite/settings/connections).
2. Escolha `cd-tomiyama-dev` (status Pending) e depois **Update pending connection**.
3. Instale o app **AWS Connector for GitHub** na conta dona do repositório, ou escolha a instalação que já existe. Em Repository access, prefira **Only select repositories** e marque só `tomiyama-exams`.
4. Escolha **Connect**. O status passa a **Available**. Para conferir pela CLI: `aws codeconnections get-connection --connection-arn <saída ConnectionArn> --query Connection.ConnectionStatus --region us-east-2 --profile tomiyama`.

### Rodar escolhendo o commit

Escolha um commit da linha principal do `main`: o merge de um PR ou um commit feito direto nele (`git fetch origin` e `git log --first-parent --oneline origin/main`). Um commit de dentro de uma branch mesclada é recusado no build.

- **Console:** CodePipeline > `tomiyama-cd-dev` > **Release change**. Em **Source revision override**, informe o SHA completo do commit, com 40 caracteres (`git rev-parse <sha curto>`). Com o SHA curto, o build falha e mostra o `git rev-parse` a rodar.
- **CLI:**

  ```bash
  aws codepipeline start-pipeline-execution --name tomiyama-cd-dev --region us-east-2 --profile tomiyama \
    --source-revisions actionName=Source,revisionType=COMMIT_ID,revisionValue=<sha completo>
  ```

Sem a troca de revisão, a esteira usa a ponta do `main`. O log do build mostra o commit e o resultado da conferência do `main`.

**Ver o change set e aprovar.** A execução para na ação `ApproveChangeSet`, que mostra o commit e um link para a stack. No console, abra CloudFormation > Stacks > `tomiyama-dev` > **Change sets** > `codepipeline-changeset` e confira cada recurso. Se `UserPool` ou uma tabela aparecer com Replacement `True` ou `Conditional`, rejeite (veja "Pool do Cognito no prod"). Pela CLI:

```bash
aws cloudformation describe-change-set --stack-name tomiyama-dev --change-set-name codepipeline-changeset \
  --region us-east-2 --profile tomiyama \
  --query "Changes[].ResourceChange.[Action,LogicalResourceId,Replacement]" --output table
```

**No prod, confira também o `AllowedOrigin`.** A regra que recusa `localhost` no prod só age na execução do change set, depois da aprovação, e a criação do change set passa sem aviso. Antes de aprovar, confira o valor dele no change set (veja "Conferir antes de aprovar", em "CORS e Amplify").

**Confira as mudanças de IAM.** Com o limite de permissões nos papéis das funções (card #179), uma política ampla no papel de uma função não passa do limite, e a revisão do PR e a do change set deixaram de ser a única proteção da esteira. Elas continuam sendo a proteção dos dados do app, que o limite deixa as funções alcançar (veja "O que continua aberto", em "Limite de permissões dos papéis das funções"). Antes de aprovar, procure no change set os recursos `AWS::IAM::Role` (os papéis das funções, que o SAM gera com o nome `<Função>Role`) com Action `Modify` ou `Add`, e qualquer outro recurso `AWS::IAM::*`. Num papel com `Modify`, os detalhes dizem que propriedade mudou: `Policies` (as políticas inline, inclusive as que o SAM gera dos templates de política, como `DynamoDBReadPolicy`) ou `ManagedPolicyArns` (as políticas gerenciadas). O change set também mostra o antes e o depois de cada propriedade que muda, inclusive o texto das políticas. No console, na página do change set, a seção **Changes** tem uma linha por recurso; na coluna **Property-level changes** da linha do papel, escolha **View details**. Abre a página de mudanças por propriedade do recurso, com a tabela **Property-level changes** (**Path**, **Change type**, **Before value** e **After value** de cada propriedade afetada) e as visões **Before** e **After** da configuração do recurso no template; marque uma linha da tabela para destacá-la nas duas visões ([ver um change set](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/using-cfn-updating-stacks-changesets-view.html)). Pela CLI, o `describe-change-set` com `--include-property-values` (primeiro comando abaixo) traz, em cada `Details[].Target`, o caminho da propriedade (`Path`), o `BeforeValue` e o `AfterValue`, e, em cada recurso, o `BeforeContext` e o `AfterContext`: o recurso antes e depois da mudança, num texto JSON. Um papel com `Add` não tem detalhes por propriedade: leia o `AfterContext` dele. Valores grandes podem vir truncados, então a leitura completa é o template processado do change set (segundo comando, nos recursos `AWS::IAM::Role`) ou o diff do `infra/template.yaml` no PR.

```bash
aws cloudformation describe-change-set --stack-name tomiyama-dev --change-set-name codepipeline-changeset \
  --include-property-values --region us-east-2 --profile tomiyama --output json \
  --query "Changes[?starts_with(ResourceChange.ResourceType, 'AWS::IAM::')].ResourceChange.{Action: Action, LogicalId: LogicalResourceId, Type: ResourceType, Properties: Details[].Target.{Name: Name, Path: Path, Change: AttributeChangeType, Before: BeforeValue, After: AfterValue}, BeforeContext: BeforeContext, AfterContext: AfterContext}"
aws cloudformation get-template --stack-name tomiyama-dev --change-set-name codepipeline-changeset \
  --template-stage Processed --region us-east-2 --profile tomiyama --output json
```

Rejeite o change set se:

- um papel perder o `PermissionsBoundary`, ou ele ganhar outro valor, ou o parâmetro `FunctionPermissionsBoundary` mudar (o deploy falharia de todo jeito, porque o papel de execução não tira nem troca o limite, mas isso pede explicação no PR);
- aparecer permissão de IAM (`iam:*`, `iam:PassRole`, `iam:PutRolePolicy`, `iam:AttachRolePolicy` e afins) ou permissão sobre a esteira (os papéis `role/cd/...`, os buckets dela, o projeto do CodeBuild, o pipeline ou a conexão). O limite as corta, então elas não fazem efeito, mas mostram um PR que não entendeu o limite;
- aparecer acesso novo a dados (outra tabela, `Scan` onde havia `GetItem`, o bucket de imagens, os grupos do Cognito) que o PR não justifica, ou um `"*"` novo em `Action` ou `Resource`;
- aparecer política de recurso nova ou mudada (`AWS::S3::BucketPolicy`, `AWS::Lambda::Permission`) que dê acesso a outro principal.

Para aprovar ou rejeitar no console, use CodePipeline > `tomiyama-cd-dev` > **Review**. Pela CLI, leia o token com `aws codepipeline get-pipeline-state --name tomiyama-cd-dev --region us-east-2 --profile tomiyama --query "stageStates[?stageName=='Deploy'] | [0].actionStates[?actionName=='ApproveChangeSet'] | [0].latestExecution.token" --output text` e rode `aws codepipeline put-approval-result --pipeline-name tomiyama-cd-dev --region us-east-2 --profile tomiyama --stage-name Deploy --action-name ApproveChangeSet --result summary="conferido",status=Approved --token <token>` (ou `status=Rejected`). Rejeitar, ou deixar passar 7 dias sem resposta, encerra a execução sem mudar a stack ([aprovações](https://docs.aws.amazon.com/codepipeline/latest/userguide/approvals.html)). O change set fica na stack até a próxima execução substituí-lo.

### Primeiro deploy: dois passos

O dev ainda roda código anterior aos perfis, sem o `by_profile_belt`. Pela esteira, a ordem é a de "Ordem de deploy da etapa 3c", acima:

1. Rode a esteira com o commit `c603913` (o main até a etapa 3b / pendências da 3a; SHA completo com `git rev-parse c603913`). Ele é o merge de um PR, na linha de primeiro pai do `main`, então passa pela conferência do build; o commit das etapas 1 e 2, se for preciso, também tem de ser o merge do PR delas. Esse primeiro change set também associa o papel de execução à stack, que não tinha papel. Antes de aprovar, confira no change set que os parâmetros são os atuais. Depois da execução, confira que a stack terminou em `UPDATE_COMPLETE` e que o marcador v2 existe (o `aws dynamodb get-item` do passo 1 da seção 3c). Se o CloudFormation recusar, no mesmo passo, criar o índice e mudar a RCU do `by_belt`, faça como em "Primeiro deploy do dev com a etapa 3a": primeiro o commit das etapas 1 e 2, depois o `c603913`.
2. Só então rode a esteira com o `main`. Esse deploy apaga o `by_belt` e devolve as capacidades.

Os dois passos já rodaram no dev (o `c603913` e depois o `main`). Depois do #179, a esteira não aceita mais commits anteriores a ele: veja "Voltar para um commit anterior ao #179".

### Implantar o limite de permissões (#179)

Nada disto roda sem o ok do responsável. A ordem importa: primeiro a stack de CD, depois uma execução da esteira com o `main` que contém o #179.

1. **Publique antes o que falta do `main` anterior ao #179.** Depois do passo 2, a esteira só aceita commits com o #179 (veja "Voltar para um commit anterior ao #179"). Se o `main` tiver mudança do backend ainda não publicada no dev, rode a esteira com ela primeiro. Assim o deploy do passo 4 só põe o limite.
2. **Atualize a stack de CD** com o `infra/cd-pipeline.yaml` do #179 (passo 4 de "Criar a stack de CD": change set `atualizar`, com o mesmo arquivo de parâmetros). No change set, espere `Add` em `FunctionBoundaryPolicy`, `Modify` em `ExecutionComputePolicy` (as condições `iam:PermissionsBoundary`) e em `Pipeline` (o `ParameterOverrides` com `FunctionPermissionsBoundary`), e nenhum Replacement `True`. O `AllowedOrigin` passou a aceitar até 500 caracteres (400 desde o #246): o valor do arquivo de parâmetros tem de caber (o do dev tem cerca de 66). Desse momento em diante, o papel de execução só grava papel de função com o limite. Para desfazer este passo, veja "Voltar a stack de CD para antes do #179".
3. **Ponha o limite nos papéis atuais das funções**, com a sua credencial de administrador (a do `--profile tomiyama`). Os 48 papéis da `tomiyama-dev` ainda não têm limite, e o papel de execução só grava as políticas de um papel que já o tem. A documentação não diz em que ordem o handler do `AWS::IAM::Role` faz as chamadas num update: se ele regravar as políticas (`PutRolePolicy`) antes de pôr o limite (`PutRolePermissionsBoundary`), o deploy do passo 4 cai em AccessDenied. Com o limite já posto, a ordem não importa, e o passo 4 põe o mesmo valor pelo CloudFormation (nada fica fora do template). As funções já passam a rodar com o limite aqui: confira o app logo depois (como no passo 5).

   ```bash
   READ_FAILED=
   BOUNDARY=$(
     aws cloudformation describe-stacks --stack-name tomiyama-cd-dev --region us-east-2 --profile tomiyama \
       --query "Stacks[0].Outputs[?OutputKey=='FunctionPermissionsBoundaryArn'].OutputValue" --output text
   ) || READ_FAILED=1
   ROLES=$(
     aws cloudformation list-stack-resources --stack-name tomiyama-dev --region us-east-2 --profile tomiyama \
       --query "StackResourceSummaries[?ResourceType=='AWS::IAM::Role'].PhysicalResourceId" --output text
   ) || READ_FAILED=1
   BOUNDARY=${BOUNDARY//$'\r'/}; ROLES=${ROLES//$'\r'/}
   echo "$BOUNDARY"; echo "$ROLES" | wc -w
   if [[ -n $READ_FAILED ]]; then
     echo "A AWS CLI falhou ao ler o ARN do limite ou a lista de papéis (o erro dela está acima); resolva-o e rode o bloco de novo. Nenhum papel foi alterado."
   elif [[ ! $BOUNDARY =~ ^arn:aws:iam::[0-9]{12}:policy/cd/cd-tomiyama-dev-function-boundary$ ]]; then
     echo "O ARN do limite veio \"$BOUNDARY\", e não arn:aws:iam::<conta>:policy/cd/cd-tomiyama-dev-function-boundary. Nenhum papel foi alterado."
   elif [[ -z $ROLES || $ROLES == None ]]; then
     echo "Não veio nenhum papel da tomiyama-dev (\"$ROLES\"). Nenhum papel foi alterado."
   else
     for ROLE in $ROLES; do
       aws iam put-role-permissions-boundary --role-name "$ROLE" --permissions-boundary "$BOUNDARY" --profile tomiyama
     done
   fi
   ```

   O bloco só põe o limite se as duas leituras derem certo, o ARN tiver o formato `arn:aws:iam::<conta>:policy/cd/cd-tomiyama-dev-function-boundary` (12 dígitos na conta) e vier algum papel. Senão, ele diz o que deu errado e não altera nenhum papel. A leitura que falha (credencial vencida, sem conexão, limite de chamadas) escreve o erro no terminal e sai com código diferente de zero, e o bloco confere esse código antes de tudo. No `list-stack-resources` isso importa mesmo com o ARN certo: com `--output text`, a AWS CLI escreve uma linha por página, e uma falha no meio da paginação deixaria só parte dos papéis na lista. A primeira linha (`READ_FAILED=`) zera a marca de falha, para o bloco poder ser colado de novo no mesmo terminal. Com `--output text`, a AWS CLI devolve uma linha vazia quando o filtro não acha a saída (a stack de CD ainda sem o #179, por exemplo) e `None` quando a stack não tem `Outputs`; um ARN de outra política também é recusado. A lista de papéis é recusada vazia ou `None`. O bloco não usa `exit`, então pode ser colado num terminal aberto sem fechá-lo. A linha que tira o `\r` é para o Git Bash: a saída de um programa do Windows, como a AWS CLI, pode terminar as linhas com `\r\n`, o Git Bash só tira o `\r` do fim da saída, e, se a lista de papéis vier em mais de uma linha, o último papel de cada linha do meio ficaria com `\r` no nome; no Linux e no macOS a linha não muda nada. O `echo` mostra o ARN e o número de papéis (48 hoje).
4. **Rode a esteira com o commit de merge do #179** (veja "Rodar escolhendo o commit"). No change set, espere `Modify` em cada papel `…FunctionRole` (Replacement `False`), só com `PermissionsBoundary` nos detalhes, sem mudança em `Policies`; o parâmetro `FunctionPermissionsBoundary` aparece com o ARN. Confira e aprove.
5. **Confira:** a stack em `UPDATE_COMPLETE`, o limite num papel qualquer (`aws iam get-role --role-name <papel> --query Role.PermissionsBoundary --profile tomiyama` mostra o ARN) e o app funcionando: entrar, listar alunos, abrir uma ficha, marcar e desmarcar um item, abrir as configurações e uma assinatura. Um AccessDenied no log das funções (`/aws/lambda/tomiyama-dev`) aponta algo que o limite não cobre: amplie o limite na stack de CD.

**Se o deploy do passo 4 falhar.** O rollback volta os papéis ao template anterior, sem limite, e para isso precisaria de `iam:DeleteRolePermissionsBoundary`, que o papel de execução não tem, de propósito. A stack pode parar em `UPDATE_ROLLBACK_FAILED`, com papéis em `UPDATE_FAILED`. Liste esses papéis e retome o rollback pulando-os:

```bash
aws cloudformation list-stack-resources --stack-name tomiyama-dev --region us-east-2 --profile tomiyama \
  --query "StackResourceSummaries[?ResourceStatus=='UPDATE_FAILED'].[LogicalResourceId,ResourceType]" --output table
aws cloudformation continue-update-rollback --stack-name tomiyama-dev --region us-east-2 --profile tomiyama \
  --resources-to-skip <papéis da lista>
```

Os papéis pulados ficam com o limite, embora o template anterior diga que não. Para as funções nada muda (elas já rodavam com o limite desde o passo 3), e o próximo deploy com o #179 o confirma. Não conclua esse rollback com uma credencial que tire o limite.

### Voltar para um commit anterior ao #179

Depois do passo 2 de "Implantar o limite de permissões", a esteira passa `FunctionPermissionsBoundary` no `ParameterOverrides`, e o template de um commit anterior ao #179 não declara esse parâmetro. O CloudFormation recusa parâmetro que o template não declara: a ação `CreateChangeSet` falha com erro de validação, e nada muda na stack. É de propósito: o template antigo não tem o limite, e o papel de execução não o tira. Vale também para o `c603913` e o `main` de "Primeiro deploy: dois passos".

O mesmo vale para o `EmailDomain` (card #246): depois que a stack de CD recebe o `infra/cd-pipeline.yaml` do #246, a esteira o passa em toda execução, mesmo vazio, e recusa um commit anterior ao merge do #246. Publique antes o que faltar do `main` anterior a ele. Um PR que tire o parâmetro do `infra/template.yaml` pede antes uma stack de CD que não o passe. Já o caso inverso, um commit com o #246 numa stack de CD que ainda não passa o parâmetro, é inofensivo: vale o padrão vazio.

- **Para desfazer uma mudança do app,** reverta-a no `main` (um PR com `git revert`) e rode a esteira com o commit de merge desse PR: o template continua com o limite.
- **O rollback automático** de um deploy que falhe depois do #179 não tem esse problema: os dois templates têm o limite, e o CloudFormation só regrava as políticas anteriores, o que o papel de execução pode fazer num papel com o limite.
- **Um `sam deploy` manual de um commit anterior** chega ao CloudFormation (a SAM CLI só manda os parâmetros que o template declara), mas o update tenta tirar o limite dos papéis e cai em AccessDenied (`iam:DeleteRolePermissionsBoundary`). A stack deve voltar sozinha (`UPDATE_ROLLBACK_COMPLETE`): no rollback, o papel de execução repõe o mesmo limite e o código anterior. Se ela parar em `UPDATE_ROLLBACK_FAILED`, faça como em "Se o deploy do passo 4 falhar".
- **Tirar o limite de vez** (voltar ao estado de antes do #179) não é um rollback: exige mudar antes a stack de CD, dando ao papel de execução `iam:DeleteRolePermissionsBoundary`, e é uma decisão do responsável. A ordem segura (primeiro o app sem o limite, depois a stack de CD) está em "Voltar a stack de CD para antes do #179", no caso "Depois do passo 4".

### Voltar a stack de CD para antes do #179

A seção anterior trata da stack do app. Esta desfaz o passo 2 de "Implantar o limite de permissões": volta a `tomiyama-cd-dev` ao `infra/cd-pipeline.yaml` anterior ao #179. Nada disto roda sem o ok do responsável. Antes, veja se não basta ampliar o limite: um AccessDenied nas funções depois do passo 3 se resolve na própria stack de CD do #179 (passo 5 de "Implantar o limite de permissões"), sem voltar nada. Faça com a esteira parada, sem execução esperando aprovação.

**Primeiro, veja em que ponto está.** O primeiro comando lista os papéis que usam a política como limite (o ARN é a saída `FunctionPermissionsBoundaryArn` da stack de CD). O segundo mostra o parâmetro `FunctionPermissionsBoundary` da stack do app: vazio enquanto o passo 4 não rodou, e o ARN depois dele.

```bash
aws iam list-entities-for-policy --policy-arn <saída FunctionPermissionsBoundaryArn> \
  --policy-usage-filter PermissionsBoundary --query "PolicyRoles[].RoleName" --output text --profile tomiyama
aws cloudformation describe-stacks --stack-name tomiyama-dev --region us-east-2 --profile tomiyama \
  --query "Stacks[0].Parameters[?ParameterKey=='FunctionPermissionsBoundary'].ParameterValue" --output text
```

**Antes do passo 3 (a lista de papéis vem vazia).** É seguro voltar direto, porque nenhum papel depende da política. Pegue o template anterior pelo git, num arquivo fora do repositório, e rode o change set `atualizar` do passo 4 de "Criar a stack de CD" com ele e com o mesmo arquivo de parâmetros. `<merge do #179>` é o commit de merge do PR do #179 (`git log --first-parent --oneline origin/main`), e o `^1` é o `main` logo antes dele.

O `^1` só é o template certo enquanto nenhum PR posterior ao #179 tiver mudado o `infra/cd-pipeline.yaml`. Confira, depois de um `git fetch origin`, com `git log --first-parent --oneline <merge do #179>..origin/main -- infra/cd-pipeline.yaml`: fora o PR intermediário do caso "Depois do passo 4", que a volta desfaz de propósito, a lista tem de vir vazia. O `--first-parent` mostra cada PR pelo commit de merge dele ("Merge pull request #N"); sem ele, a lista traria os commits de dentro da branch do PR, e não o merge. Se vier outro commit, a volta pelo `^1` desfaria as mudanças dele também, e o change set mostraria mais do que o esperado. Nesse caso, faça antes o PR que reverte o #179 no `main` (o último item da lista depois do bloco), resolvendo os conflitos com as mudanças posteriores. No diff dele, o `infra/cd-pipeline.yaml` só pode perder o que o #179 pôs. Depois, troque no `git show` o `<merge do #179>^1` pelo commit de merge desse PR.

Na raiz do repositório:

```bash
git fetch origin
TEMPLATE_FILE="$(cygpath -m ~ 2>/dev/null || echo ~)/cd-pipeline-antes-179.yaml"
PARAMS_FILE="$(cygpath -m ~ 2>/dev/null || echo ~)/tomiyama-cd-dev.json"
git show <merge do #179>^1:infra/cd-pipeline.yaml > "$TEMPLATE_FILE"
aws cloudformation create-change-set --stack-name tomiyama-cd-dev --change-set-name atualizar \
  --change-set-type UPDATE --template-body "file://$TEMPLATE_FILE" \
  --parameters "file://$PARAMS_FILE" \
  --capabilities CAPABILITY_NAMED_IAM --region us-east-2 --profile tomiyama
aws cloudformation wait change-set-create-complete --stack-name tomiyama-cd-dev \
  --change-set-name atualizar --region us-east-2 --profile tomiyama
aws cloudformation describe-change-set --stack-name tomiyama-cd-dev --change-set-name atualizar \
  --region us-east-2 --profile tomiyama --output table \
  --query "{Status: Status, StatusReason: StatusReason, Changes: Changes[].ResourceChange.[Action,LogicalResourceId,ResourceType,Replacement]}"
```

Espere `Remove` em `FunctionBoundaryPolicy`, `Modify` em `ExecutionComputePolicy` (saem as condições `iam:PermissionsBoundary`) e em `Pipeline` (o `ParameterOverrides` perde o `FunctionPermissionsBoundary`), e nenhum Replacement `True`. O `AllowedOrigin` volta a aceitar até 600 caracteres, então o valor do arquivo de parâmetros continua cabendo. Veja o antes e o depois de cada propriedade, execute e espere o update com os comandos do passo 4 de "Criar a stack de CD". Depois disso:

- a saída `FunctionPermissionsBoundaryArn` some, e o laço do passo 3 de "Implantar o limite de permissões", se alguém o rodar, para sem alterar papel;
- a esteira deixa de passar `FunctionPermissionsBoundary` e volta a aceitar commits anteriores ao #179 (o que diz "Voltar para um commit anterior ao #179" vale só com a stack de CD do #179). Um deploy do `main` com o #179 não põe o limite: o parâmetro não vem, a stack do app não tem outro valor nele (o segundo comando do começo desta seção veio vazio), e o padrão do template é vazio;
- o `main` continua com o #179, e o próximo change set `atualizar` com o `infra/cd-pipeline.yaml` dele põe a política e as condições de volta. Para a volta durar, reverta o #179 no `main` (um PR com `git revert -m 1 <merge do #179>`) e use o arquivo desse `main`. Se o PR intermediário do caso "Depois do passo 4" já entrou no `main`, reverta-o antes, no mesmo PR (`git revert -m 1 <merge do PR intermediário>` e só depois o do #179): na ordem inversa, o revert do #179 dá conflito, porque os dois mexem nas mesmas linhas. O revert apaga também os testes do #179. Pelo `tests/regression/README.md`, o PR mantém o `tests/regression/test_179_readme_template_cd_passa_do_template_body.py`, que vale para qualquer template; as regressões que leem as seções do #179 saem com elas, e o PR explica a mudança, como esse README pede para uma regra que mudou de propósito.

**Depois do passo 3 e antes do passo 4 (papéis na lista; o parâmetro do app vazio).** É também o estado depois de "Se o deploy do passo 4 falhar", com papéis pulados no rollback. O limite foi posto à mão, e o template do app não o tem: tire-o à mão, com a mesma credencial de administrador (o inverso do passo 3), e rode de novo o `list-entities-for-policy` acima. Com a lista vazia, siga como em "Antes do passo 3".

```bash
READ_FAILED=
APP_BOUNDARY=$(
  aws cloudformation describe-stacks --stack-name tomiyama-dev --region us-east-2 --profile tomiyama \
    --query "Stacks[0].Parameters[?ParameterKey=='FunctionPermissionsBoundary'].ParameterValue" --output text
) || READ_FAILED=1
ROLES=$(
  aws cloudformation list-stack-resources --stack-name tomiyama-dev --region us-east-2 --profile tomiyama \
    --query "StackResourceSummaries[?ResourceType=='AWS::IAM::Role'].PhysicalResourceId" --output text
) || READ_FAILED=1
APP_BOUNDARY=${APP_BOUNDARY//$'\r'/}; ROLES=${ROLES//$'\r'/}
if [[ -n $READ_FAILED ]]; then
  echo "A AWS CLI falhou ao ler o parâmetro FunctionPermissionsBoundary ou a lista de papéis da tomiyama-dev (o erro dela está acima); resolva-o e rode o bloco de novo. Nenhum papel foi alterado."
elif [[ $APP_BOUNDARY =~ ^arn:aws:iam::[0-9]{12}:policy/ ]]; then
  echo "O parâmetro FunctionPermissionsBoundary da tomiyama-dev tem o ARN \"$APP_BOUNDARY\": é o caso \"Depois do passo 4\". Nenhum papel foi alterado."
elif [[ -n $APP_BOUNDARY ]]; then
  echo "O parâmetro FunctionPermissionsBoundary da tomiyama-dev veio \"$APP_BOUNDARY\", um valor inesperado (nem vazio nem um ARN de política). Nenhum papel foi alterado."
elif [[ -z $ROLES || $ROLES == None ]]; then
  echo "Não veio nenhum papel da tomiyama-dev (\"$ROLES\"). Nenhum papel foi alterado."
else
  for ROLE in $ROLES; do
    aws iam delete-role-permissions-boundary --role-name "$ROLE" --profile tomiyama
  done
fi
```

O bloco lê antes o parâmetro `FunctionPermissionsBoundary` da `tomiyama-dev` (o segundo comando do começo desta seção) e só tira o limite se as duas leituras derem certo, o parâmetro vier vazio e vier algum papel. A leitura que falha (credencial vencida, sem conexão, limite de chamadas) não escreve nada na saída, e o `$( )` daria o mesmo vazio de um parâmetro vazio. Por isso o bloco confere antes o código de saída das duas leituras: se alguma falhou, ele diz isso e não altera nenhum papel, mesmo que a outra tenha dado certo (no `list-stack-resources`, uma falha no meio da paginação deixaria só parte dos papéis). Com um ARN de política, o caso é "Depois do passo 4", em que o template do app diz que os papéis têm o limite; com outro valor não vazio (`None`, por exemplo), o bloco diz que o valor é inesperado. Nos dois casos, ele não altera nenhum papel. Como o do passo 3, ele zera a marca de falha na primeira linha, não usa `exit` e tira o `\r` do Git Bash.

**Depois do passo 4 (papéis na lista; o parâmetro do app com o ARN).** Não é um rollback, e o template anterior, aplicado direto, não serve:

- os papéis têm o limite pelo template do app, e nenhum dos dois papéis de execução o tira. O do #179 não tem `iam:DeleteRolePermissionsBoundary`, de propósito, e o de antes do #179 não tem nenhuma ação de limite (nem `iam:PutRolePermissionsBoundary` nem `iam:DeleteRolePermissionsBoundary`). Tirar o limite à mão, como no caso anterior, deixaria o template do app dizendo que os papéis o têm;
- com o template anterior, a esteira deixa de passar `FunctionPermissionsBoundary`. É preciso conferir o que a ação `CHANGE_SET_REPLACE` faz com um parâmetro que não vem no `ParameterOverrides`. Se ela usa o padrão do template (vazio), o próximo deploy do `main` tenta tirar o limite e cai em AccessDenied. Se mantém o valor anterior (o ARN), os papéis continuam apontando para a política que a volta da stack de CD apaga;
- o `Remove` de `FunctionBoundaryPolicy` tentaria apagar uma política que os papéis usam como limite. Também é preciso conferir se o IAM recusa isso (e o update da stack de CD volta) ou se apaga a política e deixa os papéis com um limite que não existe mais.

O caminho abaixo não depende dessas respostas. A ordem segura é **primeiro o app sem o limite, depois a stack de CD**. É o "Tirar o limite de vez" de "Voltar para um commit anterior ao #179", e é uma decisão do responsável:

1. **Um PR no `infra/cd-pipeline.yaml`** que mantém a `FunctionBoundaryPolicy` (os papéis ainda a usam) e:
   - dá ao papel de execução `iam:DeleteRolePermissionsBoundary` nos papéis `role/<AppStackName>-*`;
   - tira a condição `iam:PermissionsBoundary` de `iam:CreateRole`, `iam:PutRolePolicy`, `iam:UpdateAssumeRolePolicy` e `iam:AttachRolePolicy` (este continua só com a `AWSLambdaBasicExecutionRole`), como antes do #179. Um papel sem limite não atende a condição, e a ordem em que o handler do `AWS::IAM::Role` faz as chamadas não está documentada. O `iam:PutRolePermissionsBoundary` fica com a condição: se o deploy do passo 3 abaixo falhar, o rollback consegue repor o limite;
   - passa `"FunctionPermissionsBoundary": ""` no `ParameterOverrides` do pipeline, explícito, para não depender do que a ação faz com um parâmetro ausente.

   Essas mudanças quebram testes do #179 em três arquivos, que precisam mudar no mesmo PR: `tests/test_cd_function_boundary.py` (as condições do papel de execução e o ARN no `ParameterOverrides`), `tests/test_cd_pipeline_template.py` (por exemplo, `test_parameter_overrides_fit_codepipeline_with_the_longest_values` e `test_execution_role_iam_actions_stay_in_the_app_prefix`) e `tests/test_cd_pipeline_template_qa.py` (por exemplo, `test_execution_role_covers_the_properties_the_app_uses` e a guarda de propriedades, `test_property_guard_catches_a_new_property` e `test_property_guard_accepts_the_boundary_the_pipeline_passes`).
2. **Atualize a stack de CD** com o template desse PR (passo 4 de "Criar a stack de CD"). Espere `Modify` em `ExecutionComputePolicy` e em `Pipeline`, sem `Remove`.
3. **Rode a esteira com o `main`.** No change set, espere `Modify` em cada papel `…FunctionRole`, só com `PermissionsBoundary` nos detalhes, e o parâmetro `FunctionPermissionsBoundary` vazio. É o único change set em que um papel perde o limite de propósito: o primeiro item de "Rejeite o change set se", em "Rodar escolhendo o commit", não vale aqui. Depois, confira o app (como no passo 5 de "Implantar o limite de permissões") e rode de novo o `list-entities-for-policy` do começo desta seção: a lista tem de vir vazia. Se o objetivo era só tirar o limite, dá para parar aqui.
4. **Só então volte a stack de CD ao template anterior**, como em "Antes do passo 3". O `Remove` de `FunctionBoundaryPolicy` agora apaga uma política que nenhum papel usa. O `FunctionPermissionsBoundary` do app continua vazio, seja pelo padrão do template, seja pelo valor anterior (o vazio do passo 3 acima).

### Papel guardado na stack e o `sam deploy` manual

Depois do primeiro deploy pela esteira, a stack `tomiyama-dev` guarda o papel `cd-tomiyama-dev-cfn-exec`. O CloudFormation passa a usá-lo em toda operação da stack, inclusive num `sam deploy` manual sem `--role-arn`, e quem roda o deploy nem precisa de `iam:PassRole`. Não dá para tirar o papel da stack, só trocá-lo por outro num update ([papel de serviço](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/using-iam-servicerole.html)). Na prática:

- No deploy manual, o CloudFormation também usa só as permissões do papel, mesmo quando quem roda é um administrador. Um recurso de tipo que o papel não cobre falha com AccessDenied, e a stack volta. Amplie o papel na stack de CD antes. Esse limite vale para o que o CloudFormation faz direto. O código de uma função roda com o papel dela, que o deploy pode ampliar só até o limite de permissões (veja "Limite de permissões dos papéis das funções", card #179).
- **O limite no deploy manual.** Num update, a SAM CLI reaproveita o valor anterior de um parâmetro que não vem no `--parameter-overrides`, então o `sam deploy` manual da `tomiyama-dev` mantém o `FunctionPermissionsBoundary` que a esteira passou (o comando abaixo continua valendo). Não o mande vazio: o papel de execução não tira o limite, e o deploy volta. O primeiro deploy com o #179 vai pela esteira (veja "Implantar o limite de permissões"); num deploy manual, ele precisaria de `FunctionPermissionsBoundary=<saída FunctionPermissionsBoundaryArn da stack de CD>` no `--parameter-overrides`, porque um parâmetro novo não tem valor anterior e, vazio, o template não põe o limite. Numa stack que a esteira nunca tocou (outro nome, outra conta), o parâmetro é opcional e, vazio, nada muda.
- O papel lê o código das funções no bucket de pacotes da esteira e no bucket gerenciado do SAM CLI (`aws-sam-cli-managed-default-samclisourcebucket-…`), **só no prefixo `tomiyama-dev/`**. O `infra/samconfig.example.toml` já usa `s3_prefix = "tomiyama-dev"`. Na linha de comando, acrescente `--s3-prefix`:

  ```bash
  sam deploy --stack-name tomiyama-dev --region us-east-2 --profile tomiyama \
    --capabilities CAPABILITY_IAM CAPABILITY_AUTO_EXPAND --resolve-s3 --s3-prefix tomiyama-dev \
    --parameter-overrides Environment=dev AdminEmail=voce@example.com
  ```

- Executar qualquer change set, inclusive o de um `sam deploy`, apaga os outros change sets da stack ([executar um change set](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/using-cfn-updating-stacks-changesets-execute.html)). Se a esteira estiver esperando aprovação, ela falha no `CHANGE_SET_EXECUTE` sem mudar nada. Rode a esteira de novo.

### Quando não há mudanças

Sem nada a mudar (o mesmo commit de novo, ou um commit que só mexeu no frontend), o CloudFormation não cria um change set vazio: o change set termina em `FAILED`, com o motivo de que não há mudanças. A documentação do CloudFormation não traz o texto desse motivo (procurado em 2026-12-25 no guia do usuário e na referência da API). Há mais de um: o [código da AWS CLI](https://github.com/aws/aws-cli/blob/v2/awscli/customizations/cloudformation/deployer.py) trata como "sem mudanças" um change set cujo `StatusReason` contém um destes dois:

- `The submitted information didn't contain changes.`
- `No updates are to be performed`, que a documentação da AWS só mostra como erro do `UpdateStack`, [num exemplo do CodePipeline](https://docs.aws.amazon.com/codepipeline/latest/userguide/actions-invoke-lambda-function.html).

Não foi conferido qual dos dois a nossa esteira mostra. Trate qualquer outro motivo como uma falha de verdade.

**O motivo pode ser de uma execução anterior.** O change set `codepipeline-changeset` fica na stack até outro substituí-lo. Se a execução falhar antes disso, o `describe-change-set` pode mostrar o `FAILED` por falta de mudanças de uma execução anterior. Por isso, leia também o `CreationTime`, a hora de criação do change set, [que vem em UTC](https://docs.aws.amazon.com/AWSCloudFormation/latest/APIReference/API_DescribeChangeSet.html), e compare com a hora de início do estágio `Deploy` da execução (no console, nos detalhes da execução, o início da ação `CreateChangeSet`, a primeira do estágio), no mesmo fuso: 18:00 em UTC são 15:00 em Brasília. Não use o início da execução inteira: no modo `QUEUED`, ela pode começar e esperar na fila enquanto a anterior ainda cria o change set dela. Se o `CreationTime` for anterior ao início do `Deploy`, ou se a execução nem chegou ao `Deploy`, o motivo não é dela: veja o erro da ação na própria execução.

A documentação do CodePipeline não descreve o que a ação `CHANGE_SET_REPLACE` faz quando não há mudanças (consultada na [referência da ação](https://docs.aws.amazon.com/codepipeline/latest/userguide/action-reference-CloudFormation.html) e nas [propriedades de configuração](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/continuous-delivery-codepipeline-action-reference.html)). Em qualquer caso, nada muda na stack do app. Se a ação falhar, a execução para ali; se ela passar, rejeite a aprovação. O `sam package` guarda o código pelo hash do conteúdo, então um commit que não muda o código não gera pacote novo, e as funções não mudam.

### Custo estimado

Preços de us-east-2, tirados da lista de preços pública da AWS (Price List API, publicação de 2026-09 a 2026-11) e das páginas de preço do [CodePipeline](https://aws.amazon.com/codepipeline/pricing/), do [CodeBuild](https://aws.amazon.com/codebuild/pricing/) e do [S3](https://aws.amazon.com/s3/pricing/):

| Item | Uso por deploy (estimado) | Preço | Cota grátis por mês (não expira) |
| --- | --- | --- | --- |
| CodePipeline V2 | cerca de 10 minutos de ação (`Source` ~1, `Build` ~5, change set ~1, execução ~3; a aprovação manual não é cobrada) | US$ 0,002 por minuto de ação | 100 minutos de ação |
| CodeBuild arm1.small | cerca de 5 min (instalar o SAM CLI, `sam build` e `sam package`) | US$ 0,0034 por minuto | 100 minutos (general1.small ou arm1.small) |
| S3 | menos de 1 MB por versão de código e algumas dezenas de requisições | US$ 0,023 por GB-mês; US$ 0,005 por 1.000 PUT; US$ 0,0004 por 1.000 GET | — |
| KMS (chave gerenciada `aws/s3`) | algumas requisições | US$ 0,03 por 10.000 requisições | 20.000 requisições |

Dentro da cota gratuita cabem cerca de 10 deploys por mês sem custo de CodePipeline e cerca de 20 sem custo de CodeBuild. Acima disso, cada deploy custa cerca de US$ 0,02 de CodePipeline e US$ 0,02 de CodeBuild, uns US$ 0,04 no total. O primeiro deploy do dev (`c603913`, com a carga e as migrações do `InitialData`) leva alguns minutos a mais na execução. Parada, a esteira só custa o armazenamento dos pacotes, frações de centavo por mês. A conexão e os logs do build (poucos KB por execução) não foram estimados.

### Remover a stack de CD

1. **Antes, decida o papel da stack do app.** Ela guarda o papel `cd-tomiyama-dev-cfn-exec`, que é apagado junto com a stack de CD. Depois disso, toda operação na stack do app falha até alguém informar outro papel. Se a stack do app continua, troque o papel num update (`sam deploy --stack-name tomiyama-dev --region us-east-2 --profile tomiyama … --role-arn <ARN de um papel com as mesmas permissões>`) antes de apagar a stack de CD. Se a stack do app também sai, apague-a primeiro.
   A stack de CD também tem a política de limite dos papéis das funções (`FunctionBoundaryPolicy`, card #179). Se a stack do app continua, os papéis das funções não podem ficar presos a um limite que vai sumir: no mesmo update, passe `FunctionPermissionsBoundary` vazio (o papel novo precisa de `iam:DeleteRolePermissionsBoundary` nos papéis das funções) ou o ARN de outra política de limite, fora da stack de CD. Só então apague a stack de CD.
2. **Esvazie os dois buckets**, porque o CloudFormation só apaga bucket vazio: `aws s3 rm s3://<ArtifactsBucketName> --recursive --region us-east-2 --profile tomiyama` e `aws s3 rm s3://<PackagesBucketName> --recursive --region us-east-2 --profile tomiyama` (os nomes estão nas saídas da stack). Sem os pacotes, um deploy manual que falhe no meio não tem para onde voltar as funções, então faça o próximo deploy manual com cuidado.
3. **Apague a stack:** `aws cloudformation delete-stack --stack-name tomiyama-cd-dev --region us-east-2 --profile tomiyama`, e depois `aws cloudformation wait stack-delete-complete --stack-name tomiyama-cd-dev --region us-east-2 --profile tomiyama`. A conexão vai junto. O app AWS Connector continua instalado no GitHub; remova-o lá se não for mais usar.

## Deploy do prod

O prod roda num projeto da AWS só dele, separado do dev, e só recebe deploy pela esteira: uma segunda stack de CD, criada a partir do mesmo `infra/cd-pipeline.yaml`. Foi o caminho decidido pelo responsável em 2026-12-17 (card #133). Esta seção diz só o que muda no prod; os passos estão nas seções do dev citadas em cada item. Nada daqui roda sem o ok do responsável.

**Sem `sam deploy` no prod.** O deploy manual roda com a credencial de quem o executa, a partir da máquina dele, e pode subir código local que não passou por PR. Na esteira, todo deploy sai de um commit da linha principal do `main`, conferido no build, e passa pela aprovação do change set. Por isso o `infra/samconfig.example.toml` não tem bloco do prod.

### Dev e prod lado a lado

| Item | dev | prod |
| --- | --- | --- |
| Projeto da AWS | o do dev | um projeto só do prod (veja "Nada além do prod no projeto") |
| Região | us-east-2 | us-east-2, a mesma |
| Perfil da CLI | `tomiyama` | `tomiyama-prod` |
| Stack do app | `tomiyama-dev` | `tomiyama-prod` |
| Stack de CD e nome do pipeline | `tomiyama-cd-dev` | `tomiyama-cd-prod` |
| Conexão com o GitHub | `cd-tomiyama-dev` | `cd-tomiyama-prod` |
| Arquivo de parâmetros da stack de CD, fora do repositório | `~/tomiyama-cd-dev.json` | `~/tomiyama-cd-prod.json` |
| Deploy | esteira ou `sam deploy` manual | só a esteira |
| Parâmetro `Environment` | `dev` | `prod` |
| Parâmetro `AllowedOrigin` | `http://localhost:5173,https://main.<appid>.amplifyapp.com` (o front local e o app do dev) | só `https://prod.<appid>.amplifyapp.com`, com o `<appid>` do app do prod |
| App do Amplify | o do dev, no projeto do dev ([`frontend/AMPLIFY.md`](../frontend/AMPLIFY.md)) | um app próprio, no projeto do prod, que publica a branch `prod` ([`frontend/AMPLIFY.md`, na parte do prod](../frontend/AMPLIFY.md#app-do-prod)) |
| Parâmetro `AdminEmail` | o atual da `tomiyama-dev` | o e-mail real do examinador inicial do prod, escolhido uma vez e nunca trocado |
| Parâmetro `BudgetLimitUsd` | `1`, o padrão | o valor escolhido pelo responsável (veja "Preparar o projeto do prod") |
| Parâmetro `EmailDomain` | vazio; o dev o ignora e usa sempre o envio padrão do Cognito | vazio até o domínio estar verificado e o SES fora do sandbox; depois, o domínio próprio (veja "E-mails do prod pelo Amazon SES") |

O pipeline tem o nome da stack de CD (`Name: !Ref AWS::StackName`), e a conexão se chama `cd-<AppStackName>`. O orçamento do app (`<stack do app>-mensal`) não tem filtro: soma tudo o que o projeto gasta. No projeto do prod, ele mede o prod e a esteira dele.

### Nada além do prod no projeto

Algumas permissões valem para todos os pools do Cognito e todas as HTTP APIs da conta e da região, porque os IDs deles são aleatórios e não existem antes da stack:

- o limite dos papéis das funções (`FunctionBoundaryPolicy`, declaração `AppUserPools`) libera `AdminAddUserToGroup` e `ListUsersInGroup` em `userpool/*`;
- o papel de execução (`cd-<AppStackName>-cfn-exec`, política `ExecutionIdentityApiPolicy`) muda e apaga pools, grupos e contas em `userpool/*`, cria pools em `*` (o `CreateUserPool` não tem permissão por recurso) e mexe nas HTTP APIs em `/apis/*`;
- no app, a `PostConfirmationFunction` tem `AdminAddUserToGroup` em `userpool/*`.

Com o prod sozinho no projeto, esse escopo só alcança o pool e a API do prod. **Nunca implante o dev, nem outra stack com pool do Cognito ou HTTP API, no projeto do prod; e nunca implante o prod no projeto do dev.** Numa conta compartilhada, o papel de execução do dev mexeria nos grupos e nas contas do pool do prod, e o limite das funções do dev deixaria passar `AdminAddUserToGroup` no pool do prod (o grupo `admin` incluído). Se um dia for preciso juntar os dois, antes restrinja essas permissões nas duas stacks, por tag ou pelo ARN do pool, num PR próprio.

Para conferir o que há no projeto do prod:

```bash
aws cloudformation list-stacks --region us-east-2 --profile tomiyama-prod \
  --query "StackSummaries[?StackStatus!='DELETE_COMPLETE'].[StackName,StackStatus]" --output table
aws cognito-idp list-user-pools --max-results 60 --region us-east-2 --profile tomiyama-prod \
  --query "UserPools[].[Name,Id]" --output text
aws apigatewayv2 get-apis --region us-east-2 --profile tomiyama-prod --query "Items[].Name" --output text
```

Antes do primeiro deploy, só pode aparecer a `tomiyama-cd-prod`, depois de criada, e a `tomiyama-prod` só se a esteira já rodou: em `REVIEW_IN_PROGRESS`, sem recursos, enquanto o primeiro change set dela espera a aprovação ou depois de rejeitado (um change set de uma stack nova cria a stack nesse status, sem template nem recursos, até ser executado; veja o `ChangeSetType` em [CreateChangeSet](https://docs.aws.amazon.com/AWSCloudFormation/latest/APIReference/API_CreateChangeSet.html)), ou em `ROLLBACK_COMPLETE` ou `ROLLBACK_FAILED`, depois de um primeiro deploy que falhou (nos dois casos, veja o item 3 de "Primeira execução no prod"). Depois dele, só as stacks `tomiyama-cd-prod` e `tomiyama-prod`, o pool `tomiyama-prod-users` e uma HTTP API. Uma stack `aws-sam-cli-managed-default` na lista é sinal de um `sam deploy` manual no projeto do prod.

### Preparar o projeto do prod

1. **Projeto.** Crie o projeto do prod em AWS Settings ([settings.aws.com](https://settings.aws.com/)) e confira a região em AWS Settings > View all projects > Overview > Additional Info > Region. Tem de ser us-east-2, a mesma do dev: todos os projetos ficam na região escolhida pelo endereço de contato, e os comandos deste README usam `--region us-east-2`.
2. **Perfil da CLI.** Rode `aws login --profile tomiyama-prod` e, no navegador, entre no projeto do prod, não no do dev; se a CLI pedir a região, informe `us-east-2`. Versões antigas da AWS CLI v2 não têm o comando `login`, e não conferimos a partir de qual versão ele existe: se a CLI disser que não conhece o comando, atualize a AWS CLI v2 ([instalar ou atualizar](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html)) e rode o login de novo. Confira a conta com `aws sts get-caller-identity --region us-east-2 --profile tomiyama-prod --query Account --output text`: o número tem de ser diferente do que o mesmo comando dá com o perfil do dev (não anote o número em arquivo do repositório). Se for igual, o login entrou no projeto do dev: refaça-o antes de qualquer outro comando. Daqui em diante, todo comando do prod leva `--profile tomiyama-prod`; com o perfil do dev, ele age no projeto do dev.
3. **Plano e limite de gastos.** Em AWS Settings > Billing, confira o plano do projeto do prod e o limite de gastos (spend limit). O prod usa o DynamoDB on-demand, que cobra por requisição, com o PITR, que cobra pelo tamanho das tabelas (veja "Parâmetros do template"); a esteira custa, por deploy, o mesmo que a do dev (veja "Custo estimado"; não foi conferido se as cotas grátis de lá valem de novo no projeto do prod). O que acontece com o projeto e com os dados dele quando acabam os créditos ou o prazo do plano gratuito também não foi conferido: antes de pôr dados reais no prod, o responsável confere isso em AWS Settings > Billing. O limite de gastos pausa o projeto quando é atingido, o que tira o prod do ar; perto dele, a SCP da AWS também nega criar stacks, projetos do CodeBuild e pipelines (veja "Criar a stack de CD"). O plano e o limite são decisão do responsável.
4. **`BudgetLimitUsd`.** É o limite mensal, em dólares, do alerta do AWS Budgets: um e-mail ao `AdminEmail` quando o gasto real passa de 80% dele e quando a previsão passa de 100%. Escolha um valor acima do gasto esperado do prod e abaixo do limite de gastos, para o alerta chegar antes da pausa. Na stack de CD, o valor tem até 7 dígitos inteiros e até 2 casas decimais, separadas por ponto (`12.5`), sem sinal.

### Ordem com o front do prod

O `AllowedOrigin` do prod precisa do domínio do app do Amplify do prod, e o front precisa das saídas da stack do prod. Por isso, a ordem é:

1. Crie a branch `prod` do repositório, no commit da primeira execução (o critério está no item 1 de "Primeira execução no prod"). Crie o app do Amplify do prod, no projeto do prod, com essa branch, para saber o domínio: `https://prod.<appid>.amplifyapp.com` (o `<appid>` aparece no console do Amplify; `prod` é a branch publicada). O primeiro build para de propósito, porque ainda não há variáveis. Logo depois, desligue o build automático do app.
2. Crie a stack de CD do prod com esse domínio no `AllowedOrigin` (veja "Criar a stack de CD do prod").
3. Rode a esteira (veja "Primeira execução no prod").
4. Leia as saídas da stack do app: `ApiUrl`, `UserPoolId` e `UserPoolClientId`.

   ```bash
   aws cloudformation describe-stacks --stack-name tomiyama-prod --region us-east-2 --profile tomiyama-prod \
     --query "Stacks[0].Outputs[].[OutputKey,OutputValue]" --output table
   ```

5. Configure com elas as variáveis do app do Amplify do prod (as mesmas da tabela de `frontend/AMPLIFY.md`) e publique o front, com o mesmo commit que acabou de subir no backend.

O passo a passo do Amplify nos itens 1 e 5 está em [`frontend/AMPLIFY.md`, na parte do prod](../frontend/AMPLIFY.md#app-do-prod). A esteira não usa a branch `prod`: ela continua no `main`, com o commit escolhido.

### Criar a stack de CD do prod

São os passos 2 e 3 de "Criar a stack de CD" e "Concluir a conexão no console", com os nomes do prod da tabela de "Dev e prod lado a lado": perfil `tomiyama-prod`, stack `tomiyama-cd-prod`, arquivo `~/tomiyama-cd-prod.json` e conexão `cd-tomiyama-prod`. Todo comando que esses passos mandam rodar está nesta subseção, já com esses nomes, inclusive o que apaga o change set `criar`. Os de lá levam o perfil `tomiyama` e a `tomiyama-cd-dev` e agem no projeto do dev: de lá, leia só as explicações. O passo 1 de lá (ler os parâmetros atuais da stack do app) não se aplica: a `tomiyama-prod` ainda não existe, e os valores vêm desta seção. O passo 4 de lá (mudar a stack de CD depois) está em "Atualizar a stack de CD do prod".

- **Nome.** `tomiyama-cd-prod` não começa com `tomiyama-prod-`, o prefixo da stack do app, como "Criar a stack de CD" exige.
- **Arquivo de parâmetros.** Fica fora do repositório, porque tem o e-mail real: `tomiyama-cd-prod.json`, na sua pasta pessoal (`~`).

  ```json
  [
    {"ParameterKey": "AppStackName", "ParameterValue": "tomiyama-prod"},
    {"ParameterKey": "Environment", "ParameterValue": "prod"},
    {"ParameterKey": "AdminEmail", "ParameterValue": "voce@example.com"},
    {"ParameterKey": "AllowedOrigin", "ParameterValue": "https://prod.<appid>.amplifyapp.com"},
    {"ParameterKey": "BudgetLimitUsd", "ParameterValue": "5"}
  ]
  ```

  Troque `voce@example.com` pelo e-mail real do examinador inicial do prod, `<appid>` pelo do app do prod e `5` pelo valor escolhido em "Preparar o projeto do prod". Os outros parâmetros da stack de CD (`RepositoryId`, `BranchName` e `SamCliVersion`) ficam no padrão, como no dev: o mesmo repositório e o mesmo `main`. O `EmailDomain` também fica de fora por enquanto: vazio, o prod usa o envio padrão do Cognito, e ele só entra no arquivo em "E-mails do prod pelo Amazon SES". O `AllowedOrigin` leva só o domínio do Amplify: a stack de CD não confere as origens, e a regra do app só recusa `localhost` na execução do change set, depois da aprovação (veja "CORS e Amplify"). Guarde o arquivo: ele serve a todo change set `atualizar` da stack de CD do prod, e o `AdminEmail` é `NoEcho` nela (o `describe-stacks` da `tomiyama-cd-prod` mostra `****`; o valor aparece nos parâmetros da `tomiyama-prod` e na definição do pipeline).
- **Comandos.** Todos os do passo 3 de "Criar a stack de CD", com os nomes do prod; as explicações estão lá. Na raiz do repositório:

  ```bash
  cd infra
  PARAMS_FILE="$(cygpath -m ~ 2>/dev/null || echo ~)/tomiyama-cd-prod.json"
  aws cloudformation create-change-set --stack-name tomiyama-cd-prod --change-set-name criar \
    --change-set-type CREATE --template-body file://cd-pipeline.yaml \
    --parameters "file://$PARAMS_FILE" \
    --capabilities CAPABILITY_NAMED_IAM --region us-east-2 --profile tomiyama-prod
  aws cloudformation wait change-set-create-complete --stack-name tomiyama-cd-prod \
    --change-set-name criar --region us-east-2 --profile tomiyama-prod
  aws cloudformation describe-change-set --stack-name tomiyama-cd-prod --change-set-name criar \
    --region us-east-2 --profile tomiyama-prod --output table \
    --query "{Status: Status, StatusReason: StatusReason, Changes: Changes[].ResourceChange.[Action,LogicalResourceId,ResourceType,Replacement]}"
  ```

  Confira o `Status` na tabela; o `wait change-set-create-complete` sai com erro se o change set terminar `FAILED`. Com `FAILED`, o motivo está no `StatusReason`: não execute; corrija a causa e apague o change set antes de criá-lo de novo com o mesmo nome. Apague do mesmo jeito um `CREATE_COMPLETE` que você decidiu não executar (com um `AllowedOrigin` errado no arquivo, por exemplo): criado e não executado, ele continua na stack, e o próximo `create-change-set` com o nome `criar` falha (`AlreadyExistsException`) enquanto ele estiver lá. Para apagar: `aws cloudformation delete-change-set --stack-name tomiyama-cd-prod --change-set-name criar --region us-east-2 --profile tomiyama-prod`. Com `CREATE_COMPLETE` e toda linha `Add`, execute:

  ```bash
  aws cloudformation execute-change-set --stack-name tomiyama-cd-prod --change-set-name criar \
    --region us-east-2 --profile tomiyama-prod
  aws cloudformation wait stack-create-complete --stack-name tomiyama-cd-prod \
    --region us-east-2 --profile tomiyama-prod
  ```

  Como no dev, a execução que o pipeline inicia sozinho ao ser criado falha no `Source`, porque a conexão ainda está `PENDING`, e não mexe em nada.
- **Conexão.** Siga "Concluir a conexão no console" no console do projeto do prod (não no do dev), em us-east-2, com a `cd-tomiyama-prod`. Para conferir: `aws codeconnections get-connection --connection-arn <saída ConnectionArn da tomiyama-cd-prod> --query Connection.ConnectionStatus --region us-east-2 --profile tomiyama-prod` tem de dar `AVAILABLE`.
- **Mudanças depois.** Use os comandos de "Atualizar a stack de CD do prod". Um `cd-pipeline.yaml` novo vai primeiro para a `tomiyama-cd-dev` e só depois, conferido lá, para a `tomiyama-cd-prod`. Não mude o `AdminEmail` do arquivo (veja "Primeira execução no prod").

### Atualizar a stack de CD do prod

Para mudar a `tomiyama-cd-prod` depois de criada (um `cd-pipeline.yaml` novo, já aplicado e conferido na `tomiyama-cd-dev`, ou outro valor no arquivo de parâmetros, como o `AllowedOrigin` corrigido depois de "Depois da falha"), use um change set de update com o arquivo do prod, `~/tomiyama-cd-prod.json`; se um valor mudou, edite o arquivo antes. Com o arquivo do dev, a `tomiyama-cd-prod` passaria a usar os parâmetros do dev (`AppStackName`, `Environment` e o `AllowedOrigin` com `localhost`). As explicações de cada comando estão no passo 4 de "Criar a stack de CD". Na raiz do repositório, crie o change set, espere e confira:

```bash
cd infra
PARAMS_FILE="$(cygpath -m ~ 2>/dev/null || echo ~)/tomiyama-cd-prod.json"
aws cloudformation create-change-set --stack-name tomiyama-cd-prod --change-set-name atualizar \
  --change-set-type UPDATE --template-body file://cd-pipeline.yaml \
  --parameters "file://$PARAMS_FILE" \
  --capabilities CAPABILITY_NAMED_IAM --region us-east-2 --profile tomiyama-prod
aws cloudformation wait change-set-create-complete --stack-name tomiyama-cd-prod \
  --change-set-name atualizar --region us-east-2 --profile tomiyama-prod
aws cloudformation describe-change-set --stack-name tomiyama-cd-prod --change-set-name atualizar \
  --region us-east-2 --profile tomiyama-prod --output table \
  --query "{Status: Status, StatusReason: StatusReason, Changes: Changes[].ResourceChange.[Action,LogicalResourceId,ResourceType,Replacement]}"
```

Com `FAILED` (por exemplo, sem mudanças em relação à stack), não há o que executar. Apague o change set, e também um `CREATE_COMPLETE` que você decidiu não executar, antes de criar outro com o mesmo nome: `aws cloudformation delete-change-set --stack-name tomiyama-cd-prod --change-set-name atualizar --region us-east-2 --profile tomiyama-prod`. Com `CREATE_COMPLETE`, confira a lista: espere `Modify` nos recursos que o PR mudou. Se a `GitHubConnection` aparecer com Replacement `True`, a conexão nova nasce `PENDING` e precisa ser concluída de novo, no console do projeto do prod (veja "Concluir a conexão no console"). Depois, veja o antes e o depois de cada propriedade que muda, com atenção aos recursos `AWS::IAM::*` e `AWS::S3::BucketPolicy`:

```bash
aws cloudformation describe-change-set --stack-name tomiyama-cd-prod --change-set-name atualizar \
  --include-property-values --region us-east-2 --profile tomiyama-prod --output json \
  --query "Changes[].ResourceChange.{Action: Action, LogicalId: LogicalResourceId, Type: ResourceType, Replacement: Replacement, Properties: Details[].Target.{Name: Name, Path: Path, Change: AttributeChangeType, Before: BeforeValue, After: AfterValue}, BeforeContext: BeforeContext, AfterContext: AfterContext}"
```

Então execute e espere o update:

```bash
aws cloudformation execute-change-set --stack-name tomiyama-cd-prod --change-set-name atualizar \
  --region us-east-2 --profile tomiyama-prod
aws cloudformation wait stack-update-complete --stack-name tomiyama-cd-prod \
  --region us-east-2 --profile tomiyama-prod
```

O `wait stack-update-complete` sai com erro se o update falhar ou voltar. Atualizar a stack de CD não dispara execução da esteira: depois de corrigir um parâmetro do app, como o `AllowedOrigin`, rode a esteira de novo (veja "Primeira execução no prod" ou "Deploys seguintes no prod").

### Seções do dev que não valem no prod

Conferidas no README e no histórico do `main` (`git log --first-parent`):

- **"Deploy do dev" e "Papel guardado na stack e o `sam deploy` manual":** o deploy manual, o `--s3-prefix tomiyama-dev` e o `samconfig.toml` são só do dev. Vale no prod o que a segunda seção diz da stack: a `tomiyama-prod` já nasce com o papel `cd-tomiyama-prod-cfn-exec`, que o CloudFormation usa em toda operação dela, inclusive na exclusão de "Depois da falha"; e executar um change set apaga os outros da stack.
- **"Ordem de deploy da etapa 3c"**, com "Primeiro deploy do dev com a etapa 3a" e os rollbacks das etapas do #144: a `tomiyama-prod` é nova e nasce só com o `by_profile_belt`, a primeira linha da tabela de lá (um deploy só). A carga inicial grava o perfil principal em todos os itens, e as migrações só gravam os marcadores (veja "Quando o caminho de proteção ainda roda", caso a).
- **"Primeiro deploy: dois passos":** era para o dev, que rodava código anterior aos perfis. O `c603913` de lá é anterior ao #179, e a esteira do prod também o recusa (veja "Voltar para um commit anterior ao #179", logo abaixo).
- **"Implantar o limite de permissões (#179)":** a `tomiyama-cd-prod` nasce do `cd-pipeline.yaml` com o #179, então já cria o limite (`FunctionBoundaryPolicy`), e o pipeline passa o `FunctionPermissionsBoundary` no `ParameterOverrides` de toda execução, a primeira inclusive. A `tomiyama-prod` já é criada com o limite em todo papel de função (`Globals.Function.PermissionsBoundary`): não há papel sem limite para o laço do passo 3, nem deploy de transição.
- **"Voltar para um commit anterior ao #179":** a regra vale no prod. A esteira do prod também passa o `FunctionPermissionsBoundary`, então um commit cujo template não declara esse parâmetro nunca chega à stack (nem um que não declare o `EmailDomain`, do #246), e uma mudança do app se desfaz do mesmo jeito, com um PR de `git revert` no `main`. Só o item do `sam deploy` manual não se aplica.
- **"Voltar a stack de CD para antes do #179":** a `tomiyama-cd-prod` nunca teve uma versão anterior ao #179, então não há para onde voltar. Tirar o limite do prod seria uma decisão nova do responsável.
- **"Remover a stack de CD":** a `tomiyama-prod` usa o papel e o limite que a stack de CD cria, e o passo 1 de lá troca o papel com um `sam deploy` manual. Com o prod no ar, não remova a `tomiyama-cd-prod`; se um dia for preciso, é outra decisão do responsável.

Valem no prod, com os nomes da tabela: "Rodar escolhendo o commit", "Confira as mudanças de IAM", "Quando não há mudanças", "Custo estimado" e "Limite de permissões dos papéis das funções". "Pool do Cognito no prod" é do prod, e o comando que ele manda rodar já traz o perfil `tomiyama-prod`. Em "CORS e Amplify", o começo também serve ao dev (o `AllowedOrigin` do dev, com `localhost`, e o `--parameter-overrides` e o `samconfig.toml` do deploy manual); o trecho de "No prod, nada de `localhost`" (card #130) até o fim da seção é do prod, e os comandos dele já trazem o perfil `tomiyama-prod`.

### Primeira execução no prod

1. **O commit.** Um commit da linha principal do `main` que já rodou na esteira do dev e foi conferido lá, posterior ao merge do #179 (`e3f645f`): o template precisa declarar o `FunctionPermissionsBoundary`, que a esteira passa desde a primeira execução. Pelo mesmo motivo, tem de ser posterior também ao merge do #246, que declara o `EmailDomain`. De preferência, um que já tenha o merge do #130 (`252bff5` ou depois), para a regra do `localhost` valer desde o primeiro deploy. Pegue o SHA completo com `git rev-parse <sha curto>` e rode:

   ```bash
   aws codepipeline start-pipeline-execution --name tomiyama-cd-prod --region us-east-2 --profile tomiyama-prod \
     --source-revisions actionName=Source,revisionType=COMMIT_ID,revisionValue=<sha completo>
   ```

   É a primeira vez que a esteira cria uma stack do app do zero: no dev, ela só atualizou uma stack que já existia. Os testes da stack de CD conferem sem a AWS que o papel de execução cobre a criação de cada tipo de recurso do app (`tests/test_cd_pipeline_template.py`), mas uma permissão que faltar só aparece aqui, como AccessDenied nos eventos da stack (item 3).
2. **O change set.** A stack ainda não existe, então toda linha do change set é `Add`. Antes de aprovar, confira os parâmetros:

   ```bash
   aws cloudformation describe-change-set --stack-name tomiyama-prod --change-set-name codepipeline-changeset \
     --region us-east-2 --profile tomiyama-prod --no-paginate \
     --query "Parameters[].[ParameterKey,ParameterValue]" --output table
   ```

   Têm de vir `Environment` `prod`, o `AllowedOrigin` só com o domínio do Amplify do prod (veja "Conferir antes de aprovar", em "CORS e Amplify"; com `localhost`, rejeite), o `AdminEmail` do examinador inicial, o `BudgetLimitUsd` escolhido, o `EmailDomain` vazio (ou o domínio, se "E-mails do prod pelo Amazon SES" já chegou ao passo 6) e o `FunctionPermissionsBoundary` com o ARN `arn:aws:iam::<conta do prod>:policy/cd/cd-tomiyama-prod-function-boundary`. Confira os recursos e as mudanças de IAM como em "Rodar escolhendo o commit" (o comando de "Deploys seguintes no prod" lista os recursos). Para aprovar, use CodePipeline > `tomiyama-cd-prod` > **Review**, no console do projeto do prod. Rejeitar não cria nenhum recurso; a `tomiyama-prod` continua em `REVIEW_IN_PROGRESS`, sem recursos (veja "Nada além do prod no projeto").
3. **Se falhar.** Veja o status e os eventos da stack:

   ```bash
   aws cloudformation describe-stacks --stack-name tomiyama-prod --region us-east-2 --profile tomiyama-prod \
     --query "Stacks[0].StackStatus" --output text
   aws cloudformation describe-stack-events --stack-name tomiyama-prod --region us-east-2 --profile tomiyama-prod \
     --output table \
     --query "StackEvents[?ResourceStatusReason && (ResourceStatus=='CREATE_FAILED' || ResourceType=='AWS::CloudFormation::Stack')].[Timestamp,LogicalResourceId,ResourceStatus,ResourceStatusReason]"
   ```

   O segundo comando lê todos os eventos, sem `--max-items`: depois de um rollback longo, as exclusões ocupariam os mais recentes, e o motivo ficaria de fora. Ele mostra só os eventos com motivo que são de um recurso em `CREATE_FAILED` ou da própria stack, onde aparece a falha pela regra do `localhost`. As linhas vêm da mais nova para a mais antiga. Vários recursos podem aparecer em `CREATE_FAILED` só porque foram cancelados (`Resource creation cancelled`): o motivo de origem é o do `CREATE_FAILED` mais antigo, o mais embaixo na tabela.

   Um primeiro deploy que falha termina em `ROLLBACK_COMPLETE`, ou em `ROLLBACK_FAILED` se o rollback não conseguir apagar algum recurso (o último caso abaixo). Em `ROLLBACK_COMPLETE`, o que fazer depende do motivo. **Com qualquer outro motivo, ou na dúvida, siga o segundo caso: faça a conferência de origem antes de apagar a stack.**

   - **Falha pela regra do `localhost`** ("Parameter validation failed: assertion error" nos eventos): a execução parou antes de criar qualquer recurso, a stack ficou vazia e nada ficou retido. Siga "Depois da falha", em "CORS e Amplify": apague a stack com o bloco de lá, com `tomiyama-prod` no lugar de `<stack do app no prod>`; corrija o `AllowedOrigin` no arquivo de parâmetros, atualize a stack de CD (veja "Atualizar a stack de CD do prod") e rode de novo.
   - **Falha depois de criar recursos** (um recurso em `CREATE_FAILED` nos eventos, como um AccessDenied do papel de execução ou o `InitialData` respondendo `FAILED`): o esperado é que o rollback apague tudo, inclusive as tabelas e o bucket de imagens recém-criados, menos o pool do Cognito (com a proteção contra exclusão) e o que está dentro dele: os grupos, o examinador inicial (que já recebeu a senha temporária) e os vínculos. Antes de apagar a stack, anote o que ficou retido. O esperado é que os eventos da stack mostrem o status `DELETE_SKIPPED` só nesses recursos do Cognito, mas isso não foi conferido numa falha da stack do app.

     **O que a prova de 2026-12-25 mostrou (card #247).** Ela rodou em stacks descartáveis, no projeto do dev, já apagadas. Numa stack criada com sucesso e depois apagada, a tabela e o bucket ficaram. Na criação que falhou, a tabela e o bucket com `RetainExceptOnCreate` saíram no rollback (`DELETE_COMPLETE`), um grupo de logs com `Retain` ficou (`DELETE_SKIPPED`) e a stack terminou em `ROLLBACK_COMPLETE`. A stack da prova não era a do app, então o deploy do prod não foi provado, e a conferência à mão continua obrigatória. Continuam não vistos: o pool do Cognito, o papel de execução da esteira, a transform do SAM e o `ROLLBACK_FAILED`.

     O comando abaixo lê todos os eventos da stack (a saída `table` junta todas as páginas antes de aplicar a consulta) e mostra só esses; o `PhysicalResourceId` do `UserPool` é o id do pool e, se uma tabela ou o bucket aparecer, é o nome dele:

     ```bash
     aws cloudformation describe-stack-events --stack-name tomiyama-prod --region us-east-2 --profile tomiyama-prod \
       --query "StackEvents[?ResourceStatus=='DELETE_SKIPPED'].[Timestamp,LogicalResourceId,ResourceType,PhysicalResourceId]" \
       --output table
     ```

     **Conferência de origem, antes de apagar qualquer coisa, inclusive a stack.** Se já houve outra stack prod e ela foi apagada, as tabelas, o bucket e o pool dela ficaram retidos, com os dados dos alunos, e aparecem no console ao lado dos deste deploy: as tabelas e o bucket com o mesmo prefixo, o pool com o mesmo nome. Liste o que esta stack criou:

     ```bash
     aws cloudformation describe-stack-events --stack-name tomiyama-prod --region us-east-2 --profile tomiyama-prod \
       --query "StackEvents[?ResourceStatus=='CREATE_IN_PROGRESS' && PhysicalResourceId].[LogicalResourceId,ResourceType,PhysicalResourceId]" \
       --output table
     ```

     A consulta não depende de `DELETE_SKIPPED` nem de `DELETE_FAILED`: ela lista os recursos cuja criação começou, mesmo que o rollback já os tenha apagado, e também a própria stack. Na prova de 2026-12-25, trouxe os recursos criados, inclusive os já apagados; na stack do app, ainda não foi vista. Um recurso pode aparecer em mais de uma linha (na prova, o grupo de logs saiu em duas linhas iguais): linhas iguais são o mesmo recurso, não uma sobra. Compare cada recurso que for apagar com a linha dele, das do tipo `AWS::DynamoDB::Table`, `AWS::S3::Bucket` ou `AWS::Cognito::UserPool`: o nome da tabela ou do bucket, ou o id do pool (nunca o nome, que se repete), tem de ser igual ao `PhysicalResourceId`. **O que não estiver na lista pode ser de uma stack prod anterior, com dados: não apague, pare e fale com o responsável.** Guarde a saída antes de apagar a stack: depois disso, o `describe-stack-events` [não a encontra mais pelo nome, só pelo id da stack](https://docs.aws.amazon.com/AWSCloudFormation/latest/APIReference/API_DescribeStackEvents.html) (o `PhysicalResourceId` da linha da própria stack).

     Agora volte à primeira lista, a dos recursos retidos. Se nada aparecer, não conclua que nada ficou retido: confira à mão, no console do projeto do prod, em us-east-2, o Cognito (o pool `tomiyama-prod-users`), o DynamoDB (as tabelas do app) e o S3 (o bucket de imagens; os buckets da `tomiyama-cd-prod` são da esteira e ficam). Faça essa conferência mesmo que a lista só traga recursos do Cognito, porque a exclusão das tabelas e do bucket no rollback só foi vista na stack da prova, e não na do app. Se sobrar uma tabela ou o bucket, apague-o à mão, no console, só se o nome estiver na lista da conferência de origem: aí é um recurso deste deploy que falhou, sem dados de uso (o bucket precisa estar vazio). Depois siga "Se o primeiro deploy prod falhar", em "Pool do Cognito no prod": apague o pool, se o id dele estiver na lista, e por último a stack vazia (o mesmo bloco de "Depois da falha"), antes de rodar de novo.
   - **A stack parou em `ROLLBACK_FAILED`:** o rollback não conseguiu apagar algum recurso, como uma tabela ou o bucket. [Esse status só aparece numa criação que falhou](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/view-stack-events.html), então a stack nunca foi o prod no ar; não o confunda com `UPDATE_ROLLBACK_FAILED`, que é o prod com os dados e nunca deve ser apagado. O recurso e o motivo devem aparecer nos eventos com `DELETE_FAILED`:

     ```bash
     aws cloudformation describe-stack-events --stack-name tomiyama-prod --region us-east-2 --profile tomiyama-prod \
       --query "StackEvents[?ResourceStatus=='DELETE_FAILED'].[LogicalResourceId,PhysicalResourceId,ResourceStatusReason]" \
       --output table
     ```

     Antes de apagar ou esvaziar qualquer coisa, faça a conferência de origem do caso anterior, que vale também aqui para a tabela, o bucket e o pool: o que não estiver na lista não se apaga. Depois, corrija a causa e apague à mão a tabela ou o bucket que sobrou (esvazie o bucket antes, se o motivo for esse). Apagar só a stack não resolve: fora do rollback da criação, o `RetainExceptOnCreate` retém o recurso, e ele ficaria órfão. Confira também no console o que mais sobrou, como no caso anterior, e apague o pool deste deploy. A stack é a última a apagar. O bloco de "Depois da falha" recusa esse status de propósito: confira de novo que o status é `ROLLBACK_FAILED` e apague a `tomiyama-prod` pelo console do CloudFormation, no projeto do prod, em us-east-2. Esse caminho ainda não foi testado; se a exclusão falhar, pare e veja os eventos antes de tentar de novo.

4. **O `AdminEmail` não muda depois.** Trocá-lo no arquivo de parâmetros e atualizar a stack de CD faria a próxima execução substituir o examinador inicial e os vínculos dele, e o antigo ficaria no pool e nos grupos (veja "Não troque o `AdminEmail` no prod", em "Pool do Cognito no prod"). Os outros examinadores e masters entram pelo console ou pela CLI.

### Depois do primeiro deploy do prod

1. **Examinador inicial.** O `AdminEmail` recebe por e-mail a senha temporária, que vale 7 dias (o padrão do Cognito; o template não muda). Se vencer, peça outra: `aws cognito-idp admin-create-user --user-pool-id <saída UserPoolId> --username <AdminEmail> --message-action RESEND --region us-east-2 --profile tomiyama-prod`. As faixas e os 692 itens do Apêndice A são carregados no deploy, como no dev (veja "Deploy do dev").
2. **API e CORS.** Com a saída `ApiUrl` (sem barra no fim) e o domínio do Amplify do prod:

   ```bash
   API_URL="<saída ApiUrl da tomiyama-prod>"
   ORIGIN="https://prod.<appid>.amplifyapp.com"
   curl -s -o /dev/null -w "%{http_code}\n" "$API_URL/belts"
   curl -s -i -X OPTIONS "$API_URL/belts" -H "Origin: $ORIGIN" \
     -H "Access-Control-Request-Method: GET" -H "Access-Control-Request-Headers: authorization" \
     | grep -i "^access-control-allow-origin"
   curl -s -i -X OPTIONS "$API_URL/belts" -H "Origin: http://localhost:5173" \
     -H "Access-Control-Request-Method: GET" -H "Access-Control-Request-Headers: authorization" \
     | grep -i "^access-control-allow-origin"
   ```

   No primeiro, o esperado é `401`, porque toda rota pede o token do Cognito e o autorizador JWT da API recusa o pedido sem token antes da função; isso ainda não foi visto no prod, e, se vier outro código, investigue antes de seguir. O segundo deve mostrar `access-control-allow-origin: https://prod.<appid>.amplifyapp.com`, o domínio do prod. No terceiro, o esperado é que não apareça nada, porque o front local não está no CORS do prod; isso também não foi visto no prod, e, se aparecer o cabeçalho, confira o `AllowedOrigin` da stack.
3. **PITR.** O template liga o PITR nas 7 tabelas do prod (`PointInTimeRecoveryEnabled` com a condição `IsProd`). Para conferir (o `\r` sai como em "Implantar o limite de permissões"):

   ```bash
   TABLES=$(
     aws cloudformation list-stack-resources --stack-name tomiyama-prod --region us-east-2 --profile tomiyama-prod \
       --query "StackResourceSummaries[?ResourceType=='AWS::DynamoDB::Table'].PhysicalResourceId" --output text
   )
   TABLES=${TABLES//$'\r'/}
   for TABLE in $TABLES; do
     STATUS=$(
       aws dynamodb describe-continuous-backups --table-name "$TABLE" --region us-east-2 --profile tomiyama-prod \
         --query "ContinuousBackupsDescription.PointInTimeRecoveryDescription.PointInTimeRecoveryStatus" --output text
     )
     echo "$TABLE: ${STATUS//$'\r'/}"
   done
   ```

   Tem de sair uma linha por tabela, 7 ao todo, todas com `ENABLED`.
4. **Só o prod no projeto.** Rode de novo os comandos de "Nada além do prod no projeto".
5. **Ainda não abra o cadastro.** Não divulgue o site aos responsáveis antes de ligar e testar o SES (veja "E-mails do prod pelo Amazon SES").

### E-mails do prod pelo Amazon SES

O Cognito manda por e-mail o código do cadastro, o da recuperação de senha e a senha temporária dos examinadores. No prod, esses e-mails vão sair pelo Amazon SES, com um domínio próprio e o remetente `Tomiyama <nao-responda@<domínio>>` (decisão do responsável de 2026-12-25, card #246). O dev segue no envio padrão do Cognito.

- **O primeiro deploy do prod pode sair sem domínio.** Com o `EmailDomain` vazio, vale o envio padrão do Cognito, com o remetente padrão da AWS (do domínio `verificationemail.com`) e o limite de 50 e-mails por dia na conta inteira, zerado às 09:00 UTC ([cotas do Cognito](https://docs.aws.amazon.com/cognito/latest/developerguide/quotas.html)). Basta para o examinador inicial e os testes, mas não para uma turma se cadastrando.
- **Não abra o cadastro aos responsáveis antes de ligar e testar o SES** (o passo 8). Acima do limite, quem se cadastra ou esquece a senha fica sem o código.
- **Não preencha o `EmailDomain` antes de sair do sandbox do SES.** Toda conta começa no sandbox, que só entrega a endereços e domínios verificados no SES ([sandbox](https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html)). Com o SES ligado nessa hora, o código não chegaria aos responsáveis, e os cadastros parariam, embora com o envio padrão funcionassem ([e-mail do Cognito](https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-email.html), passo 2 de lá).
- **Tenha pronto o ajuste da tela de recuperação de senha antes de ligar o SES** (o passo 6). Hoje ela (`ForgotPasswordPage`, no front) indica, em texto fixo, o remetente padrão, do domínio `verificationemail.com`. Com o SES ligado, quem recupera a senha procuraria o endereço errado e desconfiaria do e-mail verdadeiro. O ajuste está no card #253: precisa estar mesclado no `main` antes do passo 6, e publicado no app do Amplify do prod antes de abrir o cadastro (a conferência está no passo 8).

**Ainda não provado na AWS:** nada desta seção rodou, nem no dev nem no prod. Ela segue a documentação lida em 2026-12-25; confira cada resultado antes de passar ao passo seguinte. O SES está na lista de serviços do Free Tier do novo AWS ([serviços](https://docs.aws.amazon.com/accounts/latest/reference/supported-services-sign-up-new.html)) e cobra por mensagem enviada ([preços](https://aws.amazon.com/ses/pricing/)).

1. **Domínio.** O responsável registra o domínio, em nome dele ou da academia, e fica com o acesso ao DNS. Troque `exemplo.com.br` pelo domínio real em tudo o que segue. Pode ser um subdomínio, desde que a identidade do SES e o `EmailDomain` sejam exatamente o mesmo nome, em minúsculas e com até 64 caracteres.
2. **Identidade no SES.** Crie a identidade do domínio no projeto do prod, em us-east-2, a região do pool. Sem outra opção, vale o Easy DKIM. Isso não liga nada no Cognito:

   ```bash
   aws sesv2 create-email-identity --email-identity exemplo.com.br --region us-east-2 --profile tomiyama-prod
   aws sesv2 get-email-identity --email-identity exemplo.com.br --region us-east-2 --profile tomiyama-prod \
     --query "{Verificado: VerifiedForSendingStatus, DKIM: DkimAttributes.Status, Tokens: DkimAttributes.Tokens, Zona: DkimAttributes.SigningHostedZone}"
   ```

3. **DNS.** No provedor do domínio, publique os registros abaixo. Os três CNAME do Easy DKIM, já montados, estão também no console do SES, em **Verified identities** > o domínio > **Authentication** > **Publish DNS records** ([verificar um domínio](https://docs.aws.amazon.com/ses/latest/dg/creating-identities.html)):

   | Tipo | Nome | Valor |
   | --- | --- | --- |
   | CNAME (três, um por token) | `<token>._domainkey.exemplo.com.br` | `<token>.<Zona>`, com a `Zona` do comando do passo 2 |
   | TXT (DMARC) | `_dmarc.exemplo.com.br` | `v=DMARC1; p=none` |

   O `p=none` só monitora; endureça a política depois, aos poucos ([DMARC no SES](https://docs.aws.amazon.com/ses/latest/dg/send-email-authentication-dmarc.html)). Se o domínio já tiver um registro DMARC, mantenha o que existe: só pode haver um. Alguns provedores acrescentam o domínio sozinhos ao nome do registro: confira se ele não ficou repetido.
4. **Espere a verificação.** Repita o `get-email-identity` do passo 2 até sair `Verificado` `true` e `DKIM` `SUCCESS` (no console, **Verified**).
5. **Saída do sandbox.** No console do SES do projeto do prod, em us-east-2, abra **Account dashboard** > **View Get set up page** > **Request production access** e escolha **Transactional**. O pedido vale por conta e por região. A AWS dá a primeira resposta em até 96 horas, pode pedir mais informações e não garante a aprovação. Só siga quando este comando der `true`:

   ```bash
   aws sesv2 get-account --region us-east-2 --profile tomiyama-prod --query ProductionAccessEnabled
   ```

6. **Preencha o `EmailDomain`.** Acrescente ao `~/tomiyama-cd-prod.json` a linha abaixo (com a vírgula no fim da linha anterior) e atualize a `tomiyama-cd-prod` como em "Atualizar a stack de CD do prod". No change set, espere `Modify` no `Pipeline`:

   ```json
   {"ParameterKey": "EmailDomain", "ParameterValue": "exemplo.com.br"}
   ```

7. **Rode a esteira** (veja "Deploys seguintes no prod"). Pode ser o commit que já está no prod: só o parâmetro muda. Antes de aprovar, confira o `EmailDomain` com o comando do item 2 de "Primeira execução no prod" e, nos recursos, o `UserPool` como `Modify` com Replacement `False`. A documentação diz que mudar o `EmailConfiguration` não troca o pool (`Update requires: No interruption`, [EmailConfiguration](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-properties-cognito-userpool-emailconfiguration.html)); se aparecer `True` ou `Conditional`, rejeite. Na execução, o Cognito cria o papel `AWSServiceRoleForAmazonCognitoIdpEmailService` com as credenciais do papel de execução. Se a stack falhar com AccessDenied nessa criação, não dê mais permissões à mão: o esperado é que ela volte sozinha ao envio anterior; confira o status e trate a permissão num PR. Depois do deploy, confira o pool:

   ```bash
   aws cognito-idp describe-user-pool --user-pool-id <saída UserPoolId> --region us-east-2 --profile tomiyama-prod \
     --query UserPool.EmailConfiguration
   ```

   Têm de vir `EmailSendingAccount` `DEVELOPER`, o `SourceArn` terminado em `identity/exemplo.com.br` e o `From` com o nome da academia.
8. **Prove com e-mails de verdade.** No site do prod, faça um cadastro real e, com a mesma conta, uma recuperação de senha. Use um endereço que **não** esteja verificado no SES e que seja de outro domínio: um endereço verificado receberia o e-mail até no sandbox e não provaria nada. Os dois códigos têm de chegar, fora do spam e com o remetente novo. Na recuperação, confira também que a tela de recuperação de senha (`ForgotPasswordPage`) publicada no prod não indica mais o remetente antigo; se ainda indicar, publique antes no app do Amplify do prod o ajuste do card #253 (veja [`frontend/AMPLIFY.md`, na parte do prod](../frontend/AMPLIFY.md#app-do-prod)). Só então abra o cadastro aos responsáveis.

**Como voltar atrás.** No `~/tomiyama-cd-prod.json`, deixe o valor do `EmailDomain` vazio, sem apagar a linha:

```json
{"ParameterKey": "EmailDomain", "ParameterValue": ""}
```

Depois, atualize a `tomiyama-cd-prod` e rode a esteira com o commit que está no prod. O template então pede ao Cognito o envio padrão (`COGNITO_DEFAULT`), escrito por extenso, em vez de só omitir a configuração. O limite de 50 e-mails por dia volta a valer. Essa volta também não foi provada na AWS: confira com o `describe-user-pool` do passo 7 e com uma recuperação de senha. Nela, confira também o que a tela de recuperação de senha diz sobre o remetente, que volta a ser o padrão da AWS (do domínio `verificationemail.com`): ela não pode indicar o do SES.

**Não apague a identidade do domínio no SES, nem os registros DKIM do DNS, enquanto o pool a usa.** O template não cria nem protege a identidade, e não foi conferido se o SES impede a exclusão. Sem ela, o Cognito não tem de onde enviar, e cadastros e recuperações de senha param. Volte antes ao envio padrão, confira e só depois apague. Não deixe também o registro do domínio vencer.

### Deploys seguintes no prod

- **A regra de ouro:** o commit já rodou na esteira do dev e foi conferido lá. Só então ele vai para o prod.
- O fluxo é o de "Rodar escolhendo o commit", com `--name tomiyama-cd-prod`, `--stack-name tomiyama-prod` e `--profile tomiyama-prod`; no console, CodePipeline > `tomiyama-cd-prod`, no projeto do prod.
- Antes de aprovar, liste os recursos do change set. Se o `UserPool` ou uma tabela aparecer com Replacement `True` ou `Conditional`, rejeite (veja "Ver o change set e aprovar" e "Pool do Cognito no prod"). Confira também o `AllowedOrigin`, com o comando do item 2 de "Primeira execução no prod", e as mudanças de IAM ("Confira as mudanças de IAM").

  ```bash
  aws cloudformation describe-change-set --stack-name tomiyama-prod --change-set-name codepipeline-changeset \
    --region us-east-2 --profile tomiyama-prod \
    --query "Changes[].ResourceChange.[Action,LogicalResourceId,Replacement]" --output table
  ```

- **Um commit que só mexe no front** não muda a stack, e a execução não termina bem: ou ela falha no change set, ou para na aprovação, que você rejeita (veja "Quando não há mudanças"). Isso não impede de publicar o front. Confira que o `Build` passou e que o change set não tem mudanças: o `Status` tem de ser `FAILED`, e o motivo, a falta de mudanças (o `StatusReason` com um dos dois textos de "Quando não há mudanças"). Com qualquer outro motivo, não publique. Confira também o `CreationTime`, que vem em UTC: ele tem de ser posterior ao início do estágio `Deploy` desta execução, e não só ao início dela, que pode ter esperado na fila (veja "Quando não há mudanças"). Se for anterior, o `FAILED` é de uma execução anterior, porque esta falhou antes de substituir o change set: não publique e veja o erro da ação.

  ```bash
  aws cloudformation describe-change-set --stack-name tomiyama-prod --change-set-name codepipeline-changeset \
    --region us-east-2 --profile tomiyama-prod --no-paginate \
    --query "{Status: Status, StatusReason: StatusReason, CreationTime: CreationTime}" --output table
  ```

- Depois que a execução terminar bem, ou parar só por falta de mudanças, publique o front do prod com o mesmo commit ([`frontend/AMPLIFY.md`, na parte do prod](../frontend/AMPLIFY.md#publicar)).

## Itens de exame (Apêndice A)

`src/seed_data/requirements.json` é gerado a partir de `requirements/requisitos-exame-graduacao.md`:

```bash
uv run python scripts/build_requirements_seed.py
```

O script confere as contagens de cada faixa com o cabeçalho do documento. Um teste falha se o JSON commitado ficar diferente do documento.

## Autenticação

O front envia o **ID token** do Cognito no cabeçalho `Authorization`. Os perfis são:

- grupo `admin`: examinadores;
- grupo `master`: administrador master, um examinador (fica em `admin` **e** `master`) que, além do resto, escolhe e troca o sensei e é o único que altera nome, kyū, ordem, nível e cores das faixas (`PUT /belts/{id}`). Quem está só em `master`, sem `admin`, não é tratado como master nem como examinador. O template põe o primeiro examinador (`AdminEmail`) nos dois grupos; outros masters só pelo Console ou pela CLI (`aws cognito-idp admin-add-user-to-group --group-name master`). Nenhuma rota da API altera grupos;
- grupo `responsavel`: quem se cadastra pelo site. O gatilho pós-confirmação coloca a conta nesse grupo.

O sensei é escolhido pelo master entre os examinadores, nas configurações da academia. O master não decide exames: a decisão (RN008) continua só do sensei. No código, `current_user(event)` devolve `is_examiner` e `is_master` (da claim `cognito:groups`); `require_examiner` e `require_master` barram com 403.

**E-mail sem distinção de maiúsculas.** O nome de usuário é o e-mail, e o pool tem `UsernameConfiguration.CaseSensitive: false`: `Mae.Silva@example.com` e `mae.silva@example.com` são a mesma conta. O front também normaliza o e-mail para minúsculas antes de cadastrar e entrar. Essa opção só é definida na criação do pool, e o CloudFormation não recria o pool sozinho ao mudá-la: mudá-la exige apagar e recriar o pool (no dev, apagar e recriar a stack). Isso gera novos `UserPoolId` e `UserPoolClientId` (atualize a configuração do front), apaga as contas (o examinador inicial recebe uma nova senha temporária) e, como os alunos guardam o `sub` do dono (`owner_id`), quebra o vínculo dos responsáveis com os próprios alunos. A decisão já está tomada para o dev e o prod (`CaseSensitive: false`, decidido em 2026-11-02); não mude essa opção no template.

## Rotas implementadas

| Método | Rota | Quem |
| --- | --- | --- |
| GET | /belts | qualquer usuário logado |
| PUT | /belts/{id} | examinador: idade mínima e carência; master: todos os campos |
| GET | /students | examinador: todos; responsável: os próprios |
| POST | /students | qualquer usuário logado (dono = usuário do token) |
| GET/PUT/DELETE | /students/{id} | dono ou examinador |
| GET | /students/{id}/exams | examinador (histórico, RN018) |
| GET | /students/{id}/exam-notices | responsável dono do aluno (avisos de exame, RN019) |
| GET | /requirements | examinador (`profile_id` opcional, padrão: perfil principal) |
| POST | /requirements | examinador; no perfil principal, só o master; perfil em cópia ou em exclusão: 409 |
| PUT/DELETE | /requirements/{id} | examinador; item do perfil principal, só o master; perfil em cópia ou em exclusão: 409 |
| GET | /requirement-profiles | examinador (principal primeiro, depois por nome) |
| POST | /requirement-profiles | examinador (cópia em segundo plano, 202; no máximo 3 perfis, o principal incluído) |
| GET | /requirement-profiles/{id} | examinador |
| PUT | /requirement-profiles/{id} | examinador (renomear; o principal nunca: 403) |
| POST | /requirement-profiles/{id}/copy | examinador (retomar uma cópia parada, 202) |
| DELETE | /requirement-profiles/{id} | examinador (exclusão em segundo plano, 202; só perfil que nenhum evento usa; o principal nunca: 403) |
| GET | /events | examinador |
| POST | /events | examinador |
| GET/PUT/DELETE | /events/{id} | examinador |
| POST | /events/{id}/close | examinador (encerra o evento removendo as presenças pendentes, com a lista exata dos exames em andamento, até 33, RN016, RN020, #211; 200) |
| GET | /events/{id}/exams | examinador (`include=marked_count` opcional: número de marcações de cada exame em andamento, RN020, #211) |
| POST | /events/{id}/exams | examinador |
| GET | /events/{id}/exams/{student_id} | examinador |
| DELETE | /events/{id}/exams/{student_id} | examinador (remove a presença confirmada por engano, em evento aberto ou encerrado, RN020; 204) |
| PUT/DELETE | /events/{id}/exams/{student_id}/answers/{requirement_id} | examinador |
| POST | /events/{id}/exams/{student_id}/decision | examinador (só o sensei decide) |
| GET/PUT | /settings | examinador |
| GET/PUT/DELETE | /settings/logos/{slot} | examinador |
| GET/POST | /settings/signatures | master e sensei |
| PUT | /settings/signatures/order | master e sensei |
| PUT/DELETE | /settings/signatures/{id} | master e sensei |
| GET/PUT/DELETE | /settings/signatures/{id}/image | master e sensei |
| GET | /examiners | examinador |

### Erros comuns

Valem para todas as rotas que recebem corpo (`POST` e `PUT`), com ou sem `isBase64Encoded`, e saem no mesmo formato `{"message": ...}` das outras respostas:

| Situação | Resposta |
| --- | --- |
| corpo ausente, que não é UTF-8 nem base64 válido (como uma imagem crua), JSON malformado ou aninhado demais, inteiro com mais de 4300 dígitos, `NaN`/`Infinity`/`-Infinity`, número que estoura para infinito (como `1e999`) ou JSON que não é um objeto | 400 "Corpo da requisição inválido: envie um objeto JSON" |
| corpo acima de 3 MiB (3.145.728 bytes em UTF-8; com `isBase64Encoded`, o texto base64 é conferido antes de decodificar) | 413 "Corpo da requisição grande demais" |

O teto de 3 MiB cabe o maior corpo legítimo, o envio de um logo de 2 MB (cerca de 2,8 MB de JSON, por causa do base64), e fica abaixo do limite de 6 MB da Lambda. O tamanho é conferido antes da leitura do JSON, e nada é gravado.

**Id inválido no caminho.** Em todas as rotas com id no caminho (`/students/{id}`, `/students/{id}/exams`, `/events/{id}`, `/events/{id}/close`, `/events/{id}/exams`, `/events/{id}/exams/{student_id}` e suas subrotas `.../answers/{requirement_id}` e `.../decision`, `/requirements/{id}`, `/requirement-profiles/{id}` e sua subrota `.../copy` e `/belts/{id}`), um id vazio ou com mais de 1024 bytes em UTF-8 responde 404 com a mensagem do recurso, a mesma de um id que não existe: "Aluno não encontrado", "Evento não encontrado", "Exame não encontrado" (para `{student_id}`), "Requisito não encontrado", "Perfil de requisitos não encontrado" ou "Faixa não encontrada". O id é conferido depois da permissão e antes de qualquer leitura, então nada chega ao DynamoDB e a ordem das respostas é a de um id inexistente: nas rotas só de examinador, o responsável recebe 403 antes; em `/students/{id}`, o responsável recebe o 404 (RN013). O limite de 1024 bytes é o da chave de ordenação do DynamoDB (a de partição aceita 2048) e vale para todos os ids; nenhum id gerado pela API chega perto dele. Antes do #92, esses ids respondiam 500. As rotas de logos e assinaturas têm a própria validação (veja cada seção).

**Limite de capacidade do DynamoDB.** Em qualquer rota, com ou sem corpo, o limite de capacidade do DynamoDB (`ProvisionedThroughputExceededException`, `ThrottlingException` ou `RequestLimitExceeded`) que persiste depois das novas tentativas do botocore (até 3 tentativas e cerca de 3 s de espera por chamada; veja "Novas tentativas do botocore" abaixo) responde 503 "Sistema ocupado no momento. Tente de novo em instantes." (só essa mensagem), e nada é gravado no DynamoDB; a mesma requisição pode ser reenviada. Vale para as leituras por chave (`GetItem`), as listas e consultas (`Scan` e `Query`, em todas as páginas), os `BatchGetItem`, as releituras depois de uma gravação recusada e as gravações: cadastro, edição e exclusão de faixa, evento, requisito e aluno, as configurações e as transações. As gravações de um item não têm novas tentativas próprias para o limite de capacidade, porque o botocore já as repetiu (as novas tentativas de uma transação em curso no mesmo item são outra coisa; veja "Transação em curso no mesmo item" abaixo); as transações da presença, da marcação, da decisão, da remoção da presença e do encerramento com remoção das presenças pendentes repetem algumas vezes, com espera crescente, o cancelamento por limite dentro da transação (veja cada seção). Nos `BatchGetItem` (os nomes dos alunos de `GET /events/{id}/exams`, os eventos do histórico, RN018, e os alunos do encerramento com remoção das presenças pendentes, este com leitura consistente), as chaves que o DynamoDB devolve em `UnprocessedKeys` por falta de capacidade são pedidas de novo até 3 vezes, com espera crescente (de 0,05 a 0,4 s, no máximo 0,7 s somadas), e, se ainda sobrarem, a resposta é 503. Duas exceções ao "nada é gravado": a marcação e a desmarcação (`PUT`/`DELETE .../answers/{requirement_id}`) gravam e só depois leem as marcações e os itens da faixa para o `summary`, então um limite nessa leitura responde 503 com a marcação já gravada (reenviar a mesma requisição dá o mesmo resultado); e, nas imagens (logos e assinaturas), o arquivo pode já estar no S3 quando a gravação no DynamoDB falha (veja a ordem das gravações em "Imagens da academia (RN012)" e em "Assinaturas do certificado (RN012)"). Além do tratamento em cada chamada, a camada HTTP (`api_handler`) tem uma rede de segurança: um desses três códigos que escape de uma chamada sem o tratamento também responde 503 com a mesma mensagem, em vez de 500, e fica no log em nível ERROR, com a operação, o código e o stack trace, que mostram a chamada que escapou para ser corrigida. A rede não olha o cancelamento de transação (`TransactionCanceledException`), tratado em cada transação, nem os outros erros, que continuam 500. Antes do #43, as leituras por chave de evento, requisito e faixa, o cadastro de aluno e as gravações de faixa, evento e requisito respondiam 500, e os nomes dos alunos eram pedidos de novo na hora, sem espera e sem limite, até o timeout da Lambda.

**Novas tentativas do botocore (#202).** Nas funções da API, os clientes do DynamoDB e do Cognito (`repository/client_retries.py`) usam o modo `standard` do botocore com no máximo 3 tentativas por chamada (a primeira e mais 2, depois de esperas aleatórias de até 1 s e de até 2 s): no pior caso do sorteio, cerca de 3 s de espera somada por chamada, e o 503 de um limite que persiste chega bem dentro do timeout de 10 s das funções. Esse modo repete o limite de capacidade (os três códigos acima e, no Cognito, `TooManyRequestsException`), os erros internos (HTTP 5xx) e as falhas de rede, então um limite passageiro passa numa nova tentativa e a rota responde normalmente. Ele não repete o conflito de transação (`TransactionConflictException`, que a própria rota tenta de novo; veja "Transação em curso no mesmo item" abaixo), o cancelamento de transação (`TransactionCanceledException`, tratado em cada transação) nem os outros erros. O orçamento vale por chamada: uma rota com várias chamadas soma a espera de cada uma que encontrar o limite, e o tempo de rede de cada tentativa ainda é o padrão do botocore, 60 s para conectar e 60 s para ler (card #236). Antes do #202, os clientes ficavam no modo legado: no DynamoDB, até 10 tentativas por chamada e 25,55 s de espera somada; no Cognito, 5 tentativas e até 15 s com erro interno. Com o limite persistente, a Lambda estourava os 10 s antes do 503, e o cliente recebia o erro de timeout do API Gateway, sem a mensagem em pt-BR. Além disso, esse modo nunca repetia o `RequestLimitExceeded` nem o `TooManyRequestsException`, que respondiam 503 na hora. **Funções longas:** as quatro funções de 900 s sem rota (cópia e exclusão dos itens de um perfil de requisitos, limpeza das marcações de exames removidos e carga inicial) definem `CLIENT_RETRIES: legacy` no template e mantêm o padrão do botocore (modo legado, até cerca de 25 s por chamada), que a margem de 60 s antes do timeout delas pressupõe; o limite elas repetem com espera própria até o prazo. Sem a variável vale o limite, então uma função nova da API já nasce com ele. Um valor diferente de `legacy` (exato, em minúsculas) também fica com o limite e gera um aviso no log, em nível WARNING. O limite está no código, e não em `AWS_RETRY_MODE` ou `AWS_MAX_ATTEMPTS`, que um `Config` explícito ignora. **Risco conhecido:** o botocore 1.43 tem uma chave interna, `AWS_NEW_RETRIES_2026` (desligada por padrão e fora do template), que, se for ligada, mantém as 3 tentativas, mas soma a cada espera até 5 s pedidos pelo cabeçalho `x-amz-retry-after` (até cerca de 13 s por chamada) e põe as funções longas no modo `standard`, com 4 tentativas no DynamoDB.

**Transação em curso no mesmo item (#200, #153).** A presença (RN005), a remoção da presença (RN020), o encerramento com remoção das presenças pendentes, a marcação (RN006), a decisão do sensei (RN008) e as assinaturas do certificado gravam ou conferem itens numa transação do DynamoDB. Enquanto ela está em curso (uma fração de segundo), uma gravação simples (`UpdateItem` ou `DeleteItem`) no mesmo item recebe `TransactionConflictException`, que o botocore não repete. As rotas abaixo tentam de novo a **mesma** gravação, com a **mesma** condição, até 4 vezes no total, com esperas curtas e aleatórias (de 0,05 a 0,4 s, no máximo cerca de 0,7 s somadas, bem dentro do timeout de 10 s das funções):

| Rota | Item que a transação segura |
| --- | --- |
| `PUT /events/{id}` (todas as edições, inclusive a troca para o perfil principal) e `DELETE /events/{id}` | o evento (presença, remoção da presença, marcação, encerramento com remoções) |
| `PUT` e `DELETE /students/{id}` | o aluno (presença, decisão, remoção da presença, encerramento com remoções) |
| `PUT /settings` e `PUT`/`DELETE /settings/logos/{slot}` | o registro `academy` das configurações (a decisão e as assinaturas conferem o sensei nele) |
| `PUT` e `DELETE /requirements/{id}` | o requisito (marcação e desmarcação, e a limpeza das marcações de um exame removido) |

- **O conflito some numa nova tentativa:** a rota responde como responderia sem ele. A gravação é feita (200/204) sem desfazer o que a transação gravou (o `exam_count`, o marcador do exame em andamento, o `answer_count`), ou vem a recusa normal da rota, quando a condição falha na nova tentativa: por exemplo, a presença que segurava o evento ou o aluno deixa um exame, e a resposta é o 409 do perfil travado, "Evento possui exames registrados", "Aluno possui exames registrados", o 403 do RN013 ou o 409 do exame em andamento; a primeira marcação que segurava o requisito trava a faixa e o tipo (409) e a exclusão ("Requisito possui respostas registradas"); o master que escolheu um sensei no meio deixa o 403 do sensei para os outros examinadores; a edição de um evento, aluno ou requisito apagado no meio responde 404.
- **O conflito persiste em todas as tentativas:** **409 "Outra alteração está em andamento. Tente de novo."**, e nada é gravado no DynamoDB; a mesma requisição pode ser reenviada. No envio de logo, o arquivo já pode estar no S3, sem os metadados novos (veja "Ordem das gravações" em "Imagens da academia (RN012)").
- O limite de capacidade continua 503 na hora, sem essas novas tentativas, e qualquer outro erro do DynamoDB continua 500. Antes do #200 (e do #153, nos requisitos), essas gravações respondiam 500 "Erro interno. Tente de novo." quando a transação segurava o item; as edições de evento sem troca de perfil já tentavam de novo desde o #198 e o #210 (veja "Transação em curso no evento" em "Eventos (RN016)").

**Campos inteiros (RN015).** Todo inteiro lido do corpo tem um teto, e o valor fora dele é recusado com 400 e nada é gravado:

| Campo | Faixa aceita | Mensagem fora da faixa |
| --- | --- | --- |
| `PUT /belts/{id}`: `sort_order` | 0 a 99 | "Ordem: deve estar entre 0 e 99" |
| `PUT /belts/{id}`: `min_age_years` | 0 a 99 | "Idade mínima: deve estar entre 0 e 99" |
| `PUT /belts/{id}`: `min_months_previous` | 0 a 240 | "Carência: deve estar entre 0 e 240" |
| `PUT /belts/{id}`: `kyu` (opcional) | 1 a 11 | "Kyū: deve estar entre 1 e 11" |
| `POST`/`PUT /requirements`: `sort_order` | 0 a 9999 | "Ordem: deve estar entre 0 e 9999" |
| `POST`/`PUT /students`: `stripes` | 0 a 4 | "Graus: deve estar entre 0 e 4" |

Além disso, nenhum campo inteiro aceita mais de 38 dígitos, o máximo que o DynamoDB grava ("<campo>: deve ter no máximo 38 dígitos"). Valor que não é inteiro (texto, decimal, booleano) → 400 "<campo>: deve ser um número inteiro".

No `POST /requirements` sem `sort_order`, a ordem padrão (a maior da faixa + 1) também precisa caber em 0 a 9999. Se a faixa já tem um item na ordem 9999, a resposta é 400 "Ordem: a faixa já tem um item na ordem 9999; informe a ordem do novo item" e nada é gravado; com `sort_order` informado, o item é aceito normalmente.

**Edição de faixa (`PUT /belts/{id}`, RN001, RN002, RN015).** O corpo é o mesmo para todos: os campos de `GET /belts`, menos o `id`. São obrigatórios `name`, `sort_order`, `level`, `min_age_years`, `min_months_previous` e `color_primary`; `kyu` e `color_secondary` são opcionais (ausente, `null` ou, na cor, `""` = sem kyū ou sem pontas). Quem altera o quê (decisão do usuário de 2026-11-12, #142):

| Quem | Altera | Gravação |
| --- | --- | --- |
| admin master (grupos `master` + `admin`) | todos os campos; nome e ordem únicos (409 "Já existe uma faixa com este nome" / "Já existe uma faixa com esta ordem") | regrava a faixa inteira (`PutItem` condicionado a `attribute_exists(id)`) |
| outro examinador (só `admin`) | só `min_age_years` (idade mínima, RN001, 0 a 99) e `min_months_previous` (carência na faixa anterior, RN002, 0 a 240) | `UpdateItem` só desses dois campos, condicionado a `attribute_exists(id)` |
| responsável | nada: 403 "Esta área é dos examinadores" | — |

Para o examinador que não é master, os outros campos (`name`, `kyu`, `sort_order`, `level`, `color_primary`, `color_secondary`) precisam vir com o valor gravado, como o formulário faz ao mandar todos os campos. Eles são comparados depois da validação: o nome sem espaços nas pontas e as cores em maiúsculas, então `" Cinza "` e `#9e9e9e` valem como `Cinza` e `#9E9E9E`, mas `cinza` é outro nome. Um campo opcional ausente vale como "sem valor": numa faixa de duas cores, omitir `color_secondary` é trocar as pontas. Qualquer diferença responde **403 "Somente o administrador master altera nome, kyū, ordem, nível e cores da faixa"** e nada é gravado, nem a idade e a carência do mesmo corpo. A resposta 200 traz a faixa inteira: para o master, a que ele enviou; para o outro examinador, a faixa como ficou gravada (`ReturnValues=ALL_NEW`).

Ordem das respostas: 401 sem login; 403 "Esta área é dos examinadores" para quem não é examinador; 404 "Faixa não encontrada" para id vazio ou longo demais (sem leitura) e para faixa que não existe; 400 para corpo ilegível ou campo inválido (veja "Erros comuns" e "Campos inteiros (RN015)"), antes da regra do master; 403 da regra do master; 409 de nome ou ordem repetidos (só o master chega lá). Limite de capacidade do DynamoDB que persistiu na leitura ou na gravação → 503 "Sistema ocupado no momento. Tente de novo em instantes." e nada é gravado.

**Concorrência.** O master lê todas as faixas (`Scan`, para conferir nome e ordem únicos) e regrava a faixa inteira, como antes. O outro examinador lê só a faixa, por chave e com `ConsistentRead=True`, porque a leitura decide o 404 e o 403: com leitura eventual, logo depois de o master renomear a faixa, o formulário já com o nome novo receberia o 403 por engano. A gravação dele só põe `min_age_years` e `min_months_previous` no `UpdateItem`, sem regravar os campos lidos antes. Se o master renomear (ou mudar ordem, nível ou cores) entre a leitura e a gravação do examinador, a edição do master fica, e a resposta 200 do examinador já mostra o nome novo. Se a faixa sumir nesse intervalo, a condição `attribute_exists(id)` recusa a gravação: 404 e nenhum item parcial é criado. Os dois editando a idade ou a carência ao mesmo tempo: vale a última gravação, como antes.

`GET /students` aceita os filtros `active=true|false`, `belt_id` e `reference_date=AAAA-MM-DD`. O último é a data da elegibilidade; sem ele, vale a data de hoje.

**Exame em andamento na lista (RN005, decisão do responsável de 2026-11-30, #198).** Cada aluno de `GET /students` traz também `exam_in_progress`: `null` quando o aluno não tem exame em andamento, ou o exame que o prende e o evento dele:

```json
{"id": "…", "full_name": "Ana", "…": "…",
 "exam_in_progress": {"exam_id": "…", "event_id": "…", "event_name": "Exame setembro/2026",
                      "event_date": "2026-09-05"}}
```

- Vale para exame em andamento em **qualquer** evento: aberto, encerrado (dado de antes da trava do encerramento, veja "Eventos (RN016)") ou o mesmo evento da tela. A tela do Dia do exame separa pelo `event_id`: outro evento → o aluno não pode ter a presença confirmada (409, veja "Um exame em andamento por aluno"); o mesmo evento → a presença já foi confirmada. Depois da decisão do sensei, ou da remoção da presença (RN020, veja "Remoção de presença (RN020)"), o campo volta a `null`.
- `event_date` é a data do evento (`exam_date`), em `AAAA-MM-DD`; o front formata. `event_name` é o nome atual do evento.
- Vale para todos os papéis: o responsável vê só os próprios alunos, como antes, cada um com o campo. Os filtros e a `reference_date` não mudam.
- **Só na lista.** `GET`, `POST` e `PUT /students/{id}` respondem como antes, sem o campo.
- Marcador que aponta para um evento que não existe mais (só com dado apagado à mão), ou marcador antigo cujo exame não foi achado: o aluno continua preso, e o campo vem com o que se sabe (`exam_id`) e `null` no resto (`event_id`, `event_name`, `event_date`), como em `{"exam_id": "…", "event_id": null, "event_name": null, "event_date": null}`. O `event_id` vem `null` mesmo quando o marcador guarda o id do evento que não existe mais: a tela não recebe um id que não leva a nenhum evento, e a resposta fica coerente com a presença recusada, que nesse caso também não nomeia o evento.
- **Custo.** O marcador está no próprio item do aluno, lido pelo mesmo `Scan` (ou consulta no `by_owner`) da lista. Os eventos dos marcadores vêm de um `BatchGetItem` em `Events` (até 100 eventos por chamada, leitura eventual, que nunca decide o código de resposta); sem nenhum aluno com exame em andamento, `Events` não é lido. Desde o #198, essa leitura decide não só o nome e a data, mas também o `event_id` do campo: o evento que ela não acha vem como o de um evento que não existe mais (`event_id`, `event_name` e `event_date` `null`, veja acima). Com a leitura eventual, um evento criado há menos de cerca de um segundo pode ainda não aparecer nela: se a presença foi confirmada logo depois da criação do evento, o aluno pode vir com o evento `null` nesse intervalo, e recarregar a lista resolve. O aluno continua preso (`exam_id` vem preenchido), então a tela nunca oferece "Confirmar presença" por causa disso. Assim, as leituras do Dia do exame não crescem com o número de alunos. **Marcadores antigos:** os gravados antes do #198 têm só o `id` do exame, sem o evento. Para cada aluno com um desses, a lista faz uma consulta no índice `by_student` (os exames do aluno, leitura eventual; o exame é antigo, então o índice já o mostra) para achar o evento. Essa leitura extra por aluno vale só para esses casos antigos (no dev, cerca de 6 exames) e some quando o exame é decidido; nenhum marcador novo é gravado sem o evento.

`PUT /students/{id}` recebe todos os campos do `POST`. Enquanto o aluno tiver um exame em andamento (RN005), a troca de faixa (`current_belt_id`), da data da faixa (`current_belt_since`) ou dos graus (`stripes`) é recusada com 409 "Não é possível alterar a graduação com exame em andamento. Decida o exame primeiro." e nada é gravado, para examinadores e responsáveis. Nome, nascimento, registro e ativo continuam editáveis, e reenviar a mesma graduação (como o formulário faz) é aceito. Quando a graduação enviada é a mesma da leitura, a gravação não toca nos campos da graduação: só os outros campos são gravados, então uma aprovação do sensei entre a leitura e a gravação não é desfeita (RN009). A resposta (200) traz o aluno como ficou gravado (`ReturnValues=ALL_NEW`), já com a graduação da aprovação nesse caso. Quando a graduação enviada é diferente da lida, a gravação usa uma trava otimista: o `UpdateItem` só grava se `current_belt_id`, `current_belt_since` e `stripes` ainda forem os da leitura. Se mudaram no meio do caminho (outra edição ou uma aprovação do sensei, RN009), a resposta é 409 "Os dados do aluno mudaram. Tente de novo." e nada é gravado; o aluno apagado, a trava do RN013 e o exame em andamento continuam respondendo 404, 403 e 409 como abaixo. Limite de capacidade do DynamoDB que persistiu, na leitura do aluno, do marcador, das faixas (`Scan` em `Belts`), na consulta de exames do aluno (índice `by_student`) ou na gravação → 503 "Sistema ocupado no momento. Tente de novo em instantes." e nada é gravado. Vale também para `GET /students/{id}` (leitura do aluno e das faixas) e para `DELETE /students/{id}` (leitura do aluno, consulta de exames e o `DeleteItem` condicionado, com o aluno mantido). Depois da decisão do sensei a graduação volta a ser editável. A condição está na própria gravação (`UpdateItem` condicionado a `exam_in_progress_id` ausente, só quando a graduação muda), então uma presença confirmada no meio da edição também barra a troca. **Precedência para o responsável:** a trava do RN013 (403 "Somente examinadores alteram a graduação após o primeiro exame") vem antes, porque continua valendo depois da decisão; como todo aluno com exame em andamento já tem exame, o responsável que tenta trocar a graduação recebe sempre o 403. Aluno apagado no meio do caminho → 404. **Transação em curso no aluno** (a presença, a decisão, a remoção da presença ou o encerramento com remoções segurando o item no instante da gravação, #200): a gravação do `PUT` e a do `DELETE /students/{id}` são tentadas de novo, com a mesma condição; se o item continuar preso em todas as tentativas, 409 "Outra alteração está em andamento. Tente de novo." e nada é gravado nem apagado. Se a nova tentativa passar, a edição é gravada sem desfazer o `exam_count` nem o marcador que a transação gravou; se a transação era uma presença, a troca de graduação recebe a recusa acima (403 do RN013 para o responsável, 409 do exame em andamento para o examinador) e o `DELETE`, 409 "Aluno possui exames registrados" (veja "Transação em curso no mesmo item" em "Erros comuns").

**Perfis de requisitos (#144, decisão do responsável de 2026-11-12).** Todo requisito pertence a um perfil (`profile_id`, devolvido em cada item do `GET`, do `POST`, do `PUT` e da ficha do exame). O **perfil principal** (`profile_id = "main"`, nome "Principal") tem os itens do Apêndice A; qualquer examinador cria outros perfis, cada um uma cópia completa do principal ou de outro perfil (veja "Perfis de requisitos: listar, criar, renomear e copiar" abaixo). Cada evento escolhe o seu perfil (padrão: o principal), e a ficha dos exames dele usa só os itens desse perfil (veja "Perfil de requisitos do evento" e "A ficha usa o perfil do evento" em "Exame do aluno e marcação"). Um perfil que não é o principal pode ser excluído enquanto nenhum evento o usa (veja "Excluir um perfil de requisitos" abaixo). Item gravado antes dos perfis (sem `profile_id`) vale como do principal na leitura, na listagem e na permissão, até a migração gravar o perfil nele (veja "Migração para o perfil principal"). **Só o admin master** (grupos `master` e `admin`) cria, edita e exclui itens do perfil principal; os outros examinadores recebem **403 "Somente o administrador master altera o perfil principal de requisitos"** e nada é gravado. Os itens dos outros perfis são de **qualquer examinador** (o master também), depois que a cópia do perfil termina: enquanto o perfil está em cópia (`status` `COPYING`), criar, editar ou excluir um item dele responde **409 "O perfil ainda está sendo copiado. Aguarde o fim da cópia para alterar os itens."** e nada é gravado; enquanto o perfil está em exclusão (`status` `DELETING`), responde **409 "O perfil está sendo excluído. Os itens dele não podem mais ser alterados."**. Listar continua aberto a todo examinador (um perfil em exclusão lista o que ainda não foi apagado).

`GET /requirements` aceita `profile_id` (opcional; sem ele, ou vazio, vale o perfil principal) e os filtros `belt_id` e `kind=THEORY|PRACTICE`. Perfil que não existe → 404 "Perfil de requisitos não encontrado" (o id é comparado exatamente: `MAIN` ou `main ` não são o principal). Sem filtro, devolve todos os itens do perfil na ordem das faixas e da folha, sem limite que corte a Marrom. Um perfil em cópia lista o que já foi copiado (a lista fica completa quando o `status` do perfil passa a `READY`). Ordem das respostas: 403 para quem não é examinador; 400 do filtro `kind`; 404 do perfil; 404 "Faixa não encontrada". Todo perfil, o principal inclusive (#144, etapa 3a), é lido pelo índice `by_profile_belt` (PK `profile_belt` = `<profile_id>#<belt_id>`, SK `sort_order`): com `belt_id`, uma consulta; sem `belt_id`, uma consulta por faixa, que lê só os itens do perfil, qualquer que seja o tamanho dos outros. Enquanto o marcador da migração v2 não existe, o principal é lido por um `Scan` da tabela, com ou sem `belt_id` (até a etapa 3c, com `belt_id`, pelo índice `by_belt`), filtrando os itens de outros perfis, para a lista ficar completa mesmo com itens ainda sem `profile_belt` (veja "Leituras pelo `by_profile_belt` e o marcador v2" em "Deploy"). Um `profile_id` que não é o principal custa também a leitura do item dos perfis em `Settings` (veja o custo abaixo).

O `POST /requirements` aceita `profile_id` no corpo (opcional; ausente ou vazio vale o principal; perfil que não existe → 404 "Perfil de requisitos não encontrado"; valor que não é texto → 400 "Perfil: valor inválido"). Ordem das respostas do `POST`: 403 para quem não é examinador; 400 de corpo ilegível ou `profile_id` inválido; 404 do perfil; 400 dos campos (veja "Erros comuns" e "Campos inteiros (RN015)"); 403 do perfil principal para quem não é master; 409 do perfil em cópia ou em exclusão. No `PUT` e no `DELETE`: 403 para quem não é examinador; 404 "Requisito não encontrado" (id inválido ou item inexistente); no `PUT`, 400 de corpo ou campo inválido, inclusive a troca de perfil; 403 do perfil principal para quem não é master; 409 do perfil em cópia ou em exclusão; depois os 404 e 409 da gravação condicional, como antes; por último, 409 "Outra alteração está em andamento. Tente de novo." quando a transação de uma marcação segura o item durante todas as novas tentativas da gravação (#153; antes, 500; veja "Transação em curso no mesmo item" em "Erros comuns"). A trava da cópia é lida antes da gravação, sem transação: um perfil `READY` nunca volta a `COPYING`, então ela não deixa passar nada; no máximo, uma edição que chega no instante em que a cópia termina recebe o 409 e pode ser repetida. Como no `PUT /belts/{id}` (#142), a validação vem antes da regra do master. **O perfil de um item não muda:** um `PUT` com `profile_id` diferente do gravado responde 400 "Perfil: o perfil de um requisito não pode ser alterado" e nada é gravado, para o master também; omitir `profile_id` ou reenviar o mesmo (como o formulário faz) é aceito. O `PUT` de um item sem perfil grava nele o perfil principal.

No `POST`, sem `sort_order`, o item vai para o fim da faixa no perfil (maior ordem + 1); se isso passar de 9999, a resposta é 400 e é preciso informar a ordem (veja "Campos inteiros (RN015)"). O `PUT` recebe os mesmos campos do `POST`; se o item já tiver resposta em algum exame, a troca de `belt_id` ou de `kind` é recusada com 409 "Não é possível trocar a faixa ou o tipo de um requisito com respostas registradas" e nada é gravado. Descrição, resposta esperada, categoria e ordem continuam editáveis, e reenviar a mesma faixa e o mesmo tipo (como o formulário faz) é aceito. O `DELETE` é recusado com 409 "Requisito possui respostas registradas" se algum exame tiver resposta para o item (veja "Contador de respostas" abaixo).

**Perfis de requisitos: listar, criar, renomear e copiar (#144, etapa 2, decisão do responsável de 2026-11-12).** Só examinadores (403 "Esta área é dos examinadores" para o responsável, 401 sem login). Cada perfil aparece assim (no `GET`, no `POST`, no `PUT`, na retomada e no `DELETE`):

```json
{
  "id": "7f0c…",
  "name": "Perfil do Sensei",
  "is_main": false,
  "status": "COPYING",
  "source_profile_id": "main",
  "created_by": "<sub do examinador>",
  "created_at": "2026-11-13T12:00:00+00:00",
  "copy_updated_at": "2026-11-13T12:02:30+00:00",
  "copied_items": 300,
  "total_items": 692,
  "copy_stalled": false,
  "delete_updated_at": null,
  "delete_stalled": false
}
```

O principal vem com `id` `"main"`, `name` `"Principal"`, `is_main` `true`, `status` `"READY"` e os demais campos `null` (`copy_stalled` e `delete_stalled` `false`). `status` é `COPYING` enquanto a cópia dos itens não termina, `READY` depois e `DELETING` desde o pedido de exclusão até o último item ser apagado (aí o perfil some da lista). `copy_updated_at` é o último sinal de vida da cópia (o pedido que a iniciou ou retomou, ou o progresso gravado por ela); `copied_items` e `total_items` são o progresso (itens já no perfil e itens da origem), gravados no começo da cópia, a cada 50 itens ou 30 s e no fim. `copy_stalled` é calculado na hora da resposta: `true` quando o perfil está em `COPYING` e o último sinal de vida tem 15 minutos ou mais (ou não existe, quando a cópia nem começou). `delete_updated_at` é o último sinal de vida da exclusão (o pedido que a iniciou ou retomou, ou o progresso gravado por ela; `null` fora de `DELETING`), e `delete_stalled`, calculado do mesmo jeito, é `true` quando o perfil está em `DELETING` e esse sinal tem 15 minutos ou mais (ou não existe). Os dois campos entraram na etapa 3b-2, em todas as respostas com perfil.

| Rota | Resposta | Erros, na ordem |
| --- | --- | --- |
| `GET /requirement-profiles` | 200, lista: o principal primeiro, depois os outros por nome, sem diferenciar maiúsculas e acentos ("Álvaro" antes de "beta") | — |
| `GET /requirement-profiles/{id}` | 200, o perfil | 404 "Perfil de requisitos não encontrado" (o id é comparado exatamente) |
| `POST /requirement-profiles` `{"name", "source_profile_id"?}` | **202**, o perfil em `COPYING` | 400 de corpo ou campo; 404 "Perfil de origem não encontrado"; 409 "O perfil de origem está sendo excluído. Escolha outro perfil."; 409 "O perfil de origem ainda está sendo copiado. Aguarde o fim da cópia."; **409 "Limite de 3 perfis de requisitos atingido. Exclua um perfil para criar outro."**; 409 "Já existe um perfil de requisitos com este nome" |
| `PUT /requirement-profiles/{id}` `{"name"}` | 200, o perfil renomeado | 404 do id; **403 "O nome do perfil principal não pode ser alterado"** (para todos, o master também); 404 do perfil; 400 de corpo ou campo; 409 "O perfil está sendo excluído" (perfil `DELETING`); 409 de nome repetido |
| `POST /requirement-profiles/{id}/copy` (sem corpo) | **202**, o perfil com o novo sinal de vida | 404 do perfil; 409 "O perfil está sendo excluído" (perfil `DELETING`); 409 "A cópia deste perfil já terminou" (perfil `READY`, o principal inclusive); 409 "A cópia deste perfil está em andamento. Aguarde." (cópia com sinal de vida há menos de 15 min); 503 "Sistema ocupado no momento. Tente de novo em instantes." se a cópia não pôde ser iniciada (o perfil continua parado) |
| `DELETE /requirement-profiles/{id}` (sem corpo) | **202**, o perfil em `DELETING` | 404 do id; **403 "O perfil principal não pode ser excluído"** (para todos, o master também); 404 "Perfil de requisitos não encontrado"; 409 da cópia em andamento; 409 de origem de outra cópia; **409 "O perfil é usado por um evento e não pode ser excluído"** (veja "Excluir um perfil de requisitos") |

- **Nome:** obrigatório, sem espaços nas pontas, até 60 caracteres ("Campo obrigatório: Nome", "Nome: valor inválido", "Nome: máximo de 60 caracteres"). É único entre todos os perfis, comparado sem diferenciar maiúsculas, minúsculas e acentos (`fold_name`, o mesmo da ordem alfabética): "perfil do senséi" colide com "Perfil do Sensei", e "Principal" (em qualquer grafia) é do perfil principal. Renomear para o mesmo nome responde 200 sem gravar; trocar só maiúsculas ou acentos do próprio nome é aceito. Renomear é permitido durante a cópia.
- **Origem:** `source_profile_id` ausente, `null` ou vazio vale o principal; precisa existir e estar `READY` (texto que não é id: "Perfil de origem: valor inválido"; acima de 64 caracteres: "Perfil de origem: máximo de 64 caracteres"). Qualquer examinador cria, o master também.
- **Quem altera:** qualquer examinador cria, renomeia e exclui qualquer perfil que não seja o principal (não só o que criou). A exclusão só vale para perfil que nenhum evento usa; o principal nunca é excluído.
- **Limite de perfis (decisão do responsável, 2026-11-13):** no máximo **3 perfis no total**, o principal e 2 criados pelos examinadores (constante `MAX_PROFILES` em `domain/requirement_profiles.py`). Todo perfil gravado conta, qualquer que seja o status: um perfil em `COPYING`, inclusive com a cópia parada, já ocupa a vaga, e um perfil em `DELETING` continua ocupando a vaga e o nome até o fim da exclusão. Com 2 perfis gravados, o `POST` responde **409 "Limite de 3 perfis de requisitos atingido. Exclua um perfil para criar outro."** para todo examinador (o master também), nada é gravado e a cópia não é disparada. O limite é conferido depois da origem (404 e 409) e antes do nome: quando o nome também está repetido, vale o 409 do limite, porque nenhum outro nome destrava a criação, só excluir um perfil (e, se o excluído for o homônimo, o nome fica livre). A tela pode saber de antemão: o `GET /requirement-profiles` com 3 perfis significa limite atingido.
- **Limite de capacidade:** limite do DynamoDB que persistiu na leitura ou na gravação do item dos perfis → 503 "Sistema ocupado no momento. Tente de novo em instantes." e nada é gravado (veja "Erros comuns"); o mesmo vale para a leitura do perfil em `/requirements`.
- **Unicidade sob concorrência:** os perfis (menos o principal, que não é gravado) ficam num único item de `Settings` (`id` `requirement_profiles`), com um mapa `profiles` (id → campos) e um número `version`. Criar e renomear releem o item (`ConsistentRead`) e gravam só se `version` ainda for a lida, aumentando-a; se outro pedido gravou antes, a regra é conferida de novo na releitura (até 5 vezes; depois, 409 "Os perfis de requisitos estão sendo alterados por outra pessoa. Tente de novo."). Dois `POST` simultâneos com o mesmo nome resultam em um 202 e um 409. O limite de perfis usa o mesmo mecanismo, então nunca é ultrapassado: com 1 perfil gravado, dois `POST` simultâneos acham vaga na leitura, mas só a gravação do primeiro passa; o segundo relê, encontra 2 perfis gravados e recebe o 409 do limite. Cada gravação mexe só nos caminhos do próprio perfil (`profiles.<id>` ou abaixo), então o progresso e o fim da cópia (gravados sem `version`) nunca são desfeitos por uma renomeação, e vice-versa.

**Por que um item em `Settings`.** O dev estava no limite do free tier (25/25; desde a etapa 3c, 24/24), então não há tabela nem GSI novos. Com um item só, listar é um `GetItem` (0,5 a 1 RCU), e cada função fica limitada a esse item no IAM (`dynamodb:LeadingKeys`), como as assinaturas: um `Scan` em `Settings` (a alternativa de um item por perfil) não pode ser limitado assim e leria também o registro da academia e as assinaturas. Cada perfil ocupa cerca de 300 bytes, longe do limite de 400 KB do item.

**A cópia em segundo plano.** Copiar os ~700 itens passa do limite de 29 s do API Gateway, então o `POST` grava o perfil em `COPYING`, dispara a função `CopyRequirementProfileFunction` por invocação assíncrona (`InvocationType=Event`, a Lambda põe o pedido na fila e responde na hora) e responde 202. A função:

1. lê o perfil (se já estiver `READY`, se estiver em `DELETING` ou se não existir, não faz nada) e a origem;
2. lê, faixa por faixa, os itens da origem e os itens já copiados pelo `by_profile_belt` (a origem principal por um `Scan` da tabela, como a listagem, só enquanto o marcador da migração v2 não existe; até a etapa 3c, pelo `by_belt`);
3. grava cada item que falta com um `PutItem` condicionado a `attribute_not_exists(id)`, com id determinístico (UUID v5 do perfil novo e do item de origem) e todos os campos do item (faixa, tipo, categoria, descrição, resposta esperada, ordem), com `profile_id` e `profile_belt` do perfil novo e **sem `answer_count`** (o perfil novo não tem respostas);
4. grava o progresso a cada 50 itens ou 30 s, condicionado ao perfil ainda estar em `COPYING` (se outra execução já terminou, para);
5. marca o perfil `READY` (gravação condicionada a `COPYING`).

A cópia escreve no ritmo de `CopyItemsPerSecond` (mapping `EnvConfig`: 2 itens/s no dev, 10 no prod), para deixar metade das 4 WCU de `Requirements` e do `by_profile_belt` para as marcações de um dia de exame. Gravações e leituras barradas por capacidade (e o conflito com uma transação em curso) são repetidas com backoff. A cópia reflete a origem no momento em que cada faixa é lida; uma edição na origem durante a cópia pode ou não entrar.

**Retomada e o que o usuário vê.** A cópia é idempotente: rodar de novo só grava o que falta. Ela nunca deixa o perfil preso:

- **Prazo da Lambda:** a função tem timeout de 900 s e para 60 s antes, com erro. A Lambda repete a invocação assíncrona com erro até 2 vezes (cerca de 1 e 2 minutos depois; `EventInvokeConfig`, com o pedido descartado depois de 1 hora), e cada repetição continua de onde a anterior parou. No ritmo do dev, uma cópia do principal leva cerca de 6 minutos e cabe numa execução.
- **Falha ou disparo que nunca aconteceu:** se as repetições acabarem, se a função cair sem gravar nada ou se a invocação nunca chegar (fila descartada), o perfil fica sem sinal de vida e, depois de 15 minutos, aparece com `copy_stalled: true`. Se o próprio disparo falhar no `POST` (por exemplo, erro de permissão, como `AccessDeniedException` depois de uma mudança no IAM, ou erro do serviço Lambda que persiste depois da nova tentativa), o perfil é criado mesmo assim (202), já com `copy_updated_at` `null` e `copy_stalled: true` (se até essa marcação falhar, ele aparece parado 15 minutos depois). O limite de concorrência da Lambda não impede o disparo: na invocação assíncrona a Lambda põe o evento na fila mesmo com a função no limite. **Disparo que não responde:** o cliente Lambda desiste em cerca de 7 s no pior caso (2 tentativas, cada uma com até 1 s para conectar e 2 s para a resposta, e até 1 s de espera entre elas), dentro dos 10 s da função, e o `POST` responde 202 com o perfil já parado; sem isso, o botocore esperava até 60 s por tentativa, a função estourava o tempo com um erro genérico e o perfil aparecia "Copiando…" por 15 minutos. Uma nova tentativa depois de um tempo esgotado pode enfileirar a cópia duas vezes, o que é inofensivo (veja abaixo).
- **Na tela:** `COPYING` sem `copy_stalled` → "Copiando… (`copied_items` de `total_items`)"; `COPYING` com `copy_stalled` → "Cópia parada" e o botão "Retomar cópia", que chama `POST /requirement-profiles/{id}/copy`. A retomada grava o novo sinal de vida numa gravação condicionada a o perfil ainda estar em cópia e parado (dois cliques simultâneos disparam uma cópia só; o outro recebe 409) e dispara a função de novo. Se o disparo falhar, responde 503 e o perfil continua parado. Enquanto copia, a tela pode reler `GET /requirement-profiles/{id}` (sugestão: a cada 5 s ou mais) para mostrar o progresso.
- Se duas execuções rodarem juntas (uma repetição da Lambda e uma retomada), as gravações condicionais impedem duplicatas e só uma marca `READY`. Num caso raro, uma execução atrasada pode regravar um item que alguém excluiu logo depois de o perfil ficar `READY` (até a próxima gravação de progresso, no máximo 50 itens ou 30 s); basta excluí-lo de novo.

**Excluir um perfil de requisitos (#144, etapa 3b-2; decisão do responsável: "perfil só pode ser excluído se nenhum evento o usar; o principal nunca").** `DELETE /requirement-profiles/{id}`, sem corpo, para qualquer examinador (o master também; não só quem criou o perfil). Apagar os ~700 itens passa do limite de 29 s do API Gateway, então a rota marca o perfil `DELETING`, confere os eventos, dispara a função `DeleteRequirementProfileItemsFunction` (invocação assíncrona) e responde **202** com o perfil, no mesmo formato do `POST`:

```json
{
  "id": "7f0c…",
  "name": "Perfil do Sensei",
  "is_main": false,
  "status": "DELETING",
  "source_profile_id": "main",
  "created_by": "<sub do examinador>",
  "created_at": "2026-11-13T12:00:00+00:00",
  "copy_updated_at": "2026-11-13T12:06:10+00:00",
  "copied_items": 692,
  "total_items": 692,
  "copy_stalled": false,
  "delete_updated_at": "2026-11-14T09:00:00+00:00",
  "delete_stalled": false
}
```

Quando o último item é apagado, o perfil sai da lista: `GET /requirement-profiles/{id}` passa a responder 404, e o nome e a vaga no limite ficam livres.

Recusas, **nesta ordem** (nada é apagado em nenhuma delas):

| Ordem | Situação | Resposta |
| --- | --- | --- |
| 1 | sem login; responsável | 401; 403 "Esta área é dos examinadores" |
| 2 | id vazio ou com mais de 1024 bytes | 404 "Perfil de requisitos não encontrado" (sem leitura) |
| 3 | perfil principal (`main`) | **403 "O perfil principal não pode ser excluído"**, para todos, o master inclusive |
| 4 | perfil que não existe (o id é comparado exatamente; também depois de uma exclusão terminada) | 404 "Perfil de requisitos não encontrado" |
| 5 | perfil em `COPYING` com a cópia viva (sinal de vida há menos de 15 min) | 409 "A cópia deste perfil está em andamento. Aguarde o fim da cópia para excluí-lo." |
| 6 | outro perfil em `COPYING` tem este como origem (`source_profile_id`), com a cópia viva ou parada | 409 "O perfil está sendo copiado para outro perfil. Aguarde o fim da cópia, ou exclua o perfil em cópia, para excluí-lo." |
| 7 | algum evento, aberto ou encerrado, usa o perfil | **409 "O perfil é usado por um evento e não pode ser excluído"**; o perfil volta ao status de antes |

Um perfil em `COPYING` com a **cópia parada** (`copy_stalled`) pode ser excluído: é o jeito de liberar a vaga de uma cópia que não anda. Evento gravado antes dos perfis (sem `profile_id`, ou com ele em branco) vale como do principal e não bloqueia nenhuma exclusão. Um evento com exames não troca de perfil nem é excluído, então o perfil dele nunca é excluído; para excluir um perfil usado por um evento sem exames, troque o perfil do evento (ou exclua o evento) antes. Outros erros: 409 "Os perfis de requisitos estão sendo alterados por outra pessoa. Tente de novo." (outras gravações ganharam 5 vezes seguidas, o item dos perfis ficou preso em transações de eventos por 4 tentativas, ou o `DELETE` perdeu a marca de exclusão para outros pedidos em 3 rodadas seguidas: a cada rodada ele marca ou reencontra a marca, lê os eventos e, se a marca já não é a mesma na hora de confirmar ou desfazer, decide de novo com uma leitura nova, `_DELETE_ATTEMPTS` em `handlers/requirement_profiles.py`; nada é apagado com uma leitura de eventos feita sob outra marca) e 503 "Sistema ocupado no momento. Tente de novo em instantes." (limite de capacidade na leitura ou na gravação do item dos perfis ou na leitura dos eventos).

**Enquanto o perfil está em `DELETING`:**

| Operação | Resposta |
| --- | --- |
| `GET /requirement-profiles` e `GET .../{id}` | o perfil aparece, com `status` `DELETING` |
| `POST /requirement-profiles` | o perfil conta no limite de 3 e o nome continua ocupado (os 409 de sempre); como origem: 409 "O perfil de origem está sendo excluído. Escolha outro perfil." |
| `PUT /requirement-profiles/{id}` | 409 "O perfil está sendo excluído" |
| `POST /requirement-profiles/{id}/copy` | 409 "O perfil está sendo excluído" |
| `POST /requirements`, `PUT`/`DELETE /requirements/{id}` de item dele | 409 "O perfil está sendo excluído. Os itens dele não podem mais ser alterados." |
| `GET /requirements?profile_id=<id>` | 200, os itens que ainda não foram apagados |
| `POST /events` e `PUT /events/{id}` escolhendo o perfil | 409 "O perfil está sendo excluído e não pode ser usado em um evento." (não a mensagem do perfil em cópia) |
| `DELETE /requirement-profiles/{id}` de novo | 202 (veja "`DELETE` repetido") |

**A ordem que fecha as corridas.**

1. **Marca.** O perfil vai a `DELETING` numa gravação condicionada à `version` lida (a mesma leitura em que se conferiu que nenhum perfil em `COPYING` tem este como origem), ao status lido e, se o perfil estava com a cópia parada, a ela continuar parada; a gravação soma 1 à `version` e guarda no perfil um identificador novo e aleatório da marca (`delete_mark`, campo interno que não aparece nas respostas). O `POST /requirement-profiles` com este perfil como origem disputa a mesma `version`: ou ele grava primeiro (e a exclusão, que relê, responde o 409 da origem) ou relê o perfil já em `DELETING` (e responde o 409 da origem em exclusão). Vale o mesmo para a renomeação e para duas exclusões simultâneas: uma só marca; a outra relê e segue como `DELETE` repetido.
2. **Eventos, só depois da marca.** A rota lê todos os eventos com `Scan` de leitura consistente, em todas as páginas (`repository.events.any_event_uses_profile`; o `Scan` do `GET /events` é eventual e não serve). Como o evento que passa a usar um perfil é gravado numa transação que confere `status = READY` no item dos perfis (etapa 3b-1), depois da marca nenhum evento novo entra: o que entrou antes está gravado e é achado pela leitura; o que tentar depois recebe o 409 do perfil em exclusão. Um evento que já usava o perfil e é editado no meio (sem reconferir o perfil) continua lá e é achado.
3. **Algum evento usa: volta e 409.** O perfil volta ao status de antes numa gravação condicionada a ele ainda estar em `DELETING` **sem confirmação** e **com a mesma marca** sob a qual o pedido leu os eventos. **Se a volta falhar** (capacidade, conflito ou a função cair antes), o perfil **não fica preso**: ele continua em `DELETING` sem confirmação, com todos os itens (a função em segundo plano não apaga nada de uma exclusão não confirmada), e o próximo `DELETE` confere os eventos de novo na hora, sem esperar os 15 minutos: desfaz a marca e responde o 409 se o evento ainda usa o perfil, ou segue com a exclusão se ele saiu. Quando o que falha é a própria leitura dos eventos (503), a rota tenta desfazer a marca antes de responder, com o mesmo resultado se não conseguir.
4. **Nenhum evento usa: confirma e dispara.** A rota grava a confirmação (`delete_checked`, um campo interno que não aparece nas respostas) numa gravação condicionada a `DELETING` ainda sem confirmação e **com a mesma marca** sob a qual o pedido leu os eventos, então só um de dois pedidos simultâneos confirma e dispara a função; o outro relê o perfil e responde 202 com o estado atual. Da confirmação em diante a exclusão não é mais cancelada.
5. **A leitura dos eventos só vale para a marca sob a qual foi feita.** "Nenhum evento usa" só está provado enquanto o perfil ficou em `DELETING` desde antes da leitura. Se a marca foi desfeita e o perfil marcado de novo no meio (três `DELETE` simultâneos: o perfil esteve `READY` no intervalo e um evento pode tê-lo escolhido), a marca atual tem outro `delete_mark`, e o pedido com a leitura antiga **não confirma nem desfaz** a marca nova. O mesmo vale para o pedido que encontra a marca ainda não confirmada de outro pedido: ele lê os eventos e só grava se a marca ainda for a que encontrou. Quem perde **decide de novo** sobre uma leitura nova do perfil: 404 se ele saiu, 202 se a exclusão já está confirmada, ou nova leitura dos eventos sob a marca atual (até 3 rodadas; depois, 409 "Os perfis de requisitos estão sendo alterados por outra pessoa. Tente de novo."). Única exceção, sem nova leitura: o pedido achou um evento e outro pedido já desfez a marca (o perfil não está mais em `DELETING`); ele responde o mesmo 409 do perfil em uso, que não apaga nada. O identificador é um valor aleatório por marca, e não a `version` (que também muda quando outro perfil é criado ou renomeado, e faria uma confirmação legítima falhar à toa) nem o `delete_updated_at` (em segundos inteiros: duas marcas no mesmo segundo teriam o mesmo valor).

**`DELETE` repetido.** Num perfil já em `DELETING` e confirmado: com a exclusão viva (sinal de vida há menos de 15 min), responde 202 com o estado atual, sem gravar nem disparar nada; com a exclusão **parada** (`delete_stalled`), reivindica a retomada numa gravação condicionada a ela ainda estar parada (dois cliques simultâneos disparam uma execução só; o outro responde 202 com o estado atual), dispara a função de novo e responde 202; se esse disparo falhar, responde 503 e o perfil continua parado. Se a exclusão terminou no meio, 404. **Disparo que falha no primeiro pedido:** a resposta ainda é 202, com `delete_updated_at` `null` e `delete_stalled` `true` (a exclusão é marcada como não iniciada, para o `DELETE` seguinte retomá-la na hora; se até essa marcação falhar, ela aparece parada 15 minutos depois). Na tela: `DELETING` sem `delete_stalled` é "Excluindo…"; com `delete_stalled`, "Exclusão parada" e o botão "Retomar exclusão", que repete o `DELETE`.

**A exclusão em segundo plano (`DeleteRequirementProfileItemsFunction`).** É uma função própria, e não uma ação da função da cópia, para cada uma ter só as permissões do seu trabalho: a cópia nunca apaga um item (só `PutItem`) e a exclusão nunca grava um (só `DeleteItem`). A função:

1. lê o perfil e só continua se ele estiver em `DELETING` e confirmado (o principal é recusado de saída);
2. lê, faixa por faixa, os ids dos itens do perfil pelo `by_profile_belt`, **sempre pelo índice** (o caminho de proteção do principal antes do marcador v2, um `Scan` da tabela, não é usado: os itens de um perfil gravado sempre têm `profile_belt`, e a função nem tem permissão de `Scan` em `Requirements`);
3. apaga cada item com um `DeleteItem` condicionado, no item gravado, a `profile_id` ser o do perfil e a não haver respostas (`answer_count` zero ou ausente), no ritmo de `DeleteItemsPerSecond` (mapping `EnvConfig`: 2 itens/s no dev, 10 no prod, o mesmo da cópia). Falta de capacidade e `TransactionConflict` são repetidos com backoff;
4. grava o sinal de vida a cada 50 itens ou 30 s, condicionado a o perfil ainda ser uma exclusão confirmada (se outra execução já tirou o perfil, para);
5. como a leitura do GSI é eventual, relê todas as faixas até uma passada inteira não achar nada, espera 20 s (mais que os 10 s das funções da API: um `POST /requirements` que leu o perfil `READY` logo antes da marca já gravou o item ou desistiu) e relê mais uma vez;
6. só com duas passadas vazias seguidas, tira o perfil do mapa (`REMOVE profiles.<id>`, condicionado a `DELETING` confirmado) e soma 1 à `version`, o que libera o nome e a vaga.

**Item com respostas.** Um perfil que nenhum evento usa não tem item com `answer_count` maior que zero: só um evento do perfil gera marcações, e um evento com exames não troca de perfil nem é excluído. Se mesmo assim aparecer um (dado inconsistente), ele **não é apagado às cegas**, porque isso deixaria respostas de algum exame sem o item: o item fica, os outros são apagados, a execução termina `BLOCKED` com um erro no log (com os ids) e o perfil continua em `DELETING`, aparecendo como parado depois de 15 minutos. Repetir o `DELETE` roda de novo e para no mesmo ponto até alguém corrigir o dado; não há rota para destravar, de propósito. O mesmo vale para um item que o índice liste mas cujo `profile_id` gravado seja de outro perfil: ele nunca é apagado.

**Idempotência e retomada.** Rodar de novo só apaga o que sobrou; item que já não existe conta como apagado. A função tem timeout de 900 s e para 60 s antes, com erro; a Lambda repete a invocação até 2 vezes (`EventInvokeConfig`, igual ao da cópia: pedido descartado depois de 1 hora), e depois disso o `DELETE` repetido retoma. Duas execuções juntas não atrapalham: as gravações são condicionais e só uma tira o perfil. **Cópia que acorda depois:** uma execução atrasada da cópia de um perfil excluído com a cópia parada não grava nada (perfil em `DELETING` ou inexistente: sai sem gravar) e não traz o perfil de volta (o progresso e o `READY` são condicionados a `COPYING`). Se ela já tinha passado dessa leitura quando a marca foi gravada, para no próximo progresso (no máximo 50 itens ou 30 s), e o que gravou nesse intervalo é apagado com o resto. Resta um caso bem raro: uma execução da cópia que fica sem sinal de vida por mais de 15 minutos e volta a gravar depois de a exclusão terminar deixaria até 50 itens sem perfil; eles não aparecem em nenhuma lista nem ficha (o perfil não existe) e ocupam poucos KB.

**IAM (permissões mínimas).** `DeleteRequirementProfileFunction` (a rota): `GetItem` e `UpdateItem` em `Settings` só no item `requirement_profiles` (`dynamodb:LeadingKeys`), `Scan` em `Events` (é a única função dos perfis que lê eventos) e `lambda:InvokeFunction` só na `DeleteRequirementProfileItemsFunction`; não alcança `Requirements`. `DeleteRequirementProfileItemsFunction` (sem rota): `GetItem` e `UpdateItem` no mesmo item de `Settings`, `Scan` em `Belts`, `Query` só no índice `by_profile_belt` e `DeleteItem` em `Requirements`; não alcança `Events`, não grava itens e não invoca nenhuma função. Nenhuma tabela nem GSI novo, e o `DevCapacity` não mudou.

**Custo no dev (24 RCU / 24 WCU desde a etapa 3c; a cópia e a exclusão de perfis não mudaram o `DevCapacity`).**

| Operação | Custo | No dev |
| --- | --- | --- |
| `GET /requirement-profiles`, `GET .../{id}`, cada `profile_id` não principal em `/requirements` | 1 `GetItem` consistente do item dos perfis: 1 RCU em `Settings` (com no máximo 2 perfis gravados, o item fica abaixo de 1 KB) | `Settings` tem 1 RCU, dividida com a decisão e o `GET /settings`; reler o progresso a cada 5 s custa 0,2 RCU/s |
| criar, renomear, retomar a cópia | 1 RCU + 1 WCU em `Settings` (por tentativa) | raro |
| cópia do principal (692 itens) | 692 gravações × 1 WCU na tabela e 1 no `by_profile_belt` (cerca de 1.384 WCU; até a etapa 3c, mais 692 no `by_belt`); progresso: cerca de 15 gravações em `Settings`; leituras no `by_profile_belt`: cerca de 25 RCU da origem e 6 RCU de consultas vazias do perfil novo (antes do marcador da migração v2, a origem principal por um `Scan` da tabela em cada uma das 12 faixas: 12 × cerca de 21,5 RCU, mais cerca de 26,5 RCU por perfil copiado em cada uma; veja "Custo do caminho de proteção") | cerca de 6 min a 2 itens/s; no ritmo máximo (4 WCU) seria cerca de 3 min, sem folga para as marcações |
| cópia de um perfil não principal | as mesmas gravações e consultas no `by_profile_belt`; a origem custa cerca de 29,5 RCU, porque os itens copiados são maiores (veja "Custo do caminho de proteção") | o índice tem 5 RCU (desde a etapa 3a): cerca de 7 s de leitura, ou menos com o burst |
| `DELETE /requirement-profiles/{id}` (o pedido) | `Settings`: 1 RCU e 2 WCU (a marca e a confirmação; a volta, quando um evento usa, é 1 WCU) mais 1 RCU na releitura quando perde uma corrida (e, se a marca mudou, mais uma rodada: até 1 WCU e outro `Scan`); `Events`: 1 `Scan` consistente da tabela (1 RCU a cada 4 KB; cerca de 0,3 KB por evento) | `Settings` tem 1 WCU e `Events` 2 RCU: o burst cobre, e excluir perfil é raro. O `Scan` cresce com o número de eventos (alguns por ano): 100 eventos custam cerca de 8 RCU |
| exclusão dos itens de um perfil (692 itens) | 692 exclusões × 1 WCU na tabela e 1 no `by_profile_belt` (cerca de 1.384 WCU, o mesmo da cópia); sinal de vida: cerca de 15 gravações em `Settings`; leituras no `by_profile_belt`: cerca de 29,5 RCU na primeira passada (itens copiados, de cerca de 310 bytes) e 6 RCU em cada passada vazia (duas ou três) | cerca de 6 min a 2 itens/s, mais os 20 s de espera antes da última passada: cabe numa execução (840 s úteis). Durante a exclusão sobram 2 das 4 WCU de `Requirements` e do `by_profile_belt` para as marcações |
| `GET /requirements?belt_id=<Marrom>` (qualquer perfil, o principal inclusive) | 139 itens no `by_profile_belt` (leitura eventual): cerca de 34 KB e 4,5 RCU no principal, cerca de 42,5 KB e 5,5 RCU num perfil copiado | 5 RCU no índice, divididas com a ficha e o resumo das marcações: cerca de uma listagem da Marrom por segundo, sustentada |
| `GET /requirements` sem faixa (qualquer perfil) | 12 consultas (uma por faixa; cada uma arredonda para 4 KB, e a da Branca, vazia, custa 0,5): cerca de 169 KB e 24,5 RCU no principal, cerca de 212 KB e 29,5 RCU num perfil copiado | o mesmo índice (cerca de 5 a 6 s de capacidade; o burst cobre); a tela abre filtrada por faixa (§ 6.5), então a lista completa é rara |

Cada perfil novo soma cerca de 212 KB de itens à tabela (cerca de 310 bytes por item, contra 250 no principal); com o limite de 3 perfis, são no máximo cerca de 425 KB a mais. Desde a etapa 3a, nenhuma leitura das rotas cresce com o número de perfis: a ficha, o resumo das marcações e as listas leem só os itens do próprio perfil pelo `by_profile_belt`, que recebeu as 5 RCU do antigo `by_belt` (veja "Custo da ficha" em "Exame do aluno e marcação"). O `Scan` da tabela (os itens de todos os perfis) só é lido pelo caminho de proteção do principal, enquanto o marcador da migração v2 não existe; o `by_belt` saiu na etapa 3c.

**Eventos (RN016).** `GET /events` devolve os eventos do mais recente para o mais antigo (`exam_date`; empate pelo mais novo cadastro). No `POST`, `status` é opcional (padrão `OPEN`). O `PUT` altera `name`, `status` e, enquanto o evento não tem exames, `profile_id`, todos opcionais; um evento `CLOSED` pode ser reaberto. A `exam_date` não muda depois da criação: reenviar a mesma data é aceito, outra data é recusada. O `DELETE` é recusado (409) se o evento tiver exames.

**Nome opcional no `PUT /events/{id}`** (RN016, decisão do responsável de 2026-12-11, #221). `name` ausente ou `null` mantém o nome gravado, e nenhuma gravação do pedido escreve o atributo `name` (como o `profile_id` fora da troca de perfil). Assim, encerrar ou reabrir sem enviar o nome (só com o `status`) não desfaz a renomeação feita por outro examinador, nem a gravada entre a leitura e a gravação deste pedido. Antes, o nome era obrigatório e a janela de Encerrar/Reabrir da lista reenviava o nome em cache, gravando o nome antigo por cima do novo; para não desfazer a renomeação, a janela deve enviar só o `status`.

- `name` vazio ou só com espaços continua 400 "Campo obrigatório: Nome"; acima de 80 caracteres, 400 "Nome: máximo de 80 caracteres"; de outro tipo (número, lista), 400 "Nome: valor inválido". Com `name` presente, nada mudou: o nome enviado é gravado, mesmo que outro examinador tenha renomeado o evento no meio (vale a última gravação).
- Sem `name`, os outros campos continuam conferidos na mesma ordem (`status` inválido → 400 "Situação: valor inválido"; outra data → 400 "A data do evento não pode ser alterada"), e o 409 de exames em andamento (#198), as condições da situação gravada (#212) e a troca de perfil (#144) não mudaram.
- `PUT` com `{}` responde 200 e deixa o evento como está; só o `updated_at` muda, como numa edição que mantém a situação (e com a mesma condição da situação gravada, #212).
- **Resposta.** Continua sendo o evento como o pedido o montou, sem leitura extra. Sem `name` no corpo, o `name` da resposta é o lido no começo do pedido e pode estar atrás de uma renomeação gravada no meio (o mesmo caso do `profile_id` no #162); o nome gravado é o mais novo. Para mostrar o nome atual, releia `GET /events/{id}` ou a lista.

**Encerrar exige não haver exame em andamento** (RN008a, RN016, decisão do responsável de 2026-11-30, #198). A passagem de `OPEN` para `CLOSED` no `PUT /events/{id}` é recusada enquanto algum exame do evento estiver `IN_PROGRESS`: 409 "Não é possível encerrar o evento com exames em andamento. Decida ou remova a presença de 1 aluno primeiro." (com mais de um, "… de N alunos primeiro."), e nada do pedido é gravado, nem a situação nem os outros campos (o nome, por exemplo). Antes, encerrar deixava o aluno preso num exame que ninguém mais via no Dia do exame, e toda presença dele em outro evento era recusada (RN005). Para encerrar removendo, de uma vez, as presenças desses exames, existe outro pedido, explícito: `POST /events/{id}/close` com a lista exata dos alunos (decisão do responsável de 2026-12-02, #211; veja "Encerrar removendo as presenças pendentes (RN016, RN020)"). O `PUT` não mudou.

- Contam só os exames em andamento (os decididos não), inclusive os antigos, sem o marcador do aluno: a contagem vem de uma consulta em `Exams` pela chave do evento, com `ConsistentRead=True`, então um exame confirmado há um instante também conta.
- **Sob concorrência.** O `exam_count` e o `exam_removals` do evento são lidos juntos (um `GetItem` consistente) antes da contagem, e a gravação do encerramento é condicionada a nenhum dos dois ter mudado. A presença soma 1 ao `exam_count` na mesma transação que grava o exame, e a remoção da presença (RN020) subtrai 1 do `exam_count` e soma 1 ao `exam_removals` na transação que apaga o exame. Então qualquer presença ou remoção depois da leitura recusa o encerramento: os exames são contados de novo e a resposta é o mesmo 409, com a contagem nova; o evento fica aberto. Se, na recontagem, nada estiver em andamento (a presença e a decisão, ou a presença e a remoção, chegaram nesse intervalo), a resposta é 409 "Outra alteração está em andamento. Tente de novo." e o pedido pode ser repetido.
- **Por que dois contadores (#199).** Com a remoção, o `exam_count` também desce e pode voltar a um valor já lido. Uma remoção entre a leitura e a contagem (a contagem não vê mais aquele exame) e uma presença entre a contagem e a gravação (a contagem não vê o exame novo) deixam o `exam_count` igual ao lido: só com ele, o evento seria encerrado com o exame novo em andamento (o problema ABA). O `exam_removals` só cresce, então a condição dos dois só passa se nenhuma presença e nenhuma remoção aconteceu desde a leitura (com `a` presenças e `r` remoções, o `exam_count` muda `a − r` e o `exam_removals` muda `r`: os dois iguais só com `a = r = 0`). Os exames do evento são então os mesmos da contagem, e entre eles só a decisão muda alguma coisa, de em andamento para decidido, o que nunca cria exame em andamento. Uma presença e a remoção do mesmo exame entre a contagem e a gravação, que não deixam exame em andamento, também recusam o encerramento, com "Outra alteração está em andamento. Tente de novo."; repetido, o pedido encerra. O `exam_removals` não aparece nas respostas; evento sem ele nunca teve presença removida.
- Continuam aceitos: encerrar evento sem exames ou só com exames decididos; editar o nome de evento aberto com exames em andamento; reabrir; e `PUT` com `status` `CLOSED` em evento **já encerrado** (renomear um evento antigo, mesmo com exames em andamento de antes desta regra). Só a passagem de aberto para encerrado é conferida.
- **Renomear evento encerrado sob concorrência.** A gravação desse `PUT` é condicionada a o evento ainda estar `CLOSED`. Se outro examinador reabriu o evento entre a leitura e a gravação (e talvez já confirmou uma presença nele), gravar `CLOSED` encerraria um evento aberto sem a contagem acima. Por isso a resposta é 409 "Outra alteração está em andamento. Tente de novo.", e nada do pedido é gravado, nem o nome: o evento continua aberto. Repetido, o pedido passa a ser um encerramento de evento aberto, com a contagem.
- **Editar evento aberto sob concorrência (#212).** O inverso também vale: o `PUT` que lê o evento aberto e o mantém aberto (renomear, com `status` `OPEN` ou sem `status` no corpo) só grava se o evento ainda estiver `OPEN` no instante da gravação. Se outro examinador o encerrou entre a leitura e a gravação (pelo `PUT` com `CLOSED` ou pelo `POST /events/{id}/close`, inclusive removendo as presenças pendentes), gravar `OPEN` reabriria o evento sem ninguém pedir, e ele voltaria a aceitar presença e marcação. A resposta é 409 "Outra alteração está em andamento. Tente de novo.", nada do pedido é gravado (nem o nome, nem o `updated_at`) e o evento continua encerrado, como o outro examinador deixou. A condição é a situação gravada, não a lida (não é uma trava pelo `updated_at`): se o evento foi encerrado e reaberto no meio, no instante da gravação ele está aberto, e a edição grava (200). Reabrir (`CLOSED` → `OPEN`) é pedido de propósito e continua gravando qualquer que seja a situação no instante da gravação. A troca de perfil que mantém a situação lida segue a mesma regra (veja "Trava sob concorrência" em "Perfil de requisitos do evento").
- **Transação em curso no evento.** A presença (que soma no `exam_count`), a remoção da presença (que mexe nos dois contadores, RN020; desde o #210 também em evento encerrado) e a marcação (que confere que o evento está aberto) fazem uma transação que inclui o item do evento. Se ela estiver em curso no instante da gravação, o DynamoDB recusa a gravação com `TransactionConflictException`, que o botocore não repete. A gravação do encerramento, a do renomear evento encerrado, desde o #210 a das outras edições sem troca de perfil (reabrir, editar o nome de evento aberto, esta condicionada desde o #212 a o evento ainda estar aberto) e, desde o #200, a da troca para o perfil principal (um `UpdateItem` simples, mantendo a situação, encerrando ou reabrindo) e a do `DELETE /events/{id}` são tentadas de novo até 4 vezes no total, com a mesma condição e esperas curtas (no máximo cerca de 0,7 s somadas). Se o item continuar preso, nada é gravado (nem apagado) e a resposta é 409, nunca 500: no encerramento, os exames são contados de novo (o 409 com a contagem; sem nenhum em andamento, "Outra alteração está em andamento. Tente de novo."); no renomear evento encerrado, na reabertura, na edição de evento aberto, na troca para o perfil principal e no `DELETE`, "Outra alteração está em andamento. Tente de novo.". Se a transação era uma presença, a nova tentativa já a vê na condição: a troca de perfil recebe o 409 do perfil travado e o `DELETE`, 409 "Evento possui exames registrados". A troca para um perfil gravado é uma transação e tem as próprias novas tentativas (veja "Capacidade e conflito" em "Perfil de requisitos do evento").
- Os exames em andamento de eventos encerrados antes desta regra continuam decidíveis pelo sensei (veja "Evento encerrado (RN008a)" em "Decisão do sensei") e, desde o #210 (decisão do responsável de 2026-12-02), também podem ter a presença removida direto no evento encerrado, sem reabrir (veja "Remoção de presença (RN020)"). Para encerrar um evento **aberto** pelo `PUT`, continua valendo decidir ou remover a presença de cada exame em andamento antes; ou o evento é encerrado removendo as presenças pendentes num pedido só (`POST /events/{id}/close`, #211).
- Limite de capacidade do DynamoDB que persistiu na leitura dos contadores, na contagem, na gravação (do encerramento, do renomear evento encerrado ou da edição de evento aberto) ou na releitura do evento depois de uma gravação recusada → 503 "Sistema ocupado no momento. Tente de novo em instantes." e nada é gravado. A contagem custa a leitura consistente dos exames do evento (cerca de 0,5 KB cada: uma RCU a cada 8 exames), só no encerramento.

Todas as rotas que devolvem o evento (`GET /events`, `POST /events`, `GET`/`PUT /events/{id}`, o campo `event` do `POST /events/{id}/close` e o campo `event` da ficha do exame) trazem o `profile_id` e o `has_exams`:

```json
{"id": "…", "name": "Exame março/2027", "exam_date": "2027-03-20", "status": "OPEN",
 "profile_id": "main", "created_at": "…", "updated_at": "…", "has_exams": false}
```

**Evento com exames (`has_exams`; RN016, § 6.5; #144, etapa 4d-1).** Booleano, só de leitura: diz se o evento tem exames, para o formulário mostrar o perfil de requisitos só para leitura sem uma leitura a mais.

- **A conta é a da trava.** `has_exams` é `true` exatamente quando a gravação da troca de perfil a recusaria: o `exam_count` do evento existe e é diferente de zero (a condição da troca é `exam_count` ausente ou zero; veja "Trava sob concorrência" abaixo). Esse contador sobe 1 a cada presença (RN005) e desce 1 a cada remoção de presença (RN020), então um evento cuja única presença foi removida volta a `false`. Evento gravado antes do contador (sem `exam_count`) vale `false`, como para a trava. O valor é calculado do item lido em cada rota, sem leitura extra: as leituras que montam o evento (`GetItem`, o `Scan` da lista e o `BatchGetItem`) leem o item inteiro, sem `ProjectionExpression`, então nenhuma precisou mudar.
- **Só informa.** A trava continua sendo conferida na gravação. O valor pode estar desatualizado (uma presença confirmada depois da leitura), e o 409 "O perfil de requisitos do evento não pode ser alterado depois que o evento tem exames" continua valendo; a tela deve mostrar esse 409 quando vier. Um exame gravado sem passar pelo contador também não entraria no `has_exams` (nem na condição), mas a consulta prévia em `Exams` do `PUT` ainda recusaria a troca; o contador existe desde a primeira versão da presença, então isso só aconteceria com dado posto à mão.
- **Nunca é gravado** no item, e `has_exams` no corpo do `POST` ou do `PUT` é ignorado, como `id` e `created_at`: não muda a resposta, o item nem a trava. Um atributo `has_exams` posto à mão no item também é ignorado na leitura.
- **No `POST /events`:** sempre `false`.
- **No `PUT /events/{id}`:** o valor lido no começo do pedido, como o resto da resposta, menos onde a própria gravação o fixa: depois de uma **troca de perfil**, `false` (a gravação só passa com `exam_count` zero ou ausente naquele instante); num **encerramento** (aberto → encerrado), o do `exam_count` lido logo antes da gravação, que é condicionada a ele (veja "Encerrar exige não haver exame em andamento"). Nas outras edições (renomear, reabrir, manter encerrado), uma presença ou remoção entre a leitura e a gravação deixa o valor da resposta atrás do gravado; a próxima leitura (`GET /events/{id}` ou a lista) traz o atual.
- **No `POST /events/{id}/close`:** o valor depois das remoções, a partir dos contadores que a transação fixou e gravou (`exam_count` − N): `false` quando o evento só tinha as presenças removidas, `true` quando ainda tem exames decididos.
- **IAM e template:** nenhuma mudança; as rotas já leem o item inteiro do evento.

**Perfil de requisitos do evento (#144, etapa 3b-1; decisão do responsável de 2026-11-12).** O evento escolhe o perfil de requisitos (`profile_id`) da ficha dos seus exames: a ficha, o percentual e a marcação usam só os itens da faixa-alvo nesse perfil (veja "A ficha usa o perfil do evento"). O padrão é o principal (`"main"`), e o perfil não muda depois que o evento tem exames. Evento gravado antes desta etapa (sem o atributo) é lido como do principal, em todas as rotas.

| Rota | `profile_id` no corpo | Recusas (nada é gravado) |
| --- | --- | --- |
| `POST /events` | opcional; ausente, `null` ou em branco vale `"main"` | 400 "Perfil: valor inválido" (não é texto) ou "Perfil: máximo de 64 caracteres"; 404 "Perfil de requisitos não encontrado" (o id é comparado exatamente, como em `/requirements`); 409 "O perfil ainda está sendo copiado. Aguarde o fim da cópia para usá-lo em um evento." (perfil `COPYING`) ou 409 "O perfil está sendo excluído e não pode ser usado em um evento." (perfil `DELETING`) |
| `PUT /events/{id}` | opcional; ausente, `null` ou em branco mantém o atual; igual ao atual é aceito (o formulário reenvia tudo), mesmo com exames, e nesse caso o perfil não é conferido de novo | os mesmos 400, 404 e 409 do `POST` para o perfil novo; **409 "O perfil de requisitos do evento não pode ser alterado depois que o evento tem exames"** quando o valor é outro e o evento tem exames (nem o nome nem a situação do mesmo pedido são gravados); 409 "Outra alteração está em andamento. Tente de novo." quando a troca mantém a situação lida e outro examinador a mudou no meio (#212), ou quando uma transação (presença, remoção da presença, marcação) segura o evento durante todas as novas tentativas da gravação (#200) |

- **Ordem das recusas do `PUT /events/{id}`:** 401/403; id inválido ou evento inexistente (404 "Evento não encontrado"); corpo ou campo inválido (400, inclusive o formato do `profile_id`; na ordem `name`, quando enviado, `status`, `exam_date` e `profile_id`; os campos são conferidos contra o evento gravado, por exemplo a data, por isso o 404 do evento vem antes, como já era); perfil novo inexistente (404), em cópia ou em exclusão (409); evento com exames (409, troca de perfil); encerramento com exames em andamento (409 "Não é possível encerrar o evento com exames em andamento…", veja "Encerrar exige não haver exame em andamento"); situação mudada por outro examinador durante uma edição que mantém a situação lida, com ou sem troca de perfil (evento aberto encerrado no meio, #212, ou evento encerrado reaberto no meio, #198), ou item do evento preso por uma transação em curso (409 "Outra alteração está em andamento. Tente de novo."). Um pedido que troca o perfil e encerra ao mesmo tempo num evento com exames recebe o 409 do perfil; uma troca de perfil que mantém a situação, num evento que ganhou exames e mudou de situação no meio, também (o 409 do perfil vem antes). No `POST`: 401/403, 400, 404 do perfil, 409 do perfil em cópia ou em exclusão.
- **Edição sem troca de perfil.** O `PUT` que não muda o perfil continua valendo com exames (nome e situação) e preserva o `exam_count`. Essa gravação não escreve o `profile_id`: uma edição do nome que leu o evento antes de uma troca de perfil concorrente não desfaz a troca.
- **Trava sob concorrência.** A troca de perfil é uma gravação condicionada a `exam_count` zero ou ausente no próprio evento (o contador mantido pela transação da presença, o mesmo do `DELETE`). Uma presença confirmada entre a leitura e a gravação recusa a troca com o 409 acima; na ordem inversa, a presença entra num evento que já está no perfil novo. A consulta prévia em `Exams` só adianta a resposta (e cobre exames de antes do contador). Quando a troca **mantém a situação lida** (aberto continua aberto, encerrado continua encerrado; com o `status` igual ou sem `status` no corpo), a mesma gravação também exige que o evento ainda esteja nessa situação (#212): se outro examinador encerrou o evento aberto (pelo `PUT` ou pelo `POST /events/{id}/close`, que, ao remover as presenças pendentes, zera o `exam_count` e deixa de segurar a troca) ou reabriu o encerrado entre a leitura e a gravação, a resposta é 409 "Outra alteração está em andamento. Tente de novo." e nada é gravado (nem o perfil, nem o nome); o evento fica na situação que o outro examinador deixou. Para escolher a resposta de uma troca recusada, o evento é relido (leitura consistente): apagado → 404; com exames → o 409 do perfil; senão → "Outra alteração está em andamento. Tente de novo.". A troca que **muda a situação** (troca de perfil com reabertura, ou com encerramento de evento sem exames) não tem essa condição: reabrir é pedido de propósito, e encerrar evento sem exames não deixa exame em andamento.
- **Evento e perfil na mesma transação.** Quando o evento passa a usar um perfil que não é o principal (na criação ou na troca), a gravação é um `TransactWriteItems` com dois itens: o `Put` ou `Update` do evento e um `ConditionCheck` no item dos perfis (`Settings`, `requirement_profiles`) de que `profiles.<id>.status` é `READY` naquele instante. Se o perfil sumiu ou saiu de `READY` depois da leitura do pedido, o evento não é gravado, e a resposta sai da releitura consistente do perfil (404 ou 409 acima; perfil pronto de novo na releitura → 409 "Outra alteração está em andamento. Tente de novo."). Assim, quem tira um perfil de `READY` e depois lê os eventos encontra todos os que o usam: nenhum evento passa a usar o perfil depois da mudança de status (é o que a exclusão de perfil usa: ela marca o perfil `DELETING` e só depois lê os eventos; veja "Excluir um perfil de requisitos"). Evento do perfil principal, que não é gravado em `Settings` e nunca é excluído, usa a gravação simples de antes.
- **Capacidade e conflito.** Limite de capacidade que persistiu na transação, na gravação ou numa releitura → 503 "Sistema ocupado no momento. Tente de novo em instantes."; item limitado ou `TransactionConflict` dentro da transação (por exemplo, a cópia de outro perfil gravando o progresso no mesmo item) → até 4 tentativas com espera curta e, se persistir, 503 ou 409 "Outra alteração está em andamento. Tente de novo.". A troca para o perfil principal, que não é transação, recebe `TransactionConflictException` quando uma presença ou uma marcação segura o evento; desde o #200 ela também é tentada de novo até 4 vezes, com a mesma condição, e, se persistir, responde o mesmo 409 (veja "Transação em curso no evento").
- **Custo no dev.** Evento do principal: como antes (1 WCU em `Events`). Evento com outro perfil: 1 RCU em `Settings` (leitura consistente do item dos perfis), 2 WCU em `Events` e 2 WCU em `Settings` pela conferência na transação (`Settings` tem 1 WCU no dev; o burst cobre, e criar ou trocar o perfil de um evento é raro). A troca de perfil soma 1 consulta em `Exams` (0,5 RCU). O `DevCapacity` não mudou.
- **IAM.** `CreateEventFunction` e `UpdateEventFunction` ganharam `dynamodb:GetItem` e `dynamodb:ConditionCheckItem` em `Settings`, só no item `requirement_profiles` (`dynamodb:LeadingKeys`); a `UpdateEventFunction`, também `dynamodb:Query` em `Exams`. As outras funções de evento não leem os perfis.

**Leitura consistente nas leituras por chave.** As leituras por chave (`GetItem`) que decidem a resposta de uma rota usam `ConsistentRead=True`. Com leitura eventualmente consistente, por até cerca de 1 segundo depois de uma gravação, o DynamoDB podia devolver a versão anterior do item, ou nenhum item logo depois do `POST`, e a rota respondia um 404, 403, 409 ou 400 que já não correspondia ao que estava gravado.

| Leitura | O que ela decide | Erro com a leitura eventual |
| --- | --- | --- |
| evento (`Events`) | 404 de `GET`/`PUT`/`DELETE /events/{id}`; nas rotas de exame (presença, lista, ficha, marcação e decisão), o 404 e a situação do evento (RN016) | presença, `PUT` ou `DELETE` logo depois de criar o evento → 404 "Evento não encontrado"; marcação logo depois de reabrir → "Evento encerrado" (#64) |
| requisito (`Requirements`) | 404 do `PUT`/`DELETE /requirements/{id}` e da marcação; 404 ou 409 quando a gravação condicional do `PUT` falha (RN017) | "Requisito não encontrado" logo depois do `POST /requirements` (#64) |
| exame (`Exams`) | 404 da ficha, da marcação (`PUT`/`DELETE`), da decisão e da remoção da presença (RN020); 409 da presença repetida; a situação do exame na ficha (RN005–RN010) | ficha, marcação ou decisão logo depois da presença → 404 "Exame não encontrado"; ficha logo depois da decisão ainda "Em andamento" (#78) |
| aluno (`Students`) | 404 de `GET`/`PUT`/`DELETE /students/{id}`, do histórico (`GET /students/{id}/exams`) e da presença; a graduação que a edição usa na trava otimista e que a decisão compara com a da presença (RN009, RN013) | 404 logo depois do `POST /students`; segunda edição logo depois de corrigir a graduação recusada sem motivo; decisão logo depois da correção → 409 "A graduação do aluno mudou desde a presença" (#78) |
| marcador `exam_in_progress_id` do aluno (`Students`) | a trava da graduação com exame em andamento no `PUT /students/{id}` (RN005); na presença recusada, o exame e o evento que a mensagem nomeia (#198) | corrigir a graduação logo depois da decisão → 409 "Não é possível alterar a graduação com exame em andamento" (#78); presença em corrida com outra → mensagem sem o evento |
| exames do evento (`Exams`, consulta pela chave do evento) | o 409 do encerramento com exames em andamento (RN016, #198) e a comparação com a lista do encerramento com remoção das presenças pendentes (#211); com `include=marked_count`, a lista de `GET /events/{id}/exams` que a janela "Encerrar evento e remover presenças" mostra (#211) | encerrar logo depois de uma presença → evento encerrado com exame em andamento; janela aberta logo depois de uma presença → aluno fora da lista |
| marcações de cada exame em andamento (`Answers`, `Query` com `Select="COUNT"` pela chave do exame) | o `marked_count` de `GET /events/{id}/exams?include=marked_count`, que a mesma janela mostra antes da confirmação (RN020, #211) | janela aberta logo depois de uma marcação → número de marcações abaixo do real |
| faixa (`Belts`) | 404 e 403 do `PUT /belts/{id}` do examinador que não é master (a comparação com os campos do master) | logo depois de o master renomear a faixa, o examinador com o nome novo na tela → 403 "Somente o administrador master altera nome, kyū, ordem, nível e cores da faixa" (#142) |
| configurações (`Settings`, registro `academy`) | quem é o sensei na decisão (RN008); o `GET /settings` | quem o master acabou de escolher como sensei → 403 "Somente o sensei pode decidir o exame"; `GET` logo depois do `PUT` com os campos antigos (#78) |
| marcador da carga inicial (`Settings`, `seed:requirements:v1`) | se a carga dos requisitos já foi feita (RN017) | uma carga logo depois de outra recriava os itens excluídos no intervalo (#78) |
| marcador da migração para o perfil principal (`Settings`, `migration:requirements:main-profile:v1`) | se a migração dos requisitos sem perfil já foi feita (RN017, #144) | uma migração logo depois de outra relia a tabela inteira à toa (a gravação condicional já impede regravar) |
| marcador da migração v2 (`Settings`, `migration:requirements:profile-belt:v2`), na própria migração | se a conferência do `profile_belt` já foi feita (RN017, #144, etapa 3a); as rotas o leem com leitura eventual, porque não vê-lo só mantém o caminho de proteção (veja "Leituras pelo `by_profile_belt` e o marcador v2") | uma migração logo depois de outra relia a tabela inteira à toa |
| perfis de requisitos (`Settings`, `requirement_profiles`) | o 404 do perfil em `/requirement-profiles`, em `/requirements` e no `POST`/`PUT` de evento, o 409 do perfil em cópia ou em exclusão, o nome único, a retomada e a exclusão (RN016, RN017, #144) | logo depois do `POST`, `GET /requirements?profile_id=<novo>` → 404; logo depois do fim da cópia, edição de item → 409 |

**Releituras depois de gravação recusada.** Quando uma gravação condicional ou uma transação é recusada, o repositório relê o item para escolher o erro: a edição do aluno (`PUT /students/{id}`), a presença, a decisão, a marcação (exame, evento e requisito), a remoção da presença (exame e evento), o encerramento com remoção das presenças pendentes (evento) e o evento que escolhe um perfil (evento e perfil). Essas releituras também são consistentes, porque a gravação concorrente que fez a condição falhar acabou de acontecer. Com a leitura eventual, a resposta descrevia o estado de antes dela: 403 "Somente o sensei pode decidir o exame" em vez de 409 "Defina o sensei nas configurações da academia" quando o master acabava de remover o sensei, 404 "Exame não encontrado" em vez de 409 "Exame já decidido" num clique duplo na decisão, ou 400 "Item não pertence à faixa do exame" em vez de 404 "Requisito não encontrado" quando o item acabava de ser excluído (#78). Limite de capacidade do DynamoDB que persistiu numa dessas releituras → 503 "Sistema ocupado no momento. Tente de novo em instantes." e nada é gravado, porque a gravação já tinha sido recusada (na marcação, antes do #78, saía 500).

**Custo no dev.** Todos esses itens têm bem menos de 4 KB (o exame, cerca de 0,5 KB, até 1,5 KB com observação longa), então cada leitura consistente custa 1 RCU, em vez de 0,5. Num dia de exame (três examinadores, 0,3 a 0,6 marcação por segundo):

| Tabela (RCU no dev) | Leituras por chave | Uso estimado no pico |
| --- | --- | --- |
| `Events` (2) e `Requirements` (3) | uma de cada por marcação | até 0,6 RCU/s em cada |
| `Exams` (2) | uma por marcação, ficha, presença e decisão | 0,4 a 0,7 RCU/s (antes, 0,2 a 0,35); a tabela sustenta perto de 2 marcações por segundo, acima do limite que `Answers` já impõe (veja "Conta de capacidade no dev") |
| `Students` (3) | nenhuma na marcação; uma por ficha, presença e decisão; duas por `PUT /students/{id}` | abaixo de 0,3 RCU/s |
| `Settings` (1) | uma por decisão e por `GET /settings` (a tela do exame o chama ao abrir); o marcador da migração v2, com leitura eventual (0,5 RCU), uma vez por contêiner das funções da ficha, da marcação, das listas e da cópia (#144) | 0,1 a 0,2 RCU/s, com uma decisão a cada 30 a 60 s |

Leituras que passam da capacidade num mesmo segundo (por exemplo, duas ou três em `Settings`) usam o burst do DynamoDB (até 300 segundos de capacidade não usada); se ele acabar, o botocore repete e, se persistir, a resposta é 503. A capacidade não mudou, e o ensaio de carga no dev (#33) confere esses números. O prod é `PAY_PER_REQUEST`. As listas (`GET /events`, `GET /requirements`, `GET /students`, `GET /events/{id}/exams` sem o parâmetro `include`), os nomes dos alunos (`BatchGetItem`), os eventos do `exam_in_progress` de `GET /students` (`BatchGetItem`, e o índice `by_student` dos marcadores antigos), o índice `by_profile_belt` (e o `Scan` do caminho de proteção do principal) e as leituras do histórico do aluno além do próprio aluno (índice `by_student`, eventos e faixas) continuam com leitura eventual (veja "Limitação: o `total` vem de um GSI" e "Histórico de exames do aluno (RN018)").

**Leituras pelo `by_profile_belt` são eventuais.** Toda leitura dos itens de um perfil pelo GSI `by_profile_belt` (a ficha do exame, o `summary` das marcações, o `GET /requirements`, a ordem padrão do `POST /requirements`, a origem e os itens já copiados na cópia de um perfil, e os itens de um perfil em exclusão) é eventual: o DynamoDB não aceita `ConsistentRead` em GSI, por isso elas não estão na lista de leituras consistentes de "Leitura consistente nas leituras por chave". Um item criado, editado, movido de faixa ou excluído há menos de um segundo pode ainda não aparecer no índice, ou aparecer como era. Onde isso é tratado: nenhuma dessas leituras decide sozinha o erro de uma rota (404, 403, 409 ou 400): quem decide é o `GetItem` consistente do item ou do perfil, ou a condição da gravação (na marcação, a transação confere o requisito na tabela); na ficha e nas listas, recarregar a tela resolve (veja "Limitação: o `total` vem de um GSI"); a ordem padrão do `POST /requirements` é calculada sobre o que o índice mostra, então dois itens criados na mesma faixa em menos de um segundo podem receber a mesma ordem; na cópia, a origem vale como estava quando cada faixa foi lida (uma edição recente pode ou não entrar), e um item já copiado que o índice ainda não mostra é recusado pelo `PutItem` condicionado ao id determinístico, sem duplicar (veja "A cópia em segundo plano"); na exclusão, a função relê todas as faixas até uma passada inteira não achar nada, espera 20 s e relê mais uma vez (veja "A exclusão em segundo plano"). Outra coisa, que não é de consistência: uma consulta num índice ainda em construção falha, por isso a migração v2 só grava o marcador depois de o índice estar `ACTIVE` (veja "Migração de conferência v2").

`POST /events/{id}/exams` confirma a presença (RN005) com o corpo `{"student_id": "..."}` e devolve 201 com o exame criado: faixa-alvo (`target_belt_id`) e tipo (`kind`: `STRIPE` ou `BELT`) calculados na **data do evento**, `status` `IN_PROGRESS` e quem confirmou (`created_by`). Recusa com 400 se o evento estiver encerrado ("Evento encerrado"), se o aluno estiver inativo ("Aluno inativo não pode fazer exame") ou inelegível (os motivos da elegibilidade, separados por `; `); 404 para evento ou aluno inexistente; 409 se a presença já foi confirmada ("Presença já confirmada neste evento") ou se o aluno já tem um exame `IN_PROGRESS` em outro evento ("O aluno já tem um exame em andamento no evento {nome} ({dd/mm/aaaa}). Decida esse exame ou remova a presença primeiro.", com o nome e a data do evento desse exame; nada é gravado; veja "Um exame em andamento por aluno"). A gravação é uma única transação (`TransactWriteItems`): o exame só entra se ainda não existir e se, no mesmo instante, o evento existir e estiver aberto e o aluno existir e estiver ativo. Por isso confirmações simultâneas do mesmo aluno resultam em um 201 e um 409, e um evento apagado ou encerrado no meio do caminho nunca recebe exame. Conflitos de transação são repetidos algumas vezes; se persistirem, a resposta é 409 "Outra confirmação está em andamento. Tente de novo.". A transação também exige que a faixa atual, a data da faixa e os graus do aluno ainda sejam os lidos ao calcular a faixa-alvo; se mudaram no meio do caminho, a resposta é 409 "Os dados do aluno mudaram. Tente de novo." e nada é gravado.

O exame também guarda a **graduação de origem**, a do aluno no momento da presença: `source_belt_id`, `source_belt_since` e `source_stripes`. A decisão (RN008) usa esses campos para saber se a graduação mudou desde a presença. Exames confirmados antes desta versão não têm os campos (vêm `null`); veja a decisão abaixo.

**Contador de exames.** A mesma transação soma 1 ao atributo `exam_count` do evento e do aluno (itens sem o atributo contam como zero); a remoção da presença (RN020) subtrai 1 dos dois, nunca abaixo de zero (veja "Remoção de presença (RN020)"). O `DELETE /events/{id}` e o `DELETE /students/{id}` são gravações condicionais a `exam_count` zero ou ausente, então uma presença confirmada no meio da exclusão ainda resulta em 409 ("Evento possui exames registrados" / "Aluno possui exames registrados") e nada é apagado. Se a transação da presença (ou outra que segure o item) estiver em curso no instante da exclusão, o `DeleteItem` é tentado de novo, com a mesma condição; se o item continuar preso em todas as tentativas, 409 "Outra alteração está em andamento. Tente de novo." e nada é apagado (#200; veja "Transação em curso no mesmo item" em "Erros comuns"). No `DELETE /events/{id}`, limite de capacidade que persistiu na consulta de exames do evento → 503 "Sistema ocupado no momento. Tente de novo em instantes." e o evento é mantido. Pelo mesmo contador, quando um responsável altera faixa, data da faixa ou graus, a gravação só acontece se o aluno ainda não tiver exame (403 "Somente examinadores alteram a graduação após o primeiro exame"). O encerramento do evento é condicionado ao `exam_count` lido antes de contar os exames em andamento (veja "Encerrar exige não haver exame em andamento"). As edições de evento e aluno usam `UpdateItem` só nos campos do modelo e nunca perdem o contador.

**Um exame em andamento por aluno** (RN005, decisão do responsável de 2026-11-02). A mesma transação da presença grava no aluno o atributo `exam_in_progress_id` (o `id` do exame criado), com a condição de que ele ainda não exista, e, desde o #198, `exam_in_progress_event_id` (o `id` do evento desse exame). Se o aluno já tem um exame em andamento em outro evento, a resposta é 409 e nada é gravado; no mesmo evento continua valendo 409 "Presença já confirmada neste evento", que tem precedência. Como a condição está na transação, duas presenças simultâneas do mesmo aluno em eventos diferentes resultam em um 201 e um 409. A decisão do sensei (aprovação ou reprovação) remove os dois atributos na própria transação, e o aluno fica livre para outra presença. A remoção é condicionada a o marcador ser o do exame decidido (ou não existir). A remoção da presença (RN020) também remove os dois atributos, só se o marcador for o do exame removido. Os dois atributos não aparecem com esses nomes nas respostas: o `GET /students` mostra o exame em andamento de cada aluno no campo `exam_in_progress` (veja "Exame em andamento na lista"), e `GET`/`POST`/`PUT /students/{id}` não o trazem. As edições do aluno (`PUT /students/{id}`) não apagam os atributos, porque mexem só nos campos do modelo. **Dados antigos:** exames em andamento confirmados antes desta regra (só existem no dev) não têm o atributo e não bloqueiam outra presença; se o aluno tiver um desses e um exame novo com o atributo, decidir o antigo responde 409 "O aluno já tem um exame em andamento em outro evento." até o novo ser decidido. Se o novo for **aprovado**, a graduação do aluno muda e deixa de ser a da presença do exame antigo (sem marcador); daí em diante decidir o exame antigo responde 409 "A graduação do aluno mudou desde a presença. Confira antes de decidir." para sempre (o exame antigo fica `IN_PROGRESS` e não tem saída pela API). Enquanto o atributo existir, a graduação do aluno não pode ser alterada pelo `PUT /students/{id}` (409, veja acima), então o exame não fica preso por uma graduação diferente da de origem.

**A recusa nomeia o evento** (decisão do responsável de 2026-11-30, #198). O 409 da presença recusada pelo marcador é "O aluno já tem um exame em andamento no evento {nome} ({dd/mm/aaaa}). Decida esse exame ou remova a presença primeiro.", com o nome atual do evento do exame que prende o aluno e a data do evento (`exam_date`), por exemplo "… no evento Exame setembro/2026 (05/09/2026). …". O evento pode estar aberto ou encerrado (dado de antes da trava do encerramento, veja "Eventos (RN016)"). Depois da transação recusada, o aluno é relido (leitura consistente) e, dele, o marcador; o exame (pela chave evento + aluno) e o evento são lidos por chave com `ConsistentRead=True`, como manda a política do #78: numa corrida, o exame e o marcador que prendem o aluno acabaram de ser gravados, e o índice `by_student`, sempre eventual, ainda pode não mostrá-los. Marcador antigo, só com o `id` do exame (gravado antes do #198): o evento vem dos exames do aluno no índice `by_student` (o exame é antigo, então o índice já o mostra). Se o marcador aponta para um exame que não existe mais (ou é outro exame) ou para um evento que não existe mais, a mensagem é a de antes, sem o evento: "O aluno já tem um exame em andamento em outro evento.". A recusa da **decisão** por causa do marcador de outro exame (só com dados de antes da regra de exame único, veja a tabela da decisão) continua com essa mensagem sem o evento.

`GET /events/{id}/exams` lista os exames do evento em ordem alfabética do aluno, cada um com `student_name`. Os nomes vêm de um `BatchGetItem` em `Students` (só `id` e `full_name`, até 100 por chamada, leitura eventual); as chaves não processadas por falta de capacidade têm novas tentativas limitadas e, se sobrarem, a resposta é 503 (veja "Limite de capacidade do DynamoDB" em "Erros comuns").

**Marcações de cada exame em andamento (`?include=marked_count`, #211).** A janela "Encerrar evento e remover presenças" (§ 6.5) mostra, antes da confirmação, o nome e o número de marcações de cada aluno com exame em andamento. Para isso, `GET /events/{id}/exams?include=marked_count`:

- Cada exame `IN_PROGRESS` traz `marked_count`: o total de marcações do exame (certas e erradas), um inteiro, o mesmo número que `summary.THEORY.marked` + `summary.PRACTICE.marked` da ficha (`GET /events/{id}/exams/{student_id}`); exame sem marcações → `0`. Os exames decididos (`APPROVED` e `FAILED`) trazem `marked_count: null` e não custam leitura em `Answers`. Os outros campos e a ordem são os de sempre.
- **Leitura consistente.** Com o parâmetro, a consulta dos exames do evento é fortemente consistente (`ConsistentRead=True` em todas as páginas), porque a janela decide com base nela: uma presença confirmada há menos de um segundo já aparece. Cada exame em andamento tem uma consulta consistente em `Answers` com `Select="COUNT"` (o DynamoDB devolve só o total, não as marcações), somando as páginas enquanto houver `LastEvaluatedKey` (cada página para em 1 MB lido). As marcações de um exame removido que ainda esperam a limpeza ficam na chave do exame removido e nunca entram na conta de um exame novo do mesmo aluno; a partição reservada `#exam-removals` nunca é contada como exame. Os nomes continuam com leitura eventual.
- **Sem o parâmetro**, a rota fica exatamente como antes: a mesma resposta (sem `marked_count`), as mesmas leituras (os exames com leitura eventual) e nenhuma leitura em `Answers`. A lista de Eventos e a do Dia do exame não usam o parâmetro.

| Situação, na ordem | Resposta |
| --- | --- |
| sem login | 401 "Faça login para continuar" |
| responsável, ou conta fora do grupo `admin` no token | 403 "Esta área é dos examinadores" |
| `include` com qualquer outro valor, inclusive vazio (`?include=`), com maiúsculas, com espaço ou repetido (`?include=marked_count&include=marked_count`, que o HTTP API junta com vírgula) | 400 "Parâmetro include: use marked_count", antes de qualquer leitura |
| id do evento vazio ou acima de 1024 bytes; evento inexistente | 404 "Evento não encontrado" |
| limite de capacidade do DynamoDB que persistiu em qualquer leitura (o evento, os exames, os nomes ou uma contagem, em qualquer página) | 503 "Sistema ocupado no momento. Tente de novo em instantes." |

**Custo.** O `COUNT` cobra o tamanho lido, não o devolvido: cerca de 0,27 KB por marcação, 1 RCU a cada 4 KB na leitura consistente, arredondado para cima em cada consulta, e no mínimo 1 RCU por exame em andamento. Um exame com até cerca de 15 marcações custa 1 RCU; a Marrom cheia (139 marcações, cerca de 37,5 KB), 10 RCU. A consulta consistente dos exames do evento custa o dobro da eventual (1 RCU a cada 4 KB em `Exams`, cerca de 0,5 KB por exame). Esse custo só existe quando a janela abre. No dev, `Answers` tem 3 RCU: uma janela com muitos exames cheios passa disso num segundo e usa o burst do DynamoDB (até 300 segundos de capacidade não usada); se ele acabar, o botocore repete e, se persistir, a resposta é 503. O `DevCapacity` não mudou. O prod é `PAY_PER_REQUEST`.

**IAM.** `ListEventExamsFunction` ganhou só `dynamodb:Query` na tabela `Answers` (a tabela, sem índices, sem gravação), e só com `Select` `COUNT` (condição `dynamodb:Select` na política: a função conta as marcações, mas não consegue lê-las), além do que já tinha: `GetItem` em `Events`, `Query` em `Exams` e `BatchGetItem` em `Students`. A ação cabe no limite de permissões das funções (`FunctionBoundaryPolicy` da stack de CD, #179) sem mudar a stack de CD; o `tests/test_cd_function_boundary.py` confere.

### Configurações da academia (§ 3.7) e examinadores

`GET /settings` devolve o registro único de configurações. Antes do primeiro `PUT`, todos os campos vêm `null`.

```json
{
  "academy_name": "Associação Tomiyama de Judô",
  "sensei_user_id": "<sub>",
  "certificate_city": "Araraquara",
  "created_at": "…", "updated_at": "…",
  "sensei": {"id": "<sub>", "email": "sensei@example.com", "name": "Tomiyama", "active": true}
}
```

- `sensei` é `null` sem sensei. `active` é `false` se a conta do sensei foi desabilitada ou saiu do grupo `admin` depois da escolha; no segundo caso (ou se a conta foi apagada), `email` e `name` vêm `null`. A tela deve pedir outro sensei.
- As imagens (logos e assinaturas do certificado) nunca aparecem neste JSON, nem os metadados delas (RN012): logos e assinaturas têm rotas próprias (veja "Imagens da academia (RN012)" e "Assinaturas do certificado (RN012)" abaixo). Os nomes, graduações e imagens que vão no certificado são as **assinaturas do certificado** (até 3, geridas só pelo master e pelo sensei), e não campos destas configurações.

`PUT /settings` recebe `academy_name`, `sensei_user_id` e `certificate_city` e **substitui** os três: um campo opcional ausente, `null` ou só com espaços passa a `null`, e os textos são gravados sem espaços nas pontas. Outras chaves são ignoradas. A resposta (200) é igual à do `GET`. A gravação é um `UpdateItem` só nesses campos (e em `updated_at`; `created_at` só na primeira vez), então atributos gravados por outras rotas, como as imagens, nunca se perdem.

| Situação | Resposta |
| --- | --- |
| `academy_name` ausente ou vazio | 400 "Campo obrigatório: Nome da academia" |
| texto longo demais | 400 "Nome da academia: máximo de 255 caracteres", "Cidade do certificado: máximo de 80 caracteres" ou "Sensei: máximo de 128 caracteres" |
| campo que não é texto | 400 "<campo>: valor inválido" |
| o master envia um `sensei_user_id` inexistente, fora do grupo `admin` ou desabilitado (mesmo que seja o gravado) | 400 "O sensei precisa ser um examinador ativo" (nada é gravado) |
| quem não é master envia um `sensei_user_id` diferente do gravado (escolher o primeiro, trocar ou remover), válido ou não | 403 "Somente o administrador master escolhe o sensei" (nada é gravado) |
| o registro das configurações preso por uma transação em curso (a decisão do sensei ou as assinaturas do certificado, que conferem o sensei nele) durante todas as novas tentativas da gravação (#200; veja "Transação em curso no mesmo item" em "Erros comuns") | 409 "Outra alteração está em andamento. Tente de novo." (nada é gravado) |
| Cognito sem capacidade (`TooManyRequestsException`) ou com erro interno (`InternalErrorException`), ou DynamoDB sem capacidade, mesmo após as novas tentativas do botocore (até 3 por chamada, cerca de 3 s de espera; #202, veja "Novas tentativas do botocore" em "Erros comuns") | 503 "Sistema ocupado no momento. Tente de novo em instantes." |

`sensei_user_id` `null` (ou vazio) remove o sensei. O valor é o `sub` do usuário, o mesmo `id` de `GET /examiners`.

**Só o master escolhe o sensei.** Os demais examinadores podem salvar o formulário, desde que reenviem o sensei gravado (ou `null`, se não há sensei): o formulário manda todos os campos. A comparação é atômica, uma `ConditionExpression` no próprio `UpdateItem` (`sensei_user_id = :same_sensei`, ou `attribute_not_exists(sensei_user_id)` para `null`); se o master trocou o sensei entre a leitura da tela e a gravação, a resposta é o mesmo 403 e nada é gravado. A gravação do master não tem essa condição. Quando a gravação é tentada de novo por causa de uma transação em curso no registro (#200), a condição é a mesma em cada tentativa: um sensei escolhido pelo master enquanto o registro estava preso também dá o 403. A validação de examinador ativo vale só para o master, que é quem escolhe: para os demais, o sensei reenviado não é conferido no Cognito, já que a condição garante que é o gravado. Assim, se o sensei gravado foi desabilitado ou saiu do grupo `admin`, os outros examinadores continuam salvando nome e cidade (a resposta mostra `active: false`), e o master, para salvar, precisa trocar ou remover o sensei.

`GET /examiners` lista os examinadores ativos para o seletor de sensei (§ 6.6): membros do grupo `admin` com a conta habilitada, em ordem de nome (sem acentos nem maiúsculas; sem nome, pelo e-mail). Os masters aparecem como qualquer examinador. Examinador que ainda não fez o primeiro login (status `FORCE_CHANGE_PASSWORD`, como o examinador inicial do template) tem a conta habilitada e aparece como ativo, podendo ser escolhido como sensei.

```json
[{"id": "<sub>", "email": "alvaro@example.com", "name": "Álvaro"},
 {"id": "<sub>", "email": "carla@example.com", "name": null}]
```

As três rotas leem o Cognito com `ListUsersInGroup` (paginado, 60 por página), e só essa ação é liberada, no ARN do pool. O `GET` e o `PUT /settings` só consultam o Cognito quando há sensei. Nas três, o limite (`TooManyRequestsException`) ou o erro interno (`InternalErrorException`) do Cognito que persiste depois das novas tentativas do botocore (até 3 por chamada, cerca de 3 s de espera, #202) responde 503 "Sistema ocupado no momento. Tente de novo em instantes."; um que passa numa nova tentativa não muda a resposta. O ID do pool chega pela variável `USER_POOL_ID`, definida em cada uma dessas funções e não em `Globals`: o pool referencia a `PostConfirmationFunction`, e uma referência de volta seria uma dependência circular.

### Imagens da academia (RN012)

Os logos ficam num bucket S3 **privado** (`ImagesBucket`), nunca no DynamoDB nem em URL pública. As rotas são dos examinadores (grupo `admin`), com `{slot}` = `primary` (logo principal) ou `secondary` (logo secundário):

| Método | Rota | Resposta |
| --- | --- | --- |
| PUT | /settings/logos/{slot} | 200 com os metadados; envia ou troca o logo |
| DELETE | /settings/logos/{slot} | 204; remove (sem logo também é 204) |
| GET | /settings/logos/{slot} | 200 com a URL pré-assinada; 404 sem logo |

**Envio.** O corpo é JSON com o arquivo em base64 padrão, sem quebras de linha e sem o prefixo `data:image/png;base64,` que o `FileReader.readAsDataURL` põe (o front tira o prefixo):

```json
{"content_type": "image/png", "data": "iVBORw0KGgoAAAANSUhEUgAA…"}
```

- `content_type`: `image/png` ou `image/jpeg`, exatamente assim.
- A Lambda decodifica e confere a **assinatura binária** do arquivo: PNG começa com `89 50 4E 47 0D 0A 1A 0A` e JPEG com `FF D8 FF`. O tipo real vem dos bytes; se não bater com o `content_type`, o envio é recusado. GIF, PDF, SVG e o resto são recusados.
- Tamanho: até 2 MB (2 × 1024 × 1024 = 2.097.152 bytes) **depois de decodificar**; exatamente 2 MB é aceito. Um `data` maior que o base64 de 2 MB (2.796.204 caracteres) é recusado antes de decodificar.
- Só depois da validação o arquivo é gravado no S3, na chave fixa do slot (`logos/primary` ou `logos/secondary`). Trocar o logo é sobrescrever a mesma chave (sem versionamento).
- Cabeçalhos do objeto: `Content-Type` é o tipo **detectado pelos bytes** (`image/png` ou `image/jpeg`), nunca o cabeçalho `Content-Type` da requisição nem outro texto do cliente; `Content-Disposition` é sempre `inline; filename="logo.png"` (ou `logo.jpg`), um nome fixo escolhido pelo código, sem nada do nome do arquivo enviado. Assim o navegador mostra a imagem e não a trata como página, script ou download de outro tipo.
- Por que pela API e não por upload direto com URL pré-assinada de `PUT`: assim o arquivo é validado (tipo real e tamanho) antes de entrar no bucket, e nada inválido chega a ser gravado. O corpo de até ~2,8 MB cabe nos limites do HTTP API (10 MB) e da Lambda (6 MB); um corpo acima de 6 MB é barrado pela AWS antes da função. O timeout (10 s) e a memória (256 MB) padrão bastam para decodificar e gravar 2 MB.

A resposta do `PUT` (200) traz os metadados, os mesmos gravados nas configurações:

```json
{"slot": "primary", "content_type": "image/png", "size": 48213,
 "updated_at": "2026-11-02T12:00:00+00:00", "updated_by": "<sub>"}
```

**Leitura.** O `GET` devolve uma URL pré-assinada de `GET` do S3, válida por 5 minutos (300 s), e nunca o arquivo nem uma URL pública:

```json
{"slot": "primary", "url": "https://<bucket>.s3.<região>.amazonaws.com/logos/primary?X-Amz-Algorithm=AWS4-HMAC-SHA256&…&X-Amz-Expires=300&…",
 "expires_in": 300, "content_type": "image/png", "size": 48213,
 "updated_at": "…", "updated_by": "<sub>"}
```

A URL fixa os cabeçalhos da resposta com os mesmos valores do envio (`response-content-type` = o `content_type` dos metadados e `response-content-disposition` = `inline; filename="logo.png"` ou `logo.jpg`). Esses parâmetros entram na assinatura, então trocá-los invalida a URL, e a resposta não depende dos metadados gravados no objeto. Metadados com `content_type` diferente de PNG e JPEG contam como "sem logo" (404).

**Sem `X-Content-Type-Options: nosniff`.** O S3 não deixa definir esse cabeçalho na resposta de um objeto: no `PutObject` só valem `Cache-Control`, `Content-Disposition`, `Content-Encoding`, `Content-Language`, `Content-Type`, `Expires` e metadados `x-amz-meta-*`, e na URL pré-assinada só as seis sobreposições `response-*` correspondentes (conferido no modelo do S3 do botocore). Um `x-amz-meta-*` não teria efeito no navegador, por isso não é usado. O `nosniff` só seria possível servindo os logos por CloudFront com *response headers policy*, que a stack não usa. A proteção que fica é o tipo validado pelos bytes, o `Content-Type` e o `Content-Disposition: inline` fixos na URL, e o uso da URL só em `<img src>` (que nunca executa o arquivo).

A URL serve para `<img src>`, que não precisa de CORS; para mostrar o logo de novo depois de 5 minutos, a tela chama o `GET` outra vez. Como `GET /settings` não traz os logos, a aba Academia chama `GET /settings/logos/primary` e `/secondary` e trata 404 como espaço vazio. A assinatura é SigV4 contra o endpoint da região (o endpoint global pode redirecionar um bucket novo e quebrar a assinatura) e é feita localmente na Lambda, sem chamada ao S3; a URL vale enquanto o papel da função puder ler `logos/*` e as credenciais da função não expirarem.

**Metadados.** O registro de configurações (`Settings`, `id = "academy"`) guarda só `logo_primary` e `logo_secondary`, cada um um mapa com `content_type`, `size`, `updated_at` e `updated_by` (o `sub` de quem enviou), sem o binário. É o que o `GET` usa para saber se há logo. Cada envio ou remoção é um `UpdateItem` só nesse atributo (1 WCU por tentativa: o item fica bem abaixo de 1 KB; tentado de novo enquanto uma transação segura o registro, #200), e o `PUT /settings` não mexe neles. Enviar um logo antes do primeiro `PUT /settings` cria o registro só com o logo; a remoção nunca cria o registro.

**Ordem das gravações.** S3 e DynamoDB não entram numa mesma transação, então a ordem garante que a API nunca mostre um logo que não existe:

- envio: grava no S3 **primeiro** e os metadados **depois**. Se a gravação dos metadados falhar (503, ou 409 "Outra alteração está em andamento. Tente de novo." quando uma transação segura o registro em todas as tentativas, #200), o arquivo novo já está no S3, mas sem metadados novos: se não havia logo, ele fica invisível (o `GET` responde 404); se havia, o `GET` continua com os metadados antigos e a URL entrega o arquivo novo. Reenviar resolve;
- remoção: apaga os metadados **primeiro** e o objeto **depois**. Se a remoção dos metadados falhar (503, ou o mesmo 409), nada muda: os metadados e o objeto ficam. Se o S3 falhar (503), o logo já some da API e o objeto fica órfão; repetir o `DELETE` apaga o objeto, porque a remoção sempre apaga a chave do slot, com ou sem metadados.

Corrida que sobra: um `PUT` e um `DELETE` do **mesmo** slot ao mesmo tempo podem terminar com metadados sem objeto (a URL responde 404 do S3 e a imagem não aparece). Reenviar ou remover o logo corrige. O `GET` não confere o objeto no S3 de propósito: conferir exigiria `s3:ListBucket` (sem ela o S3 responde 403 para chave inexistente), e a corrida pede dois examinadores agindo no mesmo logo no mesmo instante.

| Situação | Resposta |
| --- | --- |
| sem login / responsável | 401 "Faça login para continuar" / 403 "Esta área é dos examinadores" |
| `slot` diferente de `primary` e `secondary` | 404 "Logo não encontrado" |
| `GET` de slot sem logo | 404 "Logo não encontrado" |
| `content_type` ausente ou diferente de `image/png`/`image/jpeg`; `data` ausente, vazio, que não é texto ou base64 inválido; bytes que não são PNG nem JPEG, ou de tipo diferente do declarado; mais de 2 MB | 400 "Envie PNG ou JPEG de até 2 MB" (nada é gravado; o logo atual fica) |
| corpo que não é um objeto JSON | 400 "Corpo da requisição inválido: envie um objeto JSON" |
| registro das configurações preso por uma transação em curso (a decisão do sensei ou as assinaturas do certificado) durante todas as novas tentativas da gravação dos metadados (#200; veja "Transação em curso no mesmo item" em "Erros comuns") | 409 "Outra alteração está em andamento. Tente de novo." (no envio, o arquivo pode já estar no S3, sem os metadados novos; na remoção, os metadados e o arquivo ficam; veja "Ordem das gravações") |
| DynamoDB ou S3 (`SlowDown`) sem capacidade, mesmo após as novas tentativas | 503 "Sistema ocupado no momento. Tente de novo em instantes." |
| S3 lento ou fora do ar (timeout de conexão ou de leitura, conexão recusada ou derrubada) | 503 "Sistema ocupado no momento. Tente de novo em instantes." (no envio, nada é gravado; na remoção, como no `SlowDown` acima) |

**Timeouts do cliente S3.** O padrão do boto3 (60 s para conectar e 60 s para ler) passa do `Timeout` de 10 s das funções, e a Lambda seria encerrada no meio, com 500 genérico do API Gateway. Por isso o cliente (`repository/images.py`) usa `connect_timeout` de 1 s, `read_timeout` de 2 s (por operação de socket, não para o corpo inteiro) e no máximo 2 tentativas no modo `standard`. O pior caso é 2 × (1 + 2) s mais até 1 s de espera entre as tentativas, ou seja, 7 s. Um teste confere essa conta contra o `Timeout` do template. A gravação dos metadados no DynamoDB vem depois e soma até cerca de 3 s de espera das novas tentativas do botocore quando encontra o limite de capacidade (#202), mais até cerca de 0,7 s das novas tentativas de uma transação em curso no registro (#200). Somados, os piores casos dos dois chegam aos 10 s do `Timeout` ou passam um pouco deles, sem folga, e o tempo de rede de cada tentativa do DynamoDB ainda não tem limite próprio. Isso fica para o card #236. Esgotadas as tentativas, timeout ou falha de conexão viram 503. A assinatura da URL do `GET` é local e não faz chamada de rede.

O `slot` inválido é 404, e não 400, porque o caminho aponta para um recurso que não existe, como um `id` desconhecido nas outras rotas. A autorização vem antes: um responsável recebe 403 mesmo com `slot` inválido.

**Bucket** (`infra/template.yaml`): bloqueio de acesso público completo (as 4 opções), criptografia SSE-S3 (AES256), `BucketOwnerEnforced` (sem ACLs), sem versionamento, política que nega qualquer acesso sem TLS (`aws:SecureTransport` `false`) e nome gerado pelo CloudFormation, passado às funções pela variável `IMAGES_BUCKET` (só nas funções de logo e nas de assinatura que usam o S3). `DeletionPolicy` e `UpdateReplacePolicy` seguem as tabelas: `RetainExceptOnCreate` e `Retain` no prod, `Delete` nos dois no dev (veja "Bucket de imagens no dev" acima). Permissões mínimas: `PutLogoFunction` só `s3:PutObject`, `DeleteLogoFunction` só `s3:DeleteObject` e `GetLogoFunction` só `s3:GetObject`, todas restritas a `logos/*`, mais `dynamodb:UpdateItem` (envio e remoção) ou `dynamodb:GetItem` (leitura) na tabela `Settings`, só no item `academy` (condição `dynamodb:LeadingKeys`), então nenhuma função de logo lê as assinaturas. Além delas, só as funções de assinatura acessam o bucket, e só em `signatures/*` (veja abaixo).

### Assinaturas do certificado (RN012)

O certificado (§ 7) leva de 1 a 3 assinaturas lado a lado, na ordem configurada. Cada uma tem **nome**, **graduação** (texto livre, como "Fundador, 6º Dan (in memoriam)"), **imagem** (PNG ou JPEG de até 2 MB, validada pelos bytes como os logos) e **posição** (1 a 3, o lugar na lista). A pessoa pode não ter login. Uma assinatura é **completa** com nome, graduação e imagem; o certificado (RN011) vai exigir ao menos uma completa, e a lista já diz se há (`has_complete`, e `complete` em cada item).

**Quem.** Criação, edição, remoção, ordem **e leitura** só pelo **master** (grupos `master` e `admin`) e pelo **sensei** (o `sensei_user_id` das configurações, lido a cada requisição, sem cache). Responsável, outro examinador e, sem sensei configurado, qualquer examinador que não seja o master recebem 403 "Somente o master e o sensei gerem as assinaturas". A permissão é conferida antes do corpo e do `id`. Toda gravação do sensei confere de novo, na mesma transação, que ele ainda é o sensei: um sensei trocado entre a conferência e a gravação recebe 403 e nada é gravado.

| Método | Rota | Resposta |
| --- | --- | --- |
| GET | /settings/signatures | 200 com a lista na ordem do certificado |
| POST | /settings/signatures | 201 com a assinatura criada, na última posição; 409 se já houver 3 |
| PUT | /settings/signatures/order | 200 com a lista na nova ordem |
| PUT | /settings/signatures/{id} | 200; troca nome e graduação (imagem e posição ficam) |
| DELETE | /settings/signatures/{id} | 204; remove a assinatura **e a imagem**; as seguintes sobem uma posição (`id` já removido também é 204) |
| PUT | /settings/signatures/{id}/image | 200 com a assinatura; envia ou troca a imagem |
| DELETE | /settings/signatures/{id}/image | 204; remove a imagem (sem imagem também é 204) |
| GET | /settings/signatures/{id}/image | 200 com a URL pré-assinada; 404 sem imagem |

`POST` e `PUT /settings/signatures/{id}` recebem `{"name": "...", "graduation": "..."}` e substituem os dois: `name` é obrigatório (até 120 caracteres) e `graduation` é opcional (até 120; ausente, `null` ou só espaços vira `null`, e a assinatura fica incompleta). Os textos são gravados sem espaços nas pontas; outras chaves são ignoradas. A imagem vai depois, pela rota `/image`, com o mesmo corpo dos logos (`{"content_type": "image/png", "data": "<base64>"}`) e as mesmas regras e erros ("Envie PNG ou JPEG de até 2 MB").

`GET /settings/signatures`:

```json
{"signatures": [
  {"id": "<uuid>", "position": 1, "name": "Jigoro Kano",
   "graduation": "Fundador, 6º Dan (in memoriam)",
   "image": {"content_type": "image/png", "size": 48213, "updated_at": "…", "updated_by": "<sub>"},
   "complete": true, "updated_at": "…", "updated_by": "<sub>"}
 ],
 "max_signatures": 3, "has_complete": true}
```

`image` é `null` sem imagem; a lista nunca traz o arquivo nem URL. O `POST`, o `PUT /{id}` e o `PUT /{id}/image` devolvem um item nesse mesmo formato. Para mostrar a imagem, a tela chama `GET /settings/signatures/{id}/image`, que devolve `id`, `position`, os metadados, `url` e `expires_in` (300): a URL é pré-assinada por 5 minutos, com `response-content-type` e `response-content-disposition` = `inline; filename="assinatura.png"` (ou `.jpg`) fixos, como nos logos.

**Ordem.** `PUT /settings/signatures/order` recebe `{"ids": ["<uuid>", ...]}` com **todos** os ids, cada um uma vez, da posição 1 em diante. Valor que não é lista de textos, com repetidos ou com mais de 3 → 400 "Ordem inválida: envie ids com a lista de assinaturas". Ids que não são exatamente os gravados (falta um, sobra um, ou a lista mudou desde que a tela leu) → 409 "A lista de assinaturas mudou. Recarregue e tente de novo." e nada muda.

**Armazenamento.** A lista é **um item** da tabela `Settings`, `id = "certificate_signatures"`, separado do registro `academy`: `signatures` (lista de mapas com `id`, `name`, `graduation`, `image`, `updated_at` e `updated_by`; a posição é o lugar na lista; `image` guarda também `key`, a chave do objeto no S3, que a API nunca devolve), `version` (número), `updated_at` e `updated_by`. Por ser outro item, o `GET /settings`, o `PUT /settings` e as rotas de logo nem carregam as assinaturas, e o IAM delas é limitado ao item `academy`. As imagens ficam no `ImagesBucket` em `signatures/{id}/{uuid}`: **uma chave nova a cada envio**, gerada pela API, e a chave da imagem atual é a registrada em `image.key`. A chave nunca vem do cliente. O `id` é um UUID gerado pela API; um `id` que não é UUID canônico é 404 "Assinatura não encontrada", então nada do caminho vira chave. Metadados com `key` ausente ou que não seja `signatures/{id}/{uuid}` da própria assinatura contam como "sem imagem".

**Concorrência (limite de 3 e ordem).** Toda mudança lê o item (leitura forte), aplica a regra pura de `domain/signatures.py` (limite, existência, ordem) e grava com `TransactWriteItems`: o `Put` da lista só passa se `version` ainda for a lida (ou se o item ainda não existir) e, para o sensei, um `ConditionCheck` no item `academy` confere `sensei_user_id`. Se outra requisição gravou no meio, a gravação falha, a lista é relida e a regra roda de novo sobre ela, até 5 vezes. Assim, duas criações ao mesmo tempo com 2 assinaturas gravadas dão um 201 e um 409 "O certificado aceita no máximo 3 assinaturas"; com espaço, as duas entram (nenhuma se perde); e uma ordem enviada enquanto alguém criava ou removia dá 409. Se outras gravações vencerem as 5 vezes → 409 "As assinaturas estão sendo alteradas por outra pessoa. Tente de novo.".

**Ordem das gravações da imagem** (S3 e DynamoDB não entram numa mesma transação). Como cada envio tem a sua chave, nenhuma requisição sobrescreve o objeto que outra registrou:

1. envio: confere que a assinatura existe (404 antes de tocar no S3) e grava o objeto numa **chave nova** `signatures/{id}/{uuid}`;
2. grava os metadados, com a `key`, na transação com a trava de `version` e, para o sensei, o `ConditionCheck` (o mesmo das outras gravações);
3. se der certo, apaga a chave **anterior** registrada (a que os metadados deixaram de apontar). Se a chamada falhar, o erro é classificado (veja "Falha definitiva ou ambígua"): numa falha **definitiva** apaga **só a chave nova**, sem reler a lista; numa falha **ambígua** não apaga nada, nem depois de reler, e registra a chave nova no log como órfão possível. Nos dois casos devolve o erro original, com o status de sempre.

Remoção da imagem ou da assinatura: apaga os metadados (ou a assinatura) na transação **primeiro** e depois a chave que estava registrada. Se a chamada da remoção falhar de forma **definitiva**, nada é apagado: os metadados continuam apontando para a chave. Se falhar de forma **ambígua**, a chave lida antes dela só é apagada se a releitura mostrar que os metadados já não apontam para ela (a transação foi gravada e a resposta se perdeu); se a releitura falhar, nada é apagado. `GET /{id}/image` assina a URL da chave registrada.

**Falha definitiva ou ambígua.** Uma transação pode ser gravada e a chamada terminar em erro mesmo assim, e uma transação ainda em andamento no servidor pode ser gravada **depois** de qualquer releitura. Por isso `repository.signatures.is_definitive_write_failure` (função pura, testada classe por classe) separa os erros:

- **definitivos** (a transação com certeza não foi gravada): os erros de regra que o repositório levanta (403 sensei trocado, 404, 409 da trava depois das 5 tentativas, 503 por throttling, 400), `ProvisionedThroughputExceededException`, `ThrottlingException`, `RequestLimitExceeded`, `ValidationException` e `TransactionCanceledException` cujos motivos são todos recusas conhecidas (`None`, `ConditionalCheckFailed`, `TransactionConflict`, `ThrottlingError`, `ProvisionedThroughputExceeded`, `ValidationError`);
- **ambíguos** (pode ter sido gravada, agora ou depois): `InternalServerError`, `ServiceUnavailable` e qualquer outro código do DynamoDB, `TransactionCanceledException` sem motivos ou com motivo desconhecido, `ConnectionClosedError`, `ReadTimeoutError`, `EndpointConnectionError` (também depois das novas tentativas do botocore) e qualquer outra exceção.

No envio, a chave nova só é apagada em falha definitiva; em falha ambígua ela fica, e vai para o log como órfão possível. Nas remoções, a chave antiga nunca é apagada em falha definitiva; em falha ambígua, só depois de uma releitura forte mostrar que nenhum metadado aponta para ela (uma remoção em andamento não faz metadados voltarem a apontar para a chave). Se a releitura falhar, nada é apagado e a chave vai para o log.

**`ClientRequestToken`.** Todo `TransactWriteItems` das assinaturas leva um token, um UUID novo por tentativa de gravação (uma por `version` lida). As novas tentativas automáticas do botocore reenviam a mesma requisição, com o mesmo token: se a primeira foi gravada e a resposta se perdeu, o DynamoDB responde sucesso sem gravar de novo (o token vale 10 minutos e exige os mesmos parâmetros; outros parâmetros com o mesmo token dão `IdempotentParameterMismatchException`). Uma nova tentativa depois de a trava de `version` recusar a gravação monta outra transação, então leva um token novo.

Dois envios ao mesmo tempo terminam coerentes: o que grava os metadados por último vence (a trava de `version` faz o outro reler a lista) e apaga o objeto do perdedor, que já estava registrado; o tipo nos metadados é sempre o do objeto apontado. Um envio e uma remoção ao mesmo tempo também: a remoção só apaga a chave que leu nos metadados, nunca a do envio em andamento.

**O que pode sobrar.** As limpezas depois de uma transação gravada (a chave anterior no envio, a chave registrada nas remoções) não mudam a resposta: se o S3 falhar, a resposta continua 200 ou 204, a falha vai para o log com a chave, e o objeto fica **órfão, sem metadados** (invisível para a API; ocupa espaço até ser apagado à mão). O mesmo vale se a limpeza da chave nova falhar depois de uma recusa definitiva, se a releitura depois de uma remoção com falha ambígua também falhar, ou se a Lambda parar entre o S3 e a transação. Num envio com falha **ambígua** sobram a chave nova, se a transação não foi gravada, ou a anterior, se foi (gravada na hora ou mais tarde); a chave nova vai para o log. O contrário, **metadados apontando para um objeto que não existe, nunca acontece**: o objeto é gravado antes dos metadados e só é apagado quando é certo que nenhum metadado aponta nem vai apontar para ele. Repetir o `DELETE` não apaga órfãos (a chave já não está registrada em lugar nenhum).

| Situação | Resposta |
| --- | --- |
| sem login | 401 "Faça login para continuar" |
| responsável, outro examinador, ou examinador sem sensei configurado (exceto o master) | 403 "Somente o master e o sensei gerem as assinaturas" |
| `id` inexistente ou que não é UUID | 404 "Assinatura não encontrada" |
| `GET /{id}/image` sem imagem | 404 "Assinatura sem imagem" |
| 4ª assinatura | 409 "O certificado aceita no máximo 3 assinaturas" |
| `name` ausente ou em branco; texto longo demais | 400 "Campo obrigatório: Nome" / "Nome: máximo de 120 caracteres" / "Graduação: máximo de 120 caracteres" |
| imagem inválida | 400 "Envie PNG ou JPEG de até 2 MB" (nada é gravado; a imagem atual fica) |
| DynamoDB ou S3 sem capacidade, S3 lento ou fora do ar, mesmo após as novas tentativas | 503 "Sistema ocupado no momento. Tente de novo em instantes." |

**Permissões** (`infra/template.yaml`), uma função por rota. Todas têm `dynamodb:GetItem` só nos itens `academy` e `certificate_signatures` (condição `dynamodb:LeadingKeys`); as que gravam têm `dynamodb:ConditionCheckItem` só em `academy` e `dynamodb:PutItem` só em `certificate_signatures`. No S3, só em `signatures/*`: `DeleteSignatureFunction` e `DeleteSignatureImageFunction` só `s3:DeleteObject`; `PutSignatureImageFunction` `s3:PutObject` e `s3:DeleteObject` (para apagar a chave nova quando a transação é recusada de forma definitiva e a anterior quando ela é trocada); `GetSignatureImageFunction` só `s3:GetObject` (é o que faz a URL funcionar). As funções de listar, criar, editar e reordenar não recebem `IMAGES_BUCKET` nem permissão no S3. Nenhuma função de logo alcança `signatures/*`, e nenhuma de assinatura alcança `logos/*`. As funções de configurações, de logo e da decisão do sensei ficam limitadas ao item `academy`; só a carga inicial (marcadores) tem acesso à tabela inteira. Sem recursos pagos novos: 8 funções Lambda e 8 rotas no mesmo HTTP API, o mesmo bucket e a mesma tabela.

### Exame do aluno e marcação (RN006, RN007)

`GET /events/{id}/exams/{student_id}` devolve, numa chamada só, tudo o que a tela do exame (§ 6.4) mostra:

```json
{
  "exam": {"id": "…", "event_id": "…", "student_id": "…", "student_name": "Ana",
           "target_belt_id": "…", "kind": "BELT", "status": "IN_PROGRESS",
           "decided_by_id": null, "decided_at": null, "notes": null,
           "created_by": "…", "created_at": "…",
           "source_belt_id": "…", "source_belt_since": "2026-03-14", "source_stripes": 0},
  "event": {"id": "…", "name": "Exame março/2027", "exam_date": "2027-03-20", "status": "OPEN",
            "profile_id": "main", "has_exams": true},
  "student": {"id": "…", "full_name": "Ana", "birth_date": "2018-05-10"},
  "target_belt": {"id": "…", "name": "Cinza/Azul", "sort_order": 2},
  "items": [
    {"id": "…", "belt_id": "…", "profile_id": "main", "kind": "THEORY",
     "category": "Vocabulário", "description": "…", "expected_answer": "…", "sort_order": 1,
     "answer": {"requirement_id": "…", "correct": true, "marked_by": "<sub>",
                "marked_at": "2027-03-20T13:45:00+00:00"}},
    {"id": "…", "profile_id": "main", "kind": "PRACTICE", "answer": null}
  ],
  "summary": {
    "THEORY": {"kind": "THEORY", "total": 11, "marked": 4, "correct": 3, "percent": 27.3},
    "PRACTICE": {"kind": "PRACTICE", "total": 13, "marked": 0, "correct": 0, "percent": 0.0}
  }
}
```

(Exemplo resumido: `event` e `target_belt` trazem todos os campos de `GET /events/{id}` e `GET /belts`.)

- `items` traz todos os itens da faixa-alvo **no perfil do evento** (`event.profile_id`) na ordem da folha (`sort_order`); a tela agrupa por tipo e categoria. `answer` é `null` quando o item não foi marcado.
- **A ficha usa o perfil do evento (#144, etapa 3b-1).** Cada perfil tem a sua cópia dos itens da faixa-alvo. A lista `items`, o `summary` (aqui e no `PUT`/`DELETE` de marcação) e os itens que podem ser marcados ou desmarcados são os da faixa-alvo no perfil que o evento escolheu (`profile_id` do evento; padrão `main`, e `main` para evento gravado antes desta etapa; no principal entram também os itens gravados antes dos perfis, sem `profile_id`). Item de qualquer outro perfil, inclusive do principal quando o evento usa outro, não aparece, não conta no percentual e não pode ser marcado. Dois eventos com perfis diferentes não se misturam, mesmo na mesma faixa-alvo. Criar, renomear ou editar outros perfis não muda a ficha nem o percentual; editar os itens do perfil do evento muda (o resumo é sempre recalculado). Um só ponto decide o perfil da ficha (`domain.exams.sheet_profile_id`, que devolve o `profile_id` do evento). O histórico (RN018), os avisos (RN019) e a decisão (RN008) não leem itens de requisito.
- `summary` é a RN007, por tipo: `percent` = acertos ÷ total de itens do tipo × 100, com 1 casa decimal (item não marcado conta como não acertado), e "marcados `marked` de `total`". Faixa sem itens de um tipo → `percent` `null` (a tela mostra "—"). O resumo é **sempre recalculado** a cada leitura e nunca é gravado.
- `student` é `null` se o aluno não existir mais (o mesmo vale para `student_name`).
- 404 "Evento não encontrado" ou "Exame não encontrado".

`PUT /events/{id}/exams/{student_id}/answers/{requirement_id}` com `{"correct": true}` (certo) ou `{"correct": false}` (errado) marca o item e devolve 200 com a resposta gravada e o resumo atualizado:

```json
{"answer": {"requirement_id": "…", "correct": false, "marked_by": "<sub>", "marked_at": "…"},
 "summary": {"THEORY": {"…": "…"}, "PRACTICE": {"…": "…"}}}
```

`DELETE` na mesma rota desmarca o item (volta a "não marcado") e devolve 200 com `{"answer": null, "summary": {…}}`. Desmarcar um item que não estava marcado não muda nada e também devolve 200.

Regras e erros (iguais no `PUT` e no `DELETE`):

| Situação | Resposta |
| --- | --- |
| responsável / sem login | 403 "Esta área é dos examinadores" / 401 "Faça login para continuar" |
| evento, exame ou requisito inexistente | 404 "Evento não encontrado" / "Exame não encontrado" / "Requisito não encontrado" |
| `correct` ausente ou não booleano (só no `PUT`) | 400 "Marcação inválida: envie correct como true (certo) ou false (errado)" |
| exame decidido (`status` ≠ `IN_PROGRESS`, RN010) | 409 "Exame já decidido" |
| evento encerrado (RN016) | 400 "Evento encerrado" |
| item de outra faixa | 400 "Item não pertence à faixa do exame" |
| item da faixa-alvo de um perfil de requisitos que não é o do evento do exame (padrão do evento: o principal; num evento de outro perfil, o item do principal é o recusado; #144) | 400 "Item não pertence ao perfil de requisitos do exame" |
| conflito de transação que persistiu | 409 "Outra marcação está em andamento. Tente de novo." |
| limite de capacidade do DynamoDB que persistiu | 503 "Sistema ocupado no momento. Tente de novo em instantes." |

- Ordem das recusas: exame decidido (409), evento encerrado (400), item de outra faixa (400, qualquer que seja o perfil dele) e item de perfil diferente do perfil do evento (400); nada é gravado. O perfil de um requisito nunca muda (veja "Perfis de requisitos") e o perfil de um evento com exames também não (veja "Perfil de requisitos do evento"), então essa conferência é feita na leitura do requisito e do evento e não entra na transação, ao contrário da faixa.
- Marcar de novo **substitui** a marcação anterior e grava o novo `marked_by` (o `sub` do token) e `marked_at`.
- **Marcações simultâneas no mesmo item: a última vence.** Nenhuma resulta em erro; o 409 só aparece se o DynamoDB cancelar a transação por conflito em todas as tentativas. Cancelamentos por limite de capacidade (`ThrottlingError`, `ProvisionedThroughputExceeded`) também são repetidos com espera crescente; se persistirem, a resposta é 503, e a mesma requisição pode ser reenviada.
- Cada gravação é uma transação (`TransactWriteItems`) que confere, no mesmo instante, que o exame ainda existe com o mesmo `id` e está `IN_PROGRESS` e que o evento ainda está `OPEN`. Por isso, se o evento for encerrado ou o exame decidido no meio do caminho, nenhuma marcação entra. A primeira resposta do item e a substituição também conferem que o requisito ainda existe e é da faixa-alvo.

**Leitura consistente das marcações.** A consulta das marcações do exame na tabela `Answers` (`Query` por `exam_id`) usa `ConsistentRead=True` em todas as páginas, no `GET` da folha e no `summary` do `PUT` e do `DELETE`. Vários examinadores marcam o mesmo exame ao mesmo tempo; com leitura eventualmente consistente, o resumo devolvido logo depois de uma marcação podia não incluir a marcação de outro item gravada milissegundos antes, e `marked`, `correct` e `percent` saíam um item atrás (#50). A leitura consistente custa 1 RCU a cada 4 KB, em vez de 0,5.

**Limitação: o `total` vem de um GSI.** Os itens da faixa-alvo (e, portanto, o `total` de cada tipo e a lista `items`) vêm do índice `by_profile_belt` de `Requirements`, só os do perfil da ficha (só quando o perfil da ficha é o principal e o marcador da migração v2 ainda não existe, de um `Scan` da tabela, também eventual, filtrado pela faixa e pelo perfil principal), e o DynamoDB não aceita leitura consistente em GSI. Um item recém-criado ou movido de faixa (RN017) pode demorar um pouco (normalmente menos de um segundo) a aparecer no `total` e na folha. As marcações em si não são afetadas: a transação confere o requisito na tabela base.

**Custo da ficha (#144, desde a etapa 3a).** A ficha e o `summary` de cada marcação e desmarcação leem só os itens da faixa-alvo no perfil da ficha, numa consulta ao `by_profile_belt` (leitura eventual): na Marrom (139 itens, cerca de 34 KB no principal), cerca de 4,5 RCU; na faixa mediana (58 itens), cerca de 2 RCU; num perfil copiado, cujos itens são maiores (veja "Custo do caminho de proteção"), cerca de 5,5 e 2,5 RCU; qualquer que seja o número de perfis. Antes, pelo `by_belt`, cada leitura pagava a faixa de todos os perfis (com os 3 perfis do limite, cerca de 15 RCU na Marrom, contra as 5 RCU do índice: marcações seguidas na Marrom caíam no 503). Com as 5 RCU que o `by_profile_belt` recebeu, o dev sustenta cerca de 1,1 leitura de ficha ou marcação por segundo na Marrom e 2,5 na mediana (0,9 e 2 num perfil copiado), acima do que `Answers` já permite às marcações (cerca de 0,6 por segundo em exames de Marrom, 1,2 na faixa mediana e 1,5 no total pelas escritas; veja abaixo): o índice deixou de ser o gargalo. O marcador da migração v2 custa 0,5 RCU em `Settings` uma vez por contêiner.

**Conta de capacidade no dev (`Answers`: 3 RCU).** Cada item de `Answers` tem cerca de 270 bytes (UUIDs de exame, requisito, evento, aluno e `sub`, mais `correct` e `marked_at`). A consulta soma o tamanho dos itens devolvidos e arredonda para 4 KB, e a marcação do k-ésimo item lê as k marcações do exame. Contando todos os itens da faixa-alvo marcados:

| Faixa-alvo | Itens | Marcações do exame cheio | RCU por leitura, consistente (antes) | Média por marcação ao longo do exame |
| --- | --- | --- | --- | --- |
| mediana (58 itens) | 58 | ~15,7 KB | 4 (2) | ~2,5 RCU (antes ~1,2) |
| maior (Marrom, 139 itens) | 139 | ~37,5 KB | 10 (5) | ~5,1 RCU (antes ~2,6) |

Com 3 RCU em `Answers`, o dev sustenta em média cerca de 1,2 marcação por segundo na faixa mediana (as escritas, com 3 WCU em `Answers`, aguentam 1,5; entre a etapa 1 e a 3c do #144, com 2 WCU, limitavam a 1 por segundo) e cerca de 0,6 por segundo em exames de Marrom (antes, cerca de 1,2); cada `GET` da folha custa o mesmo que uma leitura do exame cheio. Num dia de exame, três examinadores marcando um item a cada 5 a 10 segundos somam 0,3 a 0,6 marcação por segundo, dentro do limite; picos acima disso usam o burst do DynamoDB (até 300 segundos de capacidade não usada) e, se ele acabar, as leituras são repetidas pelo botocore e, se persistirem, a resposta é 503. Sobra 1 RCU no total (24 das 25 do free tier, desde a etapa 3c). O prod é `PAY_PER_REQUEST` e não tem esse limite.

**Modelagem.** As respostas ficam na tabela `Answers` (PK `exam_id`, o UUID do exame; SK `requirement_id`), uma por (exame, requisito), com `correct`, `marked_by`, `marked_at`, `event_id` e `student_id`. A chave é o UUID do exame, e não `event_id#student_id`, para que respostas de um exame apagado nunca apareçam num exame novo do mesmo aluno no mesmo evento.

**Contador de respostas.** A transação da primeira resposta de um item num exame soma 1 ao atributo `answer_count` do requisito; desmarcar subtrai 1, e substituir não mexe no contador. As respostas de um exame removido (RN020) são apagadas em segundo plano, cada uma na mesma transação que subtrai 1 do contador (veja "Remoção de presença (RN020)"): até o fim dessa limpeza, que leva segundos, o item continua contando a resposta e o `DELETE` abaixo responde 409. O `DELETE /requirements/{id}` é condicional a `answer_count` zero ou ausente. Assim, uma resposta gravada durante a exclusão ainda resulta em 409, e uma marcação que chega depois da exclusão recebe 404 sem recriar o item. O `PUT /requirements/{id}` usa `UpdateItem` só nos campos do modelo e nunca perde o contador; a condição da mesma gravação só aceita trocar `belt_id` ou `kind` com `answer_count` zero ou ausente (409 caso contrário). Assim, uma primeira marcação que chega entre a leitura e a gravação do `PUT` ainda bloqueia a troca, e uma resposta nunca fica órfã fora da folha e do percentual do exame. Se a transação de uma marcação estiver em curso no instante da gravação do `PUT` ou do `DELETE` (ela soma ao `answer_count` ou confere o item), a gravação é tentada de novo, com a mesma condição: passando, o `answer_count` da marcação fica e a condição decide como acima (a primeira resposta trava a faixa e o tipo e barra a exclusão); se o item continuar preso em todas as tentativas, 409 "Outra alteração está em andamento. Tente de novo." e nada é gravado nem apagado (#153; antes, 500).

### Decisão do sensei (RN008, RN008a, RN009, RN010)

`POST /events/{id}/exams/{student_id}/decision` aprova ou reprova o exame:

```json
{"result": "APPROVED", "notes": "Ótimo ukemi"}
```

- `result`: `APPROVED` (aprovado) ou `FAILED` (reprovado), obrigatório.
- `notes`: observação opcional, até 500 caracteres; gravada sem espaços nas pontas. Ausente, `null` ou só espaços → sem observação.

A resposta (200) traz o exame decidido e, na aprovação, o aluno já com a nova graduação (`null` na reprovação):

```json
{
  "exam": {"id": "…", "status": "APPROVED", "decided_by_id": "<sub do sensei>",
           "decided_at": "2027-03-20T15:00:00+00:00", "notes": "Ótimo ukemi",
           "student_name": "Ana", "…": "…"},
  "student": {"id": "…", "current_belt_id": "<faixa-alvo>", "current_belt_since": "2027-03-20",
              "stripes": 0, "…": "…"}
}
```

- **Quem decide (RN008):** só o usuário gravado em `sensei_user_id` nas configurações, lido a cada decisão, e independentemente do percentual. O master só decide se for ele o sensei. A rota é de examinadores: o sensei precisa estar no grupo `admin` **no token** (claim `cognito:groups`; a rota não consulta o Cognito). Quem saiu do grupo deixa de decidir quando o token é renovado (no máximo 1 h).
- **Efeito da aprovação (RN009):** exame de faixa (`BELT`) → o aluno passa para `target_belt_id`, `current_belt_since` = data do evento e `stripes` = 0. Exame de grau (`STRIPE`) → `stripes` + 1, faixa e data mantidas. Reprovado: nada muda no aluno. Também muda o `updated_at` do aluno; `exam_count` e os demais campos ficam como estão.
- **Evento encerrado (RN008a):** desde o #198 (decisão do responsável de 2026-11-30), só se encerra evento sem exame em andamento (veja "Encerrar exige não haver exame em andamento" em "Eventos (RN016)"). Os exames em andamento de eventos encerrados antes dessa regra continuam decidíveis: a decisão continua permitida no evento encerrado, e ela libera o aluno (RN005). Desde o #210 (decisão do responsável de 2026-12-02), em vez de decidir, um examinador também pode remover a presença no evento encerrado (veja "Remoção de presença (RN020)"); só um dos dois vence quando chegam juntos.
- **Aluno inativado depois da presença:** a decisão continua permitida (o aluno segue inativo, com a nova graduação se aprovado).
- **Graduação mudou desde a presença:** se a faixa, a data da faixa ou os graus do aluno não forem mais os da graduação de origem, a decisão (aprovação **ou** reprovação) é recusada e nada é gravado. Em exames antigos, sem a graduação de origem, a conferência possível é feita: a faixa-alvo precisa ser a faixa imediatamente seguinte à atual do aluno e o tipo do exame precisa corresponder aos graus atuais (RN004); se não, a mesma recusa.

| Situação | Resposta |
| --- | --- |
| responsável, ou conta fora do grupo `admin` no token / sem login | 403 "Esta área é dos examinadores" / 401 "Faça login para continuar" |
| evento ou exame inexistente | 404 "Evento não encontrado" / "Exame não encontrado" |
| nenhum sensei definido | 409 "Defina o sensei nas configurações da academia" |
| examinador que não é o sensei (inclusive o master) | 403 "Somente o sensei pode decidir o exame" |
| exame já decidido (RN010), inclusive numa decisão simultânea | 409 "Exame já decidido" |
| `result` ausente ou diferente de `APPROVED`/`FAILED` | 400 "Resultado inválido: envie result como APPROVED (aprovado) ou FAILED (reprovado)" |
| `notes` que não é texto / longo demais | 400 "Observação: valor inválido" / "Observação: máximo de 500 caracteres" |
| corpo que não é um objeto JSON | 400 "Corpo da requisição inválido: envie um objeto JSON" |
| aluno do exame inexistente | 404 "Aluno não encontrado" |
| outro exame do aluno marcado como em andamento (só com dados de antes da regra de exame único, RN005) | 409 "O aluno já tem um exame em andamento em outro evento." |
| graduação do aluno mudou desde a presença | 409 "A graduação do aluno mudou desde a presença. Confira antes de decidir." |
| conflito de transação que persistiu | 409 "Outra alteração deste exame está em andamento. Tente de novo." |
| limite de capacidade do DynamoDB que persistiu | 503 "Sistema ocupado no momento. Tente de novo em instantes." |

Sem sensei a resposta é 409, e não 400, porque o corpo está certo: o que falta é configurar a academia. As verificações seguem a ordem da tabela. A troca de sensei entre a leitura e a gravação também é barrada: quem deixou de ser o sensei recebe 403 "Somente o sensei pode decidir o exame" e, se o sensei foi removido, 409 "Defina o sensei nas configurações da academia"; nada é gravado.

**Gravação atômica.** A decisão é uma transação (`TransactWriteItems`) com três itens: o `UpdateItem` do exame, condicionado a ainda ser o mesmo exame (`id`) e estar `IN_PROGRESS`; no aluno, um `UpdateItem` condicionado a que a faixa, a data da faixa e os graus ainda sejam os esperados e a que `exam_in_progress_id` seja o do exame decidido (ou não exista): ele remove `exam_in_progress_id` (RN005) e, na aprovação, grava também os campos da graduação; e um `ConditionCheck` em `Settings` de que `sensei_user_id` ainda é quem decide (RN008). Se essa condição falhar, as configurações são relidas para separar a troca de sensei (403) da remoção (409). Por isso duas decisões simultâneas resultam em um 200 e um 409 "Exame já decidido", e a aprovação nunca é aplicada duas vezes. As marcações (RN006) conferem o mesmo `status` na própria transação: uma marcação que leu o exame antes da decisão e grava depois recebe 409 "Exame já decidido" e não entra. Uma marcação gravada antes da decisão fica como está. O evento não entra na transação: um evento com exames não pode ser apagado (`exam_count`), e o encerrado aceita a decisão. Conflitos de transação e limite de capacidade dentro da transação são repetidos algumas vezes com espera crescente; se persistirem, 409 ou 503 (a mesma requisição pode ser reenviada). Cada decisão custa 2 WCU em `Exams`, 2 em `Students` e 2 em `Settings` (o `ConditionCheck`, que numa transação também conta em dobro), o mesmo de antes: na reprovação o `ConditionCheck` no aluno virou `UpdateItem`, que custa o mesmo numa transação.

### Remoção de presença (RN020)

`DELETE /events/{id}/exams/{student_id}` (sem corpo) desfaz uma presença confirmada por engano (decisão do responsável de 2026-11-30, #199), sem aprovar nem reprovar o aluno, e responde **204** sem corpo. O exame e todas as suas marcações são apagados por completo, sem histórico, e o aluno volta a ficar como antes da presença.

- **Quem:** qualquer examinador (grupo `admin`), como quem confirma a presença; o master e o sensei também. O responsável recebe 403.
- **Quando:** só com o exame em andamento (`IN_PROGRESS`), em evento aberto **ou encerrado** (decisão do responsável de 2026-12-02, #210). Marcações já feitas não impedem: vão junto com o exame.
- **Exame preso num evento encerrado** (dado de antes do #198): remova a presença (ou decida o exame, RN008a) direto, sem reabrir o evento; ele continua encerrado. No evento encerrado, só a remoção é aceita: a presença e a marcação continuam recusadas com 400 "Evento encerrado" (RN016).

| Situação, na ordem | Resposta |
| --- | --- |
| sem login | 401 "Faça login para continuar" |
| responsável, ou conta fora do grupo `admin` no token | 403 "Esta área é dos examinadores" |
| id do evento vazio ou acima de 1024 bytes; evento inexistente | 404 "Evento não encontrado" |
| `{student_id}` vazio ou acima de 1024 bytes; aluno sem exame no evento (ou exame já removido) | 404 "Exame não encontrado" |
| exame decidido (RN010), em evento aberto ou encerrado, inclusive decidido no mesmo instante | 409 "Exame já decidido" |
| conflito de transação que persistiu | 409 "Outra alteração deste exame está em andamento. Tente de novo." |
| limite de capacidade do DynamoDB que persistiu (leituras, transação ou releitura) | 503 "Sistema ocupado no momento. Tente de novo em instantes." |

Em todas as recusas nada é gravado e a limpeza não é disparada. Até o #210 o evento encerrado recusava a remoção com 400 "Evento encerrado"; essa recusa saiu, inclusive para o evento encerrado entre a leitura e a gravação.

**Efeito.**

- Saem do aluno `exam_in_progress_id` e `exam_in_progress_event_id`, só se forem deste exame (como na decisão). O aluno fica livre: a graduação volta a ser editável (RN005), a presença em outro evento é aceita, o `GET /students` mostra `exam_in_progress` `null` e os avisos do RN019 voltam a valer como antes da presença.
- `exam_count` do evento e do aluno: −1, nunca abaixo de zero. Se era o único exame, voltam a ser permitidos a exclusão do evento (RN016) e do aluno (RN018), a troca do perfil do evento (#144) e a troca da graduação pelo responsável (RN013, "após o primeiro exame").
- `exam_removals` do evento: +1 (o contador que fecha a corrida com o encerramento; veja "Por que dois contadores" em "Eventos (RN016)").
- `answer_count` de cada item que tinha marcação deste exame: −1, quando a limpeza em segundo plano apaga a marcação (veja abaixo).
- Sem exame em andamento, o evento volta a poder ser encerrado.
- **No evento encerrado** (#210), o efeito é o mesmo, e o evento continua encerrado. Os contadores mudam como no aberto, então as guardas do evento continuam certas: reabrir é aceito; encerrar de novo só passa sem exame em andamento, e o 409 conta só os que sobraram; renomear o evento encerrado (`PUT` com `status` `CLOSED`) é aceito; e, se era o último exame, a exclusão do evento volta a ser permitida. O aluno liberado pode ter presença em outro evento aberto, mas não no próprio evento encerrado (400 "Evento encerrado").
- Uma nova presença do aluno no mesmo evento cria outro exame (outro `id`), com a ficha vazia, mesmo antes da limpeza: as marcações antigas ficam na chave do exame removido (`exam_id`), que ninguém mais lê.

**Confirmação na tela.** Para a pergunta "O exame e as N marcações serão apagados.", N vem da ficha (`GET /events/{id}/exams/{student_id}`), que a tela do exame já carrega: N = `summary.THEORY.marked` + `summary.PRACTICE.marked` (o mesmo que contar os `items` com `answer` diferente de `null`). Não há rota nova para isso. Uma marcação feita por outro examinador depois dessa leitura também é apagada.

**Gravação: uma transação pequena, as marcações depois.** A remoção é um `TransactWriteItems` de 3 ou 4 itens, qualquer que seja o número de marcações (o limite de 100 itens por transação nunca entra em jogo):

1. `Delete` do exame, condicionado a ainda ser o mesmo exame (`id`) e estar `IN_PROGRESS`;
2. `Update` do evento: `exam_count` − 1 e `exam_removals` + 1, condicionado a o evento existir (aberto ou encerrado: desde o #210 a situação não é conferida) e ter `exam_count` acima de zero;
3. `Put` da **remoção pendente** do exame em `Answers`: um item da partição reservada `#exam-removals` (nunca o `id` de um exame, que é UUID), com o `id` do exame como chave de ordenação, o evento, o aluno, quem removeu e quando;
4. `Update` do aluno: remove o marcador e o evento dele (condicionado a o marcador ser deste exame) e subtrai 1 do `exam_count` (condicionado a ele estar acima de zero), sempre com `attribute_exists(id)`, para nunca criar um item. Fica fora da transação quando não há nada a mudar no aluno (só com dado antigo, veja "Dados antigos").

O aluno é relido (leitura consistente) antes de cada tentativa, para montar o item 4. Se a condição do aluno falhar (ele mudou entre a leitura e a gravação), a transação é montada de novo a partir de uma nova leitura. Se a do exame ou a do evento falhar, o item é relido (leitura consistente) para escolher a resposta: exame apagado ou trocado → 404; decidido → 409; evento apagado → 404; evento com `exam_count` em zero (veja "Dados antigos") → nova tentativa sem descontar. Evento encerrado ou reaberto entre a leitura e a gravação não muda nada (#210). Conflito de transação e limite de capacidade dentro da transação são repetidos até 4 vezes no total, com espera crescente; se persistirem, 409 ou 503, e nada é gravado. O limite que persistiu na requisição inteira responde 503 na hora (o botocore já repetiu).

Depois da transação, a rota dispara a função `RemovedExamCleanupFunction` por invocação assíncrona (`InvocationType=Event`, com `{"exam_id": "<id>"}`; a Lambda põe o pedido na fila e responde na hora) e responde 204. Se não conseguir disparar (erro da API da Lambda, ou a chamada presa por mais de cerca de 7 s), a resposta continua 204, porque a remoção já está feita, e o erro fica no log (`Could not start the cleanup of the answers of exam <id>`); a remoção pendente garante a retomada (abaixo). O encerramento com remoção das presenças pendentes (`POST /events/{id}/close`, #211) dispara a mesma função, uma vez, com todos os exames que removeu (veja "Encerrar removendo as presenças pendentes (RN016, RN020)").

**Por que nessa ordem.** O que prende o aluno e o que conta exames (o marcador e os `exam_count`) muda numa única transação, que passa inteira ou não passa: uma falha nunca deixa o aluno preso a um exame que não existe, nem um contador com um exame a mais ou a menos. Desde o commit dessa transação, nenhuma marcação do exame é gravada (toda marcação e desmarcação confere, na própria transação, que o exame existe com o mesmo `id` e está em andamento; a que chega depois recebe 404 "Exame não encontrado"), então as marcações do exame removido são um conjunto fixo, e a remoção pendente diz que ele ainda pode ter marcações. Apagar as marcações antes do exame, ao contrário, deixaria um exame decidido sem parte das marcações se a decisão chegasse no meio.

**O evento da limpeza.** A função aceita três formas de evento:

- `{"exam_id": "<id>"}`: um exame, o do `DELETE` acima (e os eventos que já estavam na fila durante um deploy);
- `{"exam_ids": ["<id>", ...]}` (#211): vários exames numa execução só, uma lista não vazia de textos não vazios. É o que dispara quem remove várias presenças de uma vez (`start_cleanup_many` em `repository/answers.py`), o `POST /events/{id}/close` do #211: uma execução por exame, em paralelo, tomaria das marcações as WCU de `Answers` no dev, e cada disparo pode levar até cerca de 7 s; numa execução só, os exames são limpos um depois do outro, no ritmo abaixo. Ids repetidos contam uma vez; um id sem remoção pendente (já limpo, ou de um exame em andamento) é ignorado;
- `{}`: disparada à mão, todas as remoções pendentes.

Qualquer outra forma (as duas chaves juntas, `exam_ids` vazio, que não é lista ou com um item que não é texto não vazio, `exam_id` que não é texto não vazio) termina com `{"outcome": "INVALID_EVENT"}` e o evento no log, sem ler nem apagar nada, e não é repetida. Se o disparo de `{"exam_ids": [...]}` falhar, o tratamento é o do disparo de um exame: o erro fica no log (`Could not start the cleanup of the answers of N exams (...)`), a resposta da rota não muda e as remoções pendentes esperam o próximo disparo ou a execução à mão.

**A limpeza em segundo plano (`RemovedExamCleanupFunction`).** Lê as remoções pendentes (consulta consistente) e fica com as dos exames do evento (`exam_id` ou `exam_ids`) e com as que têm 15 minutos ou mais (a limpeza delas nunca começou ou desistiu); disparada à mão, fica com todas. Para cada uma, lê os `requirement_id` das marcações do exame (consulta consistente) e apaga uma por vez, cada uma numa transação de 2 itens: o `Delete` da marcação (condicionado a ela existir) e o `ADD answer_count -1` do requisito (condicionado a o requisito existir e o contador estar acima de zero). Lê de novo até não sobrar nenhuma e só então apaga a remoção pendente. O ritmo é `REMOVED_ANSWERS_PER_SECOND` marcações por segundo (`EnvConfig.RemovedAnswersPerSecond`: 0,5 no dev, 10 no prod).

- **Nunca desconta duas vezes.** A marcação e o seu −1 andam juntos: se outra execução já apagou a marcação, a transação é recusada pela condição da marcação e nada é descontado de novo.
- **Nunca negativo.** Se só a condição do requisito falhar (requisito apagado, ou contador já em zero, dados que a API nunca grava), a marcação é apagada sozinha e o contador fica como está; o log registra um aviso.
- **Conflito e limite de capacidade**, dentro da transação ou na chamada inteira, são repetidos com espera crescente até o prazo da execução.
- **Prazo.** A função tem timeout de 900 s e para 60 s antes, com erro (as 139 marcações da Marrom levam menos de 5 min no ritmo do dev).
- **Ritmo no dev com vários exames.** Cada execução tem cerca de 840 s úteis e, a 0,5 marcação por segundo, apaga cerca de 420 marcações (umas 3 Marrons cheias). Numa execução com `exam_ids` que tem mais do que isso, a execução para no prazo com erro, e o que sobrar fica para a repetição automática da Lambda (até 2, com o mesmo evento, cerca de 420 marcações cada uma), depois para o próximo disparo de qualquer remoção (que leva as pendentes de 15 minutos ou mais) ou para a execução à mão (abaixo). Até lá, só o `answer_count` dos itens continua contando essas marcações (veja o parágrafo depois da tabela abaixo). No prod (10 por segundo), uma execução apaga cerca de 8.400.

**Se a Lambda cair no meio.**

| Onde para | O que fica | Como se resolve |
| --- | --- | --- |
| a rota, antes da transação (timeout de 10 s ou erro) | nada foi gravado | o examinador repete a remoção |
| a rota, depois da transação e antes de disparar a limpeza | a remoção está feita (aluno livre, contadores certos), mas o cliente recebe um erro (500 ou 503); as marcações e a remoção pendente ficam | repetir a remoção responde 404 "Exame não encontrado" (a tela recarrega a lista); as marcações são apagadas pela limpeza disparada pela próxima remoção de qualquer presença, quando a pendente tiver 15 min, ou pela execução à mão (abaixo) |
| a limpeza, no meio das marcações (prazo, erro ou timeout) | as marcações já apagadas estão descontadas; as outras continuam contadas; a remoção pendente fica | a Lambda repete a execução (até 2 vezes, `EventInvokeConfig`), que continua do que sobrou; depois disso, a próxima remoção ou a execução à mão |

Enquanto a remoção pendente existe, só o `answer_count` dos itens marcados ainda conta as marcações do exame removido: o `DELETE /requirements/{id}` desses itens responde 409 "Requisito possui respostas registradas", a troca de faixa ou de tipo deles também é recusada, e a exclusão de um perfil que os tenha termina `BLOCKED` (repetir o `DELETE` do perfil depois da limpeza retoma). Nada disso aparece no exame: a ficha e o percentual só leem as marcações do exame atual.

**Retomar à mão.** Com o nome da função (o `PhysicalResourceId` do recurso `RemovedExamCleanupFunction` da stack), uma execução com `{}` (sem `exam_id` nem `exam_ids`) apaga as marcações de todas as remoções pendentes; o resultado fica no log da função (`Cleanup of removed exams: {...}`):

```bash
aws cloudformation describe-stack-resource --stack-name tomiyama-dev --logical-resource-id RemovedExamCleanupFunction --query StackResourceDetail.PhysicalResourceId --output text
aws lambda invoke --function-name <nome-da-funcao> --invocation-type Event --cli-binary-format raw-in-base64-out --payload '{}' resposta.json
```

**Concorrência.**

- Duas remoções simultâneas do mesmo exame: um 204 e um 404 "Exame não encontrado"; os contadores descem uma vez só.
- Remoção × decisão: só uma vence (as duas exigem o exame em andamento). Se a decisão vence, a remoção responde 409 "Exame já decidido" e nada é apagado; se a remoção vence, a decisão responde 404 "Exame não encontrado" e nenhuma graduação muda.
- Remoção × marcação: a marcação gravada antes entra na limpeza (apagada e descontada); a que chega depois responde 404 "Exame não encontrado" e não grava nada. O mesmo vale para a desmarcação, que nunca desconta uma marcação que a limpeza também desconta.
- Remoção × encerramento: o encerramento que conta o exame em andamento responde o 409 de sempre; o que leu os contadores antes da remoção é recusado pela condição do `exam_removals` (veja "Por que dois contadores"). A remoção que chega depois de o evento ser encerrado passa do mesmo jeito (204; até o #210 era 400 "Evento encerrado"). Num evento encerrado que outro examinador reabre e tenta encerrar no meio da remoção, o encerramento ainda conta o exame (409) e a remoção passa; repetido, o encerramento passa.
- Remoção × encerramento com remoção das presenças pendentes (#211): a remoção de um aluno da lista no meio do caminho faz o encerramento responder 409 "A lista de alunos com exame em andamento mudou…", e os contadores descem uma vez só (veja "Concorrência" em "Encerrar removendo as presenças pendentes"); depois do encerramento, a remoção de um exame que ele removeu responde 404 "Exame não encontrado".
- Remoção × reabrir ou renomear evento encerrado (#210): a remoção só mexe nos contadores, e o `PUT` só nos campos do evento (nome, situação, `updated_at`), então os dois passam e os contadores ficam certos. Se a transação da remoção estiver em curso no instante da gravação do `PUT`, ele é tentado de novo (veja "Transação em curso no evento" em "Eventos (RN016)"); se o item continuar preso, 409 "Outra alteração está em andamento. Tente de novo." e nada é gravado, nunca 500.
- Duas execuções da limpeza ao mesmo tempo (a repetição da Lambda e a de outra remoção, por exemplo): cada marcação é apagada e descontada por uma só; a outra recebe a recusa da condição e segue.

**Dados antigos.** Exame gravado à mão, sem o marcador ou sem ter sido contado (a API conta todos desde a primeira presença): se o `exam_count` do evento já está em zero, ele não é descontado (o `exam_removals` sobe do mesmo jeito); no aluno, o marcador só sai se for deste exame, e o contador só desce se estiver acima de zero. Nenhum contador fica negativo. Um exame desses que não foi contado, num evento ou aluno com outros exames contados, deixa o contador uma unidade abaixo do real; a consulta prévia em `Exams` das exclusões de evento e aluno continua barrando nesses casos.

**Custo no dev.** A rota: 3 leituras consistentes por chave (evento, exame e aluno: 1 RCU cada em `Events`, `Exams` e `Students`) e uma transação de 2 WCU por item (cada item tem menos de 1 KB): 2 em `Exams`, 2 em `Events`, 2 em `Answers` e 2 em `Students`, qualquer que seja o número de marcações; a releitura de uma recusa soma 1 RCU. A limpeza: 1 consulta das remoções pendentes (consistente: 1 RCU em `Answers` a cada 4 KB, no mínimo 1), 2 consultas das marcações do exame, também consistentes (a Marrom cheia, cerca de 37,5 KB, custa 10 RCU uma vez; a segunda, vazia, 1 RCU, o mínimo de uma leitura consistente) e, por marcação, uma transação de 2 WCU em `Answers` e 2 em `Requirements` (o `answer_count` não está no `by_profile_belt`, então o índice não é escrito), mais 1 WCU para apagar a remoção pendente. No ritmo de 0,5 por segundo, a limpeza usa 1 das 3 WCU de `Answers` e 1 das 4 de `Requirements`, e deixa 2 WCU de `Answers` para as marcações (1 por segundo, acima das 0,3 a 0,6 de um dia de exame); a Marrom cheia leva cerca de 4 min 40 s. O `DevCapacity` não mudou. O prod é `PAY_PER_REQUEST`.

**IAM.** `RemoveAttendanceFunction` (a rota): `GetItem` e `UpdateItem` em `Events` e `Students`, `GetItem` e `DeleteItem` em `Exams`, `PutItem` em `Answers` só na partição `#exam-removals` (`dynamodb:LeadingKeys`; nunca uma marcação de exame) e `lambda:InvokeFunction` só na função de limpeza. `RemovedExamCleanupFunction`: `Query` e `DeleteItem` em `Answers` e `UpdateItem` em `Requirements`; não lê nem grava `Exams`, `Events` ou `Students`. As ações cabem no limite de permissões das funções (`FunctionBoundaryPolicy` da stack de CD, #179): tabelas `${AppStackName}-*` e `lambda:InvokeFunction` em `function:${AppStackName}-*`; o `tests/test_cd_function_boundary.py` confere.

### Encerrar removendo as presenças pendentes (RN016, RN020)

`POST /events/{id}/close` encerra um evento aberto e, na mesma gravação, remove a presença de cada aluno com exame em andamento (decisão do responsável de 2026-12-02, #211). É o pedido da janela "Encerrar evento e remover presenças" (§ 6.5). O encerramento comum (`PUT /events/{id}` com `status` `CLOSED`) não mudou e continua recusando evento com exame em andamento (409, veja "Encerrar exige não haver exame em andamento"): só este pedido explícito remove presenças.

O corpo leva a lista **exata** dos alunos com exame em andamento que a janela mostrou, cada um com o exame (de `GET /events/{id}/exams?include=marked_count`: o `student_id` e o `id` de cada exame `IN_PROGRESS`):

```json
{"remove_attendance_of": [{"student_id": "…", "exam_id": "…"}, {"student_id": "…", "exam_id": "…"}]}
```

Outros campos, do corpo ou de cada item, são ignorados. A lista vazia é aceita: sem exame em andamento, o evento é encerrado (200, `removed_count` 0, nenhuma limpeza); com algum, 409 "lista mudou" (abaixo). A resposta é **200** com o evento já encerrado, como o `PUT` o devolve, e o número de presenças removidas:

```json
{"event": {"id": "…", "name": "Exame março/2027", "exam_date": "2027-03-20", "status": "CLOSED",
 "profile_id": "main", "created_at": "…", "updated_at": "…", "has_exams": false},
 "removed_count": 2}
```

O `has_exams` do evento é o de depois das remoções (veja "Evento com exames (`has_exams`…)" em "Eventos").

- **Quem:** qualquer examinador (grupo `admin`), como quem remove uma presença; o master e o sensei também. O responsável recebe 403.
- **Efeito, para cada aluno da lista:** o da remoção de uma presença (veja "Remoção de presença (RN020)"): o exame e todas as suas marcações são apagados, sem histórico; saem do aluno o marcador e o evento dele (só se forem deste exame), e ele fica livre (RN005); o `exam_count` do aluno desce 1, nunca abaixo de zero; a remoção pendente é gravada e as marcações saem em segundo plano. No evento: `status` `CLOSED`, `updated_at`, `exam_count` − N (nunca abaixo de zero; com dado antigo que o contador não contou, fica em zero e o log registra um aviso) e `exam_removals` + N. O nome e o perfil não são regravados.
- **Exames decididos** (`APPROVED` e `FAILED`) não entram na lista e não são tocados.
- **Tudo ou nada:** nunca fica evento encerrado com exame em andamento, nem exame apagado com o evento ainda aberto.

| Situação, na ordem | Resposta |
| --- | --- |
| sem login | 401 "Faça login para continuar" |
| responsável, ou conta fora do grupo `admin` no token | 403 "Esta área é dos examinadores" |
| id do evento vazio ou acima de 1024 bytes; evento inexistente | 404 "Evento não encontrado" |
| corpo acima de 3 MiB | 413 "Corpo da requisição grande demais" |
| corpo ausente ou que não é um objeto JSON | 400 "Corpo da requisição inválido: envie um objeto JSON" |
| `remove_attendance_of` ausente ou `null` | 400 "Campo obrigatório: Presenças a remover" |
| `remove_attendance_of` que não é lista | 400 "Presenças a remover: valor inválido" |
| mais de 33 itens (antes de olhar cada item) | 400 "Não é possível remover mais de 33 presenças ao encerrar o evento. Decida ou remova a presença de alguns alunos primeiro." |
| item que não é objeto; `student_id` ou `exam_id` ausente, que não é texto, vazio (ou só com espaços) ou com mais de 64 caracteres | 400 "Presenças a remover: valor inválido" |
| o mesmo `student_id` duas vezes | 400 "Presenças a remover: aluno repetido" |
| evento já encerrado, inclusive encerrado no mesmo instante | 409 "O evento já está encerrado." |
| a lista não é exatamente a dos exames em andamento do evento: exame em andamento fora da lista, aluno da lista sem exame em andamento neste evento, exame decidido ou `exam_id` diferente (presença removida e confirmada de novo), inclusive mudando no mesmo instante | 409 "A lista de alunos com exame em andamento mudou. Confira de novo antes de encerrar." |
| só os contadores do evento mudaram e a lista continua igual (uma presença e a remoção dela no meio do caminho), ou o item continuou preso por transações em todas as tentativas | 409 "Outra alteração está em andamento. Tente de novo." |
| limite de capacidade do DynamoDB que persistiu (leituras, transação ou releitura) | 503 "Sistema ocupado no momento. Tente de novo em instantes." |

Em todas as recusas nada é gravado e a limpeza não é disparada. Os ids da lista são comparados exatamente com os gravados, sem aparar espaços. O evento é lido antes do corpo, por isso o 404 vem antes do 400, como no `PUT /events/{id}`.

**Gravação: uma transação, até 33 alunos.** O evento e os seus contadores são lidos juntos (um `GetItem` consistente) antes dos exames do evento (consulta consistente pela chave do evento), como no encerramento comum (#198). Se os exames em andamento forem exatamente os da lista, os alunos deles são lidos (`BatchGetItem` consistente, inclusive nas novas tentativas das chaves não processadas) e a gravação é um único `TransactWriteItems`, com cada item uma vez só:

1. `Update` do evento: `status` `CLOSED`, `updated_at`, `exam_count` − N e `exam_removals` + N, condicionado a o evento existir, estar `OPEN` e ter os dois contadores iguais aos lidos (ausentes, se não existiam): a mesma guarda do encerramento comum (veja "Por que dois contadores");
2. para cada aluno, `Delete` do exame, condicionado a ainda ser o mesmo exame (`id`) e estar `IN_PROGRESS`;
3. para cada aluno, `Put` da remoção pendente do exame em `Answers` (partição `#exam-removals`);
4. para cada aluno, `Update` do aluno, como na remoção de uma presença: o marcador e o evento dele saem só se forem deste exame, e o `exam_count` desce 1 só acima de zero; fica fora quando não há nada a mudar (dado antigo).

São 1 + 3N itens, e o `TransactWriteItems` aceita até 100: cabem 33 alunos por pedido. Acima disso, a resposta é o 400 acima, antes de qualquer leitura dos exames: decida ou remova a presença de alguns alunos (`DELETE /events/{id}/exams/{student_id}`) e encerre depois. Não há estado intermediário nem retomada: ou tudo foi gravado, ou nada.

**Recusa da transação.** Se falhar a condição de um aluno (ele mudou depois da leitura), os alunos são relidos e a transação é montada de novo. Conflito de transação (por exemplo, uma marcação conferindo o evento no mesmo instante) e limite de capacidade dentro da transação são repetidos até 4 vezes no total, com espera crescente; se persistirem, 409 "Outra alteração está em andamento. Tente de novo." ou 503. O limite que persistiu na requisição inteira responde 503 na hora (o botocore já repetiu). Se falhar a condição do evento, ele é relido (leitura consistente): apagado → 404; encerrado → 409 "O evento já está encerrado."; ainda aberto (um contador mudou) → o evento, os contadores e os exames são lidos de novo e comparados com a lista **uma vez**: lista diferente → 409 "lista mudou"; igual → 409 "Outra alteração está em andamento. Tente de novo.", sem segunda gravação (repetido, o pedido encerra). Se falhar o `Delete` de algum exame (decidido, removido ou trocado depois da leitura), 409 "lista mudou".

**Concorrência.**

- Presença confirmada depois da leitura do evento: 409 "lista mudou" (o exame novo não está na lista); o evento continua aberto e nada é removido.
- Presença e a remoção dela no meio do caminho (o `exam_count` volta ao valor lido): o `exam_removals` recusa a gravação; a lista continua igual, então 409 "Outra alteração…"; repetido, encerra.
- Decisão de um aluno da lista no meio do caminho: 409 "lista mudou"; a decisão fica, e nenhuma presença é removida (nem a dos outros alunos).
- Remoção manual (`DELETE`) de um aluno da lista no meio do caminho: 409 "lista mudou"; os contadores descem uma vez só, pela remoção manual.
- Aluno removido e confirmado de novo (outro `exam_id`): 409 "lista mudou".
- Dois encerramentos ao mesmo tempo: um 200 e um 409 "O evento já está encerrado."; cada presença é removida uma vez só, e a limpeza é disparada uma vez.
- Evento apagado no meio do caminho (só possível depois de remover todos os exames): 404 "Evento não encontrado", e nada é gravado.
- Renomear o evento no mesmo instante: o encerramento não regrava o nome, então o nome novo fica; o `event` da resposta traz o nome lido no início do pedido. Na ordem inversa (o `PUT` leu o evento aberto e grava depois do encerramento), o `PUT` é recusado com 409 "Outra alteração está em andamento. Tente de novo." e o evento continua encerrado, e as presenças removidas pelo encerramento não voltam (#212; veja "Editar evento aberto sob concorrência").
- Marcação gravada antes da transação: vai junto com o exame (a limpeza a apaga e desconta). Depois da transação, a marcação, a desmarcação, a decisão, a remoção e a ficha de um exame removido respondem 404 "Exame não encontrado", e o evento encerrado recusa presença (400 "Evento encerrado", RN016). Reabrir continua permitido.

**Limpeza.** Depois da transação, a rota dispara **uma** execução da `RemovedExamCleanupFunction` com `{"exam_ids": [...]}` (os exames removidos, na ordem da lista; nenhuma com a lista vazia) e responde 200. Se o disparo falhar, a resposta continua 200, porque o encerramento já está feito, e o erro fica no log; as remoções pendentes esperam o próximo disparo ou a execução à mão, como na remoção de uma presença (veja "O evento da limpeza", "Ritmo no dev com vários exames" e "Retomar à mão").

**Custo no dev.** Leituras: o evento (1 RCU em `Events`), os exames do evento (consulta consistente: 1 RCU a cada 4 KB em `Exams`, cerca de 0,5 KB por exame) e os alunos (`BatchGetItem` consistente: 1 RCU por aluno em `Students`, cada item arredondado para 4 KB). A transação custa 2 WCU por item (cada um com menos de 1 KB): 2 em `Events` e, por aluno, 2 em `Exams`, 2 em `Answers` e 2 em `Students`; cada exame apagado também escreve no índice `by_student` e cada aluno atualizado no `by_owner` (os dois com projeção `ALL`, cerca de 1 WCU por item). Com 33 alunos, são cerca de 33 RCU em `Students` e 66 WCU em cada uma de `Exams`, `Answers` e `Students`, mais cerca de 33 em cada índice, de uma vez, bem acima das 1 a 3 unidades por segundo do dev: o pedido usa o burst do DynamoDB (até 300 segundos de capacidade não usada). No fim do dia de exame, com as marcações paradas, o burst cobre; se ele tiver acabado (por exemplo, marcações contínuas nos 5 minutos anteriores), o botocore repete e, se persistir, a resposta é 503 e nada é gravado: repita em instantes ou remova algumas presenças antes. A releitura de uma recusa soma 1 RCU em `Events` e, quando o evento continua aberto, mais a leitura do evento e dos exames. A limpeza custa o de cada exame (veja "Remoção de presença (RN020)"), numa execução só. O `DevCapacity` não mudou. O prod é `PAY_PER_REQUEST`.

**IAM.** `CloseEventWithRemovalsFunction`, com timeout de 15 s (as leituras, até 4 tentativas da transação e o disparo da limpeza, que pode levar até cerca de 7 s): `GetItem` e `UpdateItem` em `Events`; `Query` e `DeleteItem` em `Exams` (a tabela, sem índices); `BatchGetItem` e `UpdateItem` em `Students`; `PutItem` em `Answers` só na partição `#exam-removals` (`dynamodb:LeadingKeys`; nunca uma marcação de exame); `lambda:InvokeFunction` só na função de limpeza, com o nome dela na mesma variável da rota de remoção (`EXAM_REMOVAL_CLEANUP_FUNCTION`). Não lê nem grava `Requirements`, `Settings` nem as marcações. As ações cabem no limite de permissões das funções (`FunctionBoundaryPolicy` da stack de CD, #179) sem mudar a stack de CD; o `tests/test_cd_function_boundary.py` confere.

### Histórico de exames do aluno (RN018)

`GET /students/{id}/exams` devolve todos os exames do aluno, do mais recente para o mais antigo. Nenhum exame é apagado (RN018), então o histórico tem também os exames em andamento e os de aluno inativo. A rota é só dos examinadores: o responsável, mesmo dono do aluno, recebe 403 "Esta área é dos examinadores" antes de qualquer leitura, sem saber nem se o aluno existe. Se os pais vão ver o histórico é um ponto em aberto da arquitetura (card #39).

```json
[
  {"event_id": "…", "event_name": "Exame setembro/2027", "exam_date": "2027-09-25",
   "target_belt_id": "…", "target_belt_name": "Azul", "kind": "BELT", "status": "FAILED",
   "decided_by_id": "<sub do sensei>", "decided_at": "2027-09-25T15:00:00+00:00",
   "notes": "Treinar as quedas", "created_at": "2027-09-25T12:00:00+00:00",
   "source": {"belt_id": "…", "belt_name": "Cinza/Azul", "belt_since": "2027-03-20", "stripes": 0}},
  {"event_id": "…", "event_name": "Exame março/2027", "exam_date": "2027-03-20",
   "target_belt_id": "…", "target_belt_name": "Cinza/Azul", "kind": "BELT", "status": "APPROVED",
   "decided_by_id": "<sub do sensei>", "decided_at": "2027-03-20T15:00:00+00:00",
   "notes": "Ótimo ukemi", "created_at": "2027-03-20T12:00:00+00:00",
   "source": {"belt_id": "…", "belt_name": "Cinza", "belt_since": "2026-03-14", "stripes": 0}}
]
```

- A resposta é um array, como nas outras listas (`GET /students`, `GET /events/{id}/exams`). Aluno sem exames → `[]`.
- Cada item traz os campos do exame (§ 3.5) com o nome e a data do evento e o nome da faixa-alvo. `kind`: `STRIPE` (grau) ou `BELT` (faixa). `status`: `IN_PROGRESS` (em andamento; `decided_by_id`, `decided_at` e `notes` vêm `null`), `APPROVED` ou `FAILED`. `created_at` é a confirmação da presença. **Sem percentuais:** as marcações não são lidas; o percentual de cada exame continua na ficha (`GET /events/{id}/exams/{student_id}`).
- `source` é a graduação do aluno na presença (faixa, data da faixa e graus), a mesma que a decisão confere; `null` em exames confirmados antes de ela ser guardada (só no dev). Ajuda a ler o exame de grau (`STRIPE`): a faixa-alvo é a seguinte, de onde vêm os itens, mas o aluno continua na faixa de origem.
- **Histórico preservado:** faixa-alvo, tipo e origem são os gravados no exame na presença. Trocar a faixa do aluno depois, pela aprovação ou pela edição, não muda nenhum exame antigo. Os nomes (`event_name`, `target_belt_name`, `source.belt_name`) são os atuais do evento e da faixa.
- Evento ou faixa que não existe mais → o nome vem `null`, sem erro. Isso só acontece com dado apagado à mão: evento com exames não pode ser excluído (RN016) e nenhuma rota apaga faixa. Sem o evento, `exam_date` também vem `null`, e o exame vai para o fim da lista.
- **Ordem:** pela `exam_date` do evento, da mais recente para a mais antiga; na mesma data, a presença mais nova primeiro (`created_at`); por fim `event_id`, para a ordem ser estável.

| Situação | Resposta |
| --- | --- |
| sem login / responsável (mesmo o dono do aluno) | 401 "Faça login para continuar" / 403 "Esta área é dos examinadores" |
| aluno inexistente | 404 "Aluno não encontrado" |
| limite de capacidade do DynamoDB que persistiu em qualquer leitura (aluno, índice `by_student`, eventos ou faixas) | 503 "Sistema ocupado no momento. Tente de novo em instantes." |

Outros erros do DynamoDB respondem 500 "Erro interno. Tente de novo.", como nas demais rotas.

**Leituras.** O aluno é lido por chave, com `ConsistentRead=True`, porque decide o 404 (veja "Leitura consistente nas leituras por chave"). Os exames vêm do índice `by_student` de `Exams`: um `Query` que segue `LastEvaluatedKey` até a última página, sem `Limit`. Os eventos vêm num `BatchGetItem`, até 100 por chamada; as chaves que o DynamoDB devolve em `UnprocessedKeys` por falta de capacidade são pedidas de novo até 3 vezes, com espera crescente (de 0,05 a 0,4 s, no máximo 0,7 s somadas), e, se ainda sobrarem, a resposta é 503. As faixas vêm de um `Scan` em `Belts`. Eventos e faixas usam leitura eventual porque não decidem o código da resposta, e a `exam_date`, que decide a ordem, não muda depois da criação do evento. No pior caso, um nome editado há menos de um segundo aparece com o valor anterior. Aluno sem exames não lê eventos nem faixas.

**Limitação: o índice `by_student` é um GSI.** O DynamoDB não aceita leitura consistente em GSI. Um exame recém-criado pela presença pode demorar um pouco (normalmente menos de um segundo) a aparecer, e um exame recém-decidido pode aparecer ainda com a situação anterior. Recarregar a tela resolve.

**Rota própria (decisão do usuário, 2026-11-05).** A arquitetura descreve `GET /alunos/{id}` como "Detalhe do aluno e histórico de exames". O histórico ficou numa rota separada para que o `GET /students/{id}`, usado pelo formulário de edição, não fique mais caro nem falhe por causa do histórico; a resposta dele não mudou. O desvio é só de formato: o conteúdo é o que a arquitetura pede.

**Permissões** (`ListStudentExamsFunction`): `dynamodb:GetItem` em `Students`, `dynamodb:Query` só no índice `by_student` de `Exams` (não na tabela), `dynamodb:BatchGetItem` em `Events` e `dynamodb:Scan` em `Belts`. Nenhum acesso a `Answers`, a `Settings`, ao Cognito ou ao S3, e nenhuma gravação.

**Custo no dev.** Cada histórico custa 1 RCU no aluno (`Students`, 3 RCU), cerca de 0,5 no índice `by_student` (1 RCU; a consulta soma o tamanho dos exames, cerca de 0,5 KB cada), 0,5 por evento no `BatchGetItem` (`Events`, 2 RCU; cada item conta como 4 KB) e cerca de 0,5 no `Scan` das faixas (`Belts`, 2 RCU desde o #144). Um aluno com 10 exames lê cerca de 5 RCU de `Events` de uma vez, o que o burst do DynamoDB cobre. A capacidade não mudou.

### Avisos de exame ao responsável (RN019)

`GET /students/{id}/exam-notices` devolve os avisos de exame de um aluno do responsável: um item por evento **aberto** em que o aviso vale. O front mostra cada item no perfil do aluno como "Exame de faixas dia dd/mm/aaaa" (§ 6.2). A rota só lê: o aviso é informativo, e o responsável não altera a data nem o exame.

```json
[
  {"event_id": "…", "event_name": "Exame dezembro/2026", "event_date": "2026-12-05",
   "target_belt_id": "…", "target_belt_name": "Cinza/Azul", "kind": "BELT"},
  {"event_id": "…", "event_name": "Exame março/2027", "event_date": "2027-03-20",
   "target_belt_id": "…", "target_belt_name": "Cinza/Azul", "kind": "BELT"}
]
```

- A resposta é um array, como nas outras listas. Sem aviso → `[]` (200).
- `event_date` é a data do evento (`exam_date` do evento), em `AAAA-MM-DD`; o front formata. `target_belt_id`, `target_belt_name` e `kind` (`STRIPE`, grau, ou `BELT`, faixa) têm o mesmo nome e formato de `eligibility` em `GET /students` e do histórico.
- **Só o mínimo do aviso (RN016):** a rota não devolve a lista de eventos nem a situação deles, e não traz percentuais, situação do exame, examinadores nem dados de outros alunos.
- **Ordem:** pela data do evento, da mais próxima para a mais distante; na mesma data, pelo `event_id`, para a ordem ser estável.

**Quando o aviso vale.** Para cada evento aberto:

| Situação do aluno | Aviso daquele evento |
| --- | --- |
| inativo | não (nenhum aviso, de nenhum evento) |
| sem exame no evento e elegível na **data do evento** (RN001 a RN004) | sim, com a faixa-alvo e o tipo calculados nessa data |
| sem exame no evento e não elegível na data do evento (idade, carência ou sem próxima faixa) | não |
| com exame em andamento em **outro** evento, aberto ou encerrado (RN005, RN008a) | não |
| com exame em andamento **neste** evento | sim, até a decisão, com a faixa-alvo e o tipo gravados no exame na presença |
| com exame decidido neste evento (aprovado ou reprovado) | não |

Evento encerrado nunca tem aviso; reaberto, volta a ter. A elegibilidade usa a mesma regra da presença (`domain.eligibility.evaluate`), sempre na data do evento e nunca na de hoje: o aluno que só completa a carência na data do evento já tem o aviso, e um evento ainda aberto depois da própria data continua avaliado naquela data. A presença só é confirmada na porta do evento, então o aviso vale para todo aluno elegível, com ou sem presença (decisão do usuário, card #106). Depois da aprovação, os avisos dos outros eventos são recalculados com a nova graduação (RN009).

| Situação | Resposta |
| --- | --- |
| sem login | 401 "Faça login para continuar" |
| examinador (inclusive master e sensei, e mesmo que seja o dono do aluno) | 403 "Esta área é dos responsáveis" |
| id vazio ou com mais de 1024 bytes, aluno inexistente ou aluno de outro responsável (RN013) | 404 "Aluno não encontrado" |
| limite de capacidade do DynamoDB que persistiu em qualquer leitura (aluno, eventos, índice `by_student` ou faixas) | 503 "Sistema ocupado no momento. Tente de novo em instantes." |

A permissão vem antes de qualquer leitura: o examinador recebe o 403 sem que nada seja lido, nem o id conferido. O aluno de outro responsável responde o mesmo 404 de `GET /students/{id}`, para não revelar que o aluno existe (RN013). Outros erros do DynamoDB respondem 500 "Erro interno. Tente de novo.".

**Leituras.** No máximo quatro chamadas, qualquer que seja o número de alunos da academia: `GetItem` do aluno, com `ConsistentRead=True`, porque decide o 404; `Scan` em `Events`; `Query` no índice `by_student` de `Exams` (os exames do aluno); e `Scan` em `Belts`. Aluno inativo só lê o aluno; sem evento aberto, a rota para depois do `Scan` dos eventos. Eventos, exames e faixas usam leitura eventual (o `by_student` é um GSI e não aceita outra): um evento encerrado, uma presença ou uma decisão de menos de um segundo atrás pode ainda não aparecer, e recarregar a tela resolve. Como o aviso é só informativo, isso não decide nada.

**`Scan` em `Events`.** É a única leitura que cresce, e cresce com o total de eventos da academia (alguns por ano, cerca de 0,2 KB cada), não com o de alunos: 100 eventos cabem em 20 KB, 2,5 RCU na leitura eventual. Um filtro por situação no `Scan` não reduziria o custo, porque o DynamoDB cobra pelos itens lidos, não pelos devolvidos. Se um dia pesar, o caminho é um índice por situação em `Events`, o que mexe na capacidade provisionada do dev.

**Permissões** (`ListStudentExamNoticesFunction`): `dynamodb:GetItem` em `Students`, `dynamodb:Scan` em `Events`, `dynamodb:Query` só no índice `by_student` de `Exams` (não na tabela) e `dynamodb:Scan` em `Belts`. Nenhum acesso a `Answers`, a `Settings`, ao Cognito ou ao S3, e nenhuma gravação.

**Custo no dev.** Cada consulta custa 1 RCU no aluno (`Students`, 3 RCU), cerca de 0,5 no `Scan` dos eventos (`Events`, 2 RCU), cerca de 0,5 no índice `by_student` (1 RCU) e cerca de 0,5 no `Scan` das faixas (`Belts`, 2 RCU desde o #144).
